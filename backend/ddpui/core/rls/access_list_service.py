"""Access list upload: parse, review, store as draft, save, discard, template."""

import csv
import difflib
import io
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Optional, Union

from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import IntegrityError, transaction
from django.utils import timezone
from sqlalchemy import column, distinct, select, table

from ddpui.core.rls import audit_log, schema_cache
from ddpui.core.rls.constants import EVERY_VALUE
from ddpui.core.rls.row_scope import row_access_on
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
from ddpui.models.org_preferences import OrgPreferences
from ddpui.models.visualization import Chart
from ddpui.models.org_user import Invitation, NewInvitationSchema, OrgUser
from ddpui.models.resource_share import ResourceType
from ddpui.models.rls import OrgRls, OrgRlsSheet
from ddpui.models.role_based_access import Role, RoleSlug
from ddpui.utils.custom_logger import CustomLogger
from ddpui.utils.warehouse.client.warehouse_factory import WarehouseFactory

logger = CustomLogger("ddpui.core.rls")

# first template's placeholder columns; the admin renames them to warehouse column names
TEMPLATE_COLUMNS = ["column1", "column2"]
# distinct values read per table column; enough for district/taluka/id style columns
MAX_VALUES_PER_COLUMN = 50000
# longest list shown for a single warning or info item
MAX_ITEMS_SHOWN = 50
SYSTEM_SCHEMAS = {"information_schema", "pg_catalog", "pg_toast"}
# review warnings that depend only on who is in the org, in the order they are shown
PEOPLE_CHECKS = ("admins_on_sheet", "members_not_on_sheet", "will_be_invited")


# ---------------------------------------------------------------------------
# Parse


def _parse_cell(raw: Optional[str]):
    """'*' → '*', '' → [], 'Pune; Nashik' → ['Pune', 'Nashik']."""
    value = (raw or "").strip()
    if value == EVERY_VALUE:
        return EVERY_VALUE
    return [part.strip() for part in value.split(";") if part.strip()]


def parse_csv_sheet(
    content: bytes,
) -> tuple[list[str], list[tuple[str, dict[str, Union[str, list[str]]]]]]:
    """Returns (scope_columns, [(email, {column: values})]); emails are lowercased and trimmed."""
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError as err:
        raise AccessListBlockedError(
            [{"message": "The file is not a CSV saved as UTF-8 text"}]
        ) from err

    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if not header or not any(column_name.strip() for column_name in header):
        raise AccessListBlockedError([{"message": "The file is empty"}])

    names = [column_name.strip().lower() for column_name in header]
    errors = []
    duplicates = sorted({name for name in names if name and names.count(name) > 1})
    if duplicates:
        errors.append({"message": f"Duplicate columns: {', '.join(duplicates)}"})
    if "" in names:
        errors.append({"message": "A column has no name"})
    if "email" not in names:
        errors.append({"message": "The file has no 'email' column"})
    scope_columns = [name for name in names if name and name != "email"]
    if not scope_columns:
        errors.append({"message": "Add at least one access column next to 'email'"})
    if errors:
        raise AccessListBlockedError(errors)

    rows: list[tuple[str, dict[str, Union[str, list[str]]]]] = []
    for line_no, cells in enumerate(reader, start=2):
        if not any(cell.strip() for cell in cells):
            continue
        record = dict(zip(names, cells))
        email = (record.get("email") or "").strip().lower()
        try:
            validate_email(email)
        except ValidationError:
            errors.append({"message": f"Row {line_no}: '{email}' is not an email"})
            continue
        rows.append(
            (
                email,
                {
                    scope_column: _parse_cell(record.get(scope_column))
                    for scope_column in scope_columns
                },
            )
        )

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
        table_names = inspector.get_table_names(schema=schema) + inspector.get_view_names(
            schema=schema
        )
        for table_name in table_names:
            # BigQuery with no default dataset lists tables as "dataset.table"
            table_name = table_name.removeprefix(f"{schema}.")
            try:
                table_columns = inspector.get_columns(table_name=table_name, schema=schema)
            except Exception:  # pylint: disable=broad-except
                logger.warning(f"could not read columns of {schema}.{table_name}")
                continue
            matched = {
                table_column["name"].lower(): table_column["name"]
                for table_column in table_columns
                if table_column["name"].lower() in wanted
            }
            if matched:
                found[f"{schema}.{table_name}"] = matched
    return found


