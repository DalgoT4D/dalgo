-- Synthetic PostgreSQL warehouse fixtures. Run once as the local table owner.
-- If Dalgo connects as another role, pass -v warehouse_role=<normal local role>.
BEGIN;
CREATE SCHEMA IF NOT EXISTS explore_demo;

CREATE TABLE explore_demo.training_wide AS
SELECT
    id,
    (ARRAY['North', 'South', 'East', 'West'])[1 + (id-1) % 4] AS region,
    'Centre ' || lpad(id::text, 3, '0') AS centre,
    DATE '2026-01-01' + ((id - 1) % 365) AS visited_on,
    (id % 2 = 0) AS verified,
    (id * 13 % 110) AS attendees,
    (id * 7 % 80) AS returning,
    round((id * 113 % 150000) / 100.0, 2) AS amount,
    (ARRAY['Scheduled', 'Complete', 'Review'])[1 + id % 3] AS status,
    'Programme ' || (1 + id % 12) AS programme,
    'Team ' || (1 + id % 8) AS team,
    'Zone ' || (1 + id % 5) AS zone,
    timestamp '2026-01-01 09:00' + id * interval '1 hour' AS updated_at,
    CASE WHEN id % 10 <> 0 THEN 'Visit ' || id END AS notes,
    jsonb_build_object('series', 'training', 'record', id) AS attributes
FROM generate_series(1, 750) AS t(id);
ALTER TABLE explore_demo.training_wide ADD PRIMARY KEY (id);

-- Exactly two default batches, deliberately without a primary key.
CREATE TABLE explore_demo.training_narrow AS
SELECT id, id % 3 AS category FROM generate_series(1, 600) AS t(id);

-- Sample row policy for warehouses that execute Explore under a restricted role.
CREATE TABLE explore_demo.training_policy (id integer PRIMARY KEY);
INSERT INTO explore_demo.training_policy VALUES (1), (2), (3);
ALTER TABLE explore_demo.training_policy ENABLE ROW LEVEL SECURITY;
CREATE POLICY training_policy_read ON explore_demo.training_policy FOR SELECT USING (id <= 2);

-- Separate table to verify the configured warehouse account's visibility.
CREATE TABLE explore_demo.training_private (id integer PRIMARY KEY);
INSERT INTO explore_demo.training_private VALUES (1);

\if :{?warehouse_role}
GRANT USAGE ON SCHEMA explore_demo TO :"warehouse_role";
GRANT SELECT ON explore_demo.training_wide, explore_demo.training_narrow,
    explore_demo.training_policy TO :"warehouse_role";
\endif
COMMIT;
