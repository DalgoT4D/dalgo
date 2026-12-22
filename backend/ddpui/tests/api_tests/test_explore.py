"""Exercise the same ordered preview statements against a real PostgreSQL test database."""

import csv
from contextlib import nullcontext
from copy import copy
from io import StringIO
from tempfile import TemporaryFile
from unittest.mock import patch
from uuid import uuid4

from psycopg import sql as pg_sql
from asgiref.sync import async_to_sync
from django.db import connection
from django.test import AsyncRequestFactory
from pydantic import ValidationError

import pytest
from ninja.errors import HttpError
from ninja.testing import TestClient as NinjaClient

from ddpui.api import warehouse_api, task_api
from ddpui.core.datainsights.progress import InsightsProgress, INSIGHTS_TTL
from ddpui.core.explore.access import issue_insights_id
from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.readers import Column, PostgresReader, Result
from ddpui.core.explore.service import _export_signer, preview
from ddpui.models.org import OrgWarehouse
from ddpui.models.role_based_access import Role, RoleSlug
from ddpui.schemas.warehouse_api_schemas import (
    ExplorePreviewRequest,
    ExploreQueryDownloadRequest,
    ExploreQueryRequest,
)
from ddpui.tests.api_tests.test_user_org_api import (
    authuser,
    mock_request,
    nonadminorguser,
    org_without_workspace,
    orguser,
    seed_db,
)

pytestmark = [pytest.mark.django_db, pytest.mark.usefixtures("seed_db")]


@pytest.mark.parametrize(
    "role,can_run_sql,can_manage_row_access",
    [
        (RoleSlug.SUPER_ADMIN, True, True),
        (RoleSlug.ADMIN, True, True),
        (RoleSlug.ANALYST, True, False),
        (RoleSlug.MEMBER, False, False),
    ],
)
def test_explore_and_row_access_grants_are_independent(
    orguser, role, can_run_sql, can_manage_row_access
):
    orguser.new_role = Role.objects.get(slug=role)
    permissions = mock_request(orguser).permissions
    assert ("can_execute_explore_sql" in permissions) is can_run_sql
    assert ("can_manage_row_access" in permissions) is can_manage_row_access


@pytest.mark.parametrize("stale_permissions,expected_status", [(False, 404), (True, 403)])
@pytest.mark.parametrize(
    "view,args",
    [
        (warehouse_api.get_explore_structure, ("public", "orders")),
        (warehouse_api.post_explore_preview, (None,)),
        (warehouse_api.post_explore_query, (None,)),
        (warehouse_api.post_explore_query_download, (None,)),
        (warehouse_api.get_schema, ()),
        (warehouse_api.get_table, ("public",)),
        (warehouse_api.get_table_columns, ("public", "orders")),
        (warehouse_api.get_table_data, ("public", "orders")),
        (warehouse_api.get_table_count, ("public", "orders")),
        (warehouse_api.get_column_values, ("public", "orders", "status")),
        (warehouse_api.get_warehouse_table_columns_spec, ("public", "orders")),
        (warehouse_api.get_warehouse_schemas_and_tables, ()),
        (warehouse_api.get_download_warehouse_data, ("public", "orders")),
        (warehouse_api.post_data_insights, (None,)),
    ],
)
def test_member_cannot_read_warehouse(
    nonadminorguser, view, args, stale_permissions, expected_status
):
    request = active_request(nonadminorguser)
    assert "can_view_warehouse_data" not in request.permissions
    assert "can_execute_explore_sql" not in request.permissions
    if stale_permissions:
        # An older permission cache can still include the former Member grant.
        request.permissions.append("can_view_warehouse_data")
    with patch("ddpui.core.explore.access.get_reader") as open_connection:
        with pytest.raises(HttpError) as exc:
            view(request, *args)
        assert exc.value.status_code == expected_status
        open_connection.assert_not_called()


class TestReader:
    dialect = "postgres"
    catalog = "local"

    @staticmethod
    def qualified_name(schema, table):
        return f'"{schema}"."{table}"'

    @staticmethod
    def tables():
        return {("pg_temp", "explore_fixture")}

    @staticmethod
    def columns(schema, table):
        assert (schema, table) == ("pg_temp", "explore_fixture")
        return [
            Column("id", "integer", True),
            Column("category", "integer"),
            Column("label", "text"),
        ]

    @staticmethod
    def execute(sql, params=None):
        with connection.cursor() as cursor:
            cursor.execute(sql, params)
            return Result(
                [Column(col.name, "text") for col in cursor.description], cursor.fetchall()
            )

    @staticmethod
    def read_window(sql, params, skip, take):
        with connection.cursor() as cursor:
            cursor.execute(sql, params)
            return Result(
                [Column(col.name, "text") for col in cursor.description],
                cursor.fetchmany(skip + take)[skip:],
            )

    @staticmethod
    def export_rows(sql):
        with connection.cursor() as cursor:
            cursor.execute(sql)
            yield tuple(col.name for col in cursor.description)
            yield from cursor


