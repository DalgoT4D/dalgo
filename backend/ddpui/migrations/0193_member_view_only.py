# Members become view-only. Seed loaddata never deletes rows, so removing
# Member permissions must ship as a data migration to reach existing databases.

from django.db import migrations

MEMBER_ROLE_SLUG = "member"

REMOVED_PERMISSION_SLUGS = [
    "can_create_charts",
    "can_edit_charts",
    "can_delete_charts",
    "can_create_dashboards",
    "can_edit_dashboards",
    "can_delete_dashboards",
    "can_create_kpis",
    "can_edit_kpis",
    "can_delete_kpis",
    "can_view_warehouse_data",
    "can_view_warehouses",
]


def remove_member_permissions(apps, schema_editor):
    RolePermission = apps.get_model("ddpui", "RolePermission")

    RolePermission.objects.filter(
        role__slug=MEMBER_ROLE_SLUG, permission__slug__in=REMOVED_PERMISSION_SLUGS
    ).delete()


# on rollback to 0192 (`migrate ddpui 0192`), gives Members back the permissions removed above
def reverse_remove_member_permissions(apps, schema_editor):
    Role = apps.get_model("ddpui", "Role")
    Permission = apps.get_model("ddpui", "Permission")
    RolePermission = apps.get_model("ddpui", "RolePermission")

    member = Role.objects.filter(slug=MEMBER_ROLE_SLUG).first()
    if member is None:
        return
    for permission in Permission.objects.filter(slug__in=REMOVED_PERMISSION_SLUGS):
        RolePermission.objects.get_or_create(role=member, permission=permission)


def set_member_floor_view(apps, schema_editor):
    OrgPreferences = apps.get_model("ddpui", "OrgPreferences")

    OrgPreferences.objects.exclude(default_member_level="view").update(default_member_level="view")


class Migration(migrations.Migration):
    dependencies = [
        ("ddpui", "0192_notification_type_field"),
    ]

    operations = [
        migrations.RunPython(remove_member_permissions, reverse_remove_member_permissions),
        # the previous per-org floor values aren't kept, so there is nothing to restore
        migrations.RunPython(set_member_floor_view, migrations.RunPython.noop),
    ]
