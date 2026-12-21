"""Alerts are worked out per recipient, with each person's own rows."""

from datetime import timedelta

import pytest
from django.utils import timezone

from ddpui.api import alert_api
from ddpui.celeryworkers import alert_tasks
from ddpui.core.alerts import recipient_scope
from ddpui.core.alerts.alert_service import AlertService
from ddpui.core.rls import row_scope
from ddpui.models.alert import Alert, AlertLog
from ddpui.models.org_user import OrgUserGroup, OrgUserGroupMember
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.tests.api_tests.test_user_org_api import mock_request
from ddpui.tests.core.rls.test_chart_scope import (  # pylint: disable=unused-import
    _orguser,
    org,
    seed_db,
)

pytestmark = pytest.mark.django_db

# what the warehouse would return for each person's rows
VALUES = {"all": 2300, "Pune": 80, "Nashik": 140}


def _people(org):  # pylint: disable=redefined-outer-name
    sheet = OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.LIVE, file_name="list.csv", scope_columns=["district"]
    )
    people = {
        "admin": _orguser(org, "admin@test.com", "admin"),
        "member1": _orguser(org, "member1@test.com", "member"),
        "member2": _orguser(org, "member2@test.com", "member"),
    }
    OrgRls.objects.create(
        sheet=sheet, orguser=people["member1"], scope_values={"district": ["Pune"]}
    )
    OrgRls.objects.create(
        sheet=sheet, orguser=people["member2"], scope_values={"district": ["Nashik"]}
    )
    return people


def _alert(org, recipients, condition, channels=("email",)):  # pylint: disable=redefined-outer-name
    return Alert.objects.create(
        org=org,
        name="silt",
        alert_type="metric_threshold",
        condition=condition,
        schedule_cron="* * * * *",
        delivery_channels=list(channels),
        slack_webhook_url="https://hooks.slack.test/x" if "slack" in channels else None,
        message_template="{{current_value}}",
        recipients=recipients,
    )


def _fake_compute(alert, org_warehouse, scope):  # pylint: disable=unused-argument
    if scope.unrestricted:
        return VALUES["all"], "SELECT 1", None
    return VALUES[scope.rows[0]["district"][0]], "SELECT 1", None


def _run(alert, monkeypatch):
    """Runs the alert once and returns the deliveries made: (recipients, with_slack) per call."""
    sent = []
    monkeypatch.setattr(alert_tasks.alert_query, "compute", _fake_compute)
    monkeypatch.setattr(
        alert_tasks.delivery_helpers,
        "deliver_all",
        lambda alert, *, subject, body, recipients, with_slack: sent.append(
            (recipients, with_slack)
        )
        or [],
    )
    now = timezone.now()
    alert_tasks._run_evaluation(alert, scheduled_for=now, evaluated_at=now)
    return sent


def test_each_recipient_gets_their_own_value(
    org, monkeypatch
):  # pylint: disable=redefined-outer-name
    people = _people(org)
    recipients = [{"type": "orguser", "orguser_id": p.id} for p in people.values()]
    alert = _alert(org, recipients, {"operator": "lt", "value": 100})

    sent = _run(alert, monkeypatch)

    # only member1's rows (80) are below 100; the admin's total (2300) and member2's (140) aren't
    assert sent == [([{"type": "orguser", "orguser_id": people["member1"].id}], False)]
    assert sorted(AlertLog.objects.filter(alert=alert).values_list("value", flat=True)) == [
        80,
        140,
        2300,
    ]


def test_group_members_and_outside_emails_get_their_own_scope(
    org,
):  # pylint: disable=redefined-outer-name
    people = _people(org)
    group = OrgUserGroup.objects.create(name="field", org=org, created_by=people["admin"])
    OrgUserGroupMember.objects.create(group=group, orguser=people["member1"])
    alert = _alert(
        org,
        [
            {"type": "user_group", "user_group_id": group.id},
            {"type": "external", "email": "x@ngo.org"},
        ],
        {"operator": "lt", "value": 100},
    )

    groups = recipient_scope.group_recipients_by_scope(alert)

    scope_of = {
        r.get("orguser_id") or r.get("email"): scope
        for scope, recipients in groups
        for r in recipients
    }
    # the group is expanded to its member, who gets their own rows
    assert scope_of[people["member1"].id].rows == ({"district": ["Pune"]},)
    # an outside email sees nothing from filtered tables
    outside = scope_of["x@ngo.org"]
    assert not outside.unrestricted
    assert outside.rows == ()
    assert outside.scope_columns == ("district",)


def test_slack_uses_all_rows(org, monkeypatch):  # pylint: disable=redefined-outer-name
    people = _people(org)
    alert = _alert(
        org,
        [{"type": "orguser", "orguser_id": people["member1"].id}],
        {"operator": "gt", "value": 1000},
        channels=("email", "slack"),
    )

    sent = _run(alert, monkeypatch)

    # member1's 80 doesn't fire; the all-rows 2300 does, and goes to Slack only
    assert sent == [([], True)]


def test_history_shows_each_viewer_only_their_own_runs(
    org, monkeypatch
):  # pylint: disable=redefined-outer-name
    people = _people(org)
    recipients = [{"type": "orguser", "orguser_id": p.id} for p in people.values()]
    alert = _alert(org, recipients, {"operator": "lt", "value": 100})
    # a run from before row access, with no scope saved
    earlier = timezone.now() - timedelta(days=7)
    AlertLog.objects.create(
        alert=alert,
        scheduled_for=earlier,
        evaluated_at=earlier,
        value=2000,
        fired=False,
        alert_snapshot={"name": "silt"},
    )
    _run(alert, monkeypatch)

    admin_scope = row_scope.resolve_for_orguser(people["admin"])
    admin_logs, _ = AlertService.get_log(alert.id, org, scope=admin_scope)
    assert sorted(log.value for log in admin_logs) == [2000, 2300]

    member_logs = alert_api.get_alert_logs(mock_request(people["member1"]), alert.id).data
    assert [log.value for log in member_logs] == [80]
    member_scope = row_scope.resolve_for_orguser(people["member1"])
    assert AlertService.compute_fire_streak(alert, scope=member_scope) == 1
