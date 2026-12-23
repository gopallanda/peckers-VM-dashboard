# Daily Executive-Dashboard KPIs

**Added:** 2026-12-01
**Entry point:** `npm run sync:daily` (three more charts inside the existing
daily pipeline, not a new pipeline)

Read `daily-net-sales.md` and `daily-net-sales-by-hour.md` first. This covers
only what was added on top of them.

> Since 2026-12-23 `daily-kpi.yml` also pulls `Meal Deals Sold`
> (`vm_daily_meal_deals_sold_raw` → `vm_v_daily_meal_deals`). See
> `daily-meal-deals.md`. With no `DAILY_CHARTS` set, `sync:daily` now pulls six
> charts, not five.

---

## 1. What was added

| Chart (VM Hub dropdown, exact) | Table | critical |
|---|---|---|
| `Net Sales by Channel` | `vm_daily_net_sales_by_channel_raw` | false |
| `Number of Orders by channel (fulfilment date)` | `vm_daily_orders_by_channel_raw` | false |
| `New vs return customer metrics` | `vm_daily_customer_metrics_raw` | false |

View **`vm_v_daily_kpi`**: one row per `(store, business_date)`, with
`net_sales`, `gross_sales` (read from `vm_v_daily_net_sales`), `orders`,
`aov_net`, net and orders split into delivery / collection / eat_in / other
(`vm_bucket()`), `new_customers`, `return_customers`, and their order values.
`GRANT SELECT TO anon, authenticated`.

SQL: `sql/daily_kpi.sql` (apply after `kpi_views.sql` and `daily_net_sales.sql`).
Config: `src/daily/config.js` → `ALL_DAILY_REPORTS[2..4]`.

Missing sources show as **NULL, never 0**. The row set is the union of all
four sources, so a day with gross but no net pull is visible as such.

`aov_net` is **net** / orders. Do not mix it up with `vm_v_daypart_weekday.aov`,
which is gross.

What did not change: the weekly sync, the `Gross Sales` / Sauce feed (its
table, view, routes and its first-in-the-loop position), `getBusinessDates()`,
and the `DAILY_CHARTS` kill switch (`DAILY_CHARTS='Gross Sales'`).

## 2. Probe (2026-12-01, `scripts/probe-daily-charts.js`)

Single-day window 2026-11-25, both stores, run twice with the store order
reversed. Both charts return that day's figures. Two quirks:

- **The CSV date columns are unreliable.** The Orders date header is
  `week_commencing` (the Monday) for the first store pulled under the chart and
  `fulfilment_date` (the day) for the next. Same values either way. Customers
  reports `order_window` = the Monday. Schema drift leaves both Orders date
  columns in the table, each partly filled. Views key on `week_start` only.
- **Customers: the second store pulled under the chart fails** with a Metabase
  query-processor error on its first token. The weekly sync has the same thing
  (`sync_2026-10-12.log`), and `withRetry` re-applies the filters and succeeds.
  In the 7-day pull it fired on all 7 Stevenage days and recovered every time.

## 3. Reconciliation (2026-12-01, `npm run reconcile:daily-kpi`)

Week 2026-11-23 → 29, both stores, 7 single-day pulls summed vs the weekly
tables:

| | Hitchin daily / weekly | Stevenage daily / weekly |
|---|---|---|
| Net sales | 11770.95 / 11770.95 | 17614.71 / 17614.71 |
| Orders | 555 / 555 | 785 / 785 |

Differences are **0.00 in total and in each channel bucket**. As a cross-check,
the net figure in `vm_v_daily_kpi` matches `vm_v_daily_net_sales_by_day` (from
the hourly chart) on 12 of the 14 days. The other two are 1p apart, which is
the known sixths-of-a-penny rounding.

Customers are **not** reconciled: a customer seen on two days counts once
weekly and twice across the daily rows.

## 4. Backfill plan, 2026-03-02 → 2026-11-22

2026-11-23 → 29 was loaded by the reconciliation pull. From 2026-11-30 on,
the nightly 3-day lookback covers new days, **but only once this config is
running in the nightly**. If it goes live after 2026-12-02, top up the gap with
the same command.

One chart at a time, run locally (no 20-min cap, no Actions minutes), with
`scripts/backfill-daily.js`. That script sets `DAILY_CHARTS` to exactly that
chart, uses half-month chunks newest first with a fresh browser session per
chunk, kills a chunk after 30 min (the 99-min stall from §5a of the hourly
doc), and retries a failed chunk once:

```bash
node scripts/backfill-daily.js "Net Sales by Channel" 2026-03-02 2026-11-22
npm run reconcile:daily-kpi        # net must tie for every complete week
node scripts/backfill-daily.js "Number of Orders by channel (fulfilment date)" 2026-03-02 2026-11-22
npm run reconcile:daily-kpi        # orders must tie too
node scripts/backfill-daily.js "New vs return customer metrics" 2026-03-02 2026-11-22
```

Size: 266 days × 2 stores = 532 pulls per chart, 18 chunks. The reconciliation
pull ran at about 14 s per pull locally (customers' retry included), so expect
about 2 h per chart and about 6 h in total. Reconcile after each chart so a
problem shows up before the next 2 hours are spent.

No backfill touches `vm_daily_net_sales_raw` or `vm_daily_sync_runs`. Every
selection is non-critical, so no ledger row is written and the Sauce staleness
clock is not reset.

## 5. Nightly timeout

The nightly pull goes from 2 charts × 2 stores × 3 days = **12** pulls to
5 × 2 × 3 = **30**.

| Per-pull rate | Scrape | + setup (npm ci, Chromium, auth) | vs 20-min cap |
|---|---|---|---|
| ~14 s, measured locally 2026-12-01 | ~7 min | ~9 min | fits |
| ~30 s, the CI rate in the workflow comment | ~15 min | ~17 min | **too tight** |

**A timeout costs the Sauce feed too.** `sync.js` scrapes every chart first
and only then loads, so a run killed at 20 min loads nothing, including
`Gross Sales`. The new charts would then turn Sauce's feed stale.

**Decision (2026-12-01): two jobs, `sync.js` unchanged.**

| Job | When | `DAILY_CHARTS` | Cap | Writes the ledger? |
|---|---|---|---|---|
| `daily-net-sales.yml` | 00:30 UK | `Gross Sales,Net Sales by Hour` (default pinned) | 20 min | yes (Gross Sales is critical) |
| `daily-kpi.yml` | 01:00 UK | the three KPI charts, hard-coded | 25 min | **no** |

Why the KPI job cannot affect `/api/sauce/health`: `sync.js` writes a
`vm_daily_sync_runs` row only when the selection includes a critical chart
(`HAS_CRITICAL`). Nothing else writes that table. `getHealth()` reads the
latest row and the latest `status = 'ok'` row, so a run that writes no row is
invisible to it. The KPI workflow has no `charts` input, and a guard step fails
the job if a critical chart is ever selected. Confirmed in practice: the
2026-12-01 7-day pull left no ledger row.

Both jobs share the `vm-daily` concurrency group, so they never hold a VM Hub
session at the same time. 01:00 + 25 min finishes before the Monday weekly sync
at 01:30 UTC.

**Unpinned paths still pull all five charts:** a local `npm run sync:daily`,
and `POST /api/internal/trigger-daily-sync` on a Docker host (it is disabled on
Render by `SCRAPE_ENABLED=0`). Set `DAILY_CHARTS` there if either is used.
