-- Opt-in PostgreSQL fixture. Use only in an isolated development warehouse.
-- psql -X -v ON_ERROR_STOP=1 -v warehouse_role=<normal local role> -f explore-scale.sql
-- This deliberately fails if the schema already exists.
BEGIN;
CREATE SCHEMA explore_scale;

CREATE UNLOGGED TABLE explore_scale.million_no_key AS
SELECT
    n AS row_label,
    'Centre ' || n AS centre,
    n % 7 AS region,
    CASE WHEN n % 11 <> 0 THEN (n % 3) END AS status,
    jsonb_build_object('visit', n, 'active', n % 2 = 0) AS details
FROM generate_series(1, 1000037) AS series(n);

CREATE VIEW explore_scale.million_view AS
SELECT row_label, centre, region, status FROM explore_scale.million_no_key;

-- Repeated rows cross several batch boundaries. There is no hidden id.
CREATE VIEW explore_scale.million_duplicates AS
SELECT row_label / 500 AS cohort FROM explore_scale.million_no_key;

CREATE UNLOGGED TABLE explore_scale.million_unique AS
SELECT row_label, centre, region FROM explore_scale.million_no_key;
ALTER TABLE explore_scale.million_unique ALTER COLUMN row_label SET NOT NULL;
CREATE UNIQUE INDEX ON explore_scale.million_unique (row_label) INCLUDE (centre);

ANALYZE explore_scale.million_no_key;
ANALYZE explore_scale.million_unique;

\if :{?warehouse_role}
GRANT USAGE ON SCHEMA explore_scale TO :"warehouse_role";
GRANT SELECT ON ALL TABLES IN SCHEMA explore_scale TO :"warehouse_role";
\endif
COMMIT;