def _distinct_values(warehouse_client, table_key: str, column_name: str) -> list[str]:
    schema, table_name = table_key.split(".", 1)
    query = (
        select(distinct(column(column_name)).label("value"))
        .select_from(table(table_name, schema=schema))
        .limit(MAX_VALUES_PER_COLUMN)
    )
    return [
        str(row["value"]) for row in warehouse_client.execute(query) if row["value"] is not None
    ]


def _norm(value: str) -> str:
    return " ".join(str(value).split()).lower()


# ---------------------------------------------------------------------------
# Review


def _dashboard_tables(org: Org) -> list[tuple[Dashboard, list[str]]]:
    """Each dashboard with the "schema.table" of every chart and KPI on it (lowercased)."""
    chart_tables = {
        chart.id: f"{chart.schema_name}.{chart.table_name}".lower()
        for chart in Chart.objects.filter(org=org)
    }
    kpi_tables = {
        kpi.id: f"{kpi.metric.schema_name}.{kpi.metric.table_name}".lower()
        for kpi in KPI.objects.filter(org=org).select_related("metric")
    }
    result = []
    for dashboard in Dashboard.objects.filter(org=org).order_by("title"):
        inner_ids = _parse_inner_ids(dashboard.tabs)
        tables_of_dashboard = [
            chart_tables.get(chart_id) for chart_id in inner_ids["chart_ids"]
        ] + [kpi_tables.get(kpi_id) for kpi_id in inner_ids["kpi_ids"]]
        result.append((dashboard, [table_key for table_key in tables_of_dashboard if table_key]))
    return result


def _dashboards_affected(dashboard_tables: list, filtered_tables: set[str]) -> list[dict]:
    """Dashboards with a chart or KPI, scoped when any of them is on a filtered table."""
    return [
        {
            "id": dashboard.id,
            "title": dashboard.title,
            "scoped": any(table_key in filtered_tables for table_key in tables_of_dashboard),
        }
        for dashboard, tables_of_dashboard in dashboard_tables
        if tables_of_dashboard
    ]


def _review_item(kind: str, entries: list) -> dict:
    return {"kind": kind, "count": len(entries), "items": entries[:MAX_ITEMS_SHOWN]}


def _orgusers_by_email(org: Org) -> dict[str, OrgUser]:
    return {
        orguser.user.email.lower(): orguser
        for orguser in OrgUser.objects.filter(org=org).select_related("user", "new_role")
    }


def _pending_invite_emails(org: Org) -> set[str]:
    """Emails invited to the org who haven't joined yet."""
    return {
        invited_email.lower()
        for invited_email in Invitation.objects.filter(invited_in_org=org).values_list(
            "invited_email", flat=True
        )
    }


def _people_checks(
    orgusers: dict[str, OrgUser], pending_invites: set[str], emails_on_sheet: set[str]
) -> dict:
    """Checks that depend only on who is in or invited to the org, so they're redone on page load."""

    def role_slug(email):
        orguser = orgusers.get(email)
        return orguser.new_role.slug if orguser and orguser.new_role else None

    return {
        # admins and analysts are never filtered, so their rows have no effect
        "admins_on_sheet": sorted(
            email
            for email in emails_on_sheet
            if role_slug(email) is not None and role_slug(email) != RoleSlug.MEMBER
        ),
        "members_not_on_sheet": sorted(
            email
            for email in orgusers
            if role_slug(email) == RoleSlug.MEMBER and email not in emails_on_sheet
        ),
        # someone already invited by hand isn't invited again on save
        "will_be_invited": sorted(
            email
            for email in emails_on_sheet
            if email not in orgusers and email not in pending_invites
        ),
        # Members in Dalgo who are on the sheet; invited people count once they join
        "members_scoped": sum(
            1 for email in emails_on_sheet if role_slug(email) == RoleSlug.MEMBER
        ),
    }


