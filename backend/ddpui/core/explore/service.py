"""Explore operations shared by the tabbed grid, SQL and existing table tools."""


from ddpui.core.explore.readers import BigQueryReader, PostgresReader
from ddpui.core.explore.scope import warehouse_scope
from ddpui.models.org import OrgWarehouse

Reader = PostgresReader | BigQueryReader


def list_tables(reader: Reader, warehouse: OrgWarehouse):
    scope = warehouse_scope(reader, warehouse)
    return [
        {
            "id": f"{schema}-{table}",
            "schema": schema,
            "name": table,
            "type": "source",
            "qualified_name": reader.qualified_name(schema, table),
            "warehouse_scope": scope,
            "warehouse_dialect": reader.dialect,
        }
        for schema, table in sorted(reader.tables())
    ]
