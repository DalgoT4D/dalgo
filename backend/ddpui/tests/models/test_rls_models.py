"""Database rules on the RLS sheet and rule models."""

import pytest
from django.contrib.auth.models import User
from django.db import IntegrityError, transaction

from ddpui.models.org import Org
from ddpui.models.org_user import OrgUser
from ddpui.models.rls import OrgRls, OrgRlsSheet

pytestmark = pytest.mark.django_db


@pytest.fixture
def org():
    return Org.objects.create(name="Test Org", slug="test-org")


@pytest.fixture
def other_org():
    return Org.objects.create(name="Other Org", slug="other-org")


def _draft(org):
    return OrgRlsSheet.objects.create(
        org=org, status=OrgRlsSheet.Status.DRAFT, file_name="access.csv"
    )


def test_second_draft_in_same_org_is_refused(org, other_org):
    _draft(org)

    with pytest.raises(IntegrityError), transaction.atomic():
        _draft(org)

    # the rule is per org
    _draft(other_org)
    assert OrgRlsSheet.objects.filter(status="draft").count() == 2


def test_row_needs_exactly_one_of_orguser_or_email(org):
    sheet = _draft(org)
    user = User.objects.create(username="member1", email="member1@test.com")
    member = OrgUser.objects.create(user=user, org=org)
    scope = {"district": ["Solapur"]}

    with pytest.raises(IntegrityError), transaction.atomic():
        OrgRls.objects.create(
            sheet=sheet, orguser=member, email="member1@test.com", scope_values=scope
        )
    with pytest.raises(IntegrityError), transaction.atomic():
        OrgRls.objects.create(sheet=sheet, scope_values=scope)

    OrgRls.objects.create(sheet=sheet, orguser=member, scope_values=scope)
    OrgRls.objects.create(sheet=sheet, email="invited@test.com", scope_values=scope)
    assert sheet.rows.count() == 2
