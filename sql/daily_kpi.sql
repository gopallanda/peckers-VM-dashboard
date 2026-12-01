-- ===========================================================================
-- daily_kpi.sql
-- -------------
-- DAILY Executive-Dashboard KPIs, per store per business date:
-- net, gross, orders, AOV, channel split, new/returning customers.
--
-- Purely ADDITIVE. Creates only NEW objects. It does not modify anything the
-- weekly sync owns, nor anything the Sauce Management feed owns -- it READS
-- vm_v_daily_net_sales (for the gross figure) but never alters it or its table.
-- Safe to re-run at any time.
--
--   psql "$SUPABASE_DB_URL" -f sql/daily_kpi.sql
--
-- Apply AFTER sql/kpi_views.sql (vm_num(), vm_bucket()) and
-- sql/daily_net_sales.sql (vm_v_daily_net_sales). Neither is redefined here.
--
-- ---------------------------------------------------------------------------
-- THREE CHARTS, THREE TABLES
-- ---------------------------------------------------------------------------
--   'Net Sales by Channel'                          -> vm_daily_net_sales_by_channel_raw
--   'Number of Orders by channel (fulfilment date)' -> vm_daily_orders_by_channel_raw
--   'New vs return customer metrics'                -> vm_daily_customer_metrics_raw
--
-- One chart per table is mandatory: loadStore() refreshes by
-- (store, week_start) with no chart dimension, so two charts sharing a table
-- would delete each other's rows for the same (store, date) every run.
--
-- `week_start` = `week_end` = the BUSINESS DATE, exactly as in
-- sql/daily_net_sales.sql. Deliberate; do not "fix" it.
--
-- ---------------------------------------------------------------------------
-- IGNORE EVERY DATE COLUMN THE CSVs CARRY
-- ---------------------------------------------------------------------------
-- Probed 2026-12-01 (scripts/probe-daily-charts.js, 2026-11-25, both stores):
--
--   * Orders: the date column's NAME depends on pull order, not on the store.
--     The first store pulled under the chart gets `week_commencing` (the
--     Monday); the next gets `fulfilment_date` (the actual day). Values are
--     identical either way. load.js adds both columns via schema drift, so
--     this table ends up with two half-populated date columns.
--   * Customers: `order_window` reports the containing MONDAY even though the
--     counts are that single day's.
--   * Net Sales by Channel: `week_commencing` is the Monday (known since the
--     Phase 0 reconciliation, 2026-08).
--
-- So the business date is ALWAYS the meta `week_start`, never a CSV column.
--
-- Also from the probe: the SECOND store pulled under 'New vs return customer
-- metrics' reliably gets a Metabase query-processor failure on the first token.
-- The weekly sync hits the same thing (sync_2026-10-12.log) and recovers on
-- withRetry's re-apply; the daily sync uses the same withRetry.
-- ===========================================================================


-- ===========================================================================
-- 1. RAW LANDING TABLES
-- ===========================================================================
-- Pre-created so the view below can be applied before the first sync. Shape
-- mirrors load.js ensureTable(): five meta columns + one TEXT per CSV header.
-- loadStore() runs CREATE/ADD COLUMN IF NOT EXISTS over the top, so both orders
-- of operation converge.

CREATE TABLE IF NOT EXISTS vm_daily_net_sales_by_channel_raw (
  id               BIGSERIAL PRIMARY KEY,
  store            TEXT,
  week_start       DATE,          -- the BUSINESS DATE
  week_end         DATE,          -- always equal to week_start
  source_file      TEXT,
  ingested_at      TIMESTAMPTZ DEFAULT now(),
  week_commencing  TEXT,          -- containing Monday -- IGNORE
  channel          TEXT,
  net_sales        TEXT           -- ex-VAT, after discounts and refunds
);
CREATE INDEX IF NOT EXISTS vm_daily_net_sales_by_channel_raw_store_week_idx
  ON vm_daily_net_sales_by_channel_raw (store, week_start);

