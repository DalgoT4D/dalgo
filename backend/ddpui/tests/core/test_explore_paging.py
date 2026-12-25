"""Integration tests for the actual PostgreSQL catalog, cursor and paging code."""

import os
import json
from contextlib import contextmanager
from datetime import datetime, timezone
from io import StringIO
from pathlib import Path
from statistics import median
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from django.db import connection, transaction
from pydantic import ValidationError

from ddpui.core.explore import service
from ddpui.core.datainsights.generate_result import _reader_insights
from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.preview import compile_preview
from ddpui.core.explore.readers import PostgresReader
from ddpui.core.explore.structure import table_structure
from ddpui.schemas.warehouse_api_schemas import ExplorePreviewRequest, RequestorColumnSchema

pytestmark = pytest.mark.django_db
MEMBER = SimpleNamespace(id=2, pk=2, user_id=1, org_id=3)
WAREHOUSE = SimpleNamespace(pk=8, org_id=3, updated_at=datetime(2026, 1, 1, tzinfo=timezone.utc))


@pytest.fixture
def warehouse(settings):
    """Share pytest's rollback-only transaction so even catalog fixtures disappear."""
    settings.EXPLORE_PREVIEW_BATCH_SIZE = 37
    settings.EXPLORE_SQL_MAX_ROWS = 47
    schema = "paging_" + uuid4().hex
    with connection.cursor() as db:
        db.execute(f'CREATE SCHEMA "{schema}"')
        db.execute(
            f"""CREATE TABLE {schema}.events AS
            SELECT i AS n, CASE WHEN i % 7 <> 0 THEN i % 3 END AS status,
            (i % 5)::text AS region, decode('ff', 'hex') AS bytes
            FROM generate_series(1, 813) t(i)"""
        )
        db.execute(f"CREATE VIEW {schema}.events_view AS SELECT * FROM {schema}.events")

        @contextmanager
        def shared():
            with connection.connection.cursor() as cursor:
                yield cursor

        reader = PostgresReader.__new__(PostgresReader)
        reader.catalog = "test"
        reader._read_only_cursor = shared

        def fetch(table="events", **params):
            request = ExplorePreviewRequest(schema=schema, table=table, **params)
            return service.preview(reader, MEMBER, WAREHOUSE.pk, request)

        yield schema, db, reader, fetch


def test_structure_reports_declared_keys_in_order_and_omits_values(warehouse):
    schema, db, reader, _ = warehouse
    db.execute(f"CREATE TABLE {schema}.parents (a int, b int, PRIMARY KEY (b, a))")
    db.execute(
        f"""CREATE TABLE {schema}."Order items" (
            id int GENERATED ALWAYS AS IDENTITY,
            label varchar(20) DEFAULT 'private literal', price numeric(8,2),
            a int, b int, seen_at timestamp(3) with time zone, tags text[], PRIMARY KEY (a, id),
            FOREIGN KEY (b, a) REFERENCES {schema}.parents (b, a))"""
    )
    db.execute(f'CREATE UNIQUE INDEX ON {schema}."Order items" (b, label) INCLUDE (price)')
    db.execute(f'CREATE UNIQUE INDEX ON {schema}."Order items" (id) WHERE id > 1')
    db.execute(f'CREATE UNIQUE INDEX ON {schema}."Order items" (lower(label))')
    data = table_structure(reader, schema, "Order items")
    assert data["qualified_name"] == f'"{schema}"."Order items"'
    assert data["primary_key"] == ["a", "id"]
    assert data["unique_keys"] == [["b", "label"]]
    assert data["foreign_keys"] == [
        {
            "columns": ["b", "a"],
            "referenced_schema": schema,
            "referenced_table": "parents",
            "referenced_columns": ["b", "a"],
        }
    ]
    cols = data["columns"]
    assert [c["name"] for c in cols] == ["id", "label", "price", "a", "b", "seen_at", "tags"]
    assert cols[0]["has_default"] and not cols[0]["nullable"]
    assert cols[1]["nullable"] and cols[1]["has_default"]
    assert cols[1]["data_type"] == "character varying(20)"
    assert cols[2]["data_type"] == "numeric(8,2)" and cols[2]["translated_type"] == "Numeric"
    assert cols[5]["data_type"] == "timestamp(3) with time zone"
    assert cols[5]["translated_type"] == "Datetime"
    assert cols[-1]["data_type"] == "text[]"
    assert cols[-1]["translated_type"] is None
    assert "private literal" not in json.dumps(data)
    assert table_structure(reader, schema, "events_view")["primary_key"] == []
    db.execute(f"CREATE UNIQUE INDEX ON {schema}.events (n)")
    info = table_structure(reader, schema, "events")
    assert info["primary_key"] == [] and info["unique_keys"] == [["n"]]
    with pytest.raises(ExploreError) as exc:
        table_structure(reader, "pg_catalog", "pg_class")
    assert exc.value.status == 403


