'use strict';
/**
 * PHASE 0 PROBE — read-only, writes NOTHING to the database.
 *
 * Question: with a single-business-date window (start === end), what do the
 * two not-yet-proven daily charts return — columns, row shape, any `~`
 * roll-up rows — before they are added to src/daily/config.js?
 *
 *   PROBE_DATE    default 2026-11-25 (one day only)
 *   PROBE_STORES  default: every store in STORES
 *   PROBE_CHARTS  default: the two unproven charts, comma-separated
 *
 * Loop order is date -> chart -> store, same as the real daily sync.
 */
require('dotenv').config();

const { withSession, extractReportForStoreWeek } = require('../src/extract');
const { STORES, fmtISO, fmtUK, parseISO } = require('../src/config');

const DATE = process.env.PROBE_DATE || '2026-11-25';
const STORE_LIST = process.env.PROBE_STORES
  ? process.env.PROBE_STORES.split(',').map((s) => s.trim())
  : STORES;
const CHARTS = (process.env.PROBE_CHARTS ||
  'Number of Orders by channel (fulfilment date),New vs return customer metrics')
  .split(',').map((s) => s.trim());

const num = (v) => parseFloat(String(v).replace(/[^0-9.-]/g, '')) || 0;

(async () => {
  const d = parseISO(DATE);
  const week = { businessDate: fmtISO(d), startISO: fmtISO(d), endISO: fmtISO(d), startUK: fmtUK(d), endUK: fmtUK(d) };

  await withSession(async (page) => {
    for (const chart of CHARTS) {
      for (const store of STORE_LIST) {
        console.log(`\n=============== ${chart} | ${store} @ ${DATE} ===============`);
        const cap = await extractReportForStoreWeek(page, {
          report: { chart, table: 'probe_only_not_written' },
          store,
          week,
        });
        console.log('columns :', JSON.stringify(cap.columns));
        console.log('rowCount:', cap.rows.length);
        for (const r of cap.rows) console.log('   ', JSON.stringify(r));
        for (const c of cap.columns) {
          if (/orders|customers|count|sales/i.test(c)) {
            console.log(`SUM(${c}) = ${cap.rows.reduce((s, r) => s + num(r[c]), 0)}`);
          }
        }
      }
    }
  });
})().catch((e) => {
  console.error('[probe] FAILED:', e.message);
  process.exit(1);
});
