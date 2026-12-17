"""Row access API: endpoints refused while row access is off; one sheet task at a time per org."""

from unittest.mock import patch

import pytest
from django.contrib.auth.models import User
from django.core.files.uploadedfile import SimpleUploadedFile
from ninja.errors import HttpError

from ddpui.api import rls_api
from ddpui.core.rls import access_list_service as svc
from ddpui.core.rls.tasks import (
    SHEET_LOCK_PREFIX,
    invite_people_on_list_task,
    review_access_list_task,
)
from ddpui.models.org import Org
from ddpui.models.org_user import OrgUser
from ddpui.models.rls import OrgRlsSheet
from ddpui.models.role_based_access import Role
from ddpui.tests.api_tests.test_user_org_api import (  # pylint: disable=unused-import
    mock_request,
    seed_db,
)
from ddpui.tests.core.rls.test_access_list_service import FakeClient, fake_distinct, upload

pytestmark = pytest.mark.django_db


class FakeRedis:
    """Just enough of Redis for the sheet lock."""

    def __init__(self):
        self.store = {}

    def set(self, key, value, nx=False, ex=None):  # pylint: disable=unused-argument
        if nx and key in self.store:
            return None
        self.store[key] = value.encode()
        return True

    def get(self, key):
        return self.store.get(key)

    def delete(self, key):
        self.store.pop(key, None)


@pytest.fixture
def admin(seed_db):  # pylint: disable=redefined-outer-name,unused-argument
    org = Org.objects.create(name="Test Org", slug="test-org")
    user = User.objects.create(username="admin@test.com", email="admin@test.com")
    return OrgUser.objects.create(user=user, org=org, new_role=Role.objects.get(slug="admin"))


def test_endpoints_refused_when_row_access_off(admin):  # pylint: disable=redefined-outer-name
    # no OrgPreferences row, so the org's switch is off
    request = mock_request(admin)
    for call in (
        lambda: rls_api.download_template(request),
        lambda: rls_api.get_member_list(request, upload_id=1),
    ):
        with pytest.raises(HttpError) as err:
            call()
        assert err.value.status_code == 400
        assert str(err.value) == rls_api.ROW_ACCESS_OFF


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.rls.tasks.TaskProgress")
@patch("ddpui.core.rls.tasks.RedisClient")
@patch("ddpui.api.rls_api.review_access_list_task")
@patch("ddpui.api.rls_api.row_access_on", return_value=True)
def test_upload_is_reviewed_in_celery_and_stored(
    _row_access_on, mock_task, mock_redis_cls, mock_progress_cls, admin
):  # pylint: disable=redefined-outer-name
    mock_redis_cls.get_instance.return_value.get.return_value = None
    mock_redis_cls.get_instance.return_value.set.return_value = True
    # run the task right away instead of sending it to a worker
    mock_task.delay.side_effect = review_access_list_task
    file = SimpleUploadedFile("list.csv", b"email,district\nmember1@test.com,Pune\n")

    response = rls_api.upload_access_list(mock_request(admin), file)

    assert response["data"]["status"] == "reviewing"
    assert response["data"]["task_id"]
    draft = OrgRlsSheet.objects.get(org=admin.org, status=OrgRlsSheet.Status.DRAFT)
    mock_progress_cls.return_value.add.assert_called_with(
        {"message": "Sheet reviewed", "status": "completed", "upload_id": draft.id}
    )


