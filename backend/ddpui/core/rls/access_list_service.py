"""Access list upload: parse, review, store as draft, save, discard, template."""

import csv
import difflib
import io
from collections import defaultdict
from typing import Optional

from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import IntegrityError, transaction
from django.utils import timezone
from sqlalchemy import column, distinct, select, table

from ddpui.core.rls.exceptions import (
    AccessListBlockedError,
    DraftExistsError,
    DraftNotCurrentError,
)
from ddpui.core.access.access_control import get_user_access_map
from ddpui.core.access.resource_share import _parse_inner_ids
from ddpui.core.orguserfunctions import invite_user_to_org
from ddpui.models.dashboard import Dashboard
from ddpui.models.metric import KPI
from ddpui.models.org import Org, OrgWarehouse
from ddpui.models.visualization import Chart
from ddpui.models.org_user import Invitation, NewInvitationSchema, OrgUser
from ddpui.models.resource_share import ResourceType
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.models.role_based_access import Role, RoleSlug
from ddpui.utils.custom_logger import CustomLogger
from ddpui.utils.warehouse.client.warehouse_factory import WarehouseFactory

logger = CustomLogger("ddpui.core.rls")

EVERY_VALUE = "*"
# first template's placeholder columns; the admin renames them to warehouse column names
TEMPLATE_COLUMNS = ["column1", "column2"]
# distinct values read per table column; enough for district/taluka/id style columns
MAX_VALUES_PER_COLUMN = 50000
# longest list shown for a single warning or info item
MAX_ITEMS_SHOWN = 50
SYSTEM_SCHEMAS = {"information_schema", "pg_catalog", "pg_toast"}


# ---------------------------------------------------------------------------
# Parse


def _parse_cell(raw: Optional[str]):
    """'*' → '*', '' → [], 'Pune; Nashik' → ['Pune', 'Nashik']."""
    value = (raw or "").strip()
    if value == EVERY_VALUE:
        return EVERY_VALUE
    return [part.strip() for part in value.split(";") if part.strip()]


def parse_csv(content: bytes) -> tuple[list[str], list[tuple[str, dict]]]:
    """Returns (scope_columns, [(email, {column: values})]); emails are lowercased and trimmed."""
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError as err:
        raise AccessListBlockedError(
            [{"message": "The file is not a CSV saved as UTF-8 text"}]
        ) from err

    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if not header or not any(h.strip() for h in header):
        raise AccessListBlockedError([{"message": "The file is empty"}])

    names = [h.strip().lower() for h in header]
    errors = []
    duplicates = sorted({n for n in names if names.count(n) > 1 and n})
    if duplicates:
        errors.append({"message": f"Duplicate columns: {', '.join(duplicates)}"})
    if "" in names:
        errors.append({"message": "A column has no name"})
    if "email" not in names:
        errors.append({"message": "The file has no 'email' column"})
    scope_columns = [n for n in names if n and n != "email"]
    if not scope_columns:
        errors.append({"message": "Add at least one access column next to 'email'"})
    if errors:
        raise AccessListBlockedError(errors)

    rows = []
    for line_no, cells in enumerate(reader, start=2):
        if not any(c.strip() for c in cells):
            continue
        record = dict(zip(names, cells))
        email = (record.get("email") or "").strip().lower()
        try:
            validate_email(email)
        except ValidationError:
            errors.append({"message": f"Row {line_no}: '{email}' is not an email"})
            continue
        rows.append((email, {c: _parse_cell(record.get(c)) for c in scope_columns}))

    if not rows and not errors:
        errors.append({"message": "The file has no rows"})
    if errors:
        raise AccessListBlockedError(errors[:MAX_ITEMS_SHOWN])
    return scope_columns, rows


# ---------------------------------------------------------------------------
# Warehouse lookups


def _tables_with_columns(warehouse_client, scope_columns: list[str]) -> dict[str, dict[str, str]]:
    """{"schema.table": {scope_column: column name as spelled in the table}} for tables with any scope column."""
    inspector = warehouse_client.inspect_obj
    wanted = set(scope_columns)
    found = {}
    for schema in inspector.get_schema_names():
        if schema.lower() in SYSTEM_SCHEMAS or schema.lower().startswith("pg_"):
            continue
        names = inspector.get_table_names(schema=schema) + inspector.get_view_names(schema=schema)
        for name in names:
            try:
                cols = inspector.get_columns(table_name=name, schema=schema)
            except Exception:  # pylint: disable=broad-except
                logger.warning(f"could not read columns of {schema}.{name}")
                continue
            matched = {c["name"].lower(): c["name"] for c in cols if c["name"].lower() in wanted}
            if matched:
                found[f"{schema}.{name}"] = matched
    return found


