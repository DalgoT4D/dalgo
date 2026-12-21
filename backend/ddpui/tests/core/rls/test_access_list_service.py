"""Access list upload: parse, review checks, draft, save, discard."""

from unittest.mock import patch

import pytest
from django.contrib.auth.models import User
from django.utils import timezone

from ddpui.core.rls import access_list_service as svc
from ddpui.core.rls.exceptions import (
    AccessListBlockedError,
    DraftExistsError,
    DraftNotCurrentError,
)
from ddpui.models.dashboard import Dashboard
from ddpui.models.org import Org
from ddpui.models.org_preferences import OrgPreferences
from ddpui.models.org_user import Invitation, OrgUser
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.models.role_based_access import Role
from ddpui.tests.api_tests.test_user_org_api import seed_db  # pylint: disable=unused-import

pytestmark = pytest.mark.django_db

# warehouse: two tables; only one has taluka
TABLES = {
    ("prod", "visits"): {"District": ["Pune", "Nashik", "Jalna"], "taluka": ["Haveli", "Niphad"]},
    ("prod", "dams"): {"district": ["Pune", "Nashik"]},
}


class FakeInspector:
    def get_schema_names(self):
        return ["prod", "information_schema"]

    def get_table_names(self, schema):
        return [t for s, t in TABLES if s == schema]

    def get_view_names(self, schema):
        return []

    def get_columns(self, table_name, schema):
        return [{"name": c} for c in TABLES[(schema, table_name)]]


class FakeClient:
    inspect_obj = FakeInspector()


def fake_distinct(_client, table_key, column_name):
    schema, name = table_key.split(".")
    return TABLES[(schema, name)][column_name]


def upload(orguser, file_name, content, replace_upload_id=None):
    """Both halves of an upload: the request's checks, then the Celery task's review and save."""
    scope_columns, rows = svc.check_upload(orguser, file_name, content, replace_upload_id)
    return svc.store_draft(orguser, file_name, scope_columns, rows, replace_upload_id)


@pytest.fixture
def org(seed_db):  # pylint: disable=redefined-outer-name,unused-argument
    return Org.objects.create(name="Test Org", slug="test-org")


def _orguser(org, email, role):
    user = User.objects.create(username=email, email=email)
    return OrgUser.objects.create(user=user, org=org, new_role=Role.objects.get(slug=role))


@pytest.fixture
def people(org):  # pylint: disable=redefined-outer-name
    return {
        "admin": _orguser(org, "admin@test.com", "admin"),
        "member1": _orguser(org, "member1@test.com", "member"),
        "member2": _orguser(org, "member2@test.com", "member"),
    }


def test_parse_blocks_file_without_email_column():
    with pytest.raises(AccessListBlockedError) as err:
        svc.parse_csv_sheet(b"name,district\nx,Pune\n")
    assert err.value.errors[0]["message"] == "The file has no 'email' column"


def test_review_cleans_values_and_reports_checks(
    org, people
):  # pylint: disable=redefined-outer-name
    content = (
        b"Email,District,Taluka\n"
        b"MEMBER1@test.com,pune; NASHIK,haveli\n"
        b"invited@test.com,Pnue,\n"
        b"lead@test.com,*,*\n"
        b"admin@test.com,Pune,Haveli\n"
    )
    scope_columns, rows = svc.parse_csv_sheet(content)
    with patch.object(svc, "_distinct_values", fake_distinct):
        matched_rows, result = svc.review_sheet(org, scope_columns, rows, FakeClient())

    assert scope_columns == ["district", "taluka"]
    # data's spelling is stored; member1 is linked to their orguser
    email, orguser, values = matched_rows[0]
    assert orguser == people["member1"]
    assert values == {"district": ["Pune", "Nashik"], "taluka": ["Haveli"]}

    checks = {w["kind"]: w for w in result["warnings"] + result["info"]}
    # admins and analysts see everything, so their row has no effect
    assert checks["admins_on_sheet"]["items"] == ["admin@test.com"]
    assert checks["members_not_on_sheet"]["items"] == ["member2@test.com"]
    assert checks["will_be_invited"]["items"] == ["invited@test.com", "lead@test.com"]
    assert checks["values_not_found"]["items"][0]["did_you_mean"] == "Pune"
    assert checks["blank_cells"]["items"] == [{"email": "invited@test.com", "column": "taluka"}]
    assert checks["tables_missing_column"]["items"] == [
        {"column": "taluka", "tables": ["prod.dams"]}
    ]
    assert checks["sees_everything"]["items"] == ["lead@test.com"]
    # emails are lowercased and trimmed without being flagged
    assert "cleaned_emails" not in checks
    assert result["tables"] == {"prod.dams": ["district"], "prod.visits": ["district", "taluka"]}
    assert result["not_found"] == {"invited@test.com": {"district": ["Pnue"]}}
    # only member1: invited and lead aren't in the org yet, admin isn't scoped
    assert result["counts"]["members_scoped"] == 1