def _label_stats(schema, reader):
    client = Mock()
    client.engine = None
    client.get_wtype.return_value = "postgres"
    module = "ddpui.core.datainsights.generate_result"
    with patch(f"{module}.retrieve_warehouse_credentials"), patch(
        f"{module}.get_reader", return_value=reader
    ), patch(f"{module}.WarehouseFactory.connect", return_value=client):
        return _reader_insights(
            SimpleNamespace(wtype="postgres", org=Mock()),
            RequestorColumnSchema(db_schema=schema, db_table="labels", column_name="category"),
        )


def test_structure_statistics_separate_real_categories_from_nulls(warehouse):
    schema, db, reader, _ = warehouse
    db.execute(f"CREATE TABLE {schema}.labels (category text, ignored uuid[])")
    db.execute(
        f"""INSERT INTO {schema}.labels (category)
        VALUES ('other'), ('other'), ('other'), ('one'), ('two'), ('three'), ('four'),
               ('five'), ('six'), (NULL), (NULL)"""
    )
    results = _label_stats(schema, reader)
    assert results["count"] == 11 and results["countNull"] == 2
    assert results["countDistinct"] == 7
    values = results["charts"][0]["data"]
    assert len(values) == 5 and values[0] == {"category": "other", "count": 3}


def test_statistics_dont_sort_all_unique_text_or_cache_it(warehouse):
    schema, db, reader, _ = warehouse
    db.execute(f"CREATE TABLE {schema}.labels (category text)")
    db.execute(f"INSERT INTO {schema}.labels VALUES ('one'), ('two'), (NULL)")
    with patch("ddpui.core.datainsights.generate_result.StringDistribution.top_values_sql") as top:
        results = _label_stats(schema, reader)
    top.assert_not_called()
    assert results["countDistinct"] == 2
    assert results["charts"][0]["data"] == []


def test_statistics_shorten_labels_after_grouping_by_the_complete_value(warehouse):
    schema, db, reader, _ = warehouse
    db.execute(f"CREATE TABLE {schema}.labels (category text)")
    db.execute(
        f"""INSERT INTO {schema}.labels
        SELECT repeat('x', 10000) || suffix FROM (VALUES ('a'), ('a'), ('b')) s(suffix)"""
    )
    results = _label_stats(schema, reader)
    values = results["charts"][0]["data"]
    assert [item["count"] for item in values] == [2, 1]
    assert all(item["category"] == "x" * 256 + "…" for item in values)


def test_catalog_chooses_only_proven_keys(warehouse):
    schema, db, reader, fetch = warehouse

    def keys(name):
        return [(c.name, c.key_position) for c in reader.columns(schema, name) if c.primary]

    db.execute(f"CREATE UNIQUE INDEX ON {schema}.events (n)")
    db.execute(f"CREATE UNIQUE INDEX ON {schema}.events (n) WHERE n > 0")
    db.execute(f"CREATE UNIQUE INDEX ON {schema}.events (abs(n))")
    assert keys("events") == []  # even if n happens not to contain NULL today
    db.execute(f"DROP INDEX {schema}.events_n_idx")
    db.execute(f"ALTER TABLE {schema}.events ALTER COLUMN n SET NOT NULL")
    db.execute(f"ALTER TABLE {schema}.events ALTER COLUMN region SET NOT NULL")
    assert keys("events") == []
    db.execute(f"CREATE UNIQUE INDEX ON {schema}.events (region, n) INCLUDE (status)")
    assert keys("events") == [("n", 2), ("region", 1)]
    first = fetch()
    assert [r[0] for r in first.rows] == list(range(5, 186, 5))
    assert fetch(cursor=first.next_cursor).rows[0][0] == 190
    db.execute(f"ALTER TABLE {schema}.events ADD PRIMARY KEY (n) INCLUDE (status)")
    assert keys("events") == [("n", 1)]
    assert keys("events_view") == []
    with pytest.raises(ExploreError) as exc:
        fetch(cursor=first.next_cursor)
    assert exc.value.status == 409
    db.execute(f"CREATE TABLE {schema}.child () INHERITS ({schema}.events)")
    assert keys("events") == []
    assert not reader.columns(schema, "events")[0].relation.heap


