"""Dashboard filter values carry the caller's row scope."""

from unittest.mock import MagicMock, patch

import pytest

from ddpui.api import filter_api
from ddpui.core.rls import schema_cache
from ddpui.core.rls.row_scope import RowScope
from ddpui.models.dashboard import Dashboard, DashboardFilter
from ddpui.services import dashboard_service
from ddpui.tests.api_tests.test_user_org_api import mock_request
from ddpui.tests.core.rls.test_chart_scope import org, seed_db  # pylint: disable=unused-import
from ddpui.tests.core.rls.test_kpi_scope import _member_with_rules

pytestmark = pytest.mark.django_db

MEMBER_SCOPE = RowScope(
    org_id=1, unrestricted=False, scope_columns=("district",), rows=({"district": ["Pune"]},)
)


def _sql(execute_query):
    """The SQL text of the query builder passed to execute_query."""
    builder = execute_query.call_args.args[1]
    return str(builder.build().compile(compile_kwargs={"literal_binds": True}))


@patch.object(schema_cache, "table_columns", return_value={"district": "str", "block": "str"})
@patch.object(dashboard_service, "execute_query", return_value=[])
def test_dropdown_values_are_filtered(execute_query, _table_columns):
    dashboard_service.get_value_filter_options_with_fallback(
        MagicMock(), "prod", "silt", "block", 100, scope=MEMBER_SCOPE
    )

    assert "district IN ('Pune')" in _sql(execute_query)


@pytest.mark.parametrize("filter_type", ["value", "numerical", "datetime"])
@patch.object(schema_cache, "table_columns", return_value={"district": "str", "block": "str"})
@patch.object(filter_api, "get_warehouse_client")
def test_filter_preview_uses_the_callers_scope(
    _client, _table_columns, filter_type, org
):  # pylint: disable=redefined-outer-name
    member = _member_with_rules(org)

    empty_stats = dict.fromkeys(
        ["min_value", "max_value", "avg_value", "distinct_count"]
        + ["min_date", "max_date", "distinct_days", "total_records"]
    )
    with patch.object(dashboard_service, "execute_query", return_value=[]) as values_query:
        with patch.object(filter_api, "execute_query", return_value=[empty_stats]) as stats_query:
            filter_api.get_filter_preview(
                mock_request(member), "prod", "silt", "block", filter_type
            )

    execute_query = values_query if filter_type == "value" else stats_query
    assert "district IN ('Pune')" in _sql(execute_query)


@patch.object(schema_cache, "table_columns", return_value={"district": "str", "block": "str"})
@patch.object(filter_api, "get_warehouse_client")
@patch.object(dashboard_service, "execute_query", return_value=[])
def test_filter_on_a_public_dashboard_lists_all_values_to_a_member(
    execute_query, _client, _table_columns, org
):  # pylint: disable=redefined-outer-name
    member = _member_with_rules(org)
    public_dashboard = Dashboard.objects.create(org=org, title="Visits", is_public=True)
    DashboardFilter.objects.create(
        dashboard=public_dashboard,
        filter_type="value",
        schema_name="prod",
        table_name="silt",
        column_name="block",
    )

    filter_api.get_filter_preview(
        mock_request(member), "prod", "silt", "block", "value", dashboard_id=public_dashboard.id
    )
    assert "district IN" not in _sql(execute_query)

    # naming the public dashboard doesn't unlock a column none of its filters use
    filter_api.get_filter_preview(
        mock_request(member), "prod", "silt", "district", "value", dashboard_id=public_dashboard.id
    )
    assert "district IN ('Pune')" in _sql(execute_query)


@patch.object(schema_cache, "table_columns", return_value={"district": "str", "block": "str"})
@patch.object(dashboard_service, "get_warehouse_client")
@patch.object(dashboard_service, "execute_query", return_value=[])
@patch.object(dashboard_service, "cache")
def test_filter_options_are_filtered_and_not_shared(cache, execute_query, _client, _columns):
    cache.get.return_value = [{"label": "every block", "value": "every block"}]

    options = dashboard_service.DashboardService.generate_filter_options(
        "prod", "silt", "block", MagicMock(wtype="postgres"), scope=MEMBER_SCOPE
    )

    # the org-wide cache may hold an Admin's full list, so a Member never reads or fills it
    assert options == []
    cache.set.assert_not_called()
    assert "district IN ('Pune')" in _sql(execute_query)
