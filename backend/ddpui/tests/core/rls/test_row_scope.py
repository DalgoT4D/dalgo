"""Row scope: which rows each person sees."""

from types import SimpleNamespace

import pytest
from django.contrib.auth.models import User

from ddpui.core.rls import row_scope
from ddpui.core.rls.exceptions import DraftNotCurrentError, PreviewUserNotFoundError
from ddpui.models.dashboard import Dashboard, DashboardFilter
from ddpui.models.org import Org, OrgFeatureFlag
from ddpui.models.org_preferences import OrgPreferences
from ddpui.models.org_user import OrgUser
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.models.role_based_access import Role
from ddpui.tests.api_tests.test_user_org_api import seed_db  # pylint: disable=unused-import

pytestmark = pytest.mark.django_db


def _orguser(org, email, role):
    user = User.objects.create(username=email, email=email)
    return OrgUser.objects.create(user=user, org=org, new_role=Role.objects.get(slug=role))


@pytest.fixture
def org(seed_db):  # pylint: disable=redefined-outer-name,unused-argument
    """An org with the ROW_ACCESS flag and the switch both on."""
    org = Org.objects.create(name="Test Org", slug="test-org")
    OrgFeatureFlag.objects.create(org=org, flag_name="ROW_ACCESS", flag_value=True)
    OrgPreferences.objects.create(org=org, row_access_enabled=True)
    return org


def _sheet(org, status, rules):
    """A sheet with {orguser: [scope_values, ...]} rules."""
    sheet = OrgRlsSheet.objects.create(
        org=org, status=status, file_name="list.csv", scope_columns=["district", "taluka"]
    )
    for orguser, values_list in rules.items():
        for values in values_list:
            OrgRls.objects.create(sheet=sheet, orguser=orguser, scope_values=values)
    return sheet


def test_admin_and_analyst_are_unrestricted(org):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    analyst = _orguser(org, "analyst@test.com", "analyst")
    _sheet(org, OrgRlsSheet.Status.LIVE, {admin: [{"district": ["Pune"]}]})

    assert row_scope.resolve_for_orguser(admin).unrestricted is True
    assert row_scope.resolve_for_orguser(analyst).unrestricted is True


def test_member_unrestricted_until_row_access_is_set_up(
    org,
):  # pylint: disable=redefined-outer-name
    member = _orguser(org, "member1@test.com", "member")

    # switch on, but only a draft exists: nothing is live yet
    _sheet(org, OrgRlsSheet.Status.DRAFT, {member: [{"district": ["Pune"]}]})
    assert row_scope.resolve_for_orguser(member).unrestricted is True

    # a live sheet, but the switch is off
    _sheet(org, OrgRlsSheet.Status.LIVE, {member: [{"district": ["Pune"]}]})
    OrgPreferences.objects.filter(org=org).update(row_access_enabled=False)
    assert row_scope.resolve_for_orguser(member).unrestricted is True


def test_member_gets_their_rules_from_the_live_sheet(org):  # pylint: disable=redefined-outer-name
    member1 = _orguser(org, "member1@test.com", "member")
    member2 = _orguser(org, "member2@test.com", "member")
    _sheet(
        org,
        OrgRlsSheet.Status.LIVE,
        {member1: [{"district": ["Pune"]}, {"district": ["Solapur"], "taluka": ["Pandharpur"]}]},
    )
    # a draft never affects what Members see
    _sheet(org, OrgRlsSheet.Status.DRAFT, {member1: [{"district": ["Nashik"]}]})

    scope = row_scope.resolve_for_orguser(member1)
    assert scope.unrestricted is False
    assert scope.scope_columns == ("district", "taluka")
    assert scope.rows == (
        {"district": ["Pune"]},
        {"district": ["Solapur"], "taluka": ["Pandharpur"]},
    )

    # not on the sheet: filtered, with no rules, so sees nothing on filtered tables
    not_listed = row_scope.resolve_for_orguser(member2)
    assert not_listed.unrestricted is False
    assert not_listed.rows == ()


def test_resolve_as_member_reads_the_draft(org):  # pylint: disable=redefined-outer-name
    analyst = _orguser(org, "analyst@test.com", "analyst")
    draft = _sheet(org, OrgRlsSheet.Status.DRAFT, {analyst: [{"district": ["Pune"]}]})

    # previewed as a Member, even though they are an Analyst
    scope = row_scope.resolve_as_member(analyst, draft.id)
    assert scope.unrestricted is False
    assert scope.rows == ({"district": ["Pune"]},)

    # once saved, that id is no longer the org's draft
    OrgRlsSheet.objects.filter(id=draft.id).update(status=OrgRlsSheet.Status.LIVE)
    with pytest.raises(DraftNotCurrentError):
        row_scope.resolve_as_member(analyst, draft.id)


def _request(orguser, **headers):
    return SimpleNamespace(orguser=orguser, headers=headers)


