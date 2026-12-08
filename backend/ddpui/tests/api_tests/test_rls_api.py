"""Row access API: endpoints are refused while row access is off."""

import pytest
from django.contrib.auth.models import User
from ninja.errors import HttpError

from ddpui.api import rls_api
from ddpui.models.org import Org
from ddpui.models.org_user import OrgUser
from ddpui.models.role_based_access import Role
from ddpui.tests.api_tests.test_user_org_api import (  # pylint: disable=unused-import
    mock_request,
    seed_db,
)

pytestmark = pytest.mark.django_db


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