@dataclass
class SheetMatch:
    """The sheet's cells matched against the values in the data."""

    # (email, orguser or None, {column: values as spelled in the data, or "*"})
    matched_rows: list[tuple] = field(default_factory=list)
    # {"email", "column", "value", "did_you_mean"} for each sheet value that isn't in the data
    values_not_in_data: list[dict] = field(default_factory=list)
    # {"email", "column"} for each blank cell
    blank_cells: list[dict] = field(default_factory=list)
    # emails with "*" in every column
    sees_everything: list[str] = field(default_factory=list)
    # {column: {normalised data values given to someone}}, e.g. {"district": {"pune", "nashik"}}
    given_values: dict[str, set] = field(default_factory=lambda: defaultdict(set))
    columns_with_every_value: set[str] = field(default_factory=set)
    columns_with_listed_values: set[str] = field(default_factory=set)


def _match_cell(
    email: str,
    scope_column: str,
    sheet_values: list[str],
    data_values: dict[str, str],
    sheet_match: SheetMatch,
) -> list[str]:
    """One cell's values in the data's spelling; values not in the data are kept as typed."""
    matched_values = []
    for sheet_value in sheet_values:
        key = _norm(sheet_value)
        data_value = data_values.get(key)
        if data_value is None:
            matched_values.append(sheet_value)
            sheet_match.values_not_in_data.append(
                {"email": email, "column": scope_column, "value": sheet_value, "did_you_mean": None}
            )
        else:
            matched_values.append(data_value)
            sheet_match.given_values[scope_column].add(key)
    return matched_values


def _match_sheet(rows, values_by_column: dict, orgusers: dict[str, OrgUser]) -> SheetMatch:
    """Matches every cell on the sheet against the data."""
    sheet_match = SheetMatch()
    for email, cells in rows:
        matched_cells = {}
        for scope_column, cell in cells.items():
            if cell == EVERY_VALUE:
                sheet_match.columns_with_every_value.add(scope_column)
                matched_cells[scope_column] = EVERY_VALUE
            elif not cell:
                sheet_match.blank_cells.append({"email": email, "column": scope_column})
                matched_cells[scope_column] = []
            else:
                sheet_match.columns_with_listed_values.add(scope_column)
                matched_cells[scope_column] = _match_cell(
                    email, scope_column, cell, values_by_column[scope_column], sheet_match
                )
        if all(value == EVERY_VALUE for value in matched_cells.values()):
            sheet_match.sees_everything.append(email)
        sheet_match.matched_rows.append((email, orgusers.get(email), matched_cells))
    return sheet_match


def _add_suggestions(values_not_in_data: list[dict], values_by_column: dict) -> None:
    """Fills "did_you_mean" only for the values the review shows; it's slow on big columns."""
    shown = values_not_in_data[:MAX_ITEMS_SHOWN]
    candidates = {
        scope_column: list(values_by_column[scope_column].values())
        for scope_column in {entry["column"] for entry in shown}
    }
    for entry in shown:
        close = difflib.get_close_matches(entry["value"], candidates[entry["column"]], n=1)
        entry["did_you_mean"] = close[0] if close else None


def _never_matching_columns(values_by_table: dict, sheet_match: SheetMatch) -> list[dict]:
    """A table whose column never matches the given values, though other tables do."""
    never_matching_columns = []
    for table_key, values_in_table in values_by_table.items():
        for scope_column, data_values in values_in_table.items():
            values_given = sheet_match.given_values[scope_column]
            if values_given and not (values_given & data_values.keys()):
                if any(
                    values_given & values_in_other_table.get(scope_column, {}).keys()
                    for values_in_other_table in values_by_table.values()
                ):
                    never_matching_columns.append({"table": table_key, "column": scope_column})
    return never_matching_columns


def _tables_missing_column(tables_with_scope_columns: dict, sheet_match: SheetMatch) -> list[dict]:
    """Tables that lack a column some people are scoped by."""
    tables_missing_column = []
    for scope_column in sorted(sheet_match.columns_with_listed_values):
        tables_without_column = sorted(
            table_key
            for table_key, column_names in tables_with_scope_columns.items()
            if scope_column not in column_names
        )
        if tables_without_column:
            tables_missing_column.append(
                {"column": scope_column, "tables": tables_without_column[:MAX_ITEMS_SHOWN]}
            )
    return tables_missing_column