@pytest.fixture
def enabled(orguser):
    warehouse = OrgWarehouse.objects.create(org=orguser.org, name="test", wtype="postgres")
    with connection.cursor() as cursor:
        cursor.execute(
            """CREATE TEMP TABLE explore_fixture ON COMMIT DROP AS
            SELECT id, id % 3 AS category, 'Visit ' || id AS label
            FROM generate_series(1, 750) t(id)"""
        )
    with patch("ddpui.core.explore.access.get_reader", return_value=TestReader()) as factory:
        yield warehouse, factory


def active_request(membership):
    request = mock_request(membership)
    request.headers = {"x-dalgo-org": membership.org.slug}
    return request


def fetch(request, **params):
    payload = ExplorePreviewRequest(schema="pg_temp", table="explore_fixture", **params)
    return warehouse_api.post_explore_preview(request, payload)["data"]


def run_sql(request, sql):
    return warehouse_api.post_explore_query(request, ExploreQueryRequest(sql=sql))["data"]


@pytest.mark.parametrize("operator", ["eq", "contains"])
def test_filter_values_round_trip_as_data(enabled, orguser, operator):
    # Isolated temporary relation in the Django test database.
    label = "O’Brien / O'Connor • 50%_Q4; Pune"
    with connection.cursor() as cursor:
        cursor.execute("UPDATE pg_temp.explore_fixture SET label = %s WHERE id = 617", [label])
    request = active_request(orguser)
    matches = fetch(
        request,
        filters=[{"column": "label", "operator": operator, "value": label}],
        sorts=[{"column": "label", "direction": "asc"}, {"column": "id", "direction": "desc"}],
    )
    assert matches["rows"] == [[617, 2, label]]
    assert matches["next_cursor"] is None
    assert run_sql(request, "SELECT count(*) FROM pg_temp.explore_fixture")["rows"] == [[750]]


@pytest.mark.parametrize("value", ["O'Brien; SELECT 1 --", "x' OR 'x'='x", 'x"; SELECT 1 --'])
@pytest.mark.parametrize("operator", ["eq", "contains"])
def test_preview_http_treats_sql_like_filter_values_as_data(enabled, orguser, value, operator):
    """An injected-looking value matches only its row in real PostgreSQL."""
    with connection.cursor() as cursor:
        cursor.execute("UPDATE pg_temp.explore_fixture SET label = %s WHERE id = 617", [value])
        cursor.execute("SELECT id, category, label FROM pg_temp.explore_fixture ORDER BY id")
        before = cursor.fetchall()
    client = NinjaClient(warehouse_api.warehouse_router)
    response = client.post(
        "/explore/preview",
        json={
            "schema": "pg_temp",
            "table": "explore_fixture",
            "filters": [{"column": "label", "operator": operator, "value": value}],
        },
        orguser=orguser,
        permissions=["can_view_warehouse_data"],
        headers={"x-dalgo-org": orguser.org.slug},
    )
    assert response.status_code == 200
    assert response.json()["data"]["rows"] == [[617, 2, value]]
    with connection.cursor() as cursor:
        cursor.execute("SELECT id, category, label FROM pg_temp.explore_fixture ORDER BY id")
        assert cursor.fetchall() == before


@pytest.mark.parametrize("field", ['label"; SELECT 1 --', "label` SELECT 1 --"])
@pytest.mark.parametrize("location", ["filter", "sort"])
def test_preview_http_rejects_unlisted_column_names(enabled, orguser, field, location):
    """A request cannot turn its column or sort name into SQL syntax."""
    _, factory = enabled
    payload = {"schema": "pg_temp", "table": "explore_fixture"}
    if location == "filter":
        payload["filters"] = [{"column": field, "operator": "eq", "value": "Visit 1"}]
    else:
        payload["sorts"] = [{"column": field, "direction": "asc"}]
    reader = factory.return_value
    client = NinjaClient(warehouse_api.warehouse_router)
    with patch.object(reader, "execute", wraps=reader.execute) as execute:
        response = client.post(
            "/explore/preview",
            json=payload,
            orguser=orguser,
            permissions=["can_view_warehouse_data"],
            headers={"x-dalgo-org": orguser.org.slug},
        )
    assert response.status_code == 400
    execute.assert_not_called()