@patch("ddpui.api.rls_api.access_list_service.check_upload")
@patch("ddpui.core.rls.tasks.RedisClient")
@patch("ddpui.api.rls_api.review_access_list_task")
@patch("ddpui.api.rls_api.row_access_on", return_value=True)
def test_second_upload_refused_while_a_review_runs(
    _row_access_on, mock_task, mock_redis_cls, mock_check_upload, admin
):  # pylint: disable=redefined-outer-name
    # the lock holds the running review's task id
    mock_redis_cls.get_instance.return_value.get.return_value = b"review:task-1"
    file = SimpleUploadedFile("list.csv", b"email,district\nmember1@test.com,Pune\n")

    with pytest.raises(HttpError) as err:
        rls_api.upload_access_list(mock_request(admin), file)

    assert err.value.status_code == 409
    assert str(err.value) == rls_api.REVIEW_RUNNING
    mock_check_upload.assert_not_called()
    mock_task.delay.assert_not_called()


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch("ddpui.core.rls.tasks.TaskProgress")
@patch("ddpui.core.rls.tasks.RedisClient")
def test_blocked_review_reports_errors_and_frees_the_lock(
    mock_redis_cls, mock_progress_cls, admin
):  # pylint: disable=redefined-outer-name
    redis = mock_redis_cls.get_instance.return_value
    redis.get.return_value = b"review:task-1"

    review_access_list_task(
        "task-1", admin.org.id, admin.id, "list.csv", ["ngo"], [["a@test.com", {"ngo": ["x"]}]]
    )

    mock_progress_cls.return_value.add.assert_called_with(
        {
            "message": "The file has errors and was not saved",
            "status": "blocked",
            "errors": [{"message": "Column 'ngo' is not in any table"}],
        }
    )
    redis.delete.assert_called_once_with(f"{SHEET_LOCK_PREFIX}{admin.org.id}")
    assert not OrgRlsSheet.objects.filter(org=admin.org).exists()


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.rls.tasks.TaskProgress")
@patch("ddpui.core.rls.tasks.RedisClient")
@patch("ddpui.api.rls_api.invite_people_on_list_task")
@patch("ddpui.api.rls_api.row_access_on", return_value=True)
def test_save_holds_the_lock_only_while_invites_are_sent(
    _row_access_on, mock_task, mock_redis_cls, _progress, admin
):  # pylint: disable=redefined-outer-name
    redis = FakeRedis()
    mock_redis_cls.get_instance.return_value = redis
    lock_key = f"{SHEET_LOCK_PREFIX}{admin.org.id}"

    nobody_new = upload(admin, "list.csv", b"email,district\nadmin@test.com,Pune\n")
    response = rls_api.save_access_list(mock_request(admin), nobody_new.id)
    assert response["data"] == {"emails_to_invite": [], "invites_queued": False, "task_id": None}
    mock_task.delay.assert_not_called()
    # nothing to send, so the lock is freed at once
    assert lock_key not in redis.store

    someone_new = upload(admin, "list.csv", b"email,district\nmember1@test.com,Pune\n")
    response = rls_api.save_access_list(mock_request(admin), someone_new.id)
    task_id = response["data"]["task_id"]
    assert response["data"]["emails_to_invite"] == ["member1@test.com"]
    assert response["data"]["invites_queued"] is True
    mock_task.delay.assert_called_once_with(task_id, admin.org.id, someone_new.id, admin.id)
    # held until the invite task ends
    assert redis.get(lock_key) == f"invite:{task_id}".encode()


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.rls.tasks.TaskProgress")
@patch("ddpui.core.rls.tasks.RedisClient")
@patch("ddpui.api.rls_api.row_access_on", return_value=True)
def test_upload_save_and_discard_refused_while_invites_are_sent(
    _row_access_on, mock_redis_cls, _progress, admin
):  # pylint: disable=redefined-outer-name
    redis = FakeRedis()
    mock_redis_cls.get_instance.return_value = redis
    draft = upload(admin, "list.csv", b"email,district\nmember1@test.com,Pune\n")
    redis.set(f"{SHEET_LOCK_PREFIX}{admin.org.id}", "invite:task-1")
    request = mock_request(admin)
    file = SimpleUploadedFile("list.csv", b"email,district\nmember1@test.com,Pune\n")

    with patch.object(svc, "check_upload") as mock_check_upload:
        for call in (
            lambda: rls_api.upload_access_list(request, file),
            lambda: rls_api.save_access_list(request, draft.id),
            lambda: rls_api.discard_access_list(request, draft.id),
        ):
            with pytest.raises(HttpError) as err:
                call()
            assert err.value.status_code == 409
            assert str(err.value) == rls_api.INVITES_RUNNING
    mock_check_upload.assert_not_called()
    draft.refresh_from_db()
    assert draft.status == OrgRlsSheet.Status.DRAFT


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.orguserfunctions.user_notifications")
@patch("ddpui.core.rls.tasks.TaskProgress")
@patch("ddpui.core.rls.tasks.RedisClient")
def test_invite_task_reports_the_result_and_frees_the_lock(
    mock_redis_cls, mock_progress_cls, _notifications, admin
):  # pylint: disable=redefined-outer-name
    redis = FakeRedis()
    mock_redis_cls.get_instance.return_value = redis
    draft = upload(admin, "list.csv", b"email,district\nmember1@test.com,Pune\n")
    svc.save_draft(admin, draft.id)
    redis.set(f"{SHEET_LOCK_PREFIX}{admin.org.id}", "invite:task-1")

    invite_people_on_list_task("task-1", admin.org.id, draft.id, admin.id)

    mock_progress_cls.return_value.add.assert_called_with(
        {
            "message": "Invites sent",
            "status": "completed",
            "invited": ["member1@test.com"],
            "failed": [],
        }
    )
    assert f"{SHEET_LOCK_PREFIX}{admin.org.id}" not in redis.store