def _values_given_to_nobody(
    scope_columns: list[str], values_by_column: dict, sheet_match: SheetMatch
) -> list[dict]:
    """Values in the data that nobody on the sheet is given."""
    values_given_to_nobody = []
    for scope_column in scope_columns:
        if scope_column in sheet_match.columns_with_every_value:
            continue
        values_nobody_has = sorted(
            value
            for key, value in values_by_column[scope_column].items()
            if key not in sheet_match.given_values[scope_column]
        )
        if values_nobody_has:
            values_given_to_nobody.append(
                {
                    "column": scope_column,
                    "values": values_nobody_has[:MAX_ITEMS_SHOWN],
                    "count": len(values_nobody_has),
                }
            )
    return values_given_to_nobody


def review_sheet(org: Org, scope_columns, rows, warehouse_client) -> tuple[list[tuple], dict]:
    """Compares the sheet with the warehouse; returns the matched rows and the review_result.

    Raises AccessListBlockedError when a column is in no table.
    """
    tables_with_scope_columns = _tables_with_columns(warehouse_client, scope_columns)

    # data values per table, keyed by normalised value → data spelling
    values_by_table: dict[str, dict[str, dict[str, str]]] = defaultdict(dict)
    for table_key, column_names in list(tables_with_scope_columns.items()):
        try:
            for scope_column, name_in_table in column_names.items():
                data_values = {}
                for value in _distinct_values(warehouse_client, table_key, name_in_table):
                    data_values.setdefault(_norm(value), value)
                values_by_table[table_key][scope_column] = data_values
        except Exception:  # pylint: disable=broad-exception-caught
            # e.g. no permission on it: Dalgo can't show its rows anywhere, so leave it out
            logger.warning(f"could not read values of {table_key}; left out of the review")
            del tables_with_scope_columns[table_key]
            values_by_table.pop(table_key, None)

    columns_in_no_table = [
        scope_column
        for scope_column in scope_columns
        if not any(
            scope_column in column_names for column_names in tables_with_scope_columns.values()
        )
    ]
    if columns_in_no_table:
        raise AccessListBlockedError(
            [
                {"message": f"Column '{scope_column}' is not in any table"}
                for scope_column in columns_in_no_table
            ]
        )

    # data values across tables, per scope column
    values_by_column: dict[str, dict[str, str]] = defaultdict(dict)
    for column_values in values_by_table.values():
        for scope_column, data_values in column_values.items():
            for key, value in data_values.items():
                values_by_column[scope_column].setdefault(key, value)

    orgusers = _orgusers_by_email(org)
    sheet_match = _match_sheet(rows, values_by_column, orgusers)
    _add_suggestions(sheet_match.values_not_in_data, values_by_column)

    emails_on_sheet = {email for email, _ in rows}
    people_checks = _people_checks(orgusers, _pending_invite_emails(org), emails_on_sheet)

    never_matching_columns = _never_matching_columns(values_by_table, sheet_match)
    tables_missing_column = _tables_missing_column(tables_with_scope_columns, sheet_match)
    values_given_to_nobody = _values_given_to_nobody(scope_columns, values_by_column, sheet_match)

    warnings = [
        item
        for item in [_review_item(kind, people_checks[kind]) for kind in PEOPLE_CHECKS]
        + [
            _review_item("values_not_found", sheet_match.values_not_in_data),
            _review_item("blank_cells", sheet_match.blank_cells),
            _review_item("column_never_matches", never_matching_columns),
        ]
        if item["count"]
    ]
    info = [
        item
        for item in [
            _review_item("tables_missing_column", tables_missing_column),
            _review_item("sees_everything", sheet_match.sees_everything),
            _review_item("values_given_to_nobody", values_given_to_nobody),
        ]
        if item["count"]
    ]

    not_found_by_email: dict[str, dict[str, list[str]]] = defaultdict(dict)
    for entry in sheet_match.values_not_in_data:
        not_found_by_email[entry["email"]].setdefault(entry["column"], []).append(entry["value"])

    filtered_tables = {table_key.lower() for table_key in tables_with_scope_columns}
    dashboard_tables = _dashboard_tables(org)
    tables_on_dashboards = {
        table_key
        for _, tables_of_dashboard in dashboard_tables
        for table_key in tables_of_dashboard
    }
    review_result = {
        "warnings": warnings,
        "info": info,
        "tables": {
            table_key: sorted(column_names)
            for table_key, column_names in sorted(tables_with_scope_columns.items())
        },
        # tables on dashboards that no scope column filters
        "unfiltered_tables": sorted(tables_on_dashboards - filtered_tables),
        "dashboards": _dashboards_affected(dashboard_tables, filtered_tables),
        "not_found": dict(not_found_by_email),
        "counts": {
            "people": len(emails_on_sheet),
            "members_scoped": people_checks["members_scoped"],
        },
    }
    return sheet_match.matched_rows, review_result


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


