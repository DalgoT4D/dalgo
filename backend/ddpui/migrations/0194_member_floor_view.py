# Members are always view-only: every org's Member floor becomes View.

from django.db import migrations


def set_member_floor_view(apps, schema_editor):
    OrgPreferences = apps.get_model("ddpui", "OrgPreferences")

    OrgPreferences.objects.exclude(default_member_level="view").update(default_member_level="view")


class Migration(migrations.Migration):
    dependencies = [
        ("ddpui", "0193_member_view_only_permissions"),
    ]

    operations = [
        # the previous per-org values aren't kept, so there is nothing to restore
        migrations.RunPython(set_member_floor_view, migrations.RunPython.noop),
    ]
