"""Exercise the real BigQuery client with an in-memory HTTP transport."""

import json
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from google.api_core import exceptions as google_errors
from google.auth.credentials import AnonymousCredentials
from google.cloud import bigquery

from ddpui.core.explore import service
from ddpui.core.explore.bigquery_pages import page
from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.readers import BigQueryReader, Column
from ddpui.schemas.warehouse_api_schemas import ExplorePreviewRequest

_SQL = "SELECT n FROM `local-test.demo.events` WHERE n >= @floor"
_PARAMS = [bigquery.ScalarQueryParameter("floor", "INT64", 0)]
_SCHEMA = {"fields": [{"name": "n", "type": "INTEGER"}]}
_DATASET = {"projectId": "local-test", "datasetId": "demo"}
_TABLE = {"tableReference": {**_DATASET, "tableId": "events"}}


class JobAPI:
    """Only generate the rows requested by the SDK, with small byte-limited batches."""

    total = 2_000_003
    fail = None
    short_read = False
    current_schema = _SCHEMA
    result_schema = _SCHEMA

    def __init__(self):
        self.jobs = []
        self.checks = []
        self.reads = []
        self.permissions = 0

    def __call__(self, retry, *, method, path, data=None, query_params=None, **kwargs):
        assert retry is None
        assert path.startswith("/projects/local-test/")
        if path.endswith("/datasets"):
            return {"datasets": [{"datasetReference": _DATASET}]}
        if path.endswith("/demo/tables"):
            return {"tables": [_TABLE]}
        if path.endswith("/demo/tables/events:testIamPermissions"):
            self.permissions += 1
            return {"permissions": [] if self.fail == "grant" else ["bigquery.tables.getData"]}
        if path.endswith("/demo/tables/events"):
            return {**_TABLE, "schema": self.current_schema}
        if method == "POST":
            assert path.endswith("/jobs")
            job = {
                **data,
                "jobReference": {**data["jobReference"], "location": "US"},
                "status": {"state": "DONE"},
            }
            if data["configuration"].get("dryRun"):
                self.checks.append(job)
                if self.fail == "permission":
                    raise google_errors.Forbidden("sensitive column name")
                job["statistics"] = {"query": {"schema": self.current_schema}}
            else:
                self.jobs.append(job)
            return job

        assert method == "GET"
        assert query_params["location"] == "US"
        job = next(item for item in self.jobs if path.endswith("/" + item["jobReference"]["jobId"]))
        if "/jobs/" in path:
            if self.fail == "job":
                raise google_errors.NotFound("sensitive job details")
            return job

        assert "/queries/" in path
        result = {"jobComplete": True, "schema": self.result_schema, "totalRows": str(self.total)}
        if query_params["maxResults"] == 0:
            return result
        self.reads.append(query_params)
        if self.fail == "result":
            raise google_errors.NotFound("sensitive result details")
        if self.fail == "timeout":
            raise google_errors.DeadlineExceeded("sensitive job details")
        assert ("startIndex" in query_params) != ("pageToken" in query_params)
        start = int(query_params.get("pageToken", query_params.get("startIndex")))
        stop = min(self.total, start + min(3, query_params["maxResults"]))
        result["rows"] = [{"f": [{"v": str(n)}]} for n in range(start, stop)]
        if stop < self.total and not self.short_read:
            result["pageToken"] = str(stop)
        return result


@pytest.fixture
def bq(settings, monkeypatch):
    settings.EXPLORE_TIMEOUT_SECONDS = 10
    settings.EXPLORE_BIGQUERY_MAX_BYTES = 250000
    client = bigquery.Client(project="local-test", credentials=AnonymousCredentials())
    api = JobAPI()
    monkeypatch.setattr(client, "_call_api", api)
    with patch.object(bigquery.Client, "from_service_account_info", return_value=client):
        reader = BigQueryReader({"project_id": "local-test"}, None)
    return reader, api