def check_upload(
    orguser: OrgUser, file_name: str, content: bytes, replace_upload_id: Optional[int] = None
) -> tuple[list[str], list[tuple[str, dict]]]:
    """The fast checks, run in the request: draft state, file type and the sheet itself."""
    existing_draft = _current_draft(orguser.org)
    if replace_upload_id is not None:
        if not existing_draft or existing_draft.id != replace_upload_id:
            raise DraftNotCurrentError()
    elif existing_draft:
        raise _draft_exists_error(existing_draft)

    if not (file_name or "").lower().endswith(".csv"):
        raise AccessListBlockedError([{"message": "Only .csv files can be uploaded"}])

    return parse_csv_sheet(content)


def store_draft(
    orguser: OrgUser,
    file_name: str,
    scope_columns: list[str],
    rows: list[tuple[str, dict]],
    replace_upload_id: Optional[int] = None,
) -> OrgRlsSheet:
    """Review the sheet against the warehouse and store it as the draft; slow, so it runs in Celery."""
    org = orguser.org
    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    warehouse_client = WarehouseFactory.get_warehouse_client(org_warehouse)
    matched_rows, review_result = review_sheet(org, scope_columns, rows, warehouse_client)

    try:
        with transaction.atomic():
            # the old draft goes only once the new file has passed, in the same transaction
            if replace_upload_id is not None:
                deleted, _ = OrgRlsSheet.objects.filter(
                    id=replace_upload_id, org=org, status=OrgRlsSheet.Status.DRAFT
                ).delete()
                if deleted == 0:
                    raise DraftNotCurrentError()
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
                        orguser=row_orguser,
                        email=None if row_orguser else email,
                        scope_values=values,
                    )
                    for email, row_orguser, values in matched_rows
                ]
            )
    except IntegrityError as err:
        existing_draft = _current_draft(org)
        if existing_draft:
            raise _draft_exists_error(existing_draft) from err
        raise
    # previewing this draft should use today's columns
    schema_cache.forget_org(org.id)
    audit_log.log_row_access(
        org,
        orguser,
        audit_log.UPLOADED,
        draft.id,
        file_name=draft.file_name,
        people=len(_emails_on_sheet(draft)),
    )
    return draft


def save_draft(orguser: OrgUser, upload_id: int) -> list[str]:
    """Make the draft live; returns the emails to invite, which the caller sends in the background."""
    org = orguser.org
    with transaction.atomic():
        OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.LIVE).delete()
        updated = OrgRlsSheet.objects.filter(
            id=upload_id, org=org, status=OrgRlsSheet.Status.DRAFT
        ).update(status=OrgRlsSheet.Status.LIVE, saved_by=orguser, saved_at=timezone.now())
        if updated == 0:
            raise DraftNotCurrentError()
    # the new list may use columns dbt just renamed or added
    schema_cache.forget_org(org.id)
    emails = emails_to_invite(org, upload_id)
    live_sheet = OrgRlsSheet.objects.get(id=upload_id)
    audit_log.log_row_access(
        org,
        orguser,
        audit_log.SAVED,
        upload_id,
        file_name=live_sheet.file_name,
        people=len(_emails_on_sheet(live_sheet)),
        emails_to_invite=len(emails),
    )
    return emails