CREATE TABLE IF NOT EXISTS vm_daily_orders_by_channel_raw (
  id               BIGSERIAL PRIMARY KEY,
  store            TEXT,
  week_start       DATE,
  week_end         DATE,
  source_file      TEXT,
  ingested_at      TIMESTAMPTZ DEFAULT now(),
  week_commencing  TEXT,          -- populated on SOME pulls -- IGNORE
  fulfilment_date  TEXT,          -- populated on the others -- IGNORE
  channel          TEXT,
  number_of_orders TEXT
);
CREATE INDEX IF NOT EXISTS vm_daily_orders_by_channel_raw_store_week_idx
  ON vm_daily_orders_by_channel_raw (store, week_start);

CREATE TABLE IF NOT EXISTS vm_daily_customer_metrics_raw (
  id                          BIGSERIAL PRIMARY KEY,
  store                       TEXT,
  week_start                  DATE,
  week_end                    DATE,
  source_file                 TEXT,
  ingested_at                 TIMESTAMPTZ DEFAULT now(),
  order_window                TEXT,   -- containing Monday -- IGNORE
  new_customer_orders         TEXT,
  return_customer_orders      TEXT,
  new_customer_order_value    TEXT,
  return_customer_order_value TEXT,
  new_customer_atv            TEXT,   -- not summed; recomputed in the view
  return_customer_atv         TEXT
);
CREATE INDEX IF NOT EXISTS vm_daily_customer_metrics_raw_store_week_idx
  ON vm_daily_customer_metrics_raw (store, week_start);