def test_person_sees_nothing_when_no_value_is_found():
    rows = [{"district": ["Pnue"], "taluka": "*"}]
    assert svc._person_status(rows, {"district": ["Pnue"]}) == "nothing"
    assert svc._person_status(rows, {}) == "partial"


def test_review_blocks_column_in_no_table(org):  # pylint: disable=redefined-outer-name
    scope_columns, rows = svc.parse_csv_sheet(b"email,ngo\na@test.com,x\n")
    with pytest.raises(AccessListBlockedError) as err:
        svc.review_sheet(org, scope_columns, rows, FakeClient())
    assert err.value.errors == [{"message": "Column 'ngo' is not in any table"}]


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_upload_save_discard(org, people):  # pylint: disable=redefined-outer-name
    admin = people["admin"]
    content = b"email,district\nmember1@test.com,Pune\n"

    # nothing saved yet: placeholder columns for the admin to rename
    assert svc.build_template(org).splitlines() == [
        "email,column1,column2",
        "member1@test.com,,",
        "member2@test.com,,",
    ]

    first = upload(admin, "list_v1.csv", content)
    with pytest.raises(DraftExistsError):
        upload(admin, "other.csv", content)

    svc.save_draft(admin, first.id)
    assert OrgRlsSheet.objects.get(id=first.id).status == "live"

    second = upload(admin, "list_v2.csv", content)
    svc.discard_draft(admin, second.id)
    sheets = svc.get_sheets(org)
    assert sheets["draft"] is None
    assert sheets["live"]["file_name"] == "list_v1.csv"
    live_rows = OrgRls.objects.filter(sheet_id=sheets["live"]["upload_id"]).order_by("id")
    assert live_rows[0].scope_values == {"district": ["Pune"]}

    template = svc.build_template(org)
    assert template.splitlines() == [
        "email,district",
        "member1@test.com,Pune",
        "member2@test.com,",
    ]


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.rls.audit_log.create_audit_log")
def test_upload_save_and_discard_are_audit_logged(
    mock_audit, org, people
):  # pylint: disable=redefined-outer-name
    admin = people["admin"]
    # new@test.com has two rows but is one person
    content = b"email,district\nmember1@test.com,Pune\nnew@test.com,Pune\nnew@test.com,Nashik\n"

    first = upload(admin, "list_v1.csv", content)
    svc.save_draft(admin, first.id)
    second = upload(admin, "list_v2.csv", content)
    svc.discard_draft(admin, second.id)

    calls = [call.kwargs for call in mock_audit.call_args_list]
    assert [(c["action"], c["resource_id"], c["resource_fields"]) for c in calls] == [
        ("create", str(first.id), {"event": "uploaded", "file_name": "list_v1.csv", "people": 2}),
        (
            "update",
            str(first.id),
            {"event": "saved", "file_name": "list_v1.csv", "people": 2, "emails_to_invite": 1},
        ),
        ("create", str(second.id), {"event": "uploaded", "file_name": "list_v2.csv", "people": 2}),
        ("delete", str(second.id), {"event": "discarded", "file_name": "list_v2.csv"}),
    ]
    assert all(c["resource_type"] == "row_access" and c["orguser"] == admin for c in calls)


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_sheets_recheck_people_after_someone_joins(
    org, people
):  # pylint: disable=redefined-outer-name
    content = b"email,district\nmember1@test.com,Pune\nnew@test.com,Pune\n"
    upload(people["admin"], "list.csv", content)

    def people_warnings():
        review = svc.get_sheets(org)["draft"]["review_result"]
        kinds = {w["kind"]: w["items"] for w in review["warnings"]}
        return kinds, review["counts"]["members_scoped"]

    kinds, scoped = people_warnings()
    assert kinds["will_be_invited"] == ["new@test.com"]
    assert scoped == 1

    _orguser(org, "new@test.com", "member")
    kinds, scoped = people_warnings()
    assert "will_be_invited" not in kinds
    assert scoped == 2


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_sheets_drop_people_invited_by_hand_from_will_be_invited(
    org, people
):  # pylint: disable=redefined-outer-name
    content = b"email,district\nnew1@test.com,Pune\nnew2@test.com,Pune\n"
    upload(people["admin"], "list.csv", content)

    # invited from the Users page while the draft is open
    Invitation.objects.create(
        invited_email="New1@test.com",
        invited_by=people["admin"],
        invited_in_org=org,
        invited_on=timezone.now(),
        invite_code="code-1",
        invited_new_role=Role.objects.get(slug="member"),
    )

    review = svc.get_sheets(org)["draft"]["review_result"]
    kinds = {w["kind"]: w["items"] for w in review["warnings"]}
    assert kinds["will_be_invited"] == ["new2@test.com"]


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.orguserfunctions.user_notifications")
def test_save_invites_people_not_in_org(
    _notifications, org, people
):  # pylint: disable=redefined-outer-name
    admin = people["admin"]
    other_org = Org.objects.create(name="Other Org", slug="other-org")
    _orguser(other_org, "existing@test.com", "member")
    Invitation.objects.create(
        invited_email="pending@test.com",
        invited_by=admin,
        invited_in_org=org,
        invited_on=timezone.now(),
        invite_code="code-1",
        invited_new_role=Role.objects.get(slug="member"),
    )
    content = (
        b"email,district\n"
        b"member1@test.com,Pune\n"
        b"new@test.com,Pune\n"
        b"existing@test.com,Nashik\n"
        b"pending@test.com,Pune\n"
    )

    draft = upload(admin, "list.csv", content)
    emails_to_invite = svc.save_draft(admin, draft.id)
    # save only lists them; the invites are sent by the background task
    assert not Invitation.objects.filter(invited_email="new@test.com").exists()

    invited, failed = svc.invite_people_on_list(org, draft.id, admin)

    # pending invite is skipped so it isn't emailed again
    assert emails_to_invite == invited == ["existing@test.com", "new@test.com"]
    assert failed == []
    assert Invitation.objects.filter(invited_email="new@test.com", invited_in_org=org).exists()
    # an existing Dalgo user joins at once and their row is linked
    existing = OrgUser.objects.get(org=org, user__email="existing@test.com")
    assert existing.new_role.slug == "member"
    assert OrgRls.objects.get(sheet=draft, orguser=existing).email is None


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.orguserfunctions.user_notifications")
def test_failed_invite_email_does_not_stop_the_others(
    notifications, org, people
):  # pylint: disable=redefined-outer-name
    admin = people["admin"]
    other_org = Org.objects.create(name="Other Org", slug="other-org")
    _orguser(other_org, "existing@test.com", "member")
    notifications.send_added_to_org.side_effect = RuntimeError("SES is down")

    def send_invite_user(to_email, *args, **kwargs):
        if to_email == "broken@test.com":
            raise RuntimeError("SES is down")

    notifications.send_invite_user.side_effect = send_invite_user
    content = b"email,district\nbroken@test.com,Pune\nexisting@test.com,Pune\nnew@test.com,Pune\n"
    draft = upload(admin, "list.csv", content)
    svc.save_draft(admin, draft.id)

    invited, failed = svc.invite_people_on_list(org, draft.id, admin)

    # the first two emails fail; new@ is still invited
    assert invited == ["new@test.com"]
    assert failed == ["broken@test.com", "existing@test.com"]
    assert Invitation.objects.filter(invited_email="new@test.com", invited_in_org=org).exists()
    # failed people leave nothing behind, so the next save invites them again
    assert not Invitation.objects.filter(invited_email="broken@test.com").exists()
    assert not OrgUser.objects.filter(org=org, user__email="existing@test.com").exists()
    assert svc.emails_to_invite(org, draft.id) == ["broken@test.com", "existing@test.com"]


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_member_list_statuses(org, people):  # pylint: disable=redefined-outer-name
    content = (
        b"email,district,taluka\n"
        b"member1@test.com,Pune,\n"
        b"lead@test.com,*,*\n"
        b"invited@test.com,Pune,Haveli\n"
    )
    draft = upload(people["admin"], "list.csv", content)

    statuses = {p["email"]: p["status"] for p in svc.member_list(org, draft.id)}

    assert statuses == {
        "member1@test.com": "nothing",
        "member2@test.com": "not_on_list",
        "lead@test.com": "everything",
        "invited@test.com": "partial",
    }


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_member_list_marks_values_not_found_for_joined_members(
    org, people
):  # pylint: disable=redefined-outer-name
    draft = upload(people["admin"], "list.csv", b"email,district\nmember1@test.com,Pnue\n")

    member1 = next(p for p in svc.member_list(org, draft.id) if p["email"] == "member1@test.com")

    assert member1["status"] == "nothing"
    assert member1["not_found"] == {"district": ["Pnue"]}


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_member_list_marks_public_dashboards_only_when_public_sharing_is_allowed(
    org, people
):  # pylint: disable=redefined-outer-name
    Dashboard.objects.create(org=org, title="Public", is_public=True)
    Dashboard.objects.create(org=org, title="Default")
    draft = upload(people["admin"], "list.csv", b"email,district\nmember1@test.com,Pune\n")

    def public_by_title():
        member1 = next(
            p for p in svc.member_list(org, draft.id) if p["email"] == "member1@test.com"
        )
        return {d["title"]: d["public"] for d in member1["dashboards"]}

    assert public_by_title() == {"Public": True, "Default": False}

    OrgPreferences.objects.create(org=org, allow_public_sharing=False)
    assert public_by_title() == {"Public": False, "Default": False}


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_replace_keeps_draft_when_new_file_is_blocked(
    org, people
):  # pylint: disable=redefined-outer-name
    admin = people["admin"]
    first = upload(admin, "list_v1.csv", b"email,district\nmember1@test.com,Pune\n")

    with pytest.raises(AccessListBlockedError):
        upload(admin, "bad.csv", b"email,ngo\nmember1@test.com,x\n", first.id)
    assert svc.get_sheets(org)["draft"]["file_name"] == "list_v1.csv"

    second = upload(admin, "list_v2.csv", b"email,district\nmember1@test.com,Pune\n", first.id)
    assert svc.get_sheets(org)["draft"]["upload_id"] == second.id
    assert not OrgRlsSheet.objects.filter(id=first.id).exists()

    # a draft that was already replaced can't be replaced again
    with pytest.raises(DraftNotCurrentError):
        upload(admin, "list_v3.csv", b"email,district\nmember1@test.com,Pune\n", first.id)