def test_preview_http_quotes_a_real_column_with_sql_punctuation(enabled, orguser):
    """An allowed PostgreSQL identifier stays one identifier when compiled."""
    unusual = 'note"; SELECT 1 --'
    with connection.cursor() as cursor:
        cursor.execute(
            pg_sql.SQL("ALTER TABLE pg_temp.explore_fixture ADD COLUMN {} text").format(
                pg_sql.Identifier(unusual)
            )
        )
        cursor.execute(
            pg_sql.SQL("UPDATE pg_temp.explore_fixture SET {} = %s WHERE id = 617").format(
                pg_sql.Identifier(unusual)
            ),
            ["present"],
        )
    _, factory = enabled
    reader = factory.return_value
    columns = [*reader.columns("pg_temp", "explore_fixture"), Column(unusual, "text")]
    client = NinjaClient(warehouse_api.warehouse_router)
    with patch.object(reader, "columns", return_value=columns):
        response = client.post(
            "/explore/preview",
            json={
                "schema": "pg_temp",
                "table": "explore_fixture",
                "filters": [{"column": unusual, "operator": "eq", "value": "present"}],
                "sorts": [{"column": unusual, "direction": "asc"}],
            },
            orguser=orguser,
            permissions=["can_view_warehouse_data"],
            headers={"x-dalgo-org": orguser.org.slug},
        )
    assert response.status_code == 200
    assert response.json()["data"]["rows"] == [[617, 2, "Visit 617", "present"]]


def test_preview_http_quotes_a_real_table_with_sql_punctuation(enabled, orguser):
    """A permitted name with SQL punctuation stays one PostgreSQL table."""
    table = f'explore_{uuid4().hex[:8]}"; SELECT 1 --'
    source = pg_sql.SQL("pg_temp.{}").format(pg_sql.Identifier(table))
    with connection.cursor() as cursor:
        cursor.execute(
            pg_sql.SQL(
                "CREATE TEMP TABLE {} (id integer PRIMARY KEY, label text) " "ON COMMIT DROP"
            ).format(pg_sql.Identifier(table))
        )
        cursor.execute(pg_sql.SQL("INSERT INTO {} VALUES (%s, %s)").format(source), [1, "safe"])
    _, factory = enabled
    reader = factory.return_value
    client = NinjaClient(warehouse_api.warehouse_router)
    with patch.object(
        reader, "columns", return_value=[Column("id", "integer", True), Column("label", "text")]
    ):
        response = client.post(
            "/explore/preview",
            json={
                "schema": "pg_temp",
                "table": table,
                "filters": [{"column": "label", "operator": "eq", "value": "safe"}],
            },
            orguser=orguser,
            permissions=["can_view_warehouse_data"],
            headers={"x-dalgo-org": orguser.org.slug},
        )
    assert response.status_code == 200
    assert response.json()["data"]["rows"] == [[1, "safe"]]


def test_contains_treats_percent_and_underscore_as_literal_text(enabled, orguser):
    """Filter behavior: these LIKE wildcard characters are ordinary text here."""
    with connection.cursor() as cursor:
        cursor.execute("UPDATE pg_temp.explore_fixture SET label = %s WHERE id = 617", ["50%_Q4"])
    result = fetch(
        active_request(orguser),
        filters=[{"column": "label", "operator": "contains", "value": "%_"}],
    )
    assert result["rows"] == [[617, 2, "50%_Q4"]]


def test_discovery_and_cursor_follow_reader_changes(enabled, orguser):
    _, factory = enabled
    request = active_request(orguser)
    reader = factory.return_value
    reader.config_version = "first-reader"
    initial = warehouse_api.get_warehouse_schemas_and_tables(request)
    assert initial == warehouse_api.get_warehouse_schemas_and_tables(request)
    assert reader.config_version not in str(initial)
    original_cursor = fetch(request)["next_cursor"]
    reader.config_version = "replacement-reader"
    new = warehouse_api.get_warehouse_schemas_and_tables(request)
    assert new[0]["warehouse_scope"] != initial[0]["warehouse_scope"]
    with pytest.raises(HttpError) as exc:
        fetch(request, cursor=original_cursor)
    assert exc.value.status_code == 409