def emails_to_invite(org: Org, upload_id: int) -> list[str]:
    """Emails on the list not in the org yet, skipping pending invites so they aren't emailed again."""
    emails = set(
        OrgRls.objects.filter(sheet_id=upload_id, sheet__org=org, orguser__isnull=True).values_list(
            "email", flat=True
        )
    )
    return sorted(emails - _pending_invite_emails(org))


def invite_people_on_list(
    org: Org, upload_id: int, inviter: OrgUser
) -> tuple[list[str], list[str]]:
    """Invite, as Members, everyone on the list who isn't in the org yet; returns (invited, failed)."""
    member_role = Role.objects.get(slug=RoleSlug.MEMBER)

    invited, failed = [], []
    for email in emails_to_invite(org, upload_id):
        try:
            # a failed email rolls back the Invitation or OrgUser, so the next save retries them
            with transaction.atomic():
                _, error = invite_user_to_org(
                    org,
                    inviter,
                    NewInvitationSchema(invited_email=email, invited_role_uuid=member_role.uuid),
                )
        except Exception as err:  # pylint: disable=broad-except
            # one failed email (e.g. SES down) must not stop the other invites
            logger.warning(f"access list invite to {email} failed: {err}")
            failed.append(email)
        else:
            # a returned error, e.g. they joined meanwhile, needs no email and isn't a failure
            if error:
                logger.info(f"access list invite to {email} skipped: {error}")
            else:
                invited.append(email)
        # an existing Dalgo user is added to the org at once; also links someone who joined meanwhile
        new_orguser = OrgUser.objects.filter(org=org, user__email__iexact=email).first()
        if new_orguser:
            link_rows_to_orguser(org, email, new_orguser)
    return invited, failed


def link_rows_to_orguser(org: Org, email: str, orguser: OrgUser) -> None:
    """Point this person's access list rows at their account once they are in the org."""
    OrgRls.objects.filter(sheet__org=org, orguser__isnull=True, email__iexact=email).update(
        orguser=orguser, email=None
    )


def discard_draft(orguser: OrgUser, upload_id: int) -> None:
    """Delete the draft and its rows if it is still the org's draft."""
    org = orguser.org
    draft = OrgRlsSheet.objects.filter(id=upload_id, org=org, status=OrgRlsSheet.Status.DRAFT)
    # read before the delete, for the audit log
    file_name = draft.values_list("file_name", flat=True).first()
    deleted, _ = draft.delete()
    if deleted == 0:
        raise DraftNotCurrentError()
    audit_log.log_row_access(org, orguser, audit_log.DISCARDED, upload_id, file_name=file_name)


def _emails_on_sheet(sheet: OrgRlsSheet) -> set[str]:
    """Each person's email: from their account once they've joined, else as written on the sheet."""
    return {
        (account_email or sheet_email).lower()
        for account_email, sheet_email in sheet.rows.values_list("orguser__user__email", "email")
    }


def _sheet_summary(
    sheet: Optional[OrgRlsSheet], orgusers: dict[str, OrgUser], pending_invites: set[str]
) -> Optional[dict]:
    if sheet is None:
        return None
    return {
        "upload_id": sheet.id,
        "file_name": sheet.file_name,
        "scope_columns": sheet.scope_columns,
        "review_result": _with_current_people(
            sheet.review_result, orgusers, pending_invites, _emails_on_sheet(sheet)
        ),
        "uploaded_by": sheet.uploaded_by.user.email if sheet.uploaded_by else None,
        "uploaded_at": sheet.uploaded_at.isoformat(),
        "saved_by": sheet.saved_by.user.email if sheet.saved_by else None,
        "saved_at": sheet.saved_at.isoformat() if sheet.saved_at else None,
    }


