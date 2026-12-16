"""Celery tasks for access lists: review an upload, and send the invites once a list is saved."""

from typing import Optional

from ddpui.celery import app
from ddpui.core.rls import access_list_service
from ddpui.core.rls.exceptions import AccessListBlockedError
from ddpui.models.org import Org
from ddpui.models.org_user import OrgUser
from ddpui.models.tasks import TaskProgressHashPrefix
from ddpui.utils.custom_logger import CustomLogger
from ddpui.utils.redis_client import RedisClient
from ddpui.utils.taskprogress import TaskProgress

logger = CustomLogger("ddpui.core.rls.tasks")

# the review lock (REVIEW_LOCK_SECONDS) outlives these, so a stuck task can't hold it forever
REVIEW_SOFT_TIME_LIMIT = 9 * 60
REVIEW_HARD_TIME_LIMIT = 10 * 60
# one review at a time per org
REVIEW_LOCK_PREFIX = "rls-review-lock-"
REVIEW_LOCK_SECONDS = 15 * 60
# how long the page can still read the result after the task ends
PROGRESS_SECONDS = 60 * 60


def _review_lock_key(org_id: int) -> str:
    return f"{REVIEW_LOCK_PREFIX}{org_id}"


def take_review_lock(org: Org, task_id: str) -> bool:
    """True if no other review is running for the org; the timeout frees it if a worker dies."""
    redis = RedisClient.get_instance()
    return bool(redis.set(_review_lock_key(org.id), task_id, nx=True, ex=REVIEW_LOCK_SECONDS))


def running_review_task_id(org: Org) -> Optional[str]:
    """The task id of the review running for the org, if any."""
    task_id = RedisClient.get_instance().get(_review_lock_key(org.id))
    return task_id.decode() if task_id else None


def release_review_lock(org_id: int, task_id: str) -> None:
    """Free the lock, but only if this task still holds it."""
    redis = RedisClient.get_instance()
    held_by = redis.get(_review_lock_key(org_id))
    if held_by and held_by.decode() == task_id:
        redis.delete(_review_lock_key(org_id))


def review_progress(task_id: str) -> TaskProgress:
    """Progress the upload page polls through /api/tasks/{task_id}."""
    return TaskProgress(task_id, review_progress_key(task_id), PROGRESS_SECONDS)


def review_progress_key(task_id: str) -> str:
    return f"{TaskProgressHashPrefix.RLS_REVIEW}-{task_id}"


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
        release_review_lock(org_id, task_id)
    progress.add(result)


@app.task
def invite_people_on_list_task(org_id: int, upload_id: int, inviter_id: int):
    """Email the invites for a saved list, so a long list doesn't hold up the save request."""
    inviter = OrgUser.objects.select_related("org").get(id=inviter_id, org_id=org_id)
    invited = access_list_service.invite_people_on_list(inviter.org, upload_id, inviter)
    logger.info(f"access list {upload_id}: invited {len(invited)} people in org {org_id}")
