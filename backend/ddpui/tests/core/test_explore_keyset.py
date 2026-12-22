"""Exercise PostgreSQL page boundaries against isolated, temporary warehouse fixtures."""

import json

import pytest
from django.db import connection

from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.keyset import can_seek, seek_page
from ddpui.core.explore.readers import Column, Result
from ddpui.schemas.warehouse_api_schemas import ExplorePreviewRequest


class LocalReader:
    def execute(self, sql, params=None):
        self.statement = (sql, params)
        with connection.cursor() as cursor:
            cursor.execute(sql, params)
            return Result(
                [Column(item.name, "unknown") for item in cursor.description], cursor.fetchall()
            )

    def plan(self):
        sql, params = self.statement
        with connection.cursor() as cursor:
            cursor.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + sql, params)
            return cursor.fetchone()[0][0]["Plan"]


def request_for(*sorts, **kwargs):
    return ExplorePreviewRequest(
        schema="pg_temp",
        table="seek_fixture",
        sorts=[{"column": name, "direction": direction} for name, direction in sorts],
        **kwargs,
    )


def create_fixture(count=113, composite=True):
    """The unique index's field order is intentionally different from SELECT *."""
    with connection.cursor() as cursor:
        cursor.execute(
            """CREATE TEMP TABLE seek_fixture (
                visit integer NOT NULL, category integer, status text, site integer NOT NULL,
                id bigint PRIMARY KEY, UNIQUE (site, visit)
            ) ON COMMIT DROP"""
        )
        cursor.execute(
            """INSERT INTO seek_fixture
               SELECT i %% 11, CASE WHEN i %% 5 <> 0 THEN i %% 3 END,
                      (ARRAY['Pune', 'O''Brien_50%%', 'महाराष्ट्र', NULL])[1 + i %% 4],
                      i / 11, 9007199254740992::bigint + i
               FROM generate_series(0, %s - 1) AS t(i)""",
            [count],
        )
        cursor.execute("ANALYZE pg_temp.seek_fixture")
    return [
        Column("visit", "integer", composite, 2, not_null=True),
        Column("category", "integer"),
        Column("status", "text"),
        Column("site", "integer", composite, 1, not_null=True),
        Column("id", "bigint", not composite),
    ]


def check_pages(reader, payload, columns, expected, size):
    """Read to the end and back using only JSON-serialized boundary values."""
    assert can_seek(payload, columns)
    last = None
    offsets = range(0, len(expected), size)
    for offset in offsets:
        page, more, first, last = seek_page(reader, payload, columns, size, offset, last)
        assert page.rows == expected[offset : offset + size]
        assert more == (offset + size < len(expected))
        assert "OFFSET" not in reader.statement[0]
        assert first is not None and last is not None
        last = json.loads(json.dumps(last, allow_nan=False))
    for offset in reversed(offsets[:-1]):
        previous = json.loads(json.dumps(first, allow_nan=False))
        page, more, first, _ = seek_page(
            reader, payload, columns, size, offset, previous, backwards=True
        )
        assert page.rows == expected[offset : offset + size]
        assert more == (offset > 0)
        assert "OFFSET" not in reader.statement[0]


@pytest.mark.django_db
@pytest.mark.parametrize(
    "sorts,order",
    [
        ([], "site, visit"),
        ([("visit", "desc")], "visit DESC, site"),
        ([("site", "desc"), ("visit", "desc")], "site DESC, visit DESC"),
        (
            [("status", "asc"), ("category", "desc")],
            "status ASC NULLS LAST, category DESC NULLS LAST, site, visit",
        ),
        (
            [("category", "asc"), ("status", "desc"), ("visit", "desc")],
            "category ASC NULLS LAST, status DESC NULLS LAST, visit DESC, site",
        ),
    ],
)
def test_forward_and_reverse_match_full_order_with_ties_and_nulls(sorts, order):
    columns = create_fixture()
    reader = LocalReader()
    expected = reader.execute("SELECT * FROM pg_temp.seek_fixture ORDER BY " + order).rows
    check_pages(reader, request_for(*sorts), columns, expected, size=7)


@pytest.mark.django_db
def test_filters_apply_to_every_page_and_boundary_values_stay_bound():
    columns = create_fixture(composite=False)
    reader = LocalReader()
    payload = request_for(
        ("status", "desc"),
        filters=[
            {"column": "category", "operator": "gte", "value": "1"},
            {"column": "category", "operator": "lt", "value": "2"},
            {"column": "status", "operator": "eq", "value": "Pune"},
        ],
        filter_mode="or",
    )
    expected = reader.execute(
        """SELECT * FROM pg_temp.seek_fixture WHERE category = 1 OR status = 'Pune'
           ORDER BY status DESC NULLS LAST, id"""
    ).rows
    check_pages(reader, payload, columns, expected, size=4)
    anchor = ["O'Brien_50%", "9007199254740994"]
    seek_page(reader, payload, columns, 4, 0, anchor)
    sql, params = reader.statement
    assert "O'Brien" not in sql and "Pune" not in sql
    assert params["seek_0"] == anchor[0] and params["filter_2"] == "Pune"