def _with_current_people(
    review_result: dict, orgusers: dict, pending_invites: set[str], emails_on_sheet: set[str]
) -> dict:
    """The stored review with the people checks redone, e.g. after someone accepts their invite."""
    people_checks = _people_checks(orgusers, pending_invites, emails_on_sheet)
    stored_warnings = [
        warning
        for warning in review_result.get("warnings", [])
        if warning["kind"] not in PEOPLE_CHECKS
    ]
    people_warnings = [
        _review_item(kind, people_checks[kind]) for kind in PEOPLE_CHECKS if people_checks[kind]
    ]
    return {
        **review_result,
        "warnings": people_warnings + stored_warnings,
        "counts": {
            **review_result.get("counts", {}),
            "members_scoped": people_checks["members_scoped"],
        },
    }


def get_sheets(org: Org) -> dict:
    """The live sheet and the draft, for the Row access page."""
    sheets = {
        sheet.status: sheet
        for sheet in OrgRlsSheet.objects.filter(org=org).select_related(
            "uploaded_by__user", "saved_by__user"
        )
    }
    orgusers = _orgusers_by_email(org)
    pending_invites = _pending_invite_emails(org)
    live_sheet = sheets.get(OrgRlsSheet.Status.LIVE)
    return {
        "live": _sheet_summary(live_sheet, orgusers, pending_invites),
        "draft": _sheet_summary(sheets.get(OrgRlsSheet.Status.DRAFT), orgusers, pending_invites),
        "column_changes": column_changes(org, live_sheet) if live_sheet else [],
    }


def table_status(org: Org, schema: str, table: str) -> dict:
    """Whether row access filters this table, for the chart-builder note."""
    live = OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.LIVE).first()
    if live is None or not row_access_on(org):
        return {"row_access_on": False, "filtered": False, "scope_columns": []}
    try:
        columns = {col.lower() for col in schema_cache.table_columns(org.id, schema, table)}
    except Exception:  # pylint: disable=broad-exception-caught
        # can't tell, so no note rather than a wrong one
        logger.warning(f"could not read columns of {schema}.{table} for the table status")
        columns = set(live.scope_columns)
    return {
        "row_access_on": True,
        "filtered": any(col in columns for col in live.scope_columns),
        "scope_columns": live.scope_columns,
    }


def column_changes(org: Org, live: OrgRlsSheet) -> list[dict]:
    """Tables that lost a scope column since the list was saved, e.g. renamed in dbt.

    Such a table is filtered only on the scope columns it still has, or shown in full.
    """
    changes = []
    for table_key, saved_columns in (live.review_result.get("tables") or {}).items():
        schema, name = table_key.split(".", 1)
        try:
            now = {col.lower() for col in schema_cache.table_columns(org.id, schema, name)}
        except Exception:  # pylint: disable=broad-exception-caught
            # can't read the table right now; the warning will show on a later load
            logger.warning(f"could not read columns of {table_key} for the column check")
            continue
        missing = [col for col in saved_columns if col not in now]
        if missing:
            changes.append(
                {
                    "table": table_key,
                    "missing": missing,
                    "still_filtered_by": [col for col in live.scope_columns if col in now],
                }
            )
    return changes


def _person_status(scope_rows: list[dict], not_found: dict[str, list[str]]) -> str:
    """everything: a row with * on every column; nothing: every row has a column with no value found."""
    if not scope_rows:
        return "not_on_list"
    if any(all(cell == EVERY_VALUE for cell in row.values()) for row in scope_rows):
        return "everything"
    if all(
        any(
            cell != EVERY_VALUE and not set(cell) - set(not_found.get(scope_column, []))
            for scope_column, cell in row.items()
        )
        for row in scope_rows
    ):
        return "nothing"
    return "partial"