@pytest.mark.parametrize("field", ["filters", "sorts"])
def test_unavailable_columns_never_execute_a_preview(enabled, orguser, field):
    _, factory = enabled
    rule = {"operator": "eq", "value": "West"} if field == "filters" else {"direction": "asc"}
    with patch.object(factory.return_value, "execute") as execute:
        with pytest.raises(HttpError) as exc:
            fetch(active_request(orguser), **{field: [{"column": "removed_field", **rule}]})
    assert exc.value.status_code == 400
    execute.assert_not_called()


def download(request, sql, token):
    payload = ExploreQueryDownloadRequest(sql=sql, export_token=token)
    return warehouse_api.post_explore_query_download(request, payload)


def close_download(response):
    # Direct view tests still need their open fixture transaction after the
    # download finishes. Django's test client suppresses this same signal.
    with patch("django.http.response.signals.request_finished.send"):
        response.close()


@pytest.mark.parametrize("role", [RoleSlug.ADMIN, RoleSlug.ANALYST, RoleSlug.SUPER_ADMIN])
def test_authorized_roles_use_org_reader(enabled, orguser, role):
    warehouse, factory = enabled
    orguser.new_role = Role.objects.get(slug=role)
    request = active_request(orguser)
    assert warehouse_api.get_schema(request) == ["pg_temp"]
    with patch.object(warehouse_api, "table_structure", return_value={"columns": []}) as read:
        assert warehouse_api.get_explore_structure(request, "public", "orders") == {"columns": []}
        read.assert_called_once_with(factory.return_value, "public", "orders")
    assert len(fetch(request)["rows"]) == 300
    assert run_sql(request, "SELECT count(*) FROM pg_temp.explore_fixture")["rows"] == [[750]]
    factory.assert_called_with(warehouse)


def test_sql_permission_is_separate_from_table_browsing(enabled, orguser, settings):
    settings.EXPLORE_SQL_MAX_ROWS = 5
    request = active_request(orguser)
    sql = "SELECT id FROM pg_temp.explore_fixture ORDER BY id"
    token = run_sql(request, sql)["export_token"]
    assert token

    request.permissions.remove("can_execute_explore_sql")
    assert len(fetch(request)["rows"]) == 300
    with patch("ddpui.core.explore.access.get_reader") as open_connection:
        for action in (
            lambda: run_sql(request, sql),
            lambda: download(request, sql, token),
        ):
            with pytest.raises(HttpError) as denied:
                action()
            assert denied.value.status_code in (403, 404)
        open_connection.assert_not_called()


def test_new_explore_endpoints_require_active_org_header(enabled, orguser):
    request = mock_request(orguser)
    with patch("ddpui.core.explore.access.get_reader") as open_connection:
        with pytest.raises(HttpError) as denied:
            fetch(request)
        assert denied.value.status_code == 403
        open_connection.assert_not_called()


def test_shared_warehouse_endpoint_keeps_legacy_headerless_contract(enabled, orguser):
    request = mock_request(orguser)
    with patch("ddpui.core.explore.access.get_reader") as open_connection, patch(
        "ddpui.api.warehouse_api.get_warehouse_data", return_value=["public"]
    ):
        assert warehouse_api.get_schema(request) == ["public"]
        open_connection.assert_not_called()


def test_structure_requires_warehouse(orguser):
    with pytest.raises(HttpError) as exc:
        warehouse_api.get_explore_structure(active_request(orguser), "public", "orders")
    assert exc.value.status_code == 404


def test_window_with_ties_and_sort_on_full_table(enabled, orguser):
    request = active_request(orguser)
    sort = {"column": "category", "direction": "desc"}
    first = fetch(request, sort=sort)
    second = fetch(request, sort=sort, cursor=first["next_cursor"])
    last = fetch(request, sort=sort, cursor=second["next_cursor"])
    assert [len(page["rows"]) for page in (first, second, last)] == [300, 300, 150]
    assert last["next_cursor"] is None
    rows = first["rows"] + second["rows"] + last["rows"]
    assert [row[0] for row in rows] == sorted(range(1, 751), key=lambda n: -(n % 3))
    assert fetch(request, sort={"column": "id", "direction": "desc"})["rows"][0][0] == 750


def test_bound_filters_before_paging_and_exact_multiple(enabled, orguser):
    request = active_request(orguser)
    filters = [{"column": "id", "operator": "gt", "value": "150"}]
    first = fetch(request, filters=filters)
    last = fetch(request, filters=filters, cursor=first["next_cursor"])
    assert len(first["rows"]) == len(last["rows"]) == 300
    assert first["rows"][0][0] == 151 and last["rows"][-1][0] == 750
    assert last["next_cursor"] is None
    exact = fetch(request, filters=[{"column": "label", "operator": "eq", "value": "Visit 744"}])
    assert exact["rows"] == [[744, 0, "Visit 744"]]
    literal = fetch(
        request, filters=[{"column": "label", "operator": "contains", "value": "%_' OR true"}]
    )
    assert literal["rows"] == [] and len(literal["columns"]) == 3


