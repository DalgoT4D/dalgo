"""Report data carries the viewer's row scope."""

from unittest.mock import patch

import pytest

from ddpui.api import report_api
from ddpui.core.reports.report_service import ReportService
from ddpui.models.report import ReportSnapshot
from ddpui.tests.api_tests.test_user_org_api import mock_request
from ddpui.tests.core.rls.test_chart_scope import (  # pylint: disable=unused-import
    _orguser,
    org,
    seed_db,
)
from ddpui.tests.core.rls.test_kpi_scope import _member_with_rules

pytestmark = pytest.mark.django_db

CHART_RESULT = {"data": {}, "echarts_config": {}}


@pytest.mark.parametrize(
    "route, service, result",
    [
        ("get_report_chart_data", "get_report_chart_data", CHART_RESULT),
        ("get_report_kpi_data", "get_report_kpi_data", CHART_RESULT),
        ("get_report_map_data", "get_report_map_data", {}),
        ("get_report_table_data", "get_report_table_data", {}),
        ("get_report_table_total_rows", "get_report_table_total_rows", 0),
    ],
)
def test_report_routes_use_the_viewers_scope(
    route, service, result, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    report = ReportSnapshot.objects.create(
        title="March", period_end="2026-03-31", org=org, created_by=admin
    )
    ids = {"snapshot_id": report.id}
    ids["kpi_id" if service == "get_report_kpi_data" else "chart_id"] = 9

    with patch.object(ReportService, service, return_value=result) as target:
        getattr(report_api, route)(mock_request(member), **ids)
        assert target.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)

        getattr(report_api, route)(mock_request(admin), **ids)
        assert target.call_args.kwargs["scope"].unrestricted is True