def member_list(org: Org, upload_id: int) -> list[dict]:
    """Per person on the upload (plus Members missing from it): scope, status, tables, dashboards."""
    sheet = OrgRlsSheet.objects.filter(id=upload_id, org=org).first()
    if sheet is None:
        raise DraftNotCurrentError()
    filtered_tables = {
        table_key.lower(): column_names
        for table_key, column_names in sheet.review_result.get("tables", {}).items()
    }
    not_found = sheet.review_result.get("not_found", {})
    dashboard_tables = _dashboard_tables(org)
    dashboards = [dashboard for dashboard, _ in dashboard_tables]
    # a public dashboard shows every member all rows, unless the org has turned public sharing off
    org_allows_public_sharing = not OrgPreferences.objects.filter(
        org=org, allow_public_sharing=False
    ).exists()

    people_by_key: dict[str, dict] = {}
    for row in sheet.rows.select_related("orguser__user", "orguser__new_role").order_by("id"):
        key = f"u{row.orguser_id}" if row.orguser_id else f"e{row.email}"
        person = people_by_key.setdefault(
            key, {"orguser": row.orguser, "email": row.email, "rows": []}
        )
        person["rows"].append(row.scope_values)
    on_list_ids = {person["orguser"].id for person in people_by_key.values() if person["orguser"]}
    for member in OrgUser.objects.filter(org=org, new_role__slug=RoleSlug.MEMBER).select_related(
        "user", "new_role"
    ):
        if member.id not in on_list_ids:
            people_by_key[f"u{member.id}"] = {"orguser": member, "email": None, "rows": []}

    members = []
    for person in people_by_key.values():
        orguser = person["orguser"]
        email = orguser.user.email if orguser else person["email"]
        # a joined person's row has no email, so look up by their login email
        person_not_found = not_found.get(email.lower(), {})
        entry = {
            "key": f"u{orguser.id}" if orguser else f"e{person['email']}",
            "orguser_id": orguser.id if orguser else None,
            "email": email,
            "name": (
                f"{orguser.user.first_name} {orguser.user.last_name}".strip() if orguser else ""
            ),
            "role": orguser.new_role.slug if orguser and orguser.new_role else "member",
            "joined": orguser is not None,
            "scope_rows": person["rows"],
            "status": _person_status(person["rows"], person_not_found),
            "not_found": person_not_found,
            "tables": [],
            "dashboards": [],
        }
        if orguser:
            access_by_dashboard = get_user_access_map(orguser, ResourceType.DASHBOARD, dashboards)
            tables_person_sees = set()
            for dashboard, tables_of_dashboard in dashboard_tables:
                if access_by_dashboard.get(dashboard.id) is None:
                    continue
                entry["dashboards"].append(
                    {
                        "id": dashboard.id,
                        "title": dashboard.title,
                        "scoped": any(
                            table_key in filtered_tables for table_key in tables_of_dashboard
                        ),
                        "public": dashboard.is_public and org_allows_public_sharing,
                    }
                )
                tables_person_sees.update(tables_of_dashboard)
            entry["tables"] = [
                {"table": table_key, "filtered_by": filtered_tables.get(table_key, [])}
                for table_key in sorted(tables_person_sees)
            ]
        members.append(entry)
    return sorted(members, key=lambda entry: (entry["status"] != "nothing", entry["email"]))


# ---------------------------------------------------------------------------
# Template


def _format_cell(value) -> str:
    if value == EVERY_VALUE:
        return EVERY_VALUE
    return "; ".join(value or [])


def build_template(org: Org) -> str:
    """CSV: the live list's rows, then a blank row for every Member not on it."""
    live_sheet = OrgRlsSheet.objects.filter(org=org, status=OrgRlsSheet.Status.LIVE).first()
    scope_columns = live_sheet.scope_columns if live_sheet else TEMPLATE_COLUMNS

    csv_buffer = io.StringIO()
    writer = csv.writer(csv_buffer)
    writer.writerow(["email"] + scope_columns)

    emails_on_sheet = set()
    if live_sheet:
        for row in live_sheet.rows.select_related("orguser__user").order_by("id"):
            email = row.orguser.user.email if row.orguser else row.email
            emails_on_sheet.add(email.lower())
            writer.writerow(
                [email]
                + [
                    _format_cell(row.scope_values.get(scope_column))
                    for scope_column in scope_columns
                ]
            )

    members = OrgUser.objects.filter(org=org, new_role__slug=RoleSlug.MEMBER).select_related("user")
    for member in members.order_by("user__email"):
        if member.user.email.lower() not in emails_on_sheet:
            writer.writerow([member.user.email] + [""] * len(scope_columns))
    return csv_buffer.getvalue()