@pytest.mark.parametrize(
    "change", ["user", "membership", "org", "warehouse", "batch", "filter", "sort", "signature"]
)
def test_cursor_scope(enabled, orguser, settings, change):
    warehouse, _ = enabled
    request = active_request(orguser)
    params = {"cursor": fetch(request)["next_cursor"]}
    if change == "filter":
        params["filters"] = [{"column": "category", "operator": "eq", "value": "1"}]
    elif change == "sort":
        params["sort"] = {"column": "id", "direction": "desc"}
    elif change == "batch":
        settings.EXPLORE_PREVIEW_BATCH_SIZE = 100
    elif change == "signature":
        params["cursor"] += "x"
    else:
        payload = ExplorePreviewRequest(schema="pg_temp", table="explore_fixture", **params)
        other = copy(orguser)
        if change != "warehouse":
            attr = {"user": "user_id", "membership": "id", "org": "org_id"}[change]
            setattr(other, attr, getattr(other, attr) + 1)
        with pytest.raises(ExploreError) as exc:
            preview(TestReader(), other, warehouse.id + int(change == "warehouse"), payload)
        assert exc.value.status == 409
        return
    with pytest.raises(HttpError) as exc:
        fetch(request, **params)
    assert exc.value.status_code == 409


def test_sql_columns_caps_and_limits(enabled, orguser, settings):
    settings.EXPLORE_SQL_MAX_ROWS = 5
    request = active_request(orguser)
    base = "select id as x, category as x from pg_temp.explore_fixture"
    empty = run_sql(request, base + " where false")
    assert [col["name"] for col in empty["columns"]] == ["x", "x"]
    assert not empty["rows"] and not empty["truncated"]
    smaller = run_sql(request, base + " order by id limit 2")
    assert smaller["rows"] == [[1, 1], [2, 2]] and not smaller["truncated"]
    exact = run_sql(request, base + " limit 5")
    assert len(exact["rows"]) == 5 and not exact["truncated"]
    assert exact["export_token"] is None
    capped = run_sql(request, base + " limit 100")
    assert len(capped["rows"]) == 5 and capped["truncated"]
    assert capped["export_token"]


@pytest.mark.parametrize("limit,expected", [("", 1500), ("LIMIT 1125 OFFSET 5", 1125)])
def test_sql_download_preserves_order_limit_and_duplicate_headers(
    enabled, orguser, settings, limit, expected
):
    settings.EXPLORE_SQL_MAX_ROWS = 1000
    client = NinjaClient(warehouse_api.warehouse_router)
    auth = {
        "orguser": orguser,
        "permissions": ["can_view_warehouse_data", "can_execute_explore_sql"],
        "headers": {"x-dalgo-org": orguser.org.slug},
    }
    sql = f"""SELECT a.id AS x, b.id AS x FROM pg_temp.explore_fixture a
        CROSS JOIN pg_temp.explore_fixture b WHERE b.id <= 2
        ORDER BY a.id DESC, b.id {limit}"""
    result = client.post("/explore/query", json={"sql": sql}, **auth).json()["data"]
    assert len(result["rows"]) == 1000 and result["truncated"]
    response = client.post(
        "/explore/query/download", json={"sql": sql, "export_token": result["export_token"]}, **auth
    )
    assert response.status_code == 200
    binary = response.file_to_stream
    try:
        assert response["Content-Type"] == "text/csv; charset=utf-8"
        assert response["Content-Disposition"] == 'attachment; filename="query-results.csv"'
        assert "no-store" in response["Cache-Control"]
        content = response.content
        assert len(content) == int(response["Content-Length"])
        header, *rows = csv.reader(StringIO(content.decode("utf-8")))
        assert header == ["x", "x"]
        pairs = [[str(a), str(b)] for a in range(750, 0, -1) for b in (1, 2)]
        start = 5 if limit else 0
        assert rows == pairs[start : start + expected]
    finally:
        close_download(response)
    assert binary.closed