@pytest.mark.parametrize("table", ["events", "events_view", "events_keyed"])
def test_no_skips_in_either_direction_including_short_previous_page(warehouse, table):
    schema, db, reader, fetch = warehouse
    if table == "events_keyed":
        db.execute(f"CREATE TABLE {schema}.events_keyed AS SELECT * FROM {schema}.events")
        db.execute(f"ALTER TABLE {schema}.events_keyed ADD PRIMARY KEY (n)")
    if table == "events" and connection.pg_version >= 140000:
        assert reader.columns(schema, table)[0].relation.heap
    if table == "events_view":
        assert not reader.columns(schema, table)[0].relation.heap
    first = fetch(table, offset=17)
    assert first.offset == 17 and first.page_size == 37
    assert [c.name for c in first.columns] == ["n", "status", "region", "bytes"]
    head = fetch(table, cursor=first.previous_cursor)
    assert head.offset == 0 and head.previous_cursor is None
    assert [row[0] for row in head.rows] == list(range(1, 18))
    assert fetch(table, cursor=head.next_cursor).rows == first.rows
    pages = [first]
    while pages[-1].next_cursor:
        assert len(pages) < 30
        pages.append(fetch(table, cursor=pages[-1].next_cursor))
    assert [r[0] for p in pages for r in p.rows] == list(range(18, 814))
    current = pages.pop()
    while pages:
        current = fetch(table, cursor=current.previous_cursor)
        previous = pages.pop()
        assert current.offset == previous.offset and current.rows == previous.rows
    with pytest.raises(ExploreError, match="outside"):
        fetch(table, offset=813)
    with pytest.raises(ExploreError, match="outside"):
        fetch(table, offset=2**53 - 1)