@pytest.mark.django_db
@pytest.mark.parametrize("keys", [("id",), ("site", "visit"), ("site", "id")])
@pytest.mark.parametrize("direction", ["asc", "desc"])
def test_absolute_jump_then_indexed_seeks_in_both_directions(keys, direction):
    columns = create_fixture(count=20_000, composite=keys == ("site", "visit"))
    if keys == ("site", "id"):
        # Common sort on a non-null field with many ties, followed by the PK.
        with connection.cursor() as cursor:
            cursor.execute("CREATE INDEX ON pg_temp.seek_fixture (site, id)")
    reader = LocalReader()
    payload = request_for(*[(name, direction) for name in keys])
    page, more, _, last = seek_page(reader, payload, columns, 17, 15_000)
    assert more and "OFFSET" in reader.statement[0]
    assert page.rows[0][-1] == 2**53 + (15_000 if direction == "asc" else 4_999)
    following, _, first, _ = seek_page(reader, payload, columns, 17, 15_017, last)
    forward = reader.plan()
    assert following.rows[0][-1] == page.rows[-1][-1] + (1 if direction == "asc" else -1)
    previous, _, _, _ = seek_page(reader, payload, columns, 17, 15_000, first, backwards=True)
    assert previous.rows == page.rows
    for plan in (forward, reader.plan()):
        scan = plan["Plans"][0]
        assert "Index Cond" in scan
        assert scan["Actual Rows"] == 18
        assert not scan.get("Rows Removed by Filter")


@pytest.mark.django_db
def test_typed_order_boundaries_preserve_full_precision():
    with connection.cursor() as cursor:
        cursor.execute(
            """CREATE TEMP TABLE seek_fixture ON COMMIT DROP AS
               SELECT md5(i::text)::uuid AS id,
                      (9007199254740992 + (i % 9) * 0.000000000001)::numeric(32,12) AS amount,
                      '2026-01-01 00:00+05:30'::timestamptz + (i % 7) * interval '1 microsecond' AS observed,
                      decode(md5((i % 8)::text), 'hex') AS binary_value, i % 3 = 1 AS active
               FROM generate_series(1, 31) AS t(i)"""
        )
        cursor.execute("ALTER TABLE pg_temp.seek_fixture ADD PRIMARY KEY (id)")
    columns = [
        Column("id", "uuid", True),
        Column("amount", "numeric(32,12)"),
        Column("observed", "timestamp(6) with time zone"),
        Column("binary_value", "bytea"),
        Column("active", "boolean"),
    ]
    reader = LocalReader()
    for field in columns[1:]:
        payload = request_for((field.name, "asc"))
        expected = reader.execute(
            f"SELECT * FROM pg_temp.seek_fixture ORDER BY {field.name}, id"
        ).rows
        check_pages(reader, payload, columns, expected, size=5)


@pytest.mark.django_db
def test_exact_multiple_empty_and_deleted_boundary():
    columns = create_fixture(count=12, composite=False)
    reader = LocalReader()
    payload = request_for()
    first, more, _, last = seek_page(reader, payload, columns, 6, 0)
    assert more
    with connection.cursor() as cursor:
        cursor.execute("DELETE FROM pg_temp.seek_fixture WHERE id <= %s", [first.rows[-1][-1]])
    page, more, _, last = seek_page(reader, payload, columns, 6, 6, last)
    assert not more
    assert [row[-1] for row in page.rows] == [2**53 + i for i in range(6, 12)]
    empty, more, first, last = seek_page(reader, payload, columns, 6, 12, last)
    assert empty.rows == [] and not more and first is last is None


@pytest.mark.parametrize("data_type", ["jsonb", "numeric(10,2)[]", "interval", "custom_type"])
def test_only_the_actual_order_must_round_trip(data_type):
    field = Column("value", data_type)
    columns = [Column("id", "bigint", True), field]
    assert not can_seek(request_for(), [field])
    assert not can_seek(request_for(), [field._replace(primary=True)])
    assert can_seek(request_for(), columns)
    assert not can_seek(request_for(("value", "asc")), columns)
    with pytest.raises(ExploreError, match="Column not available"):
        can_seek(request_for(("unavailable", "asc")), columns)
