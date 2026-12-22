"""Restrict warehouse reads by current membership, including for stale permission caches."""

from functools import wraps
from time import monotonic
from uuid import uuid4

from django.core import signing
from google.api_core import exceptions as google_errors

from ninja.errors import HttpError

from ddpui.auth import has_permission
from ddpui.core.datainsights.progress import INSIGHTS_TTL
from ddpui.core.explore.errors import ACCESS_DENIED, QUERY_TIMEOUT, ExploreError
from ddpui.core.explore.readers import get_reader
from ddpui.models.org import OrgWarehouse
from ddpui.models.org_user import OrgUser
from ddpui.models.role_based_access import RoleSlug
from ddpui.utils.custom_logger import CustomLogger

logger = CustomLogger("ddpui")


def can_explore(membership: OrgUser) -> bool:
    """Check the current membership, independent of the cached permission list."""
    return bool(
        membership
        and membership.org_id
        and membership.user.is_active
        and membership.new_role
        and membership.new_role.slug in (RoleSlug.SUPER_ADMIN, RoleSlug.ADMIN, RoleSlug.ANALYST)
    )


def warehouse_access(view, *, sql_required=False):
    """Restrict org-wide reads. Resource-scoped charts have their own authorization."""

    @has_permission(["can_view_warehouse_data"])
    @wraps(view)
    def guarded(request, *args, **kwargs):
        membership = getattr(request, "orguser", None)
        if not can_explore(membership):
            raise HttpError(403, "Your role cannot explore this warehouse.")
        if sql_required and "can_execute_explore_sql" not in request.permissions:
            raise HttpError(403, "Your role cannot run Explore SQL.")

        # Older shared warehouse callers may not send the organization header.
        # Keep their existing path while the Explore routes require the header.
        request.explore_reader = None
        active_slug = request.headers.get("x-dalgo-org")
        if not isinstance(active_slug, str):
            return view(request, *args, **kwargs)
        if active_slug != membership.org.slug:
            raise HttpError(403, "Select an active organization first.")
        warehouse = OrgWarehouse.objects.filter(org=membership.org).first()
        if not warehouse:
            raise HttpError(404, "Please set up your warehouse first")

        started = monotonic()
        outcome = "failed"
        try:
            request.explore_reader = get_reader(warehouse)
            request.explore_warehouse = warehouse
            response = view(request, *args, **kwargs)
            outcome = "ok"
            return response
        except ExploreError as exc:
            outcome = str(exc.status)
            raise HttpError(exc.status, str(exc)) from exc
        except (google_errors.Forbidden, google_errors.NotFound) as exc:
            raise HttpError(403, ACCESS_DENIED) from exc
        except (google_errors.DeadlineExceeded, TimeoutError) as exc:
            raise HttpError(408, QUERY_TIMEOUT) from exc
        except HttpError:
            raise
        except Exception as exc:
            # Database exception strings may contain the submitted SQL or values.
            outcome = type(exc).__name__
            raise HttpError(
                503, "Couldn’t read the warehouse. Check the connection and retry."
            ) from None
        finally:
            logger.info(
                f"Explore {view.__name__} org={membership.org_id} outcome={outcome} "
                f"duration_ms={int((monotonic()-started)*1000)}"
            )

    return guarded


def explore_access(view, *, sql_required=False):
    """New Explore endpoints always require an active organization header."""

    @wraps(view)
    def require_active_org(request, *args, **kwargs):
        membership = getattr(request, "orguser", None)
        if not membership or request.headers.get("x-dalgo-org") != membership.org.slug:
            raise HttpError(403, "Select an active organization first.")
        return view(request, *args, **kwargs)

    return warehouse_access(require_active_org, sql_required=sql_required)


def explore_sql_access(view):
    """Require the SQL permission before connecting to the warehouse."""
    return explore_access(view, sql_required=True)


def _task_salt(membership):
    return f"ddpui.explore.insights.{membership.org_id}.{membership.user_id}.{membership.pk}"


def issue_insights_id(membership: OrgUser) -> str:
    return signing.dumps(uuid4().hex, salt=_task_salt(membership))


def check_insights_access(membership: OrgUser, task_id: str):
    if can_explore(membership):
        try:
            signing.loads(task_id, salt=_task_salt(membership), max_age=INSIGHTS_TTL)
            return
        except signing.BadSignature:
            pass
    raise HttpError(403, "This statistics request is unavailable or has expired.")
