"""Row access: upload, review, save and discard the org's access list."""

import uuid
from functools import wraps
from typing import Optional

from django.http import HttpResponse
from ninja import File, Router
from ninja.errors import HttpError
from ninja.files import UploadedFile

from ddpui.auth import has_permission
from ddpui.core.access.access_control import get_user_access
from ddpui.core.rls import access_list_service
from ddpui.core.rls.exceptions import (
    AccessListBlockedError,
    DraftExistsError,
    DraftNotCurrentError,
)
from ddpui.core.rls.row_scope import row_access_on
from ddpui.core.rls.tasks import (
    INVITE,
    REVIEW,
    invite_people_on_list_task,
    invite_progress,
    release_sheet_lock,
    review_access_list_task,
    review_progress,
    running_sheet_task,
    take_sheet_lock,
)
from ddpui.models.org_user import OrgUser
from ddpui.models.resource_share import AccessLevel, ResourceType
from ddpui.utils.custom_logger import CustomLogger
from ddpui.utils.response_wrapper import api_response

logger = CustomLogger("ddpui")

rls_router = Router()

ROW_ACCESS_OFF = "Turn on row access first"
DRAFT_NOT_CURRENT = "This draft was already saved or discarded. Reload to see the current one."
REVIEW_RUNNING = "A sheet is already being reviewed. Wait for it to finish, then try again."
INVITES_RUNNING = (
    "Invites from the last save are still being sent. Wait for them to finish, then try again."
)
# a few thousand people with several columns stays well under this
MAX_UPLOAD_BYTES = 5 * 1024 * 1024


def require_row_access(api_endpoint):
    """Refuses the request unless the ROW_ACCESS flag and the org's switch are both on."""

    @wraps(api_endpoint)
    def wrapper(request, *args, **kwargs):
        if not row_access_on(request.orguser.org):
            raise HttpError(400, ROW_ACCESS_OFF)
        return api_endpoint(request, *args, **kwargs)

    return wrapper


def _sheet_busy(running: Optional[dict]) -> HttpError:
    """409 naming the task that holds the org's sheet lock, as running_sheet_task returned it."""
    return HttpError(
        409, INVITES_RUNNING if running and running["kind"] == INVITE else REVIEW_RUNNING
    )


@rls_router.get("/sheets/")
@has_permission(["can_manage_row_access"])
def get_row_access_sheets(request):
    """The live sheet, the current draft, and the review or invites still running, if any."""
    org = request.orguser.org
    return api_response(
        success=True,
        data={**access_list_service.get_sheets(org), "running_task": running_sheet_task(org)},
    )


@rls_router.get("/members/")
@has_permission(["can_manage_row_access"])
@require_row_access
def get_member_list(request, upload_id: int):
    """What each person on the list sees: scope, status, tables and dashboards."""
    try:
        people = access_list_service.member_list(request.orguser.org, upload_id)
    except DraftNotCurrentError as err:
        raise HttpError(409, DRAFT_NOT_CURRENT) from err
    return api_response(success=True, data=people)


@rls_router.put("/draft/")
@has_permission(["can_manage_row_access"])
@require_row_access
def upload_access_list(
    request, file: UploadedFile = File(...), replace_upload_id: Optional[int] = None
):
    """Upload a CSV: quick checks here, then a Celery task reviews it and stores the draft."""
    if file.size > MAX_UPLOAD_BYTES:
        raise HttpError(400, "The file is larger than 5 MB")
    org = request.orguser.org
    # refuse before parsing; take_sheet_lock below still guards two requests at the same instant
    running = running_sheet_task(org)
    if running:
        raise _sheet_busy(running)
    try:
        scope_columns, rows = access_list_service.check_upload(
            request.orguser, file.name, file.read(), replace_upload_id
        )
    except DraftNotCurrentError as err:
        raise HttpError(409, DRAFT_NOT_CURRENT) from err
    except DraftExistsError as err:
        raise HttpError(
            409,
            f"{err.uploaded_by} has an unsaved upload from "
            f"{err.uploaded_at:%d %b %H:%M}. Save or discard it first.",
        ) from err
    except AccessListBlockedError as err:
        return api_response(
            success=False,
            data={"status": "blocked", "errors": err.errors},
            message="The file has errors and was not saved",
        )

    task_id = str(uuid.uuid4())
    if not take_sheet_lock(org, REVIEW, task_id):
        raise _sheet_busy(running_sheet_task(org))
    try:
        # so the page has something to show before a worker picks the task up
        review_progress(task_id).add({"message": "Reviewing your sheet", "status": "running"})
        review_access_list_task.delay(
            task_id, org.id, request.orguser.id, file.name, scope_columns, rows, replace_upload_id
        )
    except Exception:
        release_sheet_lock(org.id, task_id)
        raise
    return api_response(success=True, data={"status": "reviewing", "task_id": task_id})