def _distinct_values(warehouse_client, table_key: str, column_name: str) -> list[str]:
    schema, name = table_key.split(".", 1)
    stmt = (
        select(distinct(column(column_name)).label("v"))
        .select_from(table(name, schema=schema))
        .limit(MAX_VALUES_PER_COLUMN)
    )
    return [str(r["v"]) for r in warehouse_client.execute(stmt) if r["v"] is not None]


def _norm(value: str) -> str:
    return " ".join(str(value).split()).lower()


# ---------------------------------------------------------------------------
# Review


def _dashboard_tables(org: Org) -> list[tuple[Dashboard, list[str]]]:
    """Each dashboard with the "schema.table" of every chart and KPI on it (lowercased)."""
    chart_tables = {
        c.id: f"{c.schema_name}.{c.table_name}".lower() for c in Chart.objects.filter(org=org)
    }
    kpi_tables = {
        k.id: f"{k.metric.schema_name}.{k.metric.table_name}".lower()
        for k in KPI.objects.filter(org=org).select_related("metric")
    }
    result = []
    for dashboard in Dashboard.objects.filter(org=org).order_by("title"):
        inner = _parse_inner_ids(dashboard.tabs)
        on_tables = [chart_tables.get(i) for i in inner["chart_ids"]] + [
            kpi_tables.get(i) for i in inner["kpi_ids"]
        ]
        result.append((dashboard, [t for t in on_tables if t]))
    return result


def _dashboards_affected(org: Org, filtered_tables: set[str]) -> list[dict]:
    """Dashboards with at least one chart or KPI on a filtered table."""
    affected = []
    for dashboard, on_tables in _dashboard_tables(org):
        filtered = sum(1 for t in on_tables if t in filtered_tables)
        if filtered:
            affected.append(
                {
                    "id": dashboard.id,
                    "title": dashboard.title,
                    "filtered": filtered,
                    "not_filtered": len(on_tables) - filtered,
                }
            )
    return affected