def test_preview_headers_work_only_for_admins(org):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    analyst = _orguser(org, "analyst@test.com", "analyst")
    member = _orguser(org, "member1@test.com", "member")
    _sheet(org, OrgRlsSheet.Status.LIVE, {member: [{"district": ["Pune"]}]})
    draft = _sheet(org, OrgRlsSheet.Status.DRAFT, {member: [{"district": ["Nashik"]}]})
    preview_live = {"X-Row-Access-Preview": str(member.id)}
    preview_draft = {**preview_live, "X-Row-Access-Draft": str(draft.id)}

    # an Admin sees what the Member sees now, or will see after Save
    assert row_scope.for_request(_request(admin, **preview_live)).rows == ({"district": ["Pune"]},)
    assert row_scope.for_request(_request(admin, **preview_draft)).rows == (
        {"district": ["Nashik"]},
    )

    # anyone else's header is ignored
    assert row_scope.for_request(_request(analyst, **preview_live)).unrestricted is True
    assert row_scope.for_request(_request(member, **preview_draft)).rows == (
        {"district": ["Pune"]},
    )

    # someone outside the org, or a draft already saved or discarded
    with pytest.raises(PreviewUserNotFoundError):
        row_scope.for_request(_request(admin, **{"X-Row-Access-Preview": "999999"}))
    draft.delete()
    with pytest.raises(DraftNotCurrentError):
        row_scope.for_request(_request(admin, **preview_draft))

    # with the switch off there is nothing to preview
    OrgPreferences.objects.filter(org=org).update(row_access_enabled=False)
    assert row_scope.for_request(_request(admin, **preview_live)).unrestricted is True


def test_get_public_dashboard_only_returns_public_dashboards_of_the_org(
    org,
):  # pylint: disable=redefined-outer-name
    other_org = Org.objects.create(name="Other Org", slug="other-org")
    public_dashboard_in_org = Dashboard.objects.create(org=org, title="Public", is_public=True)
    default_dashboard_in_org = Dashboard.objects.create(org=org, title="Default")
    public_dashboard_in_other_org = Dashboard.objects.create(
        org=other_org, title="Other", is_public=True
    )

    assert (
        row_scope.get_public_dashboard(org, public_dashboard_in_org.id) == public_dashboard_in_org
    )
    assert row_scope.get_public_dashboard(org, default_dashboard_in_org.id) is None
    assert row_scope.get_public_dashboard(org, public_dashboard_in_other_org.id) is None
    assert row_scope.get_public_dashboard(org, None) is None

    # the org turned public sharing off: the public link stops working, so it isn't public
    OrgPreferences.objects.filter(org=org).update(allow_public_sharing=False)
    assert row_scope.get_public_dashboard(org, public_dashboard_in_org.id) is None


def test_only_charts_kpis_and_filter_columns_on_the_dashboard_count(
    org,
):  # pylint: disable=redefined-outer-name
    dashboard = Dashboard.objects.create(
        org=org,
        title="Public",
        is_public=True,
        tabs=[
            {
                "components": {
                    "chart_component": {"type": "chart", "config": {"chartId": 12}},
                    "kpi_component": {"type": "kpi", "config": {"kpiId": 5}},
                }
            }
        ],
    )
    DashboardFilter.objects.create(
        dashboard=dashboard,
        filter_type="value",
        schema_name="prod",
        table_name="visits",
        column_name="district",
    )

    assert row_scope.is_chart_on_dashboard(dashboard, 12) is True
    assert row_scope.is_chart_on_dashboard(dashboard, 13) is False
    assert row_scope.is_kpi_on_dashboard(dashboard, 5) is True
    assert row_scope.is_kpi_on_dashboard(dashboard, 6) is False
    assert row_scope.is_filter_column_on_dashboard(dashboard, "prod", "visits", "district") is True
    assert row_scope.is_filter_column_on_dashboard(dashboard, "prod", "visits", "phone") is False


def test_member_sees_all_rows_only_for_what_is_on_a_public_dashboard(
    org,
):  # pylint: disable=redefined-outer-name
    admin = _orguser(org, "admin@test.com", "admin")
    member = _orguser(org, "member1@test.com", "member")
    _sheet(org, OrgRlsSheet.Status.LIVE, {member: [{"district": ["Pune"]}]})
    tabs_with_chart_12 = [
        {"components": {"chart_component": {"type": "chart", "config": {"chartId": 12}}}}
    ]
    public_dashboard = Dashboard.objects.create(
        org=org, title="Public", is_public=True, tabs=tabs_with_chart_12
    )
    default_dashboard = Dashboard.objects.create(org=org, title="Default", tabs=tabs_with_chart_12)

    # chart 12 is on the public dashboard: all rows
    scope = row_scope.for_dashboard_request(_request(member), public_dashboard.id, chart_id=12)
    assert scope.unrestricted is True

    # chart 13 isn't on it, so naming the public dashboard unlocks nothing
    scope = row_scope.for_dashboard_request(_request(member), public_dashboard.id, chart_id=13)
    assert scope.unrestricted is False
    assert scope.rows == ({"district": ["Pune"]},)

    # a default dashboard stays filtered
    scope = row_scope.for_dashboard_request(_request(member), default_dashboard.id, chart_id=12)
    assert scope.unrestricted is False

    # an Admin previewing as the Member sees what the Member sees: all rows here
    preview_as_member = _request(admin, **{"X-Row-Access-Preview": str(member.id)})
    scope = row_scope.for_dashboard_request(preview_as_member, public_dashboard.id, chart_id=12)
    assert scope.unrestricted is True
    scope = row_scope.for_dashboard_request(preview_as_member, default_dashboard.id, chart_id=12)
    assert scope.rows == ({"district": ["Pune"]},)
