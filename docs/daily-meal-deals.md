# Daily meal deals (lunchtime deals)

**Added:** 2026-12-23
**Entry point:** `npm run sync:daily` (one more chart inside the existing daily
pipeline; runs nightly in `daily-kpi.yml`)

Read `daily-net-sales.md` and `daily-kpi.md` first. This covers only what was
added on top of them.

Why: the AI Analyst could not answer "how many lunchtime deals did we sell
yesterday". `Meal Deals Sold` was only pulled weekly (`vm_meal_deals_sold`,
Mon–Sun totals).

---

## 1. What was added

| Chart (VM Hub dropdown, exact) | Table | critical |
|---|---|---|
| `Meal Deals Sold` | `vm_daily_meal_deals_sold_raw` | false |

View **`vm_v_daily_meal_deals`**: one row per `(store, business_date, meal_deal_name)`.

| Column | Type | Notes |
|---|---|---|
| `store` | text | `Peckers Hitchin` / `Peckers Stevenage` |
| `business_date` | date | the meta `week_start` (= the business day) |
| `meal_deal_name` | text | `btrim()`-ed; VM Hub names carry stray spaces |
| `deals_sold` | integer | |
| `net_sales` | numeric(12,2) | ex-VAT, rounded once after summing |
| `is_lunchtime` | boolean | `meal_deal_name ILIKE '%lunch%'` |

SQL: `sql/daily_meal_deals.sql` (apply after `kpi_views.sql`, which defines `vm_num()`).
Config: `src/daily/config.js` → last entry of `ALL_DAILY_REPORTS`.
Reconcile: `node scripts/reconcile-daily-meal-deals.js [week_start ...]`.

"Lunchtime deals yesterday, per store":

```sql
SELECT store, SUM(deals_sold) AS lunch_deals, SUM(net_sales) AS lunch_net
FROM vm_v_daily_meal_deals
WHERE is_lunchtime AND business_date = CURRENT_DATE - 1
GROUP BY store;
```

### Missing days are no rows, never 0

Only deals that sold appear. A day that was not synced has **no rows at all**.
A synced day on which a deal (or all lunchtime deals) sold nothing has no row
for that deal either. VM Hub leaves it out. So to tell "sold no lunchtime deals"
from "not synced", check whether the store has **any** row that day:

```sql
SELECT EXISTS (SELECT 1 FROM vm_v_daily_meal_deals
               WHERE store = 'Peckers Stevenage' AND business_date = DATE '2026-12-19');
-- true  -> synced; no is_lunchtime rows means none sold (Stevenage weekends)
-- false -> not synced
```

### `is_lunchtime`

As of 2026-12-23 it is true for exactly these five, and false for every other
deal ever seen (100 other names in `vm_meal_deals_sold`, 65 in the daily data):

- Any Burger - Lunchtime Deal
- Any Wrap - Lunchtime Deal
- Any Tender - Lunchtime Deal
- Any Wings - Lunchtime Deal
- Lunch Time 2 Piece Meal Deal.

They first appear in the week of **2026-11-23**. Earlier dates have no
lunchtime rows because the deals did not exist yet, not because data is
missing. A future lunchtime deal **without "lunch" in its name will not be
flagged**. Change the view if one is added.

### Access

The view and table are **not** readable with the anon key. `daily_kpi.sql`
still says `GRANT SELECT ... TO anon, authenticated`, but the live database no
longer matches: on 2026-12-23 SELECT had been revoked from anon on every one of
the 99 `vm_` tables and views, and RLS was on for 48 of 49 `vm_` tables.
Supabase's default privileges would have made this new view the only
anon-readable `vm_` object, so the SQL file revokes SELECT and enables RLS on
the raw table to match its siblings. `service_role` and `postgres` can read
both, the same as `vm_v_daily_kpi`.

## 2. Probe (2026-12-23, `scripts/probe-daily-charts.js`)

Single-day window 2026-12-15, both stores, run twice with the store order
reversed:

| | rows | net_sales | weekly (w/c 12-14) | that day's total net |
|---|---|---|---|---|
| Hitchin | 23 | 654.24 | 6255.43 | 1212.27 |
| Stevenage | 31 | 1085.51 | 9172.06 | 1787.82 |

Identical in both orders. It returns that day only (and the 7-day
reconciliation below proves it). Quirks:

- `week_commencing` is the containing **Monday** (2026-12-14), not the day.
  Its header name does not flip with pull order (unlike the Orders chart).
  The view keys on `week_start`.
- The **column order** flips between pulls (`net_sales` / `no_of_meal_deals`).
  This is harmless: `load.js` maps by header name.
- No query-processor failures and no retries in any pull.

## 3. Reconciliation (2026-12-23)

Week 2026-12-14 → 20, both stores, 7 single-day pulls
(`daily_meal_deals_recon_2026-12-14.log`) vs `vm_meal_deals_sold`:

| | deals daily / weekly | net daily / weekly |
|---|---|---|
| Hitchin | 473 / 473 | 6255.43 / 6255.43 |
| Stevenage | 693 / 693 | 9172.06 / 9172.06 |

**0 difference in total and for every one of the 117 (store, deal) rows**, on
both deals sold and net. Unlike customers, meal-deal counts are additive
across days, so they are expected to tie.

## 4. Backfill

Run locally, one chart, with `scripts/backfill-daily.js` (sets
`DAILY_CHARTS='Meal Deals Sold'`, so there is no `Gross Sales` re-pull and no ledger row):

```bash
node scripts/backfill-daily.js "Meal Deals Sold" 2026-03-02 2026-12-22
node scripts/reconcile-daily-meal-deals.js     # every complete week must tie
```

**Ran 2026-12-23:** 20 half-month chunks, all OK, 592 pulls, no retries, about
88 min (about 4.4 min per chunk, about 9 s per pull). Both stores now have
every business date from **2026-03-02** to 2026-12-22 (296 days each, 15,850
raw rows).

One pull came back empty and had to be re-pulled by hand. **Hitchin
2026-06-30**: the CSV endpoint returned 502, `extract.js` fell back to the DOM
table scrape, got 0 rows and reported `[ok] 0 rows`, so the day was loaded as
nothing. Re-pulled with
`STORES="Peckers Hitchin" DAILY_CHARTS="Meal Deals Sold" DAILY_START_DATE=2026-06-30 DAILY_END_DATE=2026-06-30 npm run sync:daily`
(`daily_meal_deals_repull_2026-06-30.log`: 24 rows), after which that week tied.
This was a general extractor weakness, not specific to this chart, and is
**fixed in `src/extract.js` (2026-12-23)**: when the CSV never arrives (502/503/504,
timeout, HTML, parse error) `extractReportForStoreWeek()` now throws
`CsvUnavailableError` instead of falling back to the DOM table scrape, so
`withRetry()` re-runs a fresh Update and a persistent failure shows as `FAIL`
with the stored rows left alone. The scrape was dropped on that path because it
is unreliable both ways: 0 rows here, and **11 of the real 24** for the same day
when a 502 was faked in testing (Metabase only renders part of the table). An
older case of the same thing loaded 0 into weekly `vm_customer_metrics` for
Stevenage w/c 2026-05-25 (`sync_may25_full.log`, CSV parse error). A CSV that
arrives with zero rows (a genuinely empty day) still loads as 0 rows; checked on
2020-01-06.

Tested 2026-12-23: a faked 502 on Hitchin 2026-06-30 failed attempt 1 with
`CsvUnavailableError` and recovered on attempt 2 with all 24 rows; a normal
one-day `sync:daily` run and the reconciliation still pass.

Logs from before the fix can still hide this: search them for
`DOM table fallback returned` after `CSV returned null`.

Reconciliation after the backfill (`daily_meal_deals_recon_all.log`), 42
complete weeks × 2 stores = 84 store-weeks:

| Result | Store-weeks | Why |
|---|---|---|
| Tie exactly (total and every deal) | 79 | |
| No weekly row | 4 | `vm_meal_deals_sold` has nothing for w/c 2026-06-15 and 2026-06-22 (either store). The weekly table has the gap; the daily rows fill it. |
| Weekly row out of date | 1 | Stevenage w/c 2026-11-16, Burger and Tenders Meal Box: 105 deals both sides, net 1709.26 daily vs 1746.84 weekly. VM Hub's own 7-day window **today** returns 1709.26: the figure dropped by 37.58 after the weekly sync pulled it on 2026-11-23 (most likely a late refund). The daily figure is the current one. |

The script exits 1 because it counts those 5 as mismatches; none of them is a
daily-side error.

From 2026-12-23 on, the nightly 3-day lookback in `daily-kpi.yml` covers new
days, **but only once this change is on `main`**. If it lands after
2026-12-25, top up the gap with the same command and a short range.

## 5. Nightly timing

Added to `daily-kpi.yml` (01:00 UK, 25-min cap, writes no ledger row), **not**
to `daily-net-sales.yml`, whose 20-min cap protects the Sauce feed.

Measured on Actions over 2026-12-14..23 with three charts (18 pulls): the sync
step took 276–309 s and the whole job 5.0–5.9 min, about 16 s per pull. This
chart adds 2 stores × 3 days = 6 pulls:

| Per-pull rate | Added | Job total | vs 25-min cap |
|---|---|---|---|
| ~16 s (Actions, measured) | ~1.6 min | ~7–7.5 min | fits |
| ~30 s (pessimistic) | ~3 min | ~8.5–9 min | fits |

Locally, the 14-pull reconciliation ran in 156 s including the browser session
start (about 10 s per pull).

**Kill switch:** remove `Meal Deals Sold` from `DAILY_CHARTS` in
`daily-kpi.yml`. `DAILY_CHARTS='Gross Sales'` still restores the original
single-chart behaviour wherever it is set. A local `npm run sync:daily` with
no `DAILY_CHARTS` now pulls all six charts.