def review(org: Org, scope_columns, rows, warehouse_client) -> tuple[list[tuple], dict]:
    """Compares the sheet with the warehouse; returns cleaned rows and the review_result.

    Raises AccessListBlockedError when a column is in no table.
    """
    tables = _tables_with_columns(warehouse_client, scope_columns)

    missing = [c for c in scope_columns if not any(c in cols for cols in tables.values())]
    if missing:
        raise AccessListBlockedError(
            [{"message": f"Column '{c}' is not in any table"} for c in missing]
        )

    # real values, per table and across tables, keyed by normalised value → data spelling
    table_values: dict[str, dict[str, dict[str, str]]] = defaultdict(dict)
    all_values: dict[str, dict[str, str]] = defaultdict(dict)
    for table_key, cols in tables.items():
        for scope_col, actual in cols.items():
            values = {}
            for v in _distinct_values(warehouse_client, table_key, actual):
                values.setdefault(_norm(v), v)
            table_values[table_key][scope_col] = values
            for k, v in values.items():
                all_values[scope_col].setdefault(k, v)

    # link emails to people in this org
    orgusers = {
        ou.user.email.lower(): ou
        for ou in OrgUser.objects.filter(org=org).select_related("user", "new_role")
    }

    cleaned = []
    not_found = []
    blanks = []
    everything = []
    listed: dict[str, set] = defaultdict(set)
    star_columns = set()
    partial_columns = set()
    for email, values in rows:
        clean = {}
        for col, val in values.items():
            if val == EVERY_VALUE:
                star_columns.add(col)
                clean[col] = EVERY_VALUE
                continue
            if not val:
                blanks.append({"email": email, "column": col})
                clean[col] = []
                continue
            partial_columns.add(col)
            out = []
            for typed in val:
                match = all_values[col].get(_norm(typed))
                if match is not None:
                    out.append(match)
                    listed[col].add(_norm(typed))
                else:
                    out.append(typed)
                    close = difflib.get_close_matches(typed, list(all_values[col].values()), n=1)
                    not_found.append(
                        {
                            "email": email,
                            "column": col,
                            "value": typed,
                            "did_you_mean": close[0] if close else None,
                        }
                    )
            clean[col] = out
        if all(v == EVERY_VALUE for v in clean.values()):
            everything.append(email)
        cleaned.append((email, orgusers.get(email), clean))

    on_list = {email for email, _ in rows}
    members_missing = sorted(
        email
        for email, ou in orgusers.items()
        if ou.new_role and ou.new_role.slug == RoleSlug.MEMBER and email not in on_list
    )
    to_invite = sorted(email for email in on_list if email not in orgusers)
    # admins and analysts are never filtered, so their rows have no effect
    admins_listed = sorted(
        email
        for email in on_list
        if email in orgusers
        and orgusers[email].new_role
        and orgusers[email].new_role.slug != RoleSlug.MEMBER
    )

    # a table whose column never matches the listed values, though other tables do
    same_named = []
    for table_key, cols in table_values.items():
        for col, values in cols.items():
            if listed[col] and not (listed[col] & values.keys()):
                if any(listed[col] & other.get(col, {}).keys() for other in table_values.values()):
                    same_named.append({"table": table_key, "column": col})

    # tables that lack a column some people are scoped by
    partial = []
    for col in sorted(partial_columns):
        lacking = sorted(t for t, cols in tables.items() if col not in cols)
        if lacking:
            partial.append({"column": col, "tables": lacking[:MAX_ITEMS_SHOWN]})

    # values in the data that nobody is given
    unassigned = []
    for col in scope_columns:
        if col in star_columns:
            continue
        values = sorted(v for k, v in all_values[col].items() if k not in listed[col])
        if values:
            unassigned.append(
                {"column": col, "values": values[:MAX_ITEMS_SHOWN], "count": len(values)}
            )

    def item(kind, entries):
        return {"kind": kind, "count": len(entries), "items": entries[:MAX_ITEMS_SHOWN]}

    warnings = [
        w
        for w in [
            item("admins_on_sheet", admins_listed),
            item("members_not_on_sheet", members_missing),
            item("will_be_invited", to_invite),
            item("values_not_found", not_found),
            item("blank_cells", blanks),
            item("column_never_matches", same_named),
        ]
        if w["count"]
    ]
    info = [
        i
        for i in [
            item("tables_missing_column", partial),
            item("sees_everything", everything),
            item("values_given_to_nobody", unassigned),
        ]
        if i["count"]
    ]
    members_scoped = sum(
        1
        for email in on_list
        if orgusers.get(email) and orgusers[email].new_role.slug == RoleSlug.MEMBER
    )
    review_result = {
        "warnings": warnings,
        "info": info,
        "tables": {t: sorted(cols) for t, cols in sorted(tables.items())},
        "dashboards": _dashboards_affected(org, {t.lower() for t in tables}),
        "counts": {"people": len(on_list), "members_scoped": members_scoped},
    }
    return cleaned, review_result


# ---------------------------------------------------------------------------
# Draft, save, discard


def _current_draft(org: Org):
    return (
        OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.DRAFT)
        .select_related("uploaded_by__user")
        .first()
    )


def _draft_exists_error(draft) -> DraftExistsError:
    who = draft.uploaded_by.user.email if draft.uploaded_by else "Someone"
    return DraftExistsError(who, draft.uploaded_at)


def upload_draft(
    orguser: OrgUser, file_name: str, content: bytes, replace_upload_id: Optional[int] = None
) -> OrgRlsSheet:
    """Parse and review the file, then store it as the org's draft, replacing replace_upload_id."""
    org = orguser.org
    existing = _current_draft(org)
    if replace_upload_id is not None:
        if not existing or existing.id != replace_upload_id:
            raise DraftNotCurrentError(replace_upload_id)
    elif existing:
        raise _draft_exists_error(existing)

    if not (file_name or "").lower().endswith(".csv"):
        raise AccessListBlockedError([{"message": "Only .csv files can be uploaded"}])

    scope_columns, rows = parse_csv(content)
    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    warehouse_client = WarehouseFactory.get_warehouse_client(org_warehouse)
    cleaned, review_result = review(org, scope_columns, rows, warehouse_client)

    try:
        with transaction.atomic():
            # the old draft goes only once the new file has passed, in the same transaction
            if replace_upload_id is not None:
                deleted, _ = OrgRlsSheet.objects.filter(
                    id=replace_upload_id, org=org, status=OrgRlsSheet.Status.DRAFT
                ).delete()
                if deleted == 0:
                    raise DraftNotCurrentError(replace_upload_id)
            draft = OrgRlsSheet.objects.create(
                org=org,
                status=OrgRlsSheet.Status.DRAFT,
                file_name=file_name.rsplit("/", 1)[-1][:255],
                scope_columns=scope_columns,
                review_result=review_result,
                uploaded_by=orguser,
            )
            OrgRls.objects.bulk_create(
                [
                    OrgRls(
                        sheet=draft,
                        orguser=ou,
                        email=None if ou else email,
                        scope_values=values,
                    )
                    for email, ou, values in cleaned
                ]
            )
    except IntegrityError as err:
        existing = _current_draft(org)
        if existing:
            raise _draft_exists_error(existing) from err
        raise
    return draft


