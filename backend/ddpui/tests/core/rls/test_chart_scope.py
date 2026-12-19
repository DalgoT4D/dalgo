"""Chart queries carry the caller's row scope."""

from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth.models import User

from ninja.errors import HttpError

from ddpui.api import charts_api
from ddpui.core.charts import charts_service, maps_service
from ddpui.core.rls import schema_cache
from ddpui.core.rls.row_scope import RowScope
from ddpui.models.dashboard import Dashboard
from ddpui.models.org import Org, OrgFeatureFlag, OrgWarehouse
from ddpui.models.org_preferences import OrgPreferences
from ddpui.models.org_user import OrgUser
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.models.role_based_access import Role
from ddpui.models.visualization import Chart
from ddpui.schemas.chart_schemas import ChartDataPayload, ChartMetric, MapDataOverlayPayload
from ddpui.tests.api_tests.test_user_org_api import mock_request
from ddpui.tests.api_tests.test_user_org_api import seed_db  # pylint: disable=unused-import

pytestmark = pytest.mark.django_db

MEMBER_SCOPE = RowScope(
    org_id=1, unrestricted=False, scope_columns=("district",), rows=({"district": ["Pune"]},)
)


@patch.object(schema_cache, "table_columns", return_value={"district": "str", "visits": "int"})
def test_paginated_chart_filters_before_the_limit(_table_columns):
    payload = ChartDataPayload(
        chart_type="bar",
        schema_name="prod",
        table_name="silt",
        dimension_col="district",
        metrics=[ChartMetric(aggregation="sum", column="visits", alias="visits")],
        extra_config={"pagination": {"enabled": True, "page_size": 10}},
    )

    builder = charts_service.build_chart_query(payload, MagicMock(), scope=MEMBER_SCOPE)
    sql = str(builder.build().compile(compile_kwargs={"literal_binds": True}))

    # the Member's rows are picked first, then the page is cut
    assert "WHERE district IN ('Pune')" in sql
    assert sql.index("WHERE district IN ('Pune')") < sql.index("LIMIT")


def _orguser(org, email, role):
    user = User.objects.create(username=email, email=email)
    return OrgUser.objects.create(user=user, org=org, new_role=Role.objects.get(slug=role))


@pytest.fixture
def org(seed_db):  # pylint: disable=redefined-outer-name,unused-argument
    """An org with row access on and a warehouse."""
    org = Org.objects.create(name="Test Org", slug="test-org")
    OrgFeatureFlag.objects.create(org=org, flag_name="ROW_ACCESS", flag_value=True)
    OrgPreferences.objects.create(org=org, row_access_enabled=True)
    OrgWarehouse.objects.create(org=org, wtype="postgres", name="warehouse")
    return org


@patch.object(charts_api, "WarehouseFactory")
@patch.object(
    charts_api, "generate_chart_data_and_config", return_value={"data": {}, "echarts_config": {}}
)
def test_chart_data_route_uses_the_callers_scope(
    generate, _factory, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _orguser(org, "member1@test.com", "member")
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values={"district": ["Pune"]})
    chart = Chart.objects.create(
        title="Visits",
        chart_type="bar",
        schema_name="prod",
        table_name="silt",
        extra_config={
            "dimension_column": "district",
            "metrics": [{"column": "visits", "aggregation": "sum"}],
        },
        created_by=admin,
        last_modified_by=admin,
        org=org,
    )

    charts_api.get_chart_data_by_id(mock_request(member), chart_id=chart.id)
    assert generate.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)

    charts_api.get_chart_data_by_id(mock_request(admin), chart_id=chart.id)
    assert generate.call_args.kwargs["scope"].unrestricted is True


def _chart_on_dashboard(org, admin, title, chart_type, extra_config):
    return Chart.objects.create(
        title=title,
        chart_type=chart_type,
        schema_name="prod",
        table_name="silt",
        extra_config=extra_config,
        created_by=admin,
        last_modified_by=admin,
        org=org,
    )


def _dashboard_with_charts(org, charts, is_public):
    components = {
        f"chart_{chart.id}": {"type": "chart", "config": {"chartId": chart.id}} for chart in charts
    }
    return Dashboard.objects.create(
        org=org, title="Visits", is_public=is_public, tabs=[{"components": components}]
    )


@patch.object(charts_api, "WarehouseFactory")
def test_chart_on_a_public_dashboard_shows_all_rows_to_a_member(
    _factory, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _orguser(org, "member1@test.com", "member")
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values={"district": ["Pune"]})
    bar_chart = _chart_on_dashboard(
        org,
        admin,
        "Visits by district",
        "bar",
        {"dimension_column": "district", "metrics": [{"column": "visits", "aggregation": "sum"}]},
    )
    pivot_chart = _chart_on_dashboard(
        org,
        admin,
        "Visits pivot",
        "pivot_table",
        {
            "row_dimensions": ["district"],
            "metrics": [{"column": "visits", "aggregation": "sum"}],
        },
    )
    chart_not_on_dashboard = _chart_on_dashboard(
        org,
        admin,
        "Other",
        "bar",
        {"dimension_column": "district", "metrics": [{"column": "visits", "aggregation": "sum"}]},
    )
    public_dashboard = _dashboard_with_charts(org, [bar_chart, pivot_chart], is_public=True)

    with patch.object(
        charts_api,
        "generate_chart_data_and_config",
        return_value={"data": {}, "echarts_config": {}},
    ) as generate:
        charts_api.get_chart_data_by_id(
            mock_request(member), chart_id=bar_chart.id, dashboard_id=public_dashboard.id
        )
        assert generate.call_args.kwargs["scope"].unrestricted is True

        # naming the public dashboard doesn't unlock a chart that isn't on it
        charts_api.get_chart_data_by_id(
            mock_request(member),
            chart_id=chart_not_on_dashboard.id,
            dashboard_id=public_dashboard.id,
        )
        assert generate.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)

    # a pivot table runs its own query pipeline; it gets the same all-rows scope
    with patch.object(charts_api, "get_pivot_table_data", return_value={}) as pivot_data:
        charts_api.get_chart_data_by_id(
            mock_request(member), chart_id=pivot_chart.id, dashboard_id=public_dashboard.id
        )
        assert pivot_data.call_args.kwargs["scope"].unrestricted is True