def test_query_csv_unicode_quoting_and_positional_fields_over_asgi(enabled, orguser, settings):
    settings.EXPLORE_SQL_MAX_ROWS = 1
    request = AsyncRequestFactory().post("/", headers={"x-dalgo-org": orguser.org.slug})
    request.orguser = orguser
    request.permissions = ["can_view_warehouse_data", "can_execute_explore_sql"]
    sql = """SELECT 'झील, "line"
next' AS label, NULL AS empty, '  =1' AS "@title",
        -12345678901234567890.0001 AS n, true AS active
        FROM pg_temp.explore_fixture LIMIT 2"""
    result = run_sql(request, sql)
    response = download(request, sql, result["export_token"])

    async def read():
        return b"".join([chunk async for chunk in response])

    try:
        assert response.is_async
        content = async_to_sync(read)()
        assert content.endswith(b"\r\n")
        header, *rows = csv.reader(StringIO(content.decode("utf-8")))
        assert header == ["label", "empty", "'@title", "n", "active"]
        assert (
            rows == [['झील, "line"\nnext', "", "'  =1", "-12345678901234567890.0001", "true"]] * 2
        )
    finally:
        close_download(response)


@pytest.mark.parametrize(
    "change", ["sql", "user", "membership", "warehouse", "reader", "expired", "grant"]
)
def test_export_rechecks_receipt_and_table_grants(enabled, orguser, settings, change):
    settings.EXPLORE_SQL_MAX_ROWS = 1
    warehouse, factory = enabled
    request = active_request(orguser)
    sql = "SELECT id FROM pg_temp.explore_fixture"
    expired = patch("django.core.signing.TimestampSigner.timestamp", return_value="1")
    with expired if change == "expired" else nullcontext():
        token = run_sql(request, sql)["export_token"]
    if change == "sql":
        sql += " LIMIT 10"
    elif change in ("membership", "user"):
        request.orguser = copy(orguser)
        if change == "membership":
            request.orguser.pk += 1
        else:
            user = copy(orguser.user)
            user.pk += 1
            request.orguser.user = user
    elif change == "warehouse":
        warehouse.save()
    elif change == "reader":
        factory.return_value.config_version = "rotated"
    elif change == "grant":
        factory.return_value.tables = set
    with patch.object(TestReader, "export_rows") as export:
        with pytest.raises(HttpError) as exc:
            download(request, sql, token)
        assert exc.value.status_code == (403 if change == "grant" else 409)
        export.assert_not_called()


def test_export_late_timeout_closes_file_without_returning_partial_csv(enabled, orguser, settings):
    settings.EXPLORE_SQL_MAX_ROWS = 1
    request = active_request(orguser)
    sql = "SELECT id FROM pg_temp.explore_fixture"
    token = run_sql(request, sql)["export_token"]

    def interrupted(_sql):
        yield ("id",)
        yield (1,)
        raise ExploreError(408, "Query timed out.")

    output = TemporaryFile(mode="w+", encoding="utf-8", newline="")
    with patch.object(warehouse_api, "TemporaryFile", return_value=output), patch.object(
        TestReader, "export_rows", staticmethod(interrupted)
    ):
        with pytest.raises(HttpError) as exc:
            download(request, sql, token)
        assert exc.value.status_code == 408
    assert output.closed


def test_postgres_named_cursor_exports_one_read_only_snapshot():
    # A separate connection to pytest's own database exercises psycopg2's real
    # server cursor, including the empty first FETCH and more than two batches.
    db = connection.settings_dict
    reader = PostgresReader(
        dict(
            host=db["HOST"],
            port=db["PORT"],
            database=db["NAME"],
            username=db["USER"],
            password=db["PASSWORD"],
        )
    )
    try:
        assert list(reader.export_rows("SELECT 1 AS x WHERE false")) == [("x",)]
        rows = reader.export_rows(
            "SELECT i AS x, current_setting('transaction_read_only') AS x FROM generate_series(1, 1500) AS t(i)"
        )
        assert next(rows) == ("x", "x")
        assert list(rows) == [(i, "on") for i in range(1, 1501)]
    finally:
        reader.engine.dispose()