@pytest.mark.parametrize("kind", ["TABLE", "VIEW"])
def test_duplicate_rows_and_nulls_survive_boundaries(warehouse, kind):
    schema, db, reader, fetch = warehouse
    db.execute(
        f"CREATE {kind} {schema}.dupes AS SELECT n / 120 AS grp, NULL::text AS val FROM {schema}.events"
    )
    page = fetch("dupes")
    rows = list(page.rows)
    while page.next_cursor:
        page = fetch("dupes", cursor=page.next_cursor)
        rows.extend(page.rows)
    assert rows == [[n // 120, None] for n in range(1, 814)]


@pytest.mark.parametrize("table", ["events", "events_view"])
def test_changed_boundary_never_appends_mismatched_page(warehouse, table):
    schema, db, _, fetch = warehouse
    first = fetch(table)
    second = fetch(table, cursor=first.next_cursor)
    db.execute(f"DELETE FROM {schema}.events WHERE n = 38")
    for token in (first.next_cursor, second.previous_cursor):
        with pytest.raises(ExploreError) as exc:
            fetch(table, cursor=token)
        assert exc.value.status == 409


@pytest.mark.parametrize("table", ["events", "events_view"])
def test_keyless_stacked_order_filters_and_reverse(warehouse, table):
    _, _, _, fetch = warehouse
    options = dict(
        filters=[dict(column="n", operator="gt", value="300")],
        sorts=[dict(column="status", direction="asc"), dict(column="n", direction="desc")],
    )
    first = fetch(table, **options)
    second = fetch(table, cursor=first.next_cursor, **options)
    assert fetch(table, cursor=second.previous_cursor, **options).rows == first.rows
    expected = sorted(range(301, 814), key=lambda n: (n % 3 if n % 7 else 4, -n))
    assert [r[0] for r in first.rows + second.rows] == expected[:74]
    with pytest.raises(ExploreError) as exc:
        fetch(table, cursor=first.next_cursor)
    assert exc.value.status == 409


def test_query_keeps_literal_percent_identical_labels_and_limit_offset(warehouse):
    schema, _, reader, _ = warehouse
    sql = f"SELECT n AS x, '10%' AS x FROM {schema}.events ORDER BY n LIMIT 129 OFFSET 21"

    def run(cursor=None):
        return service.query(reader, MEMBER, WAREHOUSE, sql, cursor)

    first = run()
    second = run(first.next_cursor)
    third = run(second.next_cursor)
    assert [c.name for c in third.columns] == ["x", "x"]
    assert [p.offset for p in (first, second, third)] == [0, 47, 94]
    assert first.rows + second.rows + third.rows == [[i, "10%"] for i in range(22, 151)]
    assert not third.next_cursor and third.truncated and third.export_token
    assert run(third.previous_cursor).rows == second.rows
    assert run(second.previous_cursor).rows == first.rows
    jumped = service.query(reader, MEMBER, WAREHOUSE, sql, offset=121)
    assert jumped.offset == 121 and jumped.rows == [[i, "10%"] for i in range(143, 151)]
    assert jumped.export_token and run(jumped.previous_cursor).rows[-1] == [142, "10%"]
    with pytest.raises(ExploreError) as exc:
        service.query(reader, MEMBER, WAREHOUSE, sql + " ", first.next_cursor)
    assert exc.value.status == 409
    with patch.object(reader, "tables", return_value=set()):
        with pytest.raises(ExploreError) as exc:
            run(first.next_cursor)
        assert exc.value.status == 403


@pytest.mark.parametrize("keyed", [True, False])
def test_large_text_anchor_falls_back_to_absolute_page(warehouse, keyed):
    schema, db, _, fetch = warehouse
    if keyed:
        db.execute(f"ALTER TABLE {schema}.events ADD PRIMARY KEY (n)")
    db.execute(f"UPDATE {schema}.events SET region = repeat('x', 30000)")
    args = {"sort": {"column": "region", "direction": "asc"}}
    first = fetch(**args)
    assert len(first.next_cursor) < 1024
    second = fetch(cursor=first.next_cursor, **args)
    assert second.rows[0][0] == 38
    assert fetch(cursor=second.previous_cursor, **args).rows == first.rows
    third = fetch(cursor=second.next_cursor, **args)
    again = fetch(cursor=third.previous_cursor, **args)
    assert again.previous_cursor and again.rows == second.rows
    if not keyed and connection.pg_version >= 140000:
        db.execute(f"DELETE FROM {schema}.events WHERE n=37")
        with pytest.raises(ExploreError, match="changed"):
            fetch(cursor=first.next_cursor, **args)


@pytest.mark.parametrize("action", ["swap", "rewrite"])
def test_table_replacement_invalidates_even_identical_rows(warehouse, action):
    schema, db, reader, fetch = warehouse
    identity = reader.columns(schema, "events")[0].relation.version
    page = fetch()
    db.execute(f"CREATE TABLE {schema}.replacement AS SELECT * FROM {schema}.events")
    if action == "swap":
        db.execute(f"ALTER TABLE {schema}.events RENAME TO old")
        db.execute(f"ALTER TABLE {schema}.replacement RENAME TO events")
    else:
        # A relation created inside this transaction can otherwise be emptied
        # in place. A savepoint forces PostgreSQL to retain its prior storage.
        with transaction.atomic():
            db.execute(f"TRUNCATE {schema}.events")
            db.execute(f"INSERT INTO {schema}.events SELECT * FROM {schema}.replacement")
    assert reader.columns(schema, "events")[0].relation.version != identity
    with pytest.raises(ExploreError) as exc:
        fetch(cursor=page.next_cursor)
    assert exc.value.status == 409
    assert fetch().rows == page.rows


@pytest.mark.parametrize("direction", ["asc", "desc"])
def test_sorted_heap_handles_tied_nulls_and_detects_a_moved_boundary(warehouse, direction):
    if connection.pg_version < 140000:
        pytest.skip("Physical seek support starts on PostgreSQL 14")
    schema, db, reader, fetch = warehouse
    params = {"sort": {"column": "status", "direction": direction}}
    with patch.object(reader, "execute", wraps=reader.execute) as run:
        first = fetch(**params)
        pages = [first]
        while pages[-1].next_cursor:
            assert len(pages) < 30
            pages.append(fetch(cursor=pages[-1].next_cursor, **params))
        for left, right in zip(pages, pages[1:]):
            assert fetch(cursor=right.previous_cursor, **params).rows == left.rows
        for call in run.call_args_list:
            sql = call.args[0]
            assert "ctid" in sql and "LIMIT" in sql
            assert "OFFSET" not in sql and "row_to_json" not in sql
    assert all(len(page.columns) == 4 for page in pages)
    expected = sorted(
        range(1, 814),
        key=lambda n: 4 if n % 7 == 0 else (1 if direction == "asc" else -1) * (n % 3),
    )
    assert [row[0] for page in pages for row in page.rows] == expected
    assert fetch(offset=398, **params).rows[0][0] == expected[398]
    db.execute(f"UPDATE {schema}.events SET region='new' WHERE n=%s", [first.rows[-1][0]])
    with pytest.raises(ExploreError, match="changed"):
        fetch(cursor=first.next_cursor, **params)
    with pytest.raises(ExploreError, match="Column not available"):
        fetch(sort={"column": "ctid", "direction": "asc"})


def test_no_physical_shortcut_for_policy_tables(warehouse):
    schema, db, reader, fetch = warehouse
    db.execute(f"ALTER TABLE {schema}.events ENABLE ROW LEVEL SECURITY")
    assert not reader.columns(schema, "events")[0].relation.heap
    first = fetch()
    assert fetch(cursor=first.next_cursor).rows[0][0] == 38


@pytest.mark.parametrize("indexed", [False, True])
def test_filtered_heap_resumes_at_boundary_only_when_unindexed(warehouse, indexed):
    schema, db, reader, fetch = warehouse
    if indexed:
        db.execute(f"CREATE INDEX ON {schema}.events (status)")
    filters = [
        dict(column="status", operator="eq", value="1"),
        dict(column="region", operator="eq", value="0"),
    ]
    options = dict(filters=filters, filter_mode="or")
    with patch.object(reader, "read_window", wraps=reader.read_window) as read:
        first = fetch(offset=100, **options)
        second = fetch(cursor=first.next_cursor, **options)
        sql, _, skip, take = read.call_args.args
        if indexed or connection.pg_version < 140000:
            assert skip == 136 and "ctid" not in sql
        else:
            assert skip == 0 and "ctid >=" in sql
        assert take == 39
        assert fetch(cursor=second.previous_cursor, **options).rows == first.rows
    expected = [i for i in range(1, 814) if (i % 3 == 1 and i % 7) or i % 5 == 0]
    assert [r[0] for r in first.rows + second.rows] == expected[100:174]


def test_sparse_filtered_heap_can_go_back_beyond_a_physical_window(warehouse):
    schema, db, reader, fetch = warehouse
    # A reverse read tries nearby blocks first. This filter spreads one page
    # over many more blocks than that probe can visit.
    db.execute(
        f"CREATE TABLE {schema}.sparse AS SELECT i AS n, i % 500 = 0 AS keep "
        "FROM generate_series(1, 75000) AS series(i)"
    )
    options = dict(filters=[dict(column="keep", operator="eq", value="true")])
    current = fetch("sparse", offset=71, **options)
    with patch.object(reader, "read_window", wraps=reader.read_window) as read:
        previous = fetch("sparse", cursor=current.previous_cursor, **options)
        # 37 matches plus the overlapping row at each edge.
        assert read.call_args.args[2:] == (33, 39)
    assert previous.offset == 34
    assert [row[0] for row in previous.rows] == [n * 500 for n in range(35, 72)]
    assert fetch("sparse", cursor=previous.next_cursor, **options).rows == current.rows


def test_single_cursor_table_csv_includes_header_even_when_empty(warehouse):
    schema, db, reader, _ = warehouse
    db.execute(f"CREATE VIEW {schema}.empty AS SELECT n, bytes FROM {schema}.events WHERE false")
    output = StringIO()
    service.write_table_csv(reader, schema, "empty", output)
    assert output.getvalue() == "n,bytes\r\n"
    output = StringIO()
    with patch.object(reader, "export_rows", wraps=reader.export_rows) as read:
        service.write_table_csv(reader, schema, "events_view", output)
    assert len(output.getvalue().splitlines()) == 814
    read.assert_called_once()
    assert "OFFSET" not in read.call_args.args[0]


@pytest.mark.parametrize(
    "params",
    [
        {"offset": -1},
        {"offset": 1.5},
        {"offset": 2**53},
        {"offset": True},
        {"cursor": "signed", "offset": 0},
        {"page_token": "only"},
        {"cursor": ""},
    ],
)
def test_invalid_jump_is_rejected(params):
    with pytest.raises(ValidationError):
        ExplorePreviewRequest(schema="demo", table="events", **params)


@pytest.mark.skipif(not os.getenv("EXPLORE_BENCH_ROWS"), reason="Opt-in large PostgreSQL fixture")
def test_scale_timings(warehouse, settings):
    """Compare real reads in one rollback-only pytest connection, without HTTP."""
    schema, db, reader, fetch = warehouse
    settings.EXPLORE_PREVIEW_BATCH_SIZE = 300
    count = int(os.environ["EXPLORE_BENCH_ROWS"])
    assert 10000 <= count <= 5000000
    fixture = Path(__file__).resolve().parents[4] / "webapp/e2e/fixtures/explore.sql"
    wide = (
        fixture.read_text()
        .split("CREATE TABLE explore_demo.training_wide AS\n", 1)[1]
        .split(";", 1)[0]
    )
    wide = wide.replace("generate_series(1, 750)", f"generate_series(1, {count})")
    wide = wide.replace("lpad(id::text, 3,", "lpad(id::text, 7,")
    db.execute(f"CREATE UNLOGGED TABLE {schema}.wide AS {wide}")
    db.execute(f"ANALYZE {schema}.wide")
    db.execute(f"CREATE VIEW {schema}.wide_view AS SELECT * FROM {schema}.wide")
    offset = count * 9 // 10

    def timed(label, run):
        samples = []
        for _ in range(3):
            start = perf_counter()
            result = run()
            samples.append(1000 * (perf_counter() - start))
        print(f"Explore {count:,} {label}: {median(samples):.2f} ms", flush=True)
        return result

    def check(table, mode):
        first = timed(mode + " first", lambda: fetch(table))
        assert first.rows[0][0] == 1
        jump = timed(mode + " jump 90%", lambda: fetch(table, offset=offset))
        assert jump.rows[0][0] == offset + 1
        following = timed(mode + " next", lambda: fetch(table, cursor=jump.next_cursor))
        assert following.rows[0][0] == offset + 301
        previous = timed(mode + " previous", lambda: fetch(table, cursor=following.previous_cursor))
        assert previous.rows == jump.rows

    metadata = timed("heap structure", lambda: table_structure(reader, schema, "wide"))
    assert metadata["primary_key"] == [] and len(metadata["columns"]) == 15
    check("wide", "heap")
    check("wide_view", "view")
    options = dict(filters=[dict(column="region", operator="eq", value="North")])
    filtered = fetch("wide", offset=offset // 4, **options)
    after = timed(
        "heap filtered next", lambda: fetch("wide", cursor=filtered.next_cursor, **options)
    )
    assert after.rows[0][0] == filtered.rows[-1][0] + 4
    assert fetch("wide", cursor=after.previous_cursor, **options).rows == filtered.rows
    order = [dict(column="status", direction="asc"), dict(column="id", direction="desc")]
    sorted_page = timed("heap stacked sort", lambda: fetch("wide", sorts=order))
    following = timed(
        "heap stacked next", lambda: fetch("wide", sorts=order, cursor=sorted_page.next_cursor)
    )
    assert sorted_page.rows[-1][0] - following.rows[0][0] == 3
    assert fetch("wide", sorts=order, cursor=following.previous_cursor).rows == sorted_page.rows
    assert timed("count", lambda: service.table_count(reader, schema, "wide")) == count
    db.execute(f"ALTER TABLE {schema}.wide ADD PRIMARY KEY (id)")
    metadata = timed("primary structure", lambda: table_structure(reader, schema, "wide"))
    assert metadata["primary_key"] == ["id"]
    check("wide", "primary")
    payload = ExplorePreviewRequest(schema=schema, table="wide_view")
    columns = reader.columns(schema, "wide_view")
    sql, params = compile_preview(payload, columns, "postgres", 301, 0)
    legacy = timed("old view first (SQL only)", lambda: reader.execute(sql, params))
    assert len(legacy.rows) == 301
