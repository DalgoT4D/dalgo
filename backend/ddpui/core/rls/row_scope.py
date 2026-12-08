"""Who sees which rows."""

from dataclasses import dataclass
from typing import Optional

from ddpui.auth import orguser_has_permission
from ddpui.core.rls.constants import DRAFT_HEADER, PREVIEW_HEADER, UNRESTRICTED_ROLES
from ddpui.core.rls.exceptions import DraftNotCurrentError, PreviewUserNotFoundError
from ddpui.models.org import Org
from ddpui.models.org_preferences import OrgPreferences
from ddpui.models.org_user import OrgUser
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.utils.feature_flags import get_flag_value_for_orgs


@dataclass(frozen=True)
class RowScope:
    """The rows one person may see; created once per request and passed down."""

    org_id: Optional[int]
    unrestricted: bool
    scope_columns: tuple[str, ...]
    # one dict per rule, e.g. {"district": ["Pune"]}; empty means not on the list
    rows: tuple[dict, ...]


UNRESTRICTED = RowScope(org_id=None, unrestricted=True, scope_columns=(), rows=())


def row_access_on(org: Org) -> bool:
    """Members are filtered only when the feature flag and the org's switch are both on."""
    if not get_flag_value_for_orgs("ROW_ACCESS", [org])[org.id]:
        return False
    return OrgPreferences.objects.filter(org=org, row_access_enabled=True).exists()


def resolve_for_orguser(orguser: OrgUser) -> RowScope:
    """The logged-in person's scope, from the live sheet."""
    org = orguser.org
    if orguser.new_role.slug in UNRESTRICTED_ROLES or not row_access_on(org):
        return _unrestricted(org.id)
    live = _live_sheet(org)
    if live is None:
        return _unrestricted(org.id)
    return _scope_from_sheet(live, orguser)


def resolve_for_external(org: Org) -> RowScope:
    """Someone outside the org, like an alert's outside email: nothing from filtered tables."""
    if not row_access_on(org):
        return _unrestricted(org.id)
    live = _live_sheet(org)
    if live is None:
        return _unrestricted(org.id)
    # the org's scope columns with no rows, so every filtered table returns nothing
    return RowScope(
        org_id=org.id, unrestricted=False, scope_columns=tuple(live.scope_columns), rows=()
    )


def for_request(request) -> RowScope:
    """The scope for this API request; each route creates it once and passes it down."""
    preview_orguser, draft_upload_id = preview_headers(request, request.orguser)
    if preview_orguser is not None:
        return resolve_as_member(preview_orguser, draft_upload_id)
    return resolve_for_orguser(request.orguser)


def preview_headers(request, orguser: OrgUser) -> tuple[Optional[OrgUser], Optional[str]]:
    """The previewed person and draft, honoured only for row access managers with it on."""
    preview_id = request.headers.get(PREVIEW_HEADER)
    if not preview_id or not orguser_has_permission(orguser, "can_manage_row_access"):
        return None, None
    if not row_access_on(orguser.org):
        return None, None
    preview_orguser = None
    if preview_id.isdigit():
        preview_orguser = OrgUser.objects.filter(id=preview_id, org=orguser.org).first()
    if preview_orguser is None:
        raise PreviewUserNotFoundError(preview_id)
    draft_id = request.headers.get(DRAFT_HEADER)
    if draft_id and not draft_id.isdigit():
        raise DraftNotCurrentError(draft_id)
    return preview_orguser, draft_id


def resolve_as_member(orguser: OrgUser, draft_upload_id: Optional[int] = None) -> RowScope:
    """A person's scope as if they were a Member, from the given draft or the live sheet."""
    org = orguser.org
    if draft_upload_id:
        sheet = OrgRlsSheet.objects.filter(
            id=draft_upload_id, org=org, status=OrgRlsSheet.Status.DRAFT
        ).first()
        if sheet is None:
            raise DraftNotCurrentError(draft_upload_id)
    else:
        sheet = _live_sheet(org)
        if sheet is None:
            return _unrestricted(org.id)
    return _scope_from_sheet(sheet, orguser)


def _live_sheet(org: Org) -> Optional[OrgRlsSheet]:
    return OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.LIVE).first()


def _scope_from_sheet(sheet: OrgRlsSheet, orguser: OrgUser) -> RowScope:
    rules = OrgRls.objects.filter(sheet=sheet, orguser=orguser).order_by("id")
    return RowScope(
        org_id=sheet.org_id,
        unrestricted=False,
        scope_columns=tuple(sheet.scope_columns),
        rows=tuple(rule.scope_values for rule in rules),
    )


def _unrestricted(org_id: int) -> RowScope:
    return RowScope(org_id=org_id, unrestricted=True, scope_columns=(), rows=())