def save_draft(orguser: OrgUser, upload_id: int) -> list[str]:
    """Make the draft live and invite people not in the org; returns the emails invited."""
    org = orguser.org
    with transaction.atomic():
        OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.LIVE).delete()
        updated = OrgRlsSheet.objects.filter(
            id=upload_id, org=org, status=OrgRlsSheet.Status.DRAFT
        ).update(status=OrgRlsSheet.Status.LIVE, saved_by=orguser, saved_at=timezone.now())
        if updated == 0:
            raise DraftNotCurrentError(upload_id)
    # after the commit, so a failed save sends no emails
    return invite_people_on_list(org, upload_id, orguser)


def invite_people_on_list(org: Org, upload_id: int, inviter: OrgUser) -> list[str]:
    """Invite, as Members, everyone on the list who isn't in the org yet."""
    emails = sorted(
        set(
            OrgRls.objects.filter(
                sheet_id=upload_id, sheet__org=org, orguser__isnull=True
            ).values_list("email", flat=True)
        )
    )
    # a pending invite would be emailed again on every save
    pending = {
        e.lower()
        for e in Invitation.objects.filter(invited_in_org=org).values_list(
            "invited_email", flat=True
        )
    }
    member_role = Role.objects.get(slug=RoleSlug.MEMBER)

    invited = []
    for email in emails:
        if email in pending:
            continue
        _, error = invite_user_to_org(
            org,
            inviter,
            NewInvitationSchema(invited_email=email, invited_role_uuid=member_role.uuid),
        )
        if error:
            logger.warning(f"access list invite to {email} failed: {error}")
            continue
        invited.append(email)
        # an existing Dalgo user is added to the org at once
        new_orguser = OrgUser.objects.filter(org=org, user__email__iexact=email).first()
        if new_orguser:
            link_rows_to_orguser(org, email, new_orguser)
    return invited


def link_rows_to_orguser(org: Org, email: str, orguser: OrgUser) -> None:
    """Point this person's access list rows at their account once they are in the org."""
    OrgRls.objects.filter(sheet__org=org, orguser__isnull=True, email__iexact=email).update(
        orguser=orguser, email=None
    )


def discard_draft(orguser: OrgUser, upload_id: int) -> None:
    """Delete the draft and its rows if it is still the org's draft."""
    org = orguser.org
    deleted, _ = OrgRlsSheet.objects.filter(
        id=upload_id, org=org, status=OrgRlsSheet.Status.DRAFT
    ).delete()
    if deleted == 0:
        raise DraftNotCurrentError(upload_id)


def _upload_summary(upload: Optional[OrgRlsSheet]) -> Optional[dict]:
    if upload is None:
        return None
    return {
        "upload_id": upload.id,
        "file_name": upload.file_name,
        "scope_columns": upload.scope_columns,
        "review_result": upload.review_result,
        "uploaded_by": upload.uploaded_by.user.email if upload.uploaded_by else None,
        "uploaded_at": upload.uploaded_at.isoformat(),
        "saved_by": upload.saved_by.user.email if upload.saved_by else None,
        "saved_at": upload.saved_at.isoformat() if upload.saved_at else None,
        "rows": [
            {
                "id": row.id,
                "email": row.orguser.user.email if row.orguser else row.email,
                "joined": row.orguser_id is not None,
                "scope_values": row.scope_values,
            }
            for row in upload.rows.select_related("orguser__user").order_by("id")
        ],
    }


