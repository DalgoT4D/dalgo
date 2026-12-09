"""A table's columns and their types, cached in Redis for row filtering."""

import json
from typing import Optional

from ddpui.core.rls.constants import COLUMNS_CACHE_SECONDS
from ddpui.models.org import OrgWarehouse
from ddpui.utils.redis_client import RedisClient


def _cache_key(org_id: int, schema: str, table: str) -> str:
    return f"rls_cols:{org_id}:{schema}.{table}"


def _warehouse_client(org_id: int):
    # imported here: the warehouse clients import the query builder, which imports this module
    from ddpui.utils.warehouse.client.warehouse_factory import (  # pylint: disable=import-outside-toplevel
        WarehouseFactory,
    )

    org_warehouse = OrgWarehouse.objects.filter(org_id=org_id).first()
    return WarehouseFactory.get_warehouse_client(org_warehouse)


def _python_type_name(sql_type) -> Optional[str]:
    """e.g. INTEGER -> "int"; None when SQLAlchemy can't tell."""
    try:
        return sql_type.python_type.__name__
    except Exception:  # pylint: disable=broad-exception-caught
        return None


def table_columns(org_id: int, schema: str, table: str) -> dict[str, Optional[str]]:
    """{column: python type name}; a failed read raises and is not cached."""
    redis = RedisClient.get_instance()
    key = _cache_key(org_id, schema, table)
    cached = redis.get(key)
    if cached:
        return json.loads(cached)

    inspector = _warehouse_client(org_id).inspect_obj
    columns = {
        col["name"]: _python_type_name(col["type"])
        for col in inspector.get_columns(table_name=table, schema=schema)
    }
    redis.set(key, json.dumps(columns), ex=COLUMNS_CACHE_SECONDS)
    return columns


def forget_org(org_id: int) -> None:
    """Drop every cached table of the org, so the next query reads columns fresh."""
    redis = RedisClient.get_instance()
    for key in redis.scan_iter(match=f"rls_cols:{org_id}:*"):
        redis.delete(key)
