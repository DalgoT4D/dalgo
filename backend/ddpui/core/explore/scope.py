"""Opaque identity shared by table discovery and SQL export authorization."""

import json

from django.utils.crypto import salted_hmac

from ddpui.models.org import OrgWarehouse


def warehouse_scope(reader, warehouse: OrgWarehouse) -> str:
    """Change the scope on destination or reader changes without exposing either."""
    value = json.dumps(
        [
            warehouse.org_id,
            warehouse.pk,
            warehouse.updated_at.isoformat(),
            reader.dialect,
            reader.catalog,
            getattr(reader, "config_version", ""),
        ]
    )
    return salted_hmac("ddpui.explore.warehouse.v1", value, algorithm="sha256").hexdigest()
