"""Row access for alerts: each group of recipients gets its own value and log,
and each viewer sees only the logs for their own rows."""

from django.db.models import Q

from ddpui.core.rls import row_scope
from ddpui.core.rls.row_scope import UNRESTRICTED, RowScope
from ddpui.models.alert import Alert
from ddpui.models.org_user import OrgUser, OrgUserGroupMember


def _expand_user_groups(alert: Alert) -> list[dict]:
    """Recipients with each user group replaced by its members, each person once."""
    recipients = []
    seen = set()
    for r in alert.recipients or []:
        if r.get("type") == "user_group":
            members = OrgUserGroupMember.objects.filter(
                group_id=r.get("user_group_id"), group__org=alert.org, orguser__isnull=False
            ).values_list("orguser_id", flat=True)
            entries = [{"type": "orguser", "orguser_id": orguser_id} for orguser_id in members]
        else:
            entries = [r]
        for entry in entries:
            key = (entry.get("type"), entry.get("orguser_id") or (entry.get("email") or "").lower())
            if key not in seen:
                seen.add(key)
                recipients.append(entry)
    return recipients


def _scope_for(recipient: dict, alert: Alert) -> RowScope:
    if recipient.get("type") == "orguser":
        orguser = (
            OrgUser.objects.filter(id=recipient.get("orguser_id"), org=alert.org)
            .select_related("org", "new_role")
            .first()
        )
        if orguser is not None:
            return row_scope.resolve_for_orguser(orguser)
    # an outside email, or someone who left the org: nothing from filtered tables
    return row_scope.resolve_for_external(alert.org)


def log_scope(scope: RowScope) -> dict:
    """The rows an evaluation ran over, stored in its AlertLog snapshot."""
    return {"unrestricted": scope.unrestricted, "rows": list(scope.rows)}


def logs_seen_by(scope: RowScope) -> Q:
    """AlertLog filter for one viewer: only the evaluations that ran over their rows."""
    if scope.unrestricted:
        # logs from before row access have no scope and ran over all rows
        return Q(alert_snapshot__scope__unrestricted=True) | ~Q(alert_snapshot__has_key="scope")
    return Q(alert_snapshot__scope=log_scope(scope))


def group_recipients_by_scope(alert: Alert) -> list[tuple[RowScope, list[dict]]]:
    """Recipients grouped by scope; one all-rows group with everyone when row access is off."""
    if not row_scope.row_access_on(alert.org):
        return [(UNRESTRICTED, list(alert.recipients or []))]
    groups: list[tuple[RowScope, list[dict]]] = []
    for recipient in _expand_user_groups(alert):
        scope = _scope_for(recipient, alert)
        # people with the same rows share one query
        for group_scope, people in groups:
            if group_scope == scope:
                people.append(recipient)
                break
        else:
            groups.append((scope, [recipient]))
    return groups
