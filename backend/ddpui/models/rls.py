"""Row level security: which rows each person in an org may see."""

from django.db import models
from django.db.models import Q

from ddpui.models.org import Org
from ddpui.models.org_user import OrgUser


class OrgRlsSheet(models.Model):
    """One uploaded RLS sheet: the live one, or a draft waiting for review and save."""

    class Status(models.TextChoices):
        DRAFT = "draft"
        LIVE = "live"

    org = models.ForeignKey(Org, on_delete=models.CASCADE, related_name="rls_sheets")
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.DRAFT)
    file_name = models.CharField(max_length=255)
    # CSV header minus email, e.g. ["district", "taluka", "dam_id"]
    scope_columns = models.JSONField(default=list)
    # warnings, info, people, tables and counts from the review; never blocking errors
    review_result = models.JSONField(default=dict)
    previewed = models.BooleanField(default=False)
    uploaded_by = models.ForeignKey(OrgUser, null=True, on_delete=models.SET_NULL, related_name="+")
    uploaded_at = models.DateTimeField(auto_now_add=True)
    saved_by = models.ForeignKey(OrgUser, null=True, on_delete=models.SET_NULL, related_name="+")
    saved_at = models.DateTimeField(null=True)

    class Meta:
        db_table = "org_rls_sheet"
        constraints = [
            models.UniqueConstraint(
                fields=["org"], condition=Q(status="draft"), name="one_draft_rls_sheet_per_org"
            ),
            models.UniqueConstraint(
                fields=["org"], condition=Q(status="live"), name="one_live_rls_sheet_per_org"
            ),
        ]


class OrgRls(models.Model):
    """One person's rule from a sheet. Several rules for the same person add up."""

    sheet = models.ForeignKey(OrgRlsSheet, on_delete=models.CASCADE, related_name="rows")
    # set once the person is in the org
    orguser = models.ForeignKey(OrgUser, null=True, on_delete=models.CASCADE)
    # lowercased; only until they join
    email = models.EmailField(null=True)
    # "*" = every value, [] = none, ["Pune", "Nashik"] = those values
    scope_values = models.JSONField()

    class Meta:
        db_table = "org_rls"
        indexes = [models.Index(fields=["sheet", "orguser"], name="org_rls_sheet_orguser_idx")]
        constraints = [
            models.CheckConstraint(
                check=Q(orguser__isnull=False, email__isnull=True)
                | Q(orguser__isnull=True, email__isnull=False),
                name="org_rls_orguser_or_email",
            ),
        ]
