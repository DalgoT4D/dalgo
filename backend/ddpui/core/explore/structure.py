"""Schema-only metadata for the Explore inspector and its clipboard export."""

import re

from google.api_core import exceptions as google_errors

from ddpui.core.datainsights.insights.insight_interface import TranslateColDataType as Kind
from ddpui.core.explore.errors import ACCESS_DENIED, ExploreError
from ddpui.core.explore.readers import PG_RELATIONS


def metric_type(data_type):
    """Use the same type for the structure view and its one-column statistics job."""
    name = re.sub(r"\([\d, ]+\)", "", data_type.lower())
    if name in {
        "smallint",
        "integer",
        "bigint",
        "decimal",
        "numeric",
        "real",
        "double precision",
        "int64",
        "float",
        "float64",
        "bignumeric",
    }:
        return Kind.NUMERIC
    if name in {"text", "character varying", "varchar", "character", "string"}:
        return Kind.STRING
    if name in {"boolean", "bool"}:
        return Kind.BOOL
    if name in {
        "date",
        "datetime",
        "timestamp",
        "timestamp with time zone",
        "timestamp without time zone",
    }:
        return Kind.DATETIME
    if name in {"json", "jsonb"}:
        return Kind.JSON
    # Keep arrays, structs, user-defined types, etc. available for SQL generation.
    return None


# Use the same schema and relation grants for both ends of a foreign key.
# Paging can use a unique index in place of a primary key. The inspector must
# distinguish them and retain the declared order of composite keys.
_POSTGRES_STRUCTURE = f"""
    WITH target AS (
        SELECT c.oid, c.relkind, c.relhassubclass {PG_RELATIONS}
          AND n.nspname = %(schema)s AND c.relname = %(table)s
    )
    SELECT
        (SELECT json_agg(json_build_object(
            'name', a.attname, 'data_type', format_type(a.atttypid, a.atttypmod),
            'nullable', NOT a.attnotnull,
            'has_default', a.atthasdef OR a.attidentity <> ''
        ) ORDER BY a.attnum)
         FROM pg_attribute a
         WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped),
        (SELECT json_agg(json_build_object(
            'primary', i.indisprimary,
            'columns', ARRAY(
                SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(num, pos)
                JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.num
                WHERE k.pos <= i.indnkeyatts ORDER BY k.pos
            )
        ) ORDER BY i.indexrelid)
         FROM pg_index i
         WHERE i.indrelid = t.oid AND i.indisunique AND i.indisvalid AND i.indisready
           AND i.indpred IS NULL AND i.indexprs IS NULL
           AND (t.relkind <> 'r' OR NOT t.relhassubclass)),
        (SELECT json_agg(json_build_object(
            'columns', ARRAY(
                SELECT a.attname FROM unnest(f.conkey) WITH ORDINALITY k(num, pos)
                JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.num ORDER BY k.pos
            ),
            'referenced_schema', r.nspname, 'referenced_table', r.relname,
            'referenced_columns', ARRAY(
                SELECT a.attname FROM unnest(f.confkey) WITH ORDINALITY k(num, pos)
                JOIN pg_attribute a ON a.attrelid = f.confrelid AND a.attnum = k.num ORDER BY k.pos
            )
        ) ORDER BY f.oid)
         FROM pg_constraint f
         JOIN (SELECT c.oid, n.nspname, c.relname {PG_RELATIONS}) r ON r.oid = f.confrelid
         WHERE f.conrelid = t.oid AND f.contype = 'f')
    FROM target t
"""


def _postgres(reader, schema, table):
    rows = reader._run(_POSTGRES_STRUCTURE, {"schema": schema, "table": table}, metadata=True)
    if not rows:
        raise ExploreError(403, ACCESS_DENIED)
    columns, keys, references = rows[0]
    primary, unique = [], []
    for key in keys or []:
        if key["primary"]:
            primary = key["columns"]
        elif key["columns"] not in unique:
            unique.append(key["columns"])
    return columns or [], primary, unique, references or []


def _bq_field(field):
    # Preserve the warehouse's declared type and parameters independently
    # from the coarse family used to choose a statistics calculation.
    kind = field.field_type
    if field.precision is not None:
        scale = f", {field.scale}" if field.scale is not None else ""
        kind = f"{kind}({field.precision}{scale})"
    elif field.max_length is not None:
        kind = f"{kind}({field.max_length})"
    elif field.range_element_type:
        kind = f"{kind}<{field.range_element_type.element_type}>"
    column = {
        "name": field.name,
        "data_type": f"ARRAY<{kind}>" if field.mode == "REPEATED" else kind,
        "nullable": field.mode == "NULLABLE",
        "has_default": bool(field.default_value_expression),
    }
    if field.fields:
        column["fields"] = [_bq_field(child) for child in field.fields]
    return column


def _bigquery(reader, schema, table):
    metadata = reader.readable_table(schema, table)
    constraints = metadata.table_constraints
    columns = [_bq_field(field) for field in metadata.schema]
    primary, references = [], []
    if constraints and constraints.primary_key:
        primary = constraints.primary_key.columns
    for key in (constraints and constraints.foreign_keys) or []:
        ref = key.referenced_table
        if ref.project != reader.catalog:
            continue
        try:
            reader.readable_table(ref.dataset_id, ref.table_id)
        except (google_errors.Forbidden, google_errors.NotFound):
            continue
        except ExploreError as exc:
            if exc.status == 403:
                continue
            raise
        references.append(
            {
                "columns": [pair.referencing_column for pair in key.column_references],
                "referenced_schema": ref.dataset_id,
                "referenced_table": ref.table_id,
                "referenced_columns": [pair.referenced_column for pair in key.column_references],
            }
        )
    return columns, primary, [], references


def table_structure(reader, schema, table):
    """Use catalog metadata only. Never return default expressions or row values."""
    read = _postgres if reader.dialect == "postgres" else _bigquery
    columns, primary, unique, references = read(reader, schema, table)
    for column in columns:
        column["translated_type"] = metric_type(column["data_type"])
    return {
        "dialect": reader.dialect,
        "constraints_enforced": reader.dialect == "postgres",
        "schema": schema,
        "table": table,
        "qualified_name": reader.qualified_name(schema, table),
        "columns": columns,
        "primary_key": primary,
        "unique_keys": unique,
        "foreign_keys": references,
    }