@patch("ddpui.core.rls.audit_log.create_audit_log")
@patch("ddpui.core.rls.tasks.TaskProgress")
@patch("ddpui.core.rls.tasks.RedisClient")
def test_invite_task_is_audit_logged_with_failed_emails(
    mock_redis_cls, _progress, mock_audit, admin
):  # pylint: disable=redefined-outer-name
    mock_redis_cls.get_instance.return_value = FakeRedis()

    with patch.object(
        svc, "invite_people_on_list", return_value=(["new1@test.com"], ["new2@test.com"])
    ):
        invite_people_on_list_task("task-1", admin.org.id, 7, admin.id)
    with patch.object(svc, "invite_people_on_list", side_effect=RuntimeError("SES down")):
        invite_people_on_list_task("task-2", admin.org.id, 7, admin.id)

    calls = [call.kwargs for call in mock_audit.call_args_list]
    assert [(c["action"], c["resource_id"], c["orguser"], c["resource_fields"]) for c in calls] == [
        (
            "execute",
            "7",
            admin,
            {"event": "invites_sent", "invited": 1, "failed": ["new2@test.com"]},
        ),
        (
            "execute",
            "7",
            admin,
            {
                "event": "invites_sent",
                "error": "The invites could not be sent. Upload and save the list again to send them.",
            },
        ),
    ]


@patch.object(svc.WarehouseFactory, "get_warehouse_client", lambda org_warehouse: FakeClient())
@patch.object(svc, "_distinct_values", fake_distinct)
@patch("ddpui.core.rls.tasks.RedisClient")
@patch("ddpui.api.rls_api.invite_people_on_list_task")
@patch("ddpui.api.rls_api.row_access_on", return_value=True)
def test_save_still_succeeds_when_invites_cannot_be_queued(
    _row_access_on, mock_task, mock_redis_cls, admin
):  # pylint: disable=redefined-outer-name
    redis = FakeRedis()
    mock_redis_cls.get_instance.return_value = redis
    mock_task.delay.side_effect = ConnectionError("broker down")
    draft = upload(admin, "list.csv", b"email,district\nmember1@test.com,Pune\n")

    with patch("ddpui.core.rls.tasks.TaskProgress"):
        response = rls_api.save_access_list(mock_request(admin), draft.id)

    assert response["success"] is True
    assert response["data"] == {
        "emails_to_invite": ["member1@test.com"],
        "invites_queued": False,
        "task_id": None,
    }
    draft.refresh_from_db()
    assert draft.status == OrgRlsSheet.Status.LIVE
    # nothing will run, so the lock is freed
    assert f"{SHEET_LOCK_PREFIX}{admin.org.id}" not in redis.store
