'use strict';

/**
 * reconcile-daily-meal-deals.js
 * -----------------------------
 * Read-only. Sums the seven single-day 'Meal Deals Sold' pulls of each Mon-Sun
 * week (vm_daily_meal_deals_sold_raw) and compares them with the WEEKLY table
 * (vm_meal_deals_sold), per store and per meal deal (names trimmed):
 *
 *   deals sold  must match exactly
 *   net sales   tolerance 5p per (store, week, deal) and per (store, week)
 *
 *   node scripts/reconcile-daily-meal-deals.js [week_start ...] [--all]
 *
 * No week args = every week that has any daily rows. Weeks with fewer than 7
 * daily days for a store are INCOMPLETE and not counted as failures. By default
 * only mismatching deal rows are printed; --all prints every deal row.
 *
 * Exits 1 if any complete week mismatches.
 */

require('dotenv').config();
const { Pool } = require('pg');

const NET_TOLERANCE = 0.05;
const SHOW_ALL = process.argv.includes('--all');
const weeks = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const pool = new Pool({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false }, max: 2 });

// deal = '*' is the store-week total. FULL JOIN so a deal present on only one
// side still shows up (as a mismatch).
const SQL = `
  WITH d AS (
    SELECT store, date_trunc('week', week_start)::date AS wk, week_start,
           btrim(meal_deal_name) AS deal,
           vm_num(no_of_meal_deals) AS n, vm_num(net_sales) AS net
    FROM vm_daily_meal_deals_sold_raw
    WHERE store NOT LIKE '~%' AND coalesce(btrim(meal_deal_name), '') NOT IN ('')
      AND btrim(meal_deal_name) NOT LIKE '~%'
  ),
  days AS (SELECT store, wk, COUNT(DISTINCT week_start) AS days FROM d GROUP BY 1, 2),
  dsum AS (
    SELECT store, wk, coalesce(deal, '*') AS deal, SUM(n) AS n, SUM(net) AS net
    FROM d GROUP BY GROUPING SETS ((store, wk, deal), (store, wk))
  ),
  w AS (
    SELECT store, week_start AS wk, btrim(meal_deal_name) AS deal,
           vm_num(no_of_meal_deals) AS n, vm_num(net_sales) AS net
    FROM vm_meal_deals_sold
    WHERE store NOT LIKE '~%' AND coalesce(btrim(meal_deal_name), '') <> ''
      AND btrim(meal_deal_name) NOT LIKE '~%'
      AND week_start IN (SELECT wk FROM days)
  ),
  wsum AS (
    SELECT store, wk, coalesce(deal, '*') AS deal, SUM(n) AS n, SUM(net) AS net
    FROM w GROUP BY GROUPING SETS ((store, wk, deal), (store, wk))
  )
  SELECT coalesce(ds.store, ws.store) AS store, coalesce(ds.wk, ws.wk)::text AS wk,
         coalesce(ds.deal, ws.deal) AS deal, dy.days,
         ds.n AS daily_n, ws.n AS weekly_n, ds.net AS daily_net, ws.net AS weekly_net
  FROM dsum ds
  FULL JOIN wsum ws ON ws.store = ds.store AND ws.wk = ds.wk AND ws.deal = ds.deal
  JOIN days dy ON dy.store = coalesce(ds.store, ws.store) AND dy.wk = coalesce(ds.wk, ws.wk)
  WHERE ($1::date[] IS NULL OR coalesce(ds.wk, ws.wk) = ANY($1::date[]))
  ORDER BY 1, 2, (coalesce(ds.deal, ws.deal) = '*') DESC, 3`;

const f2 = (v) => (v == null ? '      null' : Number(v).toFixed(2).padStart(10));

(async () => {
  const { rows } = await pool.query(SQL, [weeks.length ? weeks : null]);
  let bad = 0;
  let checked = 0;
  for (const r of rows) {
    const complete = Number(r.days) >= 7;
    const nOk = r.daily_n != null && r.weekly_n != null && Number(r.daily_n) === Number(r.weekly_n);
    const netOk =
      r.daily_net != null && r.weekly_net != null &&
      Math.abs(Number(r.daily_net) - Number(r.weekly_net)) <= NET_TOLERANCE + 1e-9;
    let status;
    if (!complete) status = `INCOMPLETE (${r.days}/7 days)`;
    else if (nOk && netOk) status = 'OK';
    else { status = 'MISMATCH'; bad++; }
    if (complete) checked++;
    if (r.deal === '*' || SHOW_ALL || status === 'MISMATCH') {
      const diff = r.daily_net != null && r.weekly_net != null ? (Number(r.daily_net) - Number(r.weekly_net)).toFixed(2) : 'n/a';
      console.log(
        `${r.store.padEnd(18)} ${r.wk}  ${(r.deal === '*' ? '* TOTAL' : r.deal).slice(0, 44).padEnd(44)} ` +
          `deals ${String(r.daily_n ?? 'null').padStart(4)}/${String(r.weekly_n ?? 'null').padStart(4)}  ` +
          `net ${f2(r.daily_net)}/${f2(r.weekly_net)}  diff=${diff}  ${status}`
      );
    }
  }
  console.log(`\n${checked} (store, week, deal|total) rows checked in complete weeks.`);
  console.log(bad ? `${bad} mismatch(es).` : 'All complete weeks reconcile, per store and per deal.');
  await pool.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.error('[reconcile] FAILED:', e.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