def test_no_key_jump_previous_and_next_share_one_result(bq, settings):
    reader, api = bq
    first, total, handle = page(reader, _SQL, _PARAMS, 5, 0)
    assert first.columns == [Column("n", "INTEGER")]
    assert first.rows == [(0,), (1,), (2,), (3,), (4,)]
    assert total == 2_000_003
    assert json.loads(json.dumps(handle)) == {
        "job_id": api.jobs[0]["jobReference"]["jobId"],
        "location": "US",
    }

    for offset, backwards, start in [
        (1_500_000, False, 1_500_000),
        (1_500_000, True, 1_499_995),
        (1_500_005, False, 1_500_005),
    ]:
        raw, count, next_handle = page(reader, _SQL, _PARAMS, 5, offset, handle, backwards)
        assert raw.rows == [(n,) for n in range(start, start + 5)]
        assert (count, next_handle) == (total, handle)
        assert api.reads[-2]["startIndex"] == start
        assert api.reads[-1]["pageToken"] == str(start + 3)
    assert len(api.reads) == 8
    assert all(request["maxResults"] <= 5 for request in api.reads)
    assert len(api.jobs) == 1
    assert len(api.checks) == 3
    for job in api.jobs + api.checks:
        config = job["configuration"]["query"]
        assert config["query"] == _SQL
        assert config["queryParameters"] == [_PARAMS[0].to_api_repr()]
        assert int(config["maximumBytesBilled"]) == settings.EXPLORE_BIGQUERY_MAX_BYTES
        assert config["useLegacySql"] is False
    assert all(check["configuration"]["query"]["useQueryCache"] is False for check in api.checks)
    assert 0 < int(api.jobs[0]["configuration"]["jobTimeoutMs"]) <= 10000


@pytest.mark.parametrize(
    "total,offset,backwards,values",
    [
        (0, 0, False, []),
        (11, 10, False, [10]),
        (11, 11, False, []),
        (11, 8, True, [3, 4, 5, 6, 7]),
        (11, 2, True, [0, 1]),
        (11, 0, True, []),
    ],
)
def test_query_window_preserves_user_order_and_limit(bq, total, offset, backwards, values):
    reader, api = bq
    api.total = total
    sql = "SELECT n FROM `local-test.demo.events` ORDER BY n DESC LIMIT 11 OFFSET 100"
    raw, count, _ = page(reader, sql, None, 5, offset, backwards=backwards)
    assert raw.columns == [Column("n", "INTEGER")]
    assert raw.rows == [(n,) for n in values]
    assert count == total
    assert api.jobs[0]["configuration"]["query"]["query"] == sql
    if not values:
        assert not api.reads


@pytest.mark.parametrize(
    "failure,status", [("job", 409), ("result", 409), ("permission", 403), ("timeout", 408)]
)
def test_failed_resume_never_reruns_or_exposes_job_details(bq, failure, status):
    reader, api = bq
    _, _, handle = page(reader, _SQL, _PARAMS, 5, 0)
    api.fail = failure
    with pytest.raises(ExploreError) as exc:
        page(reader, _SQL, _PARAMS, 5, 5, handle)
    assert exc.value.status == status
    assert "sensitive" not in str(exc.value)
    assert len(api.jobs) == 1
    if status == 409:
        assert "Refresh the table or run the query again" in str(exc.value)
    if failure == "permission":
        assert len(api.reads) == 2


def test_changed_schema_or_incomplete_page_cannot_skip_rows(bq):
    reader, api = bq
    _, _, handle = page(reader, _SQL, _PARAMS, 5, 0)
    api.current_schema = {"fields": [{"name": "changed", "type": "STRING"}]}
    with pytest.raises(ExploreError, match="expired"):
        page(reader, _SQL, _PARAMS, 5, 5, handle)
    assert len(api.reads) == 2
    api.current_schema = _SCHEMA
    api.short_read = True
    with pytest.raises(ExploreError, match="expired"):
        page(reader, _SQL, _PARAMS, 5, 5, handle)
    assert len(api.jobs) == 1


def test_nested_result_schema_must_still_match_live_source(bq):
    reader, api = bq
    api.total = 0
    api.result_schema = {"fields": [{"name": "n", "type": "RECORD", **_SCHEMA}]}
    _, _, handle = page(reader, _SQL, _PARAMS, 5, 0)
    record = {"name": "n", "type": "RECORD", "fields": [{"name": "new", "type": "INTEGER"}]}
    api.current_schema = {"fields": [record]}
    with pytest.raises(ExploreError, match="expired"):
        page(reader, _SQL, _PARAMS, 5, 0, handle)
    assert not api.reads and len(api.jobs) == 1


def test_resume_requires_valid_handle_and_active_budget(bq, settings):
    reader, api = bq
    _, _, handle = page(reader, _SQL, _PARAMS, 5, 0)
    with pytest.raises(ExploreError, match="expired"):
        page(reader, _SQL, _PARAMS, 5, 5, {"job_id": "other-job"})
    settings.EXPLORE_BIGQUERY_MAX_BYTES = 0
    with pytest.raises(ExploreError, match="budget"):
        page(reader, _SQL, _PARAMS, 5, 5, handle)
    assert not api.checks
    assert len(api.jobs) == 1


@pytest.fixture
def scope(settings):
    settings.EXPLORE_PREVIEW_BATCH_SIZE = 5
    settings.EXPLORE_SQL_MAX_ROWS = 5
    member = SimpleNamespace(id=2, pk=2, user_id=1, org_id=3)
    warehouse = SimpleNamespace(
        pk=4, org_id=3, updated_at=datetime(2026, 1, 1, tzinfo=timezone.utc)
    )
    return member, warehouse