@pytest.mark.django_db(transaction=True)
def test_existing_writer_cannot_change_rows_through_explore_sql_or_csv(orguser, settings):
    """Exercise the HTTP handlers against a disposable table and the test DB owner."""
    db = connection.settings_dict
    table = f"explore_security_{uuid4().hex}"
    source = f'"public"."{table}"'
    reader = PostgresReader(
        dict(
            host=db["HOST"],
            port=db["PORT"],
            database=db["NAME"],
            username=db["USER"],
            password=db["PASSWORD"],
        )
    )
    settings.EXPLORE_SQL_MAX_ROWS = 1
    labels = [
        "O'Brien; SELECT 1 --",
        "before writer check",
        "50%_Q4",
        'Title "quoted"',
        "line\nnext",
        "SELECT id FROM demo.records",
        "x' OR 'x'='x",
    ]
    try:
        with connection.cursor() as cursor:
            cursor.execute(f"CREATE TABLE {source} (id integer PRIMARY KEY, label text)")
            cursor.executemany(f"INSERT INTO {source} VALUES (%s, %s)", enumerate(labels, start=1))
            # The same login can write when used outside Explore.
            cursor.execute(f"UPDATE {source} SET label = %s WHERE id = 2", ["writer verified"])
        labels[1] = "writer verified"
        expected = list(enumerate(labels, start=1))
        warehouse = OrgWarehouse.objects.create(org=orguser.org, name="test", wtype="postgres")
        request = active_request(orguser)
        client = NinjaClient(warehouse_api.warehouse_router)
        auth = {
            "orguser": orguser,
            "permissions": ["can_view_warehouse_data", "can_execute_explore_sql"],
            "headers": {"x-dalgo-org": orguser.org.slug},
        }
        select_sql = f"SELECT id, label FROM public.{table} ORDER BY id"
        with patch("ddpui.core.explore.access.get_reader", return_value=reader):
            assert run_sql(request, select_sql)["rows"] == [[1, labels[0]]]
            token = run_sql(request, select_sql)["export_token"]
            assert token
            for row_id, label in expected:
                response = client.post(
                    "/explore/preview",
                    json={
                        "schema": "public",
                        "table": table,
                        "filters": [{"column": "label", "operator": "eq", "value": label}],
                    },
                    **auth,
                )
                assert response.status_code == 200
                filtered = response.json()["data"]
                assert filtered["rows"] == [[row_id, label]]
            for schema_name, table_name in (("other", table), ("public", "other")):
                response = client.post(
                    "/explore/preview",
                    json={"schema": schema_name, "table": table_name},
                    **auth,
                )
                assert response.status_code == 403
            response = client.post(
                "/explore/preview",
                json={
                    "schema": "public",
                    "table": table,
                    "filters": [{"column": "other", "operator": "eq", "value": labels[0]}],
                },
                **auth,
            )
            assert response.status_code == 400
            change_sql = f"UPDATE public.{table} SET label = 'changed' WHERE id = 1"
            with pytest.raises(HttpError) as denied:
                run_sql(request, change_sql)
            assert denied.value.status_code == 400
            with pytest.raises(HttpError) as denied:
                download(request, change_sql, token)
            assert denied.value.status_code == 409
            # A matching receipt produced inside the test harness must not
            # bypass the independent SQL validator on the CSV path.
            matching_token = _export_signer(reader, orguser, warehouse, change_sql).sign("csv")
            with pytest.raises(HttpError) as denied:
                download(request, change_sql, matching_token)
            assert denied.value.status_code == 400
            # The database transaction remains read-only even if a future
            # application validation mistake lets a write reach the reader.
            with pytest.raises(ExploreError) as blocked:
                reader.execute(change_sql)
            assert blocked.value.status == 503
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id, label FROM {source} ORDER BY id")
            assert cursor.fetchall() == expected
    finally:
        reader.engine.dispose()
        with connection.cursor() as cursor:
            cursor.execute(f"DROP TABLE IF EXISTS {source}")


@pytest.mark.parametrize(
    "sql,code,message",
    [
        ("DELETE FROM pg_temp.explore_fixture", 400, "read-only"),
        ("SELECT 1; SELECT 2", 400, "read-only"),
        ("SELECT * FROM", 400, "Invalid SQL"),
        ("SELECT * FROM other.pg_temp.explore_fixture", 403, "permitted"),
        ("SELECT * FROM pg_temp.private", 403, "permitted"),
    ],
)
def test_query_rejected(enabled, orguser, sql, code, message):
    with pytest.raises(HttpError, match=message) as exc:
        run_sql(active_request(orguser), sql)
    assert exc.value.status_code == code


