"""Page one BigQuery result, including unordered tables with no unique key."""

import re
from itertools import islice

from django.conf import settings
from google.api_core import exceptions as google_errors
from google.cloud import bigquery
from requests.exceptions import Timeout

from ddpui.core.explore.errors import ACCESS_DENIED, QUERY_TIMEOUT, ExploreError
from ddpui.core.explore.readers import BigQueryReader, Result

_EXPIRED = "Results expired or changed. Refresh the table or run the query again."


def _shape(fields):
    """Compare nested columns too, ignoring incidental metadata like descriptions."""
    return [
        (field.name, field.field_type, field.mode == "REPEATED", _shape(field.fields))
        for field in fields
    ]


def _resume(reader, sql, params, handle, start, size):
    """The service has already verified the signature, scope and current table grants."""
    reader.verify_identity()
    if not isinstance(handle, dict) or not re.fullmatch(
        r"dalgo_explore_[a-f0-9]{32}", str(handle.get("job_id"))
    ):
        raise ExploreError(409, _EXPIRED)

    location = handle.get("location") or reader.location
    # A job's result can outlive access to its source columns. Validate the
    # same statement and bindings with the current reader before fetching it.
    check = reader.client.query(
        sql,
        job_config=bigquery.QueryJobConfig(
            dry_run=True,
            use_query_cache=False,
            use_legacy_sql=False,
            maximum_bytes_billed=settings.EXPLORE_BIGQUERY_MAX_BYTES,
            query_parameters=params or [],
        ),
        location=location,
        retry=None,
        job_retry=None,
        timeout=reader.remaining(),
    )
    if check.error_result:
        raise ExploreError(403, ACCESS_DENIED)

    job = reader.client.get_job(
        handle["job_id"],
        project=reader.catalog,
        location=location,
        retry=None,
        timeout=reader.remaining(),
    )
    if not isinstance(job, bigquery.QueryJob) or job.query != sql:
        raise ExploreError(409, _EXPIRED)
    result = job.result(
        start_index=start,
        page_size=size,
        max_results=size,
        retry=None,
        job_retry=None,
        timeout=reader.remaining(),
    )
    if not check.schema or _shape(check.schema) != _shape(result.schema):
        raise ExploreError(409, _EXPIRED)
    return result


def _window(reader, result, start, size):
    reader.remaining()
    total = result.total_rows
    count = min(size, max(0, total - start)) if total is not None else 0
    rows = []
    if count:
        # BigQuery may split a page by bytes. The SDK requests page_size
        # again at each page token, even if fewer rows remain in our window.
        for batch in result.pages:
            reader.remaining()
            rows.extend(tuple(row.values()) for row in islice(batch, count - len(rows)))
            if len(rows) == count:
                break
            reader.remaining()
    reader.remaining()
    return (
        Result(reader._columns(result.schema), rows),
        total,
        {"job_id": result.job_id, "location": result.location},
    )


def page(
    reader: BigQueryReader, sql: str, params, size: int, offset: int, handle=None, backwards=False
) -> tuple[Result, int, dict]:
    """Read at offset, or immediately before it, in the original result order.

    SQL already includes any user-specified order, LIMIT and OFFSET. The grid
    window applies only to the stored result, never to the submitted SQL.
    """
    if size <= 0 or offset < 0:
        raise ExploreError(400, "Invalid page size or offset.")
    start = max(0, offset - size) if backwards else offset
    count = offset - start if backwards else size
    batch_size = max(1, count)
    try:
        if handle is None:
            request = reader._query_result(sql, params, page_size=batch_size, start_index=start)
            with request as (_, result):
                raw, total, token = _window(reader, result, start, count)
        else:
            result = _resume(reader, sql, params, handle, start, batch_size)
            raw, total, token = _window(reader, result, start, count)
    except (TimeoutError, Timeout, google_errors.DeadlineExceeded) as exc:
        raise ExploreError(408, QUERY_TIMEOUT) from exc
    except google_errors.Forbidden as exc:
        raise ExploreError(403, ACCESS_DENIED) from exc
    except (google_errors.BadRequest, google_errors.NotFound) as exc:
        if handle is None:
            raise ExploreError(403, ACCESS_DENIED) from exc
        raise ExploreError(409, _EXPIRED) from exc

    # Never advance a signed offset past a missing or expired result page.
    if total is None or len(raw.rows) != min(count, max(0, total - start)):
        raise ExploreError(409, _EXPIRED)
    return raw, total, token
