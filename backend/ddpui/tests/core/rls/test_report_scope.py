"""Report data carries the viewer's row scope."""

from unittest.mock import patch

import pytest

from ddpui.api import filter_api, report_api
from ddpui.core.reports.report_service import ReportService
from ddpui.core.rls import row_scope
from ddpui.models.org import Org
from ddpui.models.org_preferences import OrgPreferences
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


def _report(org, admin, **fields):  # pylint: disable=redefined-outer-name
    return ReportSnapshot.objects.create(
        title="March", period_end="2026-03-31", org=org, created_by=admin, **fields
    )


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
def test_member_sees_all_rows_on_a_public_report(
    route, service, result, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    public_report = _report(org, admin, is_public=True)
    private_report = _report(org, admin)
    id_key = "kpi_id" if service == "get_report_kpi_data" else "chart_id"

    with patch.object(ReportService, service, return_value=result) as target:
        # a public report shows all rows, as its public link does
        getattr(report_api, route)(
            mock_request(member), snapshot_id=public_report.id, **{id_key: 9}
        )
        assert target.call_args.kwargs["scope"].unrestricted is True

        # a report that isn't public stays filtered
        getattr(report_api, route)(
            mock_request(member), snapshot_id=private_report.id, **{id_key: 9}
        )
        assert target.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)

        # the org turned public sharing off: the link stops working, so it isn't public
        OrgPreferences.objects.filter(org=org).update(allow_public_sharing=False)
        getattr(report_api, route)(
            mock_request(member), snapshot_id=public_report.id, **{id_key: 9}
        )
        assert target.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)


def test_get_public_report_only_returns_public_reports_of_the_org(
    org,
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    other_org = Org.objects.create(name="Other Org", slug="other-org")
    public_report = _report(org, admin, is_public=True)
    private_report = _report(org, admin)
    other_org_report = ReportSnapshot.objects.create(
        title="Other", period_end="2026-03-31", org=other_org, is_public=True
    )

    assert row_scope.get_public_report(org, public_report.id) == public_report
    assert row_scope.get_public_report(org, private_report.id) is None
    assert row_scope.get_public_report(org, other_org_report.id) is None
    assert row_scope.get_public_report(org, None) is None


def test_report_filter_values_are_unlocked_only_for_its_own_filter_columns(
    org,
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    frozen = {
        "filters": [
            {"schema_name": "prod", "table_name": "visits", "column_name": "district"},
        ]
    }
    public_report = _report(org, admin, is_public=True, frozen_dashboard=frozen)
    private_report = _report(org, admin, frozen_dashboard=frozen)

    def scope(snapshot_id, column):
        return row_scope.for_report_request(
            mock_request(member),
            snapshot_id,
            filter_schema_name="prod",
            filter_table_name="visits",
            filter_column_name=column,
        )

    assert scope(public_report.id, "district").unrestricted is True
    # a column that isn't one of the report's filters unlocks nothing
    assert scope(public_report.id, "phone").rows == ({"district": ["Pune"]},)
    assert scope(private_report.id, "district").rows == ({"district": ["Pune"]},)


@patch.object(filter_api, "get_value_filter_options_with_fallback", return_value=[])
@patch.object(filter_api, "get_warehouse_client")
def test_filter_preview_route_unlocks_a_public_reports_filter(
    _client, options, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    frozen = {
        "filters": [{"schema_name": "prod", "table_name": "visits", "column_name": "district"}]
    }
    public_report = _report(org, admin, is_public=True, frozen_dashboard=frozen)

    filter_api.get_filter_preview(
        mock_request(member),
        schema_name="prod",
        table_name="visits",
        column_name="district",
        filter_type="value",
        snapshot_id=public_report.id,
    )
    assert options.call_args.kwargs["scope"].unrestricted is True


@patch.object(report_api.PdfExportService, "generate_pdf", return_value=b"%PDF")
@patch.object(report_api.ReportService, "ensure_share_token", return_value="tok")
def test_public_report_pdf_is_rendered_with_all_rows(
    _token, generate_pdf, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    public_report = _report(org, admin, is_public=True)
    private_report = _report(org, admin)

    report_api.export_report_pdf(mock_request(member), snapshot_id=public_report.id)
    assert generate_pdf.call_args.kwargs["render_as"] is None

    report_api.export_report_pdf(mock_request(member), snapshot_id=private_report.id)
    assert generate_pdf.call_args.kwargs["render_as"] == str(member.id)
