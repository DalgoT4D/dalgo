"""KPI and metric queries carry the caller's row scope."""

from unittest.mock import MagicMock, patch

import pytest
from sqlalchemy import create_engine

from ddpui.api import kpi_api, metric_api
from ddpui.core.kpi import kpi_service
from ddpui.core.kpi.kpi_service import KPIService
from ddpui.core.metric.metric_service import MetricService
from ddpui.core.rls import schema_cache
from ddpui.core.rls.row_scope import RowScope
from ddpui.models.dashboard import Dashboard
from ddpui.models.metric import KPI, Metric
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.tests.api_tests.test_user_org_api import mock_request
from ddpui.tests.core.rls.test_chart_scope import (  # pylint: disable=unused-import
    _orguser,
    org,
    seed_db,
)

pytestmark = pytest.mark.django_db

MEMBER_SCOPE = RowScope(
    org_id=1, unrestricted=False, scope_columns=("district",), rows=({"district": ["Pune"]},)
)


def _warehouse():
    """A warehouse client that records the SQL it is asked to run."""
    warehouse = MagicMock()
    warehouse.engine = create_engine("postgresql://")
    warehouse.execute.return_value = []
    return warehouse


@patch.object(schema_cache, "table_columns", return_value={"district": "str", "visits": "int"})
@patch.object(kpi_service, "WarehouseFactory")
def test_kpi_trend_is_filtered(factory, _table_columns):
    warehouse = _warehouse()
    factory.get_warehouse_client.return_value = warehouse
    kpi = MagicMock(time_dimension_column="visit_date", time_grain="monthly")
    kpi.metric = MagicMock(
        schema_name="prod",
        table_name="silt",
        column="visits",
        aggregation="sum",
        column_expression=None,
    )

    KPIService._compute_trend(kpi, MagicMock(wtype="postgres"), scope=MEMBER_SCOPE)

    sql = str(warehouse.execute.call_args.args[0])
    assert "WHERE district IN ('Pune')" in sql


def _member_with_rules(org):  # pylint: disable=redefined-outer-name
    member = _orguser(org, "member1@test.com", "member")
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values={"district": ["Pune"]})
    return member


@patch.object(KPIService, "get_kpi_summary", return_value=[])
@patch.object(KPIService, "get_kpi_data", return_value={"data": {}, "echarts_config": {}})
def test_kpi_routes_use_the_callers_scope(
    get_data, get_summary, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    metric = Metric.objects.create(
        name="Visits",
        schema_name="prod",
        table_name="silt",
        column="visits",
        aggregation="sum",
        org=org,
        created_by=admin,
        last_modified_by=admin,
    )
    kpi = KPI.objects.create(
        metric=metric,
        name="Visits",
        direction="increase",
        time_grain="monthly",
        org=org,
        created_by=admin,
        last_modified_by=admin,
    )

    kpi_api.get_kpi_data(mock_request(member), kpi_id=kpi.id)
    kpi_api.get_kpi_summary(mock_request(member))
    assert get_data.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)
    assert get_summary.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)

    kpi_api.get_kpi_data(mock_request(admin), kpi_id=kpi.id)
    assert get_data.call_args.kwargs["scope"].unrestricted is True


def _kpi(org, admin, name):  # pylint: disable=redefined-outer-name
    metric = Metric.objects.create(
        name=name,
        schema_name="prod",
        table_name="silt",
        column="visits",
        aggregation="sum",
        org=org,
        created_by=admin,
        last_modified_by=admin,
    )
    return KPI.objects.create(
        metric=metric,
        name=name,
        direction="increase",
        time_grain="monthly",
        org=org,
        created_by=admin,
        last_modified_by=admin,
    )


@patch.object(KPIService, "get_kpi_data", return_value={"data": {}, "echarts_config": {}})
def test_kpi_on_a_public_dashboard_shows_all_rows_to_a_member(
    get_data, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    kpi_on_dashboard = _kpi(org, admin, "Visits")
    kpi_not_on_dashboard = _kpi(org, admin, "Other")
    public_dashboard = Dashboard.objects.create(
        org=org,
        title="Visits",
        is_public=True,
        tabs=[
            {
                "components": {
                    "kpi_component": {"type": "kpi", "config": {"kpiId": kpi_on_dashboard.id}}
                }
            }
        ],
    )

    kpi_api.get_kpi_data(
        mock_request(member), kpi_id=kpi_on_dashboard.id, dashboard_id=public_dashboard.id
    )
    assert get_data.call_args.kwargs["scope"].unrestricted is True

    # naming the public dashboard doesn't unlock a KPI that isn't on it
    kpi_api.get_kpi_data(
        mock_request(member), kpi_id=kpi_not_on_dashboard.id, dashboard_id=public_dashboard.id
    )
    assert get_data.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)


@patch.object(MetricService, "preview_metric_value", return_value={"value": 1, "error": None})
def test_metric_preview_uses_the_callers_scope(
    preview, org
):  # pylint: disable=redefined-outer-name
    member = _member_with_rules(org)

    metric_api.preview_metric(mock_request(member), metric_id=1)

    assert preview.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)
