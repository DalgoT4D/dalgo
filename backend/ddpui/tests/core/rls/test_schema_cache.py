"""Column lookup for row filtering, cached in Redis."""

from fnmatch import fnmatch
from unittest.mock import Mock, patch

import pytest
from sqlalchemy import column
from sqlalchemy.dialects import postgresql
from sqlalchemy.types import NullType

from ddpui.core.datainsights.query_builder import AggQueryBuilder
from ddpui.core.rls import row_filter, schema_cache
from ddpui.core.rls.row_scope import UNRESTRICTED, RowScope
from ddpui.core.webhooks import webhook_functions
from ddpui.ddpprefect import FLOW_RUN_COMPLETED_STATE_NAME, FLOW_RUN_FAILED_STATE_NAME

MEMBER_SCOPE = RowScope(
    org_id=1, unrestricted=False, scope_columns=("district",), rows=({"district": ["Pune"]},)
)


class FakeRedis:
    def __init__(self):
        self.store = {}
        self.expiry = {}

    def get(self, key):
        return self.store.get(key)

    def set(self, key, value, ex=None):
        self.store[key] = value
        self.expiry[key] = ex

    def scan_iter(self, match):
        return [key for key in list(self.store) if fnmatch(key, match)]

    def delete(self, *keys):
        for key in keys:
            self.store.pop(key, None)


def _client(columns):
    client = Mock()
    client.inspect_obj.get_columns.return_value = columns
    return client


@patch.object(schema_cache, "_warehouse_client")
def test_no_lookup_when_nothing_to_filter(warehouse_client):
    assert row_filter.condition_for(UNRESTRICTED, "prod", "silt_daily") is None
    assert row_filter.condition_for(MEMBER_SCOPE, "information_schema", "columns") is None
    # BigQuery's form, as built for dashboard filter column lookups
    assert (
        row_filter.condition_for(MEMBER_SCOPE, "region-us.prod.INFORMATION_SCHEMA", "COLUMNS")
        is None
    )
    warehouse_client.assert_not_called()


@patch.object(schema_cache, "_warehouse_client")
@patch.object(schema_cache.RedisClient, "get_instance")
def test_columns_read_once_then_cached(get_instance, warehouse_client):
    redis = FakeRedis()
    get_instance.return_value = redis
    warehouse_client.return_value = _client(
        [
            {"name": "district", "type": postgresql.VARCHAR()},
            {"name": "block_id", "type": postgresql.INTEGER()},
            {"name": "tags", "type": NullType()},
        ]
    )

    first = schema_cache.table_columns(1, "prod", "silt_daily")
    second = schema_cache.table_columns(1, "prod", "silt_daily")

    # a type SQLAlchemy can't read is kept as None instead of failing the table
    assert first == second == {"district": "str", "block_id": "int", "tags": None}
    assert warehouse_client.call_count == 1
    assert redis.expiry["rls_cols:1:prod.silt_daily"] == 600


@patch.object(schema_cache, "table_columns", return_value={"district": "str", "visits": "int"})
def test_query_builder_adds_the_row_filter(_table_columns):
    def sql(scope):
        builder = AggQueryBuilder().add_column(column("visits")).fetch_from("silt", "prod", scope)
        return str(
            builder.build().compile(
                dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
            )
        )

    assert sql(MEMBER_SCOPE) == ("SELECT visits \nFROM prod.silt \nWHERE district IN ('Pune')")
    assert sql(UNRESTRICTED) == "SELECT visits \nFROM prod.silt"


@patch.object(schema_cache, "_warehouse_client")
@patch.object(schema_cache.RedisClient, "get_instance")
def test_failed_lookup_shows_no_rows_and_is_not_cached(get_instance, warehouse_client):
    redis = FakeRedis()
    get_instance.return_value = redis
    warehouse_client.side_effect = Exception("warehouse down")

    condition = row_filter.condition_for(MEMBER_SCOPE, "prod", "silt_daily")

    assert str(condition) == "false"
    assert not redis.store


@patch.object(schema_cache.RedisClient, "get_instance")
def test_forget_org_clears_only_that_org(get_instance):
    redis = FakeRedis()
    get_instance.return_value = redis
    redis.set("rls_cols:1:prod.silt", "{}")
    redis.set("rls_cols:1:prod.visits", "{}")
    redis.set("rls_cols:12:prod.silt", "{}")

    schema_cache.forget_org(1)

    assert list(redis.store) == ["rls_cols:12:prod.silt"]


@pytest.mark.parametrize(
    "state, cleared",
    [(FLOW_RUN_COMPLETED_STATE_NAME, True), (FLOW_RUN_FAILED_STATE_NAME, True), ("Running", False)],
)
@patch.object(webhook_functions, "get_org_from_flow_run", return_value=Mock(id=7, slug="org"))
@patch.object(webhook_functions.prefect_service, "get_flow_run_poll", return_value={})
@patch.object(schema_cache, "forget_org")
def test_finished_run_clears_the_orgs_columns(forget_org, _flow_run, _org, state, cleared):
    # a failed run may still have rebuilt some tables, so it clears too
    webhook_functions.do_handle_prefect_webhook("run-1", state)

    assert forget_org.called is cleared
    if cleared:
        forget_org.assert_called_once_with(7)
