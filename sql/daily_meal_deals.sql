-- ===========================================================================
-- daily_meal_deals.sql
-- --------------------
-- DAILY meal deals sold, per store per business date per meal deal, with a
-- lunchtime flag. Answers "how many lunchtime deals did we sell yesterday",
-- which the weekly vm_meal_deals_sold (Mon-Sun totals) cannot.
--
-- Purely ADDITIVE. Creates only NEW objects; touches nothing the weekly sync,
-- the Sauce feed or sql/daily_kpi.sql owns. Safe to re-run at any time.
--
--   psql "$SUPABASE_DB_URL" -f sql/daily_meal_deals.sql
--
-- Apply AFTER sql/kpi_views.sql (vm_num()).
--
-- ---------------------------------------------------------------------------
-- ONE CHART, ONE TABLE
-- ---------------------------------------------------------------------------
--   'Meal Deals Sold' -> vm_daily_meal_deals_sold_raw
--
-- Never point another chart at this table: loadStore() refreshes by
-- (store, week_start) with no chart dimension, so two charts sharing a table
-- would delete each other's rows every run. And never load daily rows into
-- the weekly vm_meal_deals_sold: same delete, and its week_start means a week.
--
-- `week_start` = `week_end` = the BUSINESS DATE, exactly as in
-- sql/daily_net_sales.sql. Deliberate; do not "fix" it.
--
-- ---------------------------------------------------------------------------
-- IGNORE THE CSV DATE COLUMN
-- ---------------------------------------------------------------------------
-- Probed 2026-12-23 (scripts/probe-daily-charts.js, 2026-12-15, both stores,
-- both store orders): the counts are that single day's, but `week_commencing`
-- is the containing MONDAY (2026-12-14). The header name does not change with
-- pull order (unlike the Orders chart); only the column ORDER does, which
-- load.js ignores. The business date is ALWAYS the meta `week_start`.
--
-- meal_deal_name carries stray spaces ("Any Burger - Lunchtime Deal ",
-- " Garlic Aioli Tenders Meal"), so the view groups on btrim(name).
-- ===========================================================================


-- ===========================================================================
-- 1. RAW LANDING TABLE
-- ===========================================================================
-- Pre-created so the view can be applied before the first sync. Shape mirrors
-- load.js ensureTable(): five meta columns + one TEXT per CSV header.
CREATE TABLE IF NOT EXISTS vm_daily_meal_deals_sold_raw (
  id               BIGSERIAL PRIMARY KEY,
  store            TEXT,
  week_start       DATE,          -- the BUSINESS DATE
  week_end         DATE,          -- always equal to week_start
  source_file      TEXT,
  ingested_at      TIMESTAMPTZ DEFAULT now(),
  week_commencing  TEXT,          -- containing Monday -- IGNORE
  meal_deal_name   TEXT,          -- untrimmed
  no_of_meal_deals TEXT,
  net_sales        TEXT           -- ex-VAT
);
CREATE INDEX IF NOT EXISTS vm_daily_meal_deals_sold_raw_store_week_idx
  ON vm_daily_meal_deals_sold_raw (store, week_start);


-- ===========================================================================
-- 2. vm_v_daily_meal_deals -- one row per (store, business_date, meal deal)
-- ===========================================================================
-- Only deals that sold appear. A day that was not pulled has NO rows -- it is
-- never filled with 0s, so "no rows" means "not synced", not "sold none".
-- (A pulled day where a particular deal sold nothing also has no row for that
-- deal; VM Hub omits it.)
--
-- is_lunchtime = the trimmed name contains "lunch" (case-insensitive). As of
-- 2026-12-23 that is exactly: Any Burger / Any Wrap / Any Tender / Any Wings
-- - Lunchtime Deal, and "Lunch Time 2 Piece Meal Deal.". A renamed or new
-- lunchtime deal without "lunch" in its name will NOT be flagged.
--
-- net_sales is rounded once, from the raw rows, after summing.
CREATE OR REPLACE VIEW vm_v_daily_meal_deals AS
SELECT
  store,
  week_start                                    AS business_date,
  btrim(meal_deal_name)                         AS meal_deal_name,
  SUM(vm_num(no_of_meal_deals))::int            AS deals_sold,
  ROUND(SUM(vm_num(net_sales)), 2)::numeric(12, 2) AS net_sales,
  btrim(meal_deal_name) ILIKE '%lunch%'         AS is_lunchtime
FROM vm_daily_meal_deals_sold_raw
WHERE store IS NOT NULL AND week_start IS NOT NULL
  AND store NOT LIKE '~%'
  AND meal_deal_name IS NOT NULL AND btrim(meal_deal_name) <> ''
  AND btrim(meal_deal_name) NOT LIKE '~%'
GROUP BY store, week_start, btrim(meal_deal_name);


-- ===========================================================================
-- 3. ACCESS -- match what the LIVE database does for every sibling object
-- ===========================================================================
-- sql/daily_kpi.sql still says GRANT SELECT ... TO anon, authenticated, but
-- that is no longer the live state. Checked 2026-12-23: SELECT has been
-- revoked from anon on ALL 99 vm_ tables/views (vm_v_daily_kpi and
-- vm_meal_deals_sold included), and RLS is on for 48 of 49 vm_ tables.
-- Supabase's default privileges grant anon SELECT on every NEW object, so
-- without this block the new view would be the one vm_ object readable with
-- the public anon key. Keep it in step with the siblings; if the estate is
-- ever opened up again, change this together with them.
REVOKE SELECT ON vm_v_daily_meal_deals FROM anon, authenticated;
REVOKE SELECT ON vm_daily_meal_deals_sold_raw FROM anon, authenticated;
ALTER TABLE vm_daily_meal_deals_sold_raw ENABLE ROW LEVEL SECURITY;
