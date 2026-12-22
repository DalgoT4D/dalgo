"""Exercise the same ordered preview statements against a real PostgreSQL test database."""

from unittest.mock import patch


from django.db import connection
import pytest
from ninja.errors import HttpError

from ddpui.api import warehouse_api
from ddpui.core.explore.readers import Column, PostgresReader
from ddpui.models.org import OrgWarehouse
from ddpui.models.role_based_access import Role, RoleSlug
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


@pytest.fixture
def enabled(orguser):
    warehouse = OrgWarehouse.objects.create(org=orguser.org, name="test", wtype="postgres")
    with patch("ddpui.core.explore.access.get_reader", return_value=TestReader()) as factory:
        yield warehouse, factory


def active_request(membership):
    request = mock_request(membership)
    request.headers = {"x-dalgo-org": membership.org.slug}
    return request


@pytest.mark.parametrize("role", [RoleSlug.ADMIN, RoleSlug.ANALYST, RoleSlug.SUPER_ADMIN])
def test_authorized_roles_use_org_reader(enabled, orguser, role):
    warehouse, factory = enabled
    orguser.new_role = Role.objects.get(slug=role)
    request = active_request(orguser)
    assert warehouse_api.get_schema(request) == ["pg_temp"]
    factory.assert_called_with(warehouse)


def test_shared_warehouse_endpoint_keeps_legacy_headerless_contract(enabled, orguser):
    request = mock_request(orguser)
    with patch("ddpui.core.explore.access.get_reader") as open_connection, patch(
        "ddpui.api.warehouse_api.get_warehouse_data", return_value=["public"]
    ):
        assert warehouse_api.get_schema(request) == ["public"]
        open_connection.assert_not_called()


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
