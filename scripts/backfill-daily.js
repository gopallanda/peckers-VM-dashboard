'use strict';
/**
 * backfill-daily.js
 * -----------------
 * Runs `src/daily/sync.js` over a historical range for ONE chart at a time,
 * in half-month chunks, newest chunk first, each chunk as its own child process
 * with a watchdog.
 *
 *   node scripts/backfill-daily.js "<chart>" <from YYYY-MM-DD> <to YYYY-MM-DD> [--dry-run]
 *
 * Why it exists (see docs/daily-net-sales-by-hour.md §5a): the hourly backfill
 * had one chunk hang for 99 minutes, process alive, writing nothing, and it had
 * to be killed by hand. loadStore() only writes after every date in a chunk is
 * captured, so a killed chunk writes NOTHING and is simply re-run. Half-month
 * chunks keep that loss small; the watchdog makes it automatic.
 *
 *  - DAILY_CHARTS is set to exactly one chart, so 'Gross Sales' (the Sauce feed)
 *    is never re-pulled and no vm_daily_sync_runs row is written.
 *  - Each chunk gets a fresh browser session, so walking chunks newest-first
 *    never inverts the date-range picker.
 *  - A chunk that fails or times out is retried once; if it fails again it is
 *    listed at the end and the run moves on. Re-running a chunk is always safe
 *    (idempotent per (store, date)).
 *
 * Env: BACKFILL_CHUNK_TIMEOUT_MIN (default 30).
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const [chart, from, to] = process.argv.slice(2);
const DRY = process.argv.includes('--dry-run');
if (!chart || !/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) {
  console.error('usage: node scripts/backfill-daily.js "<chart>" <from> <to> [--dry-run]');
  process.exit(2);
}
// Fail fast on an unknown chart name, same check sync.js would do.
process.env.DAILY_CHARTS = chart;
require('../src/daily/config');

const TIMEOUT_MS = (parseInt(process.env.BACKFILL_CHUNK_TIMEOUT_MIN, 10) || 30) * 60000;
const iso = (d) => d.toISOString().slice(0, 10);
const utc = (s) => new Date(`${s}T00:00:00Z`);

// Half-month chunks: 1st-15th and 16th-end, clipped to [from, to], newest first.
function chunks() {
  const out = [];
  const start = utc(from);
  const end = utc(to);
  let cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cur <= end) {
    const y = cur.getUTCFullYear();
    const m = cur.getUTCMonth();
    const halves = [
      [new Date(Date.UTC(y, m, 1)), new Date(Date.UTC(y, m, 15))],
      [new Date(Date.UTC(y, m, 16)), new Date(Date.UTC(y, m + 1, 0))],
    ];
    for (const [a, b] of halves) {
      const s = a < start ? start : a;
      const e = b > end ? end : b;
      if (s <= e) out.push([iso(s), iso(e)]);
    }
    cur = new Date(Date.UTC(y, m + 1, 1));
  }
  return out.reverse();
}

function runChunk(s, e, logFile) {
  return new Promise((resolve) => {
    const out = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'daily', 'sync.js')], {
      env: { ...process.env, DAILY_CHARTS: chart, DAILY_START_DATE: s, DAILY_END_DATE: e },
      stdio: ['ignore', out, out],
    });
    const timer = setTimeout(() => {
      fs.appendFileSync(logFile, `\n[backfill] WATCHDOG: killing chunk ${s}..${e} after ${TIMEOUT_MS / 60000} min\n`);
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      fs.closeSync(out);
      resolve(code === 0 && !signal);
    });
  });
}

(async () => {
  const list = chunks();
  const slug = chart.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
  const logFile = `backfill_${slug}_${from}_${to}.log`;
  console.log(`[backfill] ${chart}: ${list.length} chunks, ${from}..${to}, newest first. Log: ${logFile}`);
  if (DRY) { for (const [s, e] of list) console.log(`  ${s} .. ${e}`); return; }

  const failed = [];
  for (const [s, e] of list) {
    const t0 = Date.now();
    let ok = await runChunk(s, e, logFile);
    if (!ok) {
      console.log(`[backfill] ${s}..${e} failed, retrying once`);
      ok = await runChunk(s, e, logFile);
    }
    console.log(`[backfill] ${s}..${e} ${ok ? 'OK' : 'FAILED'} in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
    if (!ok) failed.push(`${s}..${e}`);
  }
  console.log(failed.length ? `[backfill] FAILED chunks: ${failed.join(', ')}` : '[backfill] all chunks OK');
  process.exit(failed.length ? 1 : 0);
})();