def test_preview_service_signed_navigation_reuses_unordered_job(bq, scope):
    reader, api = bq
    member, warehouse = scope

    def preview(**window):
        request = ExplorePreviewRequest(
            schema="demo",
            table="events",
            filters=[{"column": "n", "operator": "gte", "value": "0"}],
            **window,
        )
        return service.preview(reader, member, warehouse.pk, request)

    first = preview()
    assert first.total_rows == api.total and first.offset == 0
    assert first.next_cursor and first.page_token and first.previous_cursor is None
    second = preview(cursor=first.next_cursor)
    assert second.offset == 5 and second.rows == [[i] for i in range(5, 10)]
    assert preview(cursor=second.previous_cursor).rows == first.rows
    last = preview(offset=2_000_000, page_token=first.page_token)
    assert last.total_rows == api.total and last.offset == 2_000_000
    assert last.rows == [[2_000_000], [2_000_001], [2_000_002]]
    assert last.next_cursor is None and last.previous_cursor
    assert len(api.jobs) == 1 and len(api.checks) == 3
    assert api.permissions == 4
    query = api.jobs[0]["configuration"]["query"]
    assert "WHERE" in query["query"] and query["queryParameters"]
    for clause in ("ORDER BY", "LIMIT", "OFFSET", "TO_JSON_STRING"):
        assert clause not in query["query"]


def test_sql_service_preserves_user_window_across_signed_pages(bq, scope):
    reader, api = bq
    member, warehouse = scope
    api.total = 11
    sql = "SELECT n FROM `local-test.demo.events` ORDER BY n LIMIT 11 OFFSET 100"

    first = service.query(reader, member, warehouse, sql)
    assert first.total_rows == api.total and first.offset == 0
    assert first.next_cursor and first.previous_cursor is None
    second = service.query(reader, member, warehouse, sql, cursor=first.next_cursor)
    assert second.rows == [[i] for i in range(5, 10)]
    last = service.query(reader, member, warehouse, sql, cursor=second.next_cursor)
    assert last.rows == [[10]] and last.next_cursor is None
    assert first.export_token and second.export_token and last.export_token
    previous = service.query(reader, member, warehouse, sql, cursor=last.previous_cursor)
    assert previous.rows == second.rows and previous.offset == 5
    jump = service.query(reader, member, warehouse, sql, offset=8, page_token=first.page_token)
    assert jump.rows == [[8], [9], [10]] and jump.previous_cursor
    assert len(api.jobs) == 1 and len(api.checks) == 4
    assert api.permissions == 5
    assert "LIMIT 11 OFFSET 100" in api.jobs[0]["configuration"]["query"]["query"]


@pytest.mark.parametrize("change", ["member", "warehouse", "query", "grant"])
def test_service_tokens_require_original_scope_and_live_permission(bq, scope, change):
    reader, api = bq
    member, warehouse = scope
    sql = "SELECT n FROM demo.events"
    request = {"schema": "demo", "table": "events"}
    table = service.preview(reader, member, warehouse.pk, ExplorePreviewRequest(**request))
    query = service.query(reader, member, warehouse, sql)
    if change == "member":
        member.user_id += 1
    elif change == "warehouse":
        warehouse.pk += 1
    elif change == "query":
        sql += " ORDER BY n"
        request["sorts"] = [{"column": "n", "direction": "asc"}]
    else:
        api.fail = "grant"
    expected = 403 if change == "grant" else 409
    for window in [{"cursor": table.next_cursor}, {"offset": 100, "page_token": table.page_token}]:
        with pytest.raises(ExploreError) as exc:
            service.preview(
                reader, member, warehouse.pk, ExplorePreviewRequest(**request, **window)
            )
        assert exc.value.status == expected
    with pytest.raises(ExploreError) as exc:
        service.query(reader, member, warehouse, sql, cursor=query.next_cursor)
    assert exc.value.status == expected
    assert not api.checks and len(api.jobs) == 2


def test_signed_cursor_cannot_extend_job_lifetime(bq, scope):
    reader, api = bq
    member, warehouse = scope
    sql = "SELECT n FROM demo.events"
    with patch("ddpui.core.explore.paging.time") as clock:
        clock.time.return_value = 1000
        first = service.query(reader, member, warehouse, sql)
        clock.time.return_value += 800
        second = service.query(reader, member, warehouse, sql, cursor=first.next_cursor)
        clock.time.return_value += 101
        with pytest.raises(ExploreError, match="expired") as exc:
            service.query(reader, member, warehouse, sql, cursor=second.next_cursor)
    assert exc.value.status == 409
    assert len(api.jobs) == 1 and len(api.checks) == 1