def get_status(org: Org) -> dict:
    """The live list and the draft, for the Row access page."""
    uploads = {
        u.status: u
        for u in OrgRlsSheet.objects.filter(org=org).select_related(
            "uploaded_by__user", "saved_by__user"
        )
    }
    return {
        "live": _upload_summary(uploads.get(OrgRlsSheet.Status.LIVE)),
        "draft": _upload_summary(uploads.get(OrgRlsSheet.Status.DRAFT)),
    }


def _person_status(scope_rows: list[dict]) -> str:
    """everything: a row with * on every column; nothing: every row has a blank column."""
    if not scope_rows:
        return "not_on_list"
    if any(all(v == EVERY_VALUE for v in row.values()) for row in scope_rows):
        return "everything"
    if all(any(v == [] for v in row.values()) for row in scope_rows):
        return "nothing"
    return "partial"


def member_list(org: Org, upload_id: int) -> list[dict]:
    """Per person on the upload (plus Members missing from it): scope, status, tables, dashboards."""
    upload = OrgRlsSheet.objects.filter(id=upload_id, org=org).first()
    if upload is None:
        raise DraftNotCurrentError(upload_id)
    filtered_tables = {
        t.lower(): cols for t, cols in upload.review_result.get("tables", {}).items()
    }
    dashboard_tables = _dashboard_tables(org)
    dashboards = [d for d, _ in dashboard_tables]

    people: dict[str, dict] = {}
    for row in upload.rows.select_related("orguser__user", "orguser__new_role").order_by("id"):
        key = f"u{row.orguser_id}" if row.orguser_id else f"e{row.email}"
        person = people.setdefault(key, {"orguser": row.orguser, "email": row.email, "rows": []})
        person["rows"].append(row.scope_values)
    on_list_ids = {p["orguser"].id for p in people.values() if p["orguser"]}
    for member in OrgUser.objects.filter(org=org, new_role__slug=RoleSlug.MEMBER).select_related(
        "user", "new_role"
    ):
        if member.id not in on_list_ids:
            people[f"u{member.id}"] = {"orguser": member, "email": None, "rows": []}

    result = []
    for person in people.values():
        orguser = person["orguser"]
        entry = {
            "key": f"u{orguser.id}" if orguser else f"e{person['email']}",
            "email": orguser.user.email if orguser else person["email"],
            "name": (
                f"{orguser.user.first_name} {orguser.user.last_name}".strip() if orguser else ""
            ),
            "role": orguser.new_role.slug if orguser and orguser.new_role else "member",
            "joined": orguser is not None,
            "scope_rows": person["rows"],
            "status": _person_status(person["rows"]),
            "tables": [],
            "dashboards": [],
        }
        if orguser:
            levels = get_user_access_map(orguser, ResourceType.DASHBOARD, dashboards)
            seen_tables = set()
            for dashboard, on_tables in dashboard_tables:
                if levels.get(dashboard.id) is None:
                    continue
                entry["dashboards"].append(
                    {
                        "id": dashboard.id,
                        "title": dashboard.title,
                        "scoped": any(t in filtered_tables for t in on_tables),
                    }
                )
                seen_tables.update(on_tables)
            entry["tables"] = [
                {"table": t, "filtered_by": filtered_tables.get(t, [])} for t in sorted(seen_tables)
            ]
        result.append(entry)
    return sorted(result, key=lambda p: (p["status"] != "nothing", p["email"]))


# ---------------------------------------------------------------------------
# Template


def _format_cell(value) -> str:
    if value == EVERY_VALUE:
        return EVERY_VALUE
    return "; ".join(value or [])


def build_template(org: Org) -> str:
    """CSV: the live list's rows, then a blank row for every Member not on it."""
    live = OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.LIVE).first()
    scope_columns = live.scope_columns if live else TEMPLATE_COLUMNS

    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["email"] + scope_columns)

    on_list = set()
    if live:
        for row in live.rows.select_related("orguser__user").order_by("id"):
            email = row.orguser.user.email if row.orguser else row.email
            on_list.add(email.lower())
            writer.writerow(
                [email] + [_format_cell(row.scope_values.get(c)) for c in scope_columns]
            )

    members = OrgUser.objects.filter(org=org, new_role__slug=RoleSlug.MEMBER).select_related("user")
    for member in members.order_by("user__email"):
        if member.user.email.lower() not in on_list:
            writer.writerow([member.user.email] + [""] * len(scope_columns))
    return out.getvalue()
