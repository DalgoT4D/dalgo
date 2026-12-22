"""One signed, bidirectional page contract for Explore tables and SQL."""

import hashlib
import json
import time
from dataclasses import dataclass

from django.core import signing

from ddpui.core.explore import bigquery_pages, keyset
from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.postgres_pages import heap_scan, scan_page
from ddpui.core.explore.preview import compile_preview
from ddpui.core.explore.readers import Result
from ddpui.schemas.warehouse_api_schemas import MAX_EXPLORE_CURSOR_LENGTH

_EXPIRED = "Results expired or changed. Refresh the table or run the query again."
_JOB_LIFETIME = 900


@dataclass
class Page:
    raw: Result
    offset: int
    page_size: int
    previous_cursor: str | None = None
    next_cursor: str | None = None
    page_token: str | None = None
    total_rows: int | None = None


def read_page(
    reader,
    membership,
    scope,
    size,
    cursor,
    *,
    payload=None,
    columns=None,
    sql=None,
    jump=None,
    token=None,
) -> Page:
    """Validate the entire request before using a seek boundary or job reference."""
    table = payload is not None
    if table:
        jump, token = payload.offset, payload.page_token
    identity = [
        membership.user_id,
        membership.id,
        membership.org_id,
        reader.dialect,
        reader.catalog,
        getattr(reader, "config_version", ""),
        "table" if table else "query",
        scope,
        size,
        columns,
    ]
    digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    salt = f"ddpui.explore.page.v2.{digest}"
    state = {}
    if cursor or token:
        try:
            state = signing.loads(cursor or token, salt=salt, max_age=3600)
            if (state["direction"] == "jump") != bool(token):
                raise signing.BadSignature
        except signing.BadSignature as exc:
            raise ExploreError(409, _EXPIRED) from exc

    backwards = state.get("direction") == "previous"
    offset = state.get("offset", 0) if jump is None else jump
    start = max(0, offset - size) if backwards else offset
    count = offset - start if backwards else size
    anchor = state.get("anchor")

    def sign(direction, position, value):
        data = {"direction": direction, "offset": position, "anchor": value}
        signed = signing.dumps(data, salt=salt)
        if len(signed) > MAX_EXPLORE_CURSOR_LENGTH:
            # A very wide text sort value must not make the next page unusable.
            # Preserve the absolute position and resume using ordered OFFSET.
            fallback = (
                {"edge": value["edge"]} if isinstance(value, dict) and "edge" in value else None
            )
            signed = signing.dumps({**data, "anchor": fallback}, salt=salt)
        return signed

    if table and reader.dialect == "postgres" and keyset.can_seek(payload, columns):
        reverse_seek = backwards and anchor is not None
        raw, more, first, last = keyset.seek_page(
            reader, payload, columns, count, start, anchor, backwards=reverse_seek
        )
        page = Page(raw, start, size)
        if start and (not reverse_seek or more):
            page.previous_cursor = sign("previous", start, first)
        if backwards or more:
            page.next_cursor = sign("next", start + len(raw.rows), last)
    else:
        params = None
        heap = heap_scan(payload, columns) if table and reader.dialect == "postgres" else None
        if table and heap is None:
            sql, params = compile_preview(payload, columns, reader.dialect, None, None, fast=True)

        if reader.dialect == "bigquery":
            # An absolute lifetime prevents continued paging from indefinitely
            # extending the life of an old BigQuery snapshot.
            now = int(time.time())
            created = anchor["created"] if anchor else now
            if now - created > _JOB_LIFETIME:
                raise ExploreError(409, _EXPIRED)
            raw, total, handle = bigquery_pages.page(
                reader, sql, params, size, offset, anchor and anchor["job"], backwards
            )
            handle = {"created": created, "job": handle}
            page = Page(raw, start, size, total_rows=total)
            page.page_token = sign("jump", 0, handle)
            if start:
                page.previous_cursor = sign("previous", start, handle)
            if start + len(raw.rows) < total:
                page.next_cursor = sign("next", start + len(raw.rows), handle)
        else:
            raw, previous, following = scan_page(
                reader, sql, params, count, start, anchor, backwards, heap=heap
            )
            page = Page(raw, start, size)
            if previous:
                page.previous_cursor = sign("previous", start, previous)
            if following:
                page.next_cursor = sign("next", start + len(raw.rows), following)

    if cursor and (not raw.rows or (backwards and len(raw.rows) != count)):
        raise ExploreError(409, _EXPIRED)
    if jump and not raw.rows:
        raise ExploreError(400, "That row is outside this result. Try a smaller row number.")
    return page