-- ===========================================================================
-- 2. vm_v_daily_kpi -- one row per (store, business_date)
-- ===========================================================================
-- The (store, date) spine is the UNION of all four sources, so a day present
-- in only some of them still appears -- with NULLs, never 0, for what is
-- missing. A NULL means "not pulled"; a 0 would be believed.
--
-- AOV is NET sales / orders. Do NOT confuse with vm_v_daypart_weekday.aov,
-- which is GROSS (~15% overstated).
--
-- Customers are per day only. They will NOT sum to the weekly
-- vm_customer_metrics figure (a customer returning twice in a week is counted
-- once weekly, twice across days). Expected; do not reconcile them.
--
-- Net and orders are rounded ONCE, at the end, from the raw rows.
CREATE OR REPLACE VIEW vm_v_daily_kpi AS
WITH net AS (
  SELECT store, week_start AS business_date,
         SUM(vm_num(net_sales))                                         AS net_sales,
         SUM(vm_num(net_sales)) FILTER (WHERE vm_bucket(channel) = 'delivery')   AS delivery_net_sales,
         SUM(vm_num(net_sales)) FILTER (WHERE vm_bucket(channel) = 'collection') AS collection_net_sales,
         SUM(vm_num(net_sales)) FILTER (WHERE vm_bucket(channel) = 'eat_in')     AS eat_in_net_sales,
         SUM(vm_num(net_sales)) FILTER (WHERE vm_bucket(channel) = 'other')      AS other_net_sales,
         MAX(ingested_at)                                               AS synced_at
  FROM vm_daily_net_sales_by_channel_raw
  WHERE store IS NOT NULL AND week_start IS NOT NULL
    AND store NOT LIKE '~%' AND coalesce(channel, '') NOT LIKE '~%'
  GROUP BY store, week_start
),
orders AS (
  SELECT store, week_start AS business_date,
         SUM(vm_num(number_of_orders))                                  AS orders,
         SUM(vm_num(number_of_orders)) FILTER (WHERE vm_bucket(channel) = 'delivery')   AS delivery_orders,
         SUM(vm_num(number_of_orders)) FILTER (WHERE vm_bucket(channel) = 'collection') AS collection_orders,
         SUM(vm_num(number_of_orders)) FILTER (WHERE vm_bucket(channel) = 'eat_in')     AS eat_in_orders,
         SUM(vm_num(number_of_orders)) FILTER (WHERE vm_bucket(channel) = 'other')      AS other_orders,
         MAX(ingested_at)                                               AS synced_at
  FROM vm_daily_orders_by_channel_raw
  WHERE store IS NOT NULL AND week_start IS NOT NULL
    AND store NOT LIKE '~%' AND coalesce(channel, '') NOT LIKE '~%'
  GROUP BY store, week_start
),
cust AS (
  SELECT store, week_start AS business_date,
         SUM(vm_num(new_customer_orders))         AS new_customer_orders,
         SUM(vm_num(return_customer_orders))      AS return_customer_orders,
         SUM(vm_num(new_customer_order_value))    AS new_customer_order_value,
         SUM(vm_num(return_customer_order_value)) AS return_customer_order_value,
         MAX(ingested_at)                         AS synced_at
  FROM vm_daily_customer_metrics_raw
  WHERE store IS NOT NULL AND week_start IS NOT NULL
    AND store NOT LIKE '~%' AND coalesce(order_window, '') NOT LIKE '~%'
  GROUP BY store, week_start
),
gross AS (
  SELECT store, business_date, gross_sales, last_synced_at AS synced_at
  FROM vm_v_daily_net_sales          -- GROSS despite its legacy name
),
spine AS (
  SELECT store, business_date FROM net
  UNION SELECT store, business_date FROM orders
  UNION SELECT store, business_date FROM cust
  UNION SELECT store, business_date FROM gross
)
SELECT
  s.store,
  CASE
    WHEN lower(s.store) LIKE '%hitchin%'   THEN 'hitchin'
    WHEN lower(s.store) LIKE '%stevenage%' THEN 'stevenage'
    ELSE regexp_replace(
           lower(trim(regexp_replace(s.store, '^\s*peckers\s+', '', 'i'))),
           '[^a-z0-9]+', '-', 'g')
  END                                                         AS store_slug,
  s.business_date,
  ROUND(n.net_sales, 2)::numeric(14, 2)                       AS net_sales,
  g.gross_sales,
  o.orders::int                                               AS orders,
  ROUND(n.net_sales / NULLIF(o.orders, 0), 2)::numeric(10, 2) AS aov_net,
  ROUND(n.delivery_net_sales, 2)::numeric(14, 2)              AS delivery_net_sales,
  ROUND(n.collection_net_sales, 2)::numeric(14, 2)            AS collection_net_sales,
  ROUND(n.eat_in_net_sales, 2)::numeric(14, 2)                AS eat_in_net_sales,
  ROUND(n.other_net_sales, 2)::numeric(14, 2)                 AS other_net_sales,
  o.delivery_orders::int                                      AS delivery_orders,
  o.collection_orders::int                                    AS collection_orders,
  o.eat_in_orders::int                                        AS eat_in_orders,
  o.other_orders::int                                         AS other_orders,
  c.new_customer_orders::int                                  AS new_customers,
  c.return_customer_orders::int                               AS return_customers,
  ROUND(c.new_customer_order_value, 2)::numeric(14, 2)        AS new_customer_value,
  ROUND(c.return_customer_order_value, 2)::numeric(14, 2)     AS return_customer_value,
  GREATEST(n.synced_at, o.synced_at, c.synced_at, g.synced_at) AS last_synced_at
FROM spine s
LEFT JOIN net    n ON n.store = s.store AND n.business_date = s.business_date
LEFT JOIN orders o ON o.store = s.store AND o.business_date = s.business_date
LEFT JOIN cust   c ON c.store = s.store AND c.business_date = s.business_date
LEFT JOIN gross  g ON g.store = s.store AND g.business_date = s.business_date;


-- ===========================================================================
-- 3. GRANTS
-- ===========================================================================
GRANT SELECT ON vm_v_daily_kpi TO anon, authenticated;