def _table_request(table_name):
    return ChartDataPayload(
        chart_type="table", schema_name="prod", table_name=table_name, dimensions=["district"]
    )


def _map_request(table_name):
    return MapDataOverlayPayload(
        schema_name="prod",
        table_name=table_name,
        geographic_column="district",
        value_column="visits",
        metrics=[ChartMetric(aggregation="sum", column="visits")],
    )


@pytest.mark.parametrize(
    "route, service, service_function, service_result, build_request",
    [
        (
            "get_chart_data_preview",
            charts_service,
            "get_chart_data_table_preview",
            {},
            _table_request,
        ),
        (
            "get_chart_data_preview_total_rows",
            charts_service,
            "get_chart_data_total_rows",
            0,
            _table_request,
        ),
        (
            "get_map_data_overlay",
            charts_service,
            "execute_map_data_overlay",
            {"count": 0},
            _map_request,
        ),
        ("download_chart_data_csv", charts_api, "stream_chart_data_csv", iter([]), _table_request),
    ],
)
@patch.object(charts_service, "get_warehouse_client")
def test_public_dashboard_shows_all_rows_only_for_the_charts_own_table(
    _client, route, service, service_function, service_result, build_request, org
):  # pylint: disable=redefined-outer-name,too-many-arguments
    admin = _orguser(org, "admin@test.com", "admin")
    member = _orguser(org, "member1@test.com", "member")
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values={"district": ["Pune"]})
    chart = _chart_on_dashboard(org, admin, "Visits", "table", {})
    public_dashboard = _dashboard_with_charts(org, [chart], is_public=True)

    with patch.object(service, service_function, return_value=service_result) as query:
        getattr(charts_api, route)(
            mock_request(member),
            payload=build_request("silt"),
            dashboard_id=public_dashboard.id,
            chart_id=chart.id,
        )
        assert query.call_args.kwargs["scope"].unrestricted is True

        # the same chart id with another table, as if edited in devtools: the Member's rows only
        getattr(charts_api, route)(
            mock_request(member),
            payload=build_request("beneficiaries"),
            dashboard_id=public_dashboard.id,
            chart_id=chart.id,
        )
        assert query.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)


@patch.object(charts_api, "stream_chart_data_csv", return_value=iter([]))
def test_csv_download_uses_the_callers_scope(stream, org):  # pylint: disable=redefined-outer-name
    member = _orguser(org, "member1@test.com", "member")
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values={"district": ["Pune"]})
    payload = ChartDataPayload(chart_type="table", schema_name="prod", table_name="silt")

    charts_api.download_chart_data_csv(mock_request(member), payload)

    assert stream.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)


class _ScopeSeen(Exception):
    """Stops the route once the scope reaches the service."""


CHART_PAYLOAD = ChartDataPayload(
    chart_type="map", schema_name="prod", table_name="silt", selected_geojson_id=1
)
OVERLAY_PAYLOAD = MapDataOverlayPayload(
    schema_name="prod",
    table_name="silt",
    geographic_column="district",
    value_column="visits",
    metrics=[ChartMetric(aggregation="sum", column="visits")],
)


@pytest.mark.parametrize(
    "route, payload, service, name",
    [
        ("get_chart_data", CHART_PAYLOAD, charts_api, "generate_chart_data_and_config"),
        ("get_chart_data_preview", CHART_PAYLOAD, charts_service, "get_chart_data_table_preview"),
        (
            "get_chart_data_preview_total_rows",
            CHART_PAYLOAD,
            charts_service,
            "get_chart_data_total_rows",
        ),
        ("generate_map_chart_data", CHART_PAYLOAD, maps_service, "build_map_query"),
        ("get_map_data_overlay", OVERLAY_PAYLOAD, charts_service, "execute_map_data_overlay"),
    ],
)
@patch.object(charts_api, "get_object_or_404", return_value=MagicMock(is_default=True))
@patch.object(charts_service, "get_warehouse_client")
def test_chart_routes_use_the_callers_scope(
    _client, _geojson, route, payload, service, name, org
):  # pylint: disable=redefined-outer-name,too-many-arguments
    member = _orguser(org, "member1@test.com", "member")
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values={"district": ["Pune"]})

    with patch.object(service, name, side_effect=_ScopeSeen) as target:
        with pytest.raises((_ScopeSeen, HttpError)):
            getattr(charts_api, route)(mock_request(member), payload=payload)

    assert target.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)
