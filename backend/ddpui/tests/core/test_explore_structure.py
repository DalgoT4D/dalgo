"""Schema-only metadata and column-scoped statistics."""
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from google.cloud import bigquery

from ddpui.core.datainsights.generate_result import _reader_insights
from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.readers import BigQueryReader, Column, Result
from ddpui.core.explore.structure import table_structure
from ddpui.schemas.warehouse_api_schemas import RequestorColumnSchema


def test_bigquery_structure_keeps_nested_fields_and_only_readable_relationships():
    reader = BigQueryReader.__new__(BigQueryReader)
    reader.catalog = "local"
    reader.client = Mock()
    reader.remaining = lambda: 5
    reader.client.test_iam_permissions.side_effect = lambda ref, *args, **kwargs: {
        "permissions": ["bigquery.tables.getData"] if ref.table_id != "private" else []
    }

    def reference(project, table):
        return {
            "name": "fk",
            "referencedTable": {"projectId": project, "datasetId": "sales", "tableId": table},
            "columnReferences": [{"referencingColumn": "id", "referencedColumn": "item_id"}],
        }

    reader.client.get_table.return_value = bigquery.Table.from_api_repr(
        {
            "tableReference": {"projectId": "local", "datasetId": "sales", "tableId": "orders"},
            "schema": {
                "fields": [
                    {"name": "id", "type": "INTEGER", "mode": "REQUIRED"},
                    {
                        "name": "items",
                        "type": "RECORD",
                        "mode": "REPEATED",
                        "fields": [
                            {
                                "name": "sku",
                                "type": "STRING",
                                "maxLength": "64",
                                "mode": "NULLABLE",
                                "defaultValueExpression": "'private literal'",
                            }
                        ],
                    },
                    {"name": "amount", "type": "NUMERIC", "precision": "14", "scale": "2"},
                    {"name": "period", "type": "RANGE", "rangeElementType": {"type": "DATE"}},
                ]
            },
            "tableConstraints": {
                "primaryKey": {"columns": ["id"]},
                "foreignKeys": [
                    reference("local", "items"),
                    reference("other", "external"),
                    reference("local", "private"),
                ],
            },
        }
    )
    data = table_structure(reader, "sales", "orders")
    assert data["qualified_name"] == "`local.sales.orders`"
    assert data["primary_key"] == ["id"] and not data["constraints_enforced"]
    assert data["foreign_keys"] == [
        {
            "columns": ["id"],
            "referenced_schema": "sales",
            "referenced_table": "items",
            "referenced_columns": ["item_id"],
        }
    ]
    assert data["columns"][0]["translated_type"] == "Numeric"
    items = data["columns"][1]
    assert items["data_type"] == "ARRAY<RECORD>" and items["translated_type"] is None
    assert items["fields"] == [
        {"name": "sku", "data_type": "STRING(64)", "nullable": True, "has_default": True}
    ]
    assert data["columns"][2]["data_type"] == "NUMERIC(14, 2)"
    assert data["columns"][2]["translated_type"] == "Numeric"
    assert data["columns"][3]["data_type"] == "RANGE<DATE>"
    reader.client.query.assert_not_called()
    with pytest.raises(ExploreError) as denied:
        table_structure(reader, "sales", "private")
    assert denied.value.status == 403
    assert reader.client.get_table.call_count == 2


def test_explore_metrics_only_aggregate_the_requested_field():
    warehouse = SimpleNamespace(wtype="postgres", org=Mock())
    reader, client = Mock(), Mock()
    client.engine = None
    client.get_wtype.return_value = "postgres"
    reader.columns.return_value = [Column("payload", "json"), Column("unrelated", "uuid[]")]
    keys = [
        "count_payload",
        "countNull_payload",
        "countDistinct__payload",
        "maxVal_payload",
        "minVal_payload",
    ]
    reader.execute.return_value = Result(
        [Column(key, "") for key in keys], [(4, 1, None, None, None)]
    )
    request = RequestorColumnSchema(db_schema="sales", db_table="events", column_name="payload")
    module = "ddpui.core.datainsights.generate_result"
    with patch(f"{module}.retrieve_warehouse_credentials"), patch(
        f"{module}.get_reader", return_value=reader
    ), patch(f"{module}.WarehouseFactory.connect", return_value=client):
        result = _reader_insights(warehouse, request)
    assert result["countNull"] == 1 and result["countDistinct"] is None
    client.get_table_columns.assert_not_called()
    reader.execute.assert_called_once()
    sql = reader.execute.call_args.args[0]
    assert "unrelated" not in sql and "DISTINCT" not in sql and "payload" in sql
