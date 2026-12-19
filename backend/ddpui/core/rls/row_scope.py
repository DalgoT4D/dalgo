"""Who sees which rows."""

import hmac
from dataclasses import dataclass
from typing import Optional

from django.conf import settings
from django.db.models import Q

from ddpui.auth import orguser_has_permission
from ddpui.core.access.resource_share import _parse_inner_ids
from ddpui.core.rls.constants import (
    DRAFT_HEADER,
    PDF_RENDER_AS_HEADER,
    PDF_RENDER_EXTERNAL,
    PREVIEW_HEADER,
    RENDER_SECRET_HEADER,
    UNRESTRICTED_ROLES,
)
from ddpui.core.rls.exceptions import (
    DraftNotCurrentError,
    PdfRenderUserNotFoundError,
    PreviewUserNotFoundError,
)
from ddpui.models.dashboard import Dashboard
from ddpui.models.org import Org
from ddpui.models.org_preferences import OrgPreferences
from ddpui.models.org_user import OrgUser
from ddpui.models.report import ReportSnapshot
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.models.visualization import Chart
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

# same rule as the public link: no preferences row means the default, sharing allowed
ORG_ALLOWS_PUBLIC_SHARING = Q(org__preferences__allow_public_sharing=True) | Q(
    org__preferences__isnull=True
)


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


def for_dashboard_request(
    request,
    dashboard_id: Optional[int],
    chart_id: Optional[int] = None,
    kpi_id: Optional[int] = None,
    filter_schema_name: Optional[str] = None,
    filter_table_name: Optional[str] = None,
    filter_column_name: Optional[str] = None,
) -> RowScope:
    """All rows for what is on a public dashboard, as anyone can see it; else for_request."""
    public_dashboard = get_public_dashboard(request.orguser.org, dashboard_id)
    if public_dashboard is not None:
        if chart_id is not None and is_chart_on_dashboard(public_dashboard, chart_id):
            return _unrestricted(public_dashboard.org_id)
        if kpi_id is not None and is_kpi_on_dashboard(public_dashboard, kpi_id):
            return _unrestricted(public_dashboard.org_id)
        if filter_column_name is not None and is_filter_column_on_dashboard(
            public_dashboard, filter_schema_name, filter_table_name, filter_column_name
        ):
            return _unrestricted(public_dashboard.org_id)
    return for_request(request)


def for_dashboard_chart_query(
    request,
    dashboard_id: Optional[int],
    chart_id: Optional[int],
    schema_name: Optional[str],
    table_name: Optional[str],
) -> RowScope:
    """for_dashboard_request for a query sent by the browser, only if it is on the chart's table."""
    if dashboard_id is None or not is_query_on_chart_table(
        request.orguser.org, chart_id, schema_name, table_name
    ):
        return for_request(request)
    return for_dashboard_request(request, dashboard_id, chart_id=chart_id)


def for_report_request(
    request,
    snapshot_id: Optional[int],
    filter_schema_name: Optional[str] = None,
    filter_table_name: Optional[str] = None,
    filter_column_name: Optional[str] = None,
) -> RowScope:
    """All rows for a public report, as anyone with its link sees it; else for_request.

    Report data is built from the snapshot's frozen configs, so every chart and KPI on it
    is unlocked. A filter's values are unlocked only for the report's own filter columns.
    """
    public_report = get_public_report(request.orguser.org, snapshot_id)
    if public_report is None:
        return for_request(request)
    if filter_column_name is not None and not is_filter_column_on_report(
        public_report, filter_schema_name, filter_table_name, filter_column_name
    ):
        return for_request(request)
    return _unrestricted(public_report.org_id)


def report_pdf_render_as(snapshot: ReportSnapshot, orguser: OrgUser) -> Optional[str]:
    """pdf_render_as for exporting a report: a public report renders with all rows."""
    if get_public_report(snapshot.org, snapshot.id) is not None:
        return None
    return pdf_render_as(snapshot.org, orguser)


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


def has_valid_render_secret(request) -> bool:
    """True only for our own server-side PDF render, which carries RENDER_SECRET."""
    sent = request.headers.get(RENDER_SECRET_HEADER)
    expected = getattr(settings, "RENDER_SECRET", None)
    return bool(sent and expected and hmac.compare_digest(sent, expected))


def pdf_render_as(org: Org, orguser: Optional[OrgUser]) -> Optional[str]:
    """Who a PDF render is for: None for full access, else an orguser id or "external"."""
    if orguser is None:
        return None if resolve_for_external(org).unrestricted else PDF_RENDER_EXTERNAL
    return None if resolve_for_orguser(orguser).unrestricted else str(orguser.id)


def for_pdf_render(request, org: Org) -> RowScope:
    """Scope for a public report request: the person a PDF render is for, else all rows."""
    render_as = request.headers.get(PDF_RENDER_AS_HEADER)
    # a public link, or a full-access render; the header is trusted only with our secret
    if not render_as or not has_valid_render_secret(request):
        return UNRESTRICTED
    if render_as == PDF_RENDER_EXTERNAL:
        return resolve_for_external(org)
    orguser = None
    if render_as.isdigit():
        orguser = (
            OrgUser.objects.filter(id=render_as, org=org).select_related("org", "new_role").first()
        )
    if orguser is None:
        raise PdfRenderUserNotFoundError(render_as)
    return resolve_for_orguser(orguser)


def get_public_dashboard(org: Org, dashboard_id: Optional[int]) -> Optional[Dashboard]:
    """The dashboard, if it is public and the org allows public sharing; otherwise None."""
    if dashboard_id is None:
        return None
    return Dashboard.objects.filter(
        ORG_ALLOWS_PUBLIC_SHARING, org=org, id=dashboard_id, is_public=True
    ).first()


def get_public_report(org: Org, snapshot_id: Optional[int]) -> Optional[ReportSnapshot]:
    """The report, if it is public and the org allows public sharing; otherwise None."""
    if snapshot_id is None:
        return None
    return ReportSnapshot.objects.filter(
        ORG_ALLOWS_PUBLIC_SHARING, org=org, id=snapshot_id, is_public=True
    ).first()


def is_filter_column_on_report(
    snapshot: ReportSnapshot, schema_name: str, table_name: str, column_name: str
) -> bool:
    return any(
        f.get("schema_name") == schema_name
        and f.get("table_name") == table_name
        and f.get("column_name") == column_name
        for f in (snapshot.frozen_dashboard or {}).get("filters") or []
    )


def is_chart_on_dashboard(dashboard: Dashboard, chart_id: int) -> bool:
    return chart_id in _parse_inner_ids(dashboard.tabs)["chart_ids"]


def is_kpi_on_dashboard(dashboard: Dashboard, kpi_id: int) -> bool:
    return kpi_id in _parse_inner_ids(dashboard.tabs)["kpi_ids"]


def is_filter_column_on_dashboard(
    dashboard: Dashboard, schema_name: str, table_name: str, column_name: str
) -> bool:
    return dashboard.filters.filter(
        schema_name=schema_name, table_name=table_name, column_name=column_name
    ).exists()


def is_query_on_chart_table(
    org: Org, chart_id: Optional[int], schema_name: Optional[str], table_name: Optional[str]
) -> bool:
    if chart_id is None:
        return False
    return Chart.objects.filter(
        org=org, id=chart_id, schema_name=schema_name, table_name=table_name
    ).exists()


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
