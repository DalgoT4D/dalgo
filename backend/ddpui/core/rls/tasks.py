"""Celery tasks for access lists: review an upload, and send the invites once a list is saved."""

from typing import Optional

from ddpui.celery import app
from ddpui.core.rls import access_list_service, audit_log
from ddpui.core.rls.exceptions import AccessListBlockedError
from ddpui.models.org import Org
from ddpui.models.org_user import OrgUser
from ddpui.models.tasks import TaskProgressHashPrefix
from ddpui.utils.custom_logger import CustomLogger
from ddpui.utils.redis_client import RedisClient
from ddpui.utils.taskprogress import TaskProgress

logger = CustomLogger("ddpui.core.rls.tasks")

# the sheet lock (SHEET_LOCK_SECONDS) outlives these, so a stuck task can't hold it forever
REVIEW_SOFT_TIME_LIMIT = 9 * 60
REVIEW_HARD_TIME_LIMIT = 10 * 60
INVITE_SOFT_TIME_LIMIT = 9 * 60
INVITE_HARD_TIME_LIMIT = 10 * 60
# one sheet task at a time per org: reviewing an upload, or sending the invites after a save
SHEET_LOCK_PREFIX = "rls-sheet-lock-"
SHEET_LOCK_SECONDS = 15 * 60
REVIEW = "review"
INVITE = "invite"
# how long the page can still read the result after the task ends
PROGRESS_SECONDS = 60 * 60


def _sheet_lock_key(org_id: int) -> str:
    return f"{SHEET_LOCK_PREFIX}{org_id}"


def take_sheet_lock(org: Org, kind: str, task_id: str) -> bool:
    """True if no other sheet task is running for the org; the timeout frees it if a worker dies."""
    redis = RedisClient.get_instance()
    return bool(
        redis.set(_sheet_lock_key(org.id), f"{kind}:{task_id}", nx=True, ex=SHEET_LOCK_SECONDS)
    )


def _lock_holder(org_id: int) -> Optional[dict]:
    held_by = RedisClient.get_instance().get(_sheet_lock_key(org_id))
    if not held_by:
        return None
    kind, task_id = held_by.decode().split(":", 1)
    return {"kind": kind, "task_id": task_id}


def running_sheet_task(org: Org) -> Optional[dict]:
    """{"kind": "review" or "invite", "task_id"} of the task running for the org, if any."""
    return _lock_holder(org.id)


def release_sheet_lock(org_id: int, task_id: str) -> None:
    """Free the lock, but only if this task still holds it."""
    holder = _lock_holder(org_id)
    if holder and holder["task_id"] == task_id:
        RedisClient.get_instance().delete(_sheet_lock_key(org_id))


def review_progress(task_id: str) -> TaskProgress:
    """Progress the upload page polls through /api/tasks/{task_id}."""
    return TaskProgress(task_id, review_progress_key(task_id), PROGRESS_SECONDS)


def review_progress_key(task_id: str) -> str:
    return f"{TaskProgressHashPrefix.RLS_REVIEW}-{task_id}"


def invite_progress(task_id: str) -> TaskProgress:
    """Progress the page polls while the invites for a saved list are sent."""
    return TaskProgress(task_id, f"{TaskProgressHashPrefix.RLS_INVITE}-{task_id}", PROGRESS_SECONDS)


@app.task(soft_time_limit=REVIEW_SOFT_TIME_LIMIT, time_limit=REVIEW_HARD_TIME_LIMIT)
def review_access_list_task(
    task_id: str,
    org_id: int,
    orguser_id: int,
    file_name: str,
    scope_columns: list[str],
    rows: list,
    replace_upload_id=None,
):
    """Review the sheet and store it as the draft; the result goes into the task's progress."""
    progress = review_progress(task_id)
    try:
        orguser = OrgUser.objects.select_related("org").get(id=orguser_id, org_id=org_id)
        draft = access_list_service.store_draft(
            orguser, file_name, scope_columns, rows, replace_upload_id
        )
        result = {"message": "Sheet reviewed", "status": "completed", "upload_id": draft.id}
    except AccessListBlockedError as err:
        result = {
            "message": "The file has errors and was not saved",
            "status": "blocked",
            "errors": err.errors,
        }
    except Exception as err:  # pylint: disable=broad-except
        logger.error(f"access list review failed for org {org_id}: {err}")
        result = {
            "message": "The upload could not be finished. Please try again.",
            "status": "failed",
        }
    finally:
        # freed before the result is written, so the page never sees a finished review still running
        release_sheet_lock(org_id, task_id)
    progress.add(result)


@app.task(soft_time_limit=INVITE_SOFT_TIME_LIMIT, time_limit=INVITE_HARD_TIME_LIMIT)
def invite_people_on_list_task(task_id: str, org_id: int, upload_id: int, inviter_id: int):
    """Email the invites for a saved list; the result goes into the task's progress."""
    progress = invite_progress(task_id)
    inviter = None
    try:
        inviter = OrgUser.objects.select_related("org").get(id=inviter_id, org_id=org_id)
        invited, failed = access_list_service.invite_people_on_list(inviter.org, upload_id, inviter)
        result = {
            "message": "Invites sent",
            "status": "completed",
            "invited": invited,
            "failed": failed,
        }
        audit_fields = {"invited": len(invited), "failed": failed}
    except Exception as err:  # pylint: disable=broad-except
        logger.error(f"access list invites failed for org {org_id}: {err}")
        result = {
            "message": "The invites could not be sent. Upload and save the list again to send them.",
            "status": "failed",
        }
        audit_fields = {"error": result["message"]}
    finally:
        # freed before the result is written, so the page never sees finished invites still running
        release_sheet_lock(org_id, task_id)
    org = inviter.org if inviter else Org.objects.filter(id=org_id).first()
    if org:
        audit_log.log_row_access(org, inviter, audit_log.INVITES_SENT, upload_id, **audit_fields)
    progress.add(result)