def test_upload_refuses_non_csv_file(org, people):  # pylint: disable=redefined-outer-name
    with pytest.raises(AccessListBlockedError) as err:
        upload(people["admin"], "access.xlsx", b"email,district\na@test.com,Pune\n")
    assert err.value.errors[0]["message"].startswith("Only .csv files can be uploaded")
    assert not OrgRlsSheet.objects.filter(org=org).exists()


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch.object(svc.schema_cache, "forget_org")
def test_upload_and_save_clear_the_column_cache(
    forget_org, org, people
):  # pylint: disable=redefined-outer-name
    draft = upload(people["admin"], "list.csv", b"email,district\nmember1@test.com,Pune\n")
    forget_org.assert_called_once_with(org.id)

    svc.save_draft(people["admin"], draft.id)
    assert forget_org.call_count == 2


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_status_warns_when_a_scope_column_is_gone(
    org, people
):  # pylint: disable=redefined-outer-name
    content = b"email,district,taluka\nmember1@test.com,Pune,Haveli\n"
    draft = upload(people["admin"], "list.csv", content)
    svc.save_draft(people["admin"], draft.id)

    # dbt renamed district in visits; dams is unchanged
    now = {
        ("prod", "visits"): {"district_name": "str", "taluka": "str"},
        ("prod", "dams"): {"district": "str"},
    }
    with patch.object(
        svc.schema_cache, "table_columns", side_effect=lambda _org, s, t: now[(s, t)]
    ):
        changes = svc.get_sheets(org)["column_changes"]

    assert changes == [
        {"table": "prod.visits", "missing": ["district"], "still_filtered_by": ["taluka"]}
    ]


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
def test_table_status_for_the_chart_builder_note(
    org, people
):  # pylint: disable=redefined-outer-name
    draft = upload(people["admin"], "list.csv", b"email,taluka\nmember1@test.com,Haveli\n")
    columns = {
        ("prod", "visits"): {"District": "str", "taluka": "str"},
        ("prod", "dams"): {"district": "str"},
    }

    def status(schema, table):
        return svc.table_status(org, schema, table)

    with patch.object(
        svc.schema_cache, "table_columns", side_effect=lambda _org, s, t: columns[(s, t)]
    ), patch.object(svc, "row_access_on", return_value=True):
        # nothing saved yet: no note
        assert status("prod", "dams")["row_access_on"] is False
        svc.save_draft(people["admin"], draft.id)
        assert status("prod", "visits") == {
            "row_access_on": True,
            "filtered": True,
            "scope_columns": ["taluka"],
        }
        # dams has no taluka column, so Members see it in full
        assert status("prod", "dams")["filtered"] is False

    with patch.object(svc, "row_access_on", return_value=False):
        assert status("prod", "dams") == {
            "row_access_on": False,
            "filtered": False,
            "scope_columns": [],
        }


def test_review_leaves_out_tables_it_cannot_read(
    org, people
):  # pylint: disable=redefined-outer-name
    def no_access_to_dams(client, table_key, column_name):
        if table_key == "prod.dams":
            raise PermissionError("permission denied for table dams")
        return fake_distinct(client, table_key, column_name)

    scope_columns, rows = svc.parse_csv_sheet(b"email,district\nmember1@test.com,Pune\n")
    with patch.object(svc, "_distinct_values", no_access_to_dams):
        _, result = svc.review_sheet(org, scope_columns, rows, FakeClient())

    # dams can't be read, so it is left out instead of failing the upload
    assert result["tables"] == {"prod.visits": ["district"]}
