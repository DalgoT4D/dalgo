# Row level security: uploaded RLS sheets, each person's rule from them, and the org's on/off switch

from django.db import migrations, models
import django.db.models.deletion


class Migration(migrations.Migration):
    dependencies = [
        ("ddpui", "0193_member_view_only"),
    ]

    operations = [
        migrations.CreateModel(
            name="OrgRlsSheet",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True, primary_key=True, serialize=False, verbose_name="ID"
                    ),
                ),
                (
                    "status",
                    models.CharField(
                        choices=[("draft", "Draft"), ("live", "Live")],
                        default="draft",
                        max_length=10,
                    ),
                ),
                ("file_name", models.CharField(max_length=255)),
                ("scope_columns", models.JSONField(default=list)),
                ("review_result", models.JSONField(default=dict)),
                ("uploaded_at", models.DateTimeField(auto_now_add=True)),
                ("saved_at", models.DateTimeField(null=True)),
                (
                    "org",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="rls_sheets",
                        to="ddpui.org",
                    ),
                ),
                (
                    "saved_by",
                    models.ForeignKey(
                        null=True,
                        on_delete=django.db.models.deletion.SET_NULL,
                        related_name="+",
                        to="ddpui.orguser",
                    ),
                ),
                (
                    "uploaded_by",
                    models.ForeignKey(
                        null=True,
                        on_delete=django.db.models.deletion.SET_NULL,
                        related_name="+",
                        to="ddpui.orguser",
                    ),
                ),
            ],
            options={
                "db_table": "org_rls_sheet",
            },
        ),
        migrations.CreateModel(
            name="OrgRls",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True, primary_key=True, serialize=False, verbose_name="ID"
                    ),
                ),
                ("email", models.EmailField(max_length=254, null=True)),
                ("scope_values", models.JSONField()),
                (
                    "orguser",
                    models.ForeignKey(
                        null=True, on_delete=django.db.models.deletion.CASCADE, to="ddpui.orguser"
                    ),
                ),
                (
                    "sheet",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="rows",
                        to="ddpui.orgrlssheet",
                    ),
                ),
            ],
            options={
                "db_table": "org_rls",
            },
        ),
        migrations.AddConstraint(
            model_name="orgrlssheet",
            constraint=models.UniqueConstraint(
                condition=models.Q(("status", "draft")),
                fields=("org",),
                name="one_draft_rls_sheet_per_org",
            ),
        ),
        migrations.AddConstraint(
            model_name="orgrlssheet",
            constraint=models.UniqueConstraint(
                condition=models.Q(("status", "live")),
                fields=("org",),
                name="one_live_rls_sheet_per_org",
            ),
        ),
        migrations.AddIndex(
            model_name="orgrls",
            index=models.Index(fields=["sheet", "orguser"], name="org_rls_sheet_orguser_idx"),
        ),
        migrations.AddConstraint(
            model_name="orgrls",
            constraint=models.CheckConstraint(
                check=models.Q(
                    models.Q(("email__isnull", True), ("orguser__isnull", False)),
                    models.Q(("email__isnull", False), ("orguser__isnull", True)),
                    _connector="OR",
                ),
                name="org_rls_orguser_or_email",
            ),
        ),
        migrations.AddField(
            model_name="orgpreferences",
            name="row_access_enabled",
            field=models.BooleanField(default=False),
        ),
    ]
