'use strict';

/**
 * reconcile-daily-kpi.js
 * ----------------------
 * Read-only. Sums the seven single-day pulls of each Mon-Sun week and compares
 * them with the WEEKLY tables the Executive Dashboard already trusts:
 *
 *   net sales  vm_daily_net_sales_by_channel_raw  vs  vm_net_sales_by_channel
 *              (total and per vm_bucket channel group), tolerance 5p / week
 *   orders     vm_daily_orders_by_channel_raw     vs  vm_orders_by_channel
 *              (total and per bucket), must match exactly
 *
 *   node scripts/reconcile-daily-kpi.js [week_start ...] [--days]
 *
 * No args = every week that has any daily rows. Weeks with fewer than 7 daily
 * days for a store are reported INCOMPLETE and excluded from the failure count
 * (a partial week can never tie, and calling it a mismatch hides real ones).
 *
 * Customers are NOT reconciled: a customer seen on two days of a week is one
 * customer weekly but two across the daily rows. They are not expected to sum.
 *
 * Exits 1 if any complete week mismatches.
 */

require('dotenv').config();
const { Pool } = require('pg');

const NET_TOLERANCE = 0.05;
const pool = new Pool({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false }, max: 2 });

const SHOW_DAYS = process.argv.includes('--days');
const weeks = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));

// Daily rows keyed onto their Monday, then compared per (store, week, bucket).
// bucket '*' is the all-channel total.
const SQL = (dailyTable, weeklyTable, col) => `
  WITH d AS (
    SELECT store,
           date_trunc('week', week_start)::date AS wk,
           week_start, channel, vm_num(${col}) AS v
    FROM ${dailyTable}
    WHERE store NOT LIKE '~%' AND coalesce(channel,'') NOT LIKE '~%'
  ),
  dd AS (
    SELECT store, wk, COUNT(DISTINCT week_start) AS days FROM d GROUP BY store, wk
  ),
  dsum AS (
    SELECT store, wk, coalesce(vm_bucket(channel), '?') AS bucket, SUM(v) AS daily FROM d
    GROUP BY GROUPING SETS ((store, wk, vm_bucket(channel)), (store, wk))
  ),
  w AS (
    SELECT store, week_start AS wk, vm_bucket(channel) AS bucket, SUM(vm_num(${col})) AS weekly
    FROM ${weeklyTable}
    WHERE store NOT LIKE '~%' AND coalesce(channel,'') NOT LIKE '~%'
    GROUP BY GROUPING SETS ((store, week_start, vm_bucket(channel)), (store, week_start))
  )
  SELECT ds.store, ds.wk::text AS wk, CASE WHEN ds.bucket = '?' THEN '*' ELSE ds.bucket END AS bucket,
         dd.days, ds.daily, w.weekly
  FROM dsum ds
  JOIN dd USING (store, wk)
  LEFT JOIN w ON w.store = ds.store AND w.wk = ds.wk
             AND coalesce(w.bucket, '*') = CASE WHEN ds.bucket = '?' THEN '*' ELSE ds.bucket END
  WHERE ($1::date[] IS NULL OR ds.wk = ANY($1::date[]))
  ORDER BY ds.store, ds.wk, bucket`;

async function check(label, dailyTable, weeklyTable, col, tol) {
  const { rows } = await pool.query(SQL(dailyTable, weeklyTable, col), [weeks.length ? weeks : null]);
  let bad = 0;
  console.log(`\n== ${label}: ${dailyTable} vs ${weeklyTable} (tolerance ${tol}) ==`);
  for (const r of rows) {
    const daily = Number(r.daily || 0);
    const weekly = r.weekly == null ? null : Number(r.weekly);
    const diff = weekly == null ? null : daily - weekly;
    let status;
    if (Number(r.days) < 7) status = `INCOMPLETE (${r.days}/7 days)`;
    else if (weekly == null) { status = 'NO WEEKLY ROW'; bad++; }
    else if (Math.abs(diff) <= tol + 1e-9) status = 'OK';
    else { status = 'MISMATCH'; bad++; }
    console.log(
      `${r.store.padEnd(18)} ${r.wk}  ${r.bucket.padEnd(10)} daily=${daily.toFixed(2).padStart(10)}  ` +
        `weekly=${weekly == null ? '      null' : weekly.toFixed(2).padStart(10)}  ` +
        `diff=${diff == null ? 'n/a' : diff.toFixed(2)}  ${status}`
    );
  }
  if (SHOW_DAYS) {
    const { rows: days } = await pool.query(
      `SELECT store, week_start::text d, SUM(vm_num(${col})) v FROM ${dailyTable}
       WHERE ($1::date[] IS NULL OR date_trunc('week', week_start)::date = ANY($1::date[]))
       GROUP BY 1, 2 ORDER BY 1, 2`,
      [weeks.length ? weeks : null]
    );
    for (const d of days) console.log(`   ${d.store.padEnd(18)} ${d.d}  ${Number(d.v).toFixed(2)}`);
  }
  return bad;
}

(async () => {
  let bad = 0;
  bad += await check('NET SALES', 'vm_daily_net_sales_by_channel_raw', 'vm_net_sales_by_channel', 'net_sales', NET_TOLERANCE);
  bad += await check('ORDERS', 'vm_daily_orders_by_channel_raw', 'vm_orders_by_channel', 'number_of_orders', 0);
  console.log(bad ? `\n${bad} mismatch(es).` : '\nAll complete weeks reconcile.');
  await pool.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.error('[reconcile] FAILED:', e.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
