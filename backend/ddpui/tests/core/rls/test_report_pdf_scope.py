"""Report PDFs show each person only their rows: the download and the email."""

from unittest.mock import patch

import pytest
from django.test import RequestFactory, override_settings

from ddpui.api import public_api, report_api
from ddpui.celeryworkers import report_tasks
from ddpui.core.reports.report_service import ReportService
from ddpui.core.rls import row_scope
from ddpui.core.rls.exceptions import PdfRenderUserNotFoundError
from ddpui.models.org import Org
from ddpui.models.report import ReportSnapshot
from ddpui.tests.api_tests.test_user_org_api import mock_request
from ddpui.tests.core.rls.test_chart_scope import (  # pylint: disable=unused-import
    _orguser,
    org,
    seed_db,
)
from ddpui.tests.core.rls.test_kpi_scope import _member_with_rules

pytestmark = pytest.mark.django_db

SECRET = "render-secret"


def _render_request(render_as=None, secret=SECRET):
    headers = {}
    if secret:
        headers["HTTP_X_RENDER_SECRET"] = secret
    if render_as:
        headers["HTTP_X_ROW_ACCESS_PDF_AS"] = render_as
    return RequestFactory().get("/", **headers)


@override_settings(RENDER_SECRET=SECRET)
def test_render_header_is_trusted_only_with_the_render_secret(
    org,
):  # pylint: disable=redefined-outer-name
    member = _member_with_rules(org)
    other_org = Org.objects.create(name="Other", slug="other")
    stranger = _orguser(other_org, "stranger@test.com", "member")

    # a public link, or a render for someone with full access
    assert row_scope.for_pdf_render(_render_request(), org).unrestricted
    # the header alone, without our secret, is ignored
    faked = _render_request(str(member.id), secret=None)
    assert row_scope.for_pdf_render(faked, org).unrestricted

    scope = row_scope.for_pdf_render(_render_request(str(member.id)), org)
    assert scope.rows == ({"district": ["Pune"]},)
    outside = row_scope.for_pdf_render(_render_request("external"), org)
    assert (outside.unrestricted, outside.rows) == (False, ())
    # never all rows for someone who isn't in this org
    with pytest.raises(PdfRenderUserNotFoundError):
        row_scope.for_pdf_render(_render_request(str(stranger.id)), org)


@override_settings(RENDER_SECRET=SECRET)
def test_public_report_route_uses_the_render_scope(org):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _member_with_rules(org)
    report = ReportSnapshot.objects.create(
        title="March", period_end="2026-03-31", org=org, created_by=admin, public_share_token="t1"
    )
    result = {"data": {}, "echarts_config": {}}

    with patch.object(ReportService, "get_report_kpi_data", return_value=result) as kpi_data:
        public_api.get_public_report_kpi_data(_render_request(str(member.id)), "t1", 9)

    assert kpi_data.call_args.kwargs["scope"].rows == ({"district": ["Pune"]},)
    assert report.id == kpi_data.call_args.args[0]


@patch.object(report_tasks, "notify_report_shared", return_value=[])
@patch.object(report_tasks.PdfExportService, "generate_pdf")
def test_each_row_access_person_gets_their_own_pdf(
    generate_pdf, notify, org
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    _orguser(org, "analyst@test.com", "analyst")
    member = _member_with_rules(org)
    report = ReportSnapshot.objects.create(
        title="March", period_end="2026-03-31", org=org, created_by=admin
    )
    generate_pdf.side_effect = lambda snapshot_id, share_token, *, render_as: f"pdf-{render_as}"

    with patch.object(report_api.PdfExportService, "generate_pdf", return_value=b"%PDF") as export:
        report_api.export_report_pdf(mock_request(member), snapshot_id=report.id)
        assert export.call_args.kwargs["render_as"] == str(member.id)
        report_api.export_report_pdf(mock_request(admin), snapshot_id=report.id)
        assert export.call_args.kwargs["render_as"] is None

    emails = ["admin@test.com", "analyst@test.com", "member1@test.com", "x@ngo.org", "y@ngo.org"]
    report_tasks.send_report_email_task(report.id, admin.id, emails)

    sent = {
        tuple(call.kwargs["recipient_emails"]): call.kwargs["pdf_bytes"]
        for call in notify.call_args_list
    }
    # full access shares one PDF, each Member gets their own, outside emails share one with no rows
    assert sent == {
        ("admin@test.com", "analyst@test.com"): "pdf-None",
        ("member1@test.com",): f"pdf-{member.id}",
        ("x@ngo.org", "y@ngo.org"): "pdf-external",
    }