@rls_router.post("/draft/{upload_id}/save/")
@has_permission(["can_manage_row_access"])
@require_row_access
def save_access_list(request, upload_id: int):
    """Make the draft the live list, then invite people not in the org yet in the background."""
    orguser = request.orguser
    org = orguser.org
    # taken before the save, so no upload or other save can start until the invites are sent
    task_id = str(uuid.uuid4())
    if not take_sheet_lock(org, INVITE, task_id):
        raise _sheet_busy(running_sheet_task(org))
    try:
        emails_to_invite = access_list_service.save_draft(orguser, upload_id)
    except DraftNotCurrentError as err:
        release_sheet_lock(org.id, task_id)
        raise HttpError(409, DRAFT_NOT_CURRENT) from err
    except Exception:
        release_sheet_lock(org.id, task_id)
        raise

    invites_queued = False
    if emails_to_invite:
        # queued after the save commits, so a failed save sends no emails
        try:
            # so the page has something to show before a worker picks the task up
            invite_progress(task_id).add({"message": "Sending invites", "status": "running"})
            invite_people_on_list_task.delay(task_id, org.id, upload_id, orguser.id)
            invites_queued = True
        except Exception as err:  # pylint: disable=broad-except
            # the list is already live, so report the save as done and only the invites as failed
            logger.error(f"could not queue access list invites for upload {upload_id}: {err}")
    if not invites_queued:
        release_sheet_lock(org.id, task_id)
    return api_response(
        success=True,
        data={
            "emails_to_invite": emails_to_invite,
            "invites_queued": invites_queued,
            "task_id": task_id if invites_queued else None,
        },
        message="Access list saved",
    )


@rls_router.get("/table-status/")
@has_permission(["can_create_charts"])
def get_table_status(request, schema_name: str, table_name: str):
    """Whether row access filters a table, so the chart builder can note when it doesn't."""
    status = access_list_service.table_status(request.orguser.org, schema_name, table_name)
    return api_response(success=True, data=status)


@rls_router.get("/preview/dashboards/{dashboard_id}/")
@has_permission(["can_manage_row_access"])
@require_row_access
def can_preview_dashboard(request, dashboard_id: int, orguser_id: int):
    """Whether the previewed person can open this dashboard at all."""
    preview_orguser = OrgUser.objects.filter(id=orguser_id, org=request.orguser.org).first()
    if preview_orguser is None:
        raise HttpError(404, "The person being previewed isn't in this org")
    level = get_user_access(preview_orguser, ResourceType.DASHBOARD, dashboard_id)
    if level is None:
        raise HttpError(404, "dashboard not found")
    return api_response(success=True, data={"can_open": level != AccessLevel.NO_ACCESS})


@rls_router.delete("/draft/{upload_id}/")
@has_permission(["can_manage_row_access"])
@require_row_access
def discard_access_list(request, upload_id: int):
    """Delete the draft."""
    running = running_sheet_task(request.orguser.org)
    if running:
        raise _sheet_busy(running)
    try:
        access_list_service.discard_draft(request.orguser, upload_id)
    except DraftNotCurrentError as err:
        raise HttpError(409, DRAFT_NOT_CURRENT) from err
    return api_response(success=True, message="Draft discarded")


@rls_router.get("/template/")
@has_permission(["can_manage_row_access"])
@require_row_access
def download_template(request):
    """CSV template: the saved list, plus a blank row for every Member not on it."""
    content = access_list_service.build_template(request.orguser.org)
    response = HttpResponse(content, content_type="text/csv")
    response["Content-Disposition"] = 'attachment; filename="access_list_template.csv"'
    return response