@pytest.mark.parametrize(
    "sql,expected_status",
    [
        (
            "SELECT id FROM pg_temp.explore_fixture; DELETE FROM pg_temp.explore_fixture",
            400,
        ),
        (
            "SELECT/**/id FROM pg_temp.explore_fixture; DELETE/**/FROM pg_temp.explore_fixture",
            400,
        ),
        (
            "WITH changed AS (DELETE FROM pg_temp.explore_fixture RETURNING id) "
            "SELECT id FROM changed",
            400,
        ),
        ("SELECT id FROM pg_temp.explore_fixture FOR UPDATE", 400),
        ("SELECT pg_sleep(0.01) FROM pg_temp.explore_fixture LIMIT 1", 400),
        ("SELECT pg_catalog.pg_sleep(0.01) FROM pg_temp.explore_fixture LIMIT 1", 400),
        ("SELECT id INTO pg_temp.explore_copy FROM pg_temp.explore_fixture", 400),
        ("SELECT id FROM pg_temp.explore_private", 403),
        ('SELECT id FROM "pg_temp.explore_fixture"', 403),
        (
            "SELECT id FROM pg_temp.explore_fixture "
            "UNION ALL SELECT id FROM pg_temp.explore_private",
            403,
        ),
        (
            "SELECT id FROM pg_temp.explore_fixture WHERE EXISTS "
            "(SELECT 1 FROM pg_temp.explore_private)",
            403,
        ),
    ],
)
def test_editor_sql_guard_rejects_unsafe_sql_before_reader(enabled, orguser, sql, expected_status):
    """Query policy check, separate from SQL injection in generated previews."""
    _, factory = enabled
    with connection.cursor() as cursor:
        cursor.execute("CREATE TEMP TABLE explore_private ON COMMIT DROP AS SELECT 999 AS id")
    client = NinjaClient(warehouse_api.warehouse_router)
    auth = {
        "orguser": orguser,
        "permissions": ["can_view_warehouse_data", "can_execute_explore_sql"],
        "headers": {"x-dalgo-org": orguser.org.slug},
    }
    reader = factory.return_value
    with patch.object(reader, "execute", wraps=reader.execute) as execute:
        response = client.post("/explore/query", json={"sql": sql}, **auth)
    assert response.status_code == expected_status
    execute.assert_not_called()
    with connection.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM pg_temp.explore_fixture")
        assert cursor.fetchone() == (750,)
        cursor.execute("SELECT id FROM pg_temp.explore_private")
        assert cursor.fetchall() == [(999,)]


def test_query_requires_active_org(orguser):
    request = active_request(orguser)
    with pytest.raises(HttpError) as exc:
        run_sql(request, "SELECT 1")
    assert exc.value.status_code == 404
    for header in ("different-org", None):
        request.headers = {"x-dalgo-org": header}
        with pytest.raises(HttpError) as exc:
            fetch(request)
        assert exc.value.status_code == 403
    with pytest.raises(ValidationError):
        ExploreQueryRequest(sql="SELECT 1", org="different-org")


def test_warehouse_credentials_required(orguser):
    OrgWarehouse.objects.create(org=orguser.org, wtype="postgres")
    with patch("ddpui.core.explore.readers.retrieve_warehouse_credentials", return_value=None):
        with pytest.raises(HttpError, match="Warehouse connection is unavailable") as exc:
            fetch(active_request(orguser))
    assert exc.value.status_code == 503


def test_statistics_progress_expires_per_task():
    assert warehouse_api.poll_for_column_insights.ignore_result
    with patch("ddpui.core.datainsights.progress.RedisClient.get_instance") as client:
        redis = client.return_value
        pipe = redis.pipeline.return_value.__enter__.return_value
        first = InsightsProgress("first")
        second = InsightsProgress("second")
        for task in [first, second]:
            task.add({"status": "fetching"})
            pipe.rpush.assert_called_with(task.key, '{"status": "fetching"}')
            pipe.expire.assert_called_with(task.key, INSIGHTS_TTL)
        assert first.key != second.key
        assert pipe.execute.call_count == 2
        redis.lrange.return_value = [b'{"status":"fetching"}', b'{"status":"completed"}']
        assert first.fetch()[-1]["status"] == "completed"
        redis.lrange.assert_called_once_with(first.key, 0, -1)


def test_stats_task_scoped_to_active_membership(orguser, nonadminorguser):
    task = issue_insights_id(orguser)
    with patch(
        "ddpui.api.task_api.InsightsProgress.fetch", return_value=[{"status": "completed"}]
    ) as lookup:
        request = active_request(orguser)
        assert task_api.get_task(request, task, "data-insights")["progress"]
        for other in (nonadminorguser, copy(orguser)):
            if other == orguser:
                other.pk += 1
            request = active_request(other)
            request.permissions = ["can_view_task_progress"]
            with pytest.raises(HttpError) as exc:
                task_api.get_task(request, task, "data-insights")
            assert exc.value.status_code == 403
        lookup.assert_called_once()
