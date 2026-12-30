/* ============================================================
   hourly60.js — v1.0  (SEPARATE 1-HOUR backfill, DB-VERIFIED RESUME)
   ------------------------------------------------------------
   Exact mirror of fifteen.js (15-min) for the ws_60min_* arrays:
   - Own button / route / lock (7455) / progress — never touches
     the 15-min or 5-min flows, and NEVER writes ws_15min_*, q15_* or first15_*
   - Storage: 7 slots/day = 09:15→10:15 … 14:15→15:15 + stub 15:15→15:30.
     ts convention = LAST minute of the block (10:14 … 15:14, 15:29),
     identical to live flush60MinClose() in server.js.
   - RESUME: before fetching, cross-checks DB per stock per date
       * expected trading days = last 66 calendar days minus weekends/holidays
         (today counted only after 15:35 — WS owns the day before that)
       * a day is "complete" when ws_60min_ts holds all 7 slots
         AND MAX(ws_60min_ts) >= that date 15:29 IST
       * stocks with ALL days complete  → skipped, ZERO API calls
       * stocks with gaps               → fetched only from their FIRST
         MISSING DAY forward (ascending date order)
   - NEVER overwrites good existing slots: fetched candles are merged with
     the stored arrays (existing ts wins) and written back in ts ASCENDING
     order — idempotent UPSERT per (date, token, strategy_id). Coexists
     with live flush60MinClose(): pre-15:35 today is left to WS untouched.
   - Fetches true OHLCV: tries ONE_HOUR; if Angel refuses, merges
     FIFTEEN_MINUTE 4→1 (exact); if the 15:15→15:30 stub is absent from
     the ONE_HOUR reply, derives it from 15-min rows (5-min last resort).
   - Safety: session error → re-login → 30s → retry → 120s → last retry → stop;
     rate error → 60s → 1 retry → stop; leftovers resume next press
   - SPEED: every Angel call shares one global pacer (≥450ms gap ≈ 2.2 req/s,
     inside Angel's 3 req/s limit) instead of the old blind 1500ms/stock sleep
     → full universe ~3-4× faster. Optional body { merge15:true } = skip
     ONE_HOUR and use ONE FIFTEEN_MINUTE call per stock (exact 4→1 merge,
     stub included) — fastest predictable path: exactly 1 call/stock.
   - END-OF-RUN: re-checks stored MAX(ws_60min_ts)/coverage from the DB,
     retries ONLY failed/missing stocks (from their first missing day) once,
     then logs ok/skip/fail. Final cross-check: first60_close (getQuote
     snapshot) vs ws_60min_close[1] — mismatches > 0.1% are logged.
   ============================================================ */

let hist60Running = false;
const hist60Failed = new Set();
const hist60Progress = { running: false, done: 0, total: 0, current: '', ok: 0, skip: 0, fail: 0 };
const sleep60 = ms => new Promise(r => setTimeout(r, ms));
const getIST60 = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000);
export const isHist60Running = () => hist60Running;

/* ---- Angel REST pacer: Angel's historical-candle endpoint is capped at
   3 requests/sec per API key. Instead of a blind 1500ms sleep per stock
   (old 15-min flow → ~0.5 req/s), EVERY fetch (main + stub + fallback)
   shares this pacer: >= 450ms between call starts ≈ 2.2 req/s — fastest
   safe throughput. 429 safety handling is unchanged. ---- */
let lastFetchAt60 = 0;
const FETCH_SPACING_MS60 = 450;
async function fetch60(D, token, interval, daysBack) {
  const wait = lastFetchAt60 + FETCH_SPACING_MS60 - Date.now();
  if (wait > 0) await sleep60(wait);
  lastFetchAt60 = Date.now();
  return D.fetchAngelInterval(token, interval, daysBack);
}

/* body.merge15 = true → skip ONE_HOUR, always ONE FIFTEEN_MINUTE call per
   stock (exact 4→1 merge, 15:15 stub included) — guaranteed 1 API call/stock. */
let merge15Mode = false;

/* ---------- ts = LAST minute of the block (same as flush60MinClose) ----------
   09:15 block → 10:14 … 14:15 block → 15:14, stub 15:15 block → 15:29.          */
function tsEndOfBucket60(date, b) {
  const end = Math.min(b + 59, 929);
  const hh = String(Math.floor(end / 60)).padStart(2, '0');
  const mm = String(end % 60).padStart(2, '0');
  return `${date}T${hh}:${mm}:00.000+05:30`;
}

/* ---------- group raw Angel candles into hourly buckets (IST, true OHLCV) ----------
   Works for ONE_HOUR rows as-is, FIFTEEN_MINUTE rows (4 merge into 1) and even
   FIVE_MINUTE rows (12 merge into 1). Angel stamps candles at their START time.   */
function group60OHLCV(raw) {
  const byDate = {};
  for (const b of raw) {
    const ms = typeof b[0] === 'number' ? b[0] : new Date(b[0]).getTime();
    if (!Number.isFinite(ms)) continue;
    const d = new Date(ms + 5.5 * 3600 * 1000);
    const date = d.toISOString().slice(0, 10);
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (mins < 555 || mins > 929) continue;                 // market window only
    const bucket = 555 + Math.floor((mins - 555) / 60) * 60; // 09:15, 10:15 … 15:15(stub)
    byDate[date] = byDate[date] || {};
    const cur = byDate[date][bucket];
    const o = +b[1], h = +b[2], l = +b[3], c = +b[4], v = +b[5] || 0;
    if (!cur) byDate[date][bucket] = { o, h, l, c, v };
    else { cur.h = Math.max(cur.h, h); cur.l = Math.min(cur.l, l); cur.c = c; cur.v += v; }
  }
  const out = {};
  for (const date of Object.keys(byDate)) {
    out[date] = Object.keys(byDate[date]).map(Number).sort((a, b) => a - b).map(k => {
      const x = byDate[date][k];
      return { o: x.o, h: x.h, l: x.l, c: x.c, v: x.v, mins: k, ts: tsEndOfBucket60(date, k) };
    });
  }
  return out;
}

/* ---------- group raw Angel candles into 15-min buckets (from fifteen.js) ----------
   Used ONLY to derive the 15:15→15:30 stub when the ONE_HOUR reply lacks it.
   Works for FIFTEEN_MINUTE rows as-is AND FIVE_MINUTE rows (3 merge into 1).     */
function group15OHLCV60(raw) {
  const byDate = {};
  for (const b of raw) {
    const ms = typeof b[0] === 'number' ? b[0] : new Date(b[0]).getTime();
    if (!Number.isFinite(ms)) continue;
    const d = new Date(ms + 5.5 * 3600 * 1000);
    const date = d.toISOString().slice(0, 10);
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (mins < 555 || mins > 929) continue;                 // market window only
    const bucket = mins - ((mins - 555) % 15);              // 9:15, 9:30, 9:45 ...
    byDate[date] = byDate[date] || {};
    const cur = byDate[date][bucket];
    const o = +b[1], h = +b[2], l = +b[3], c = +b[4], v = +b[5] || 0;
    if (!cur) byDate[date][bucket] = { o, h, l, c, v };
    else { cur.h = Math.max(cur.h, h); cur.l = Math.min(cur.l, l); cur.c = c; cur.v += v; }
  }
  const out = {};
  for (const date of Object.keys(byDate)) {
    out[date] = Object.keys(byDate[date]).map(Number).sort((a, b) => a - b).map(k => {
      const x = byDate[date][k];
      return { o: x.o, h: x.h, l: x.l, c: x.c, v: x.v, mins: k };
    });
  }
  return out;
}

/* ---------- expected trading days in range (weekends + holidays removed) ---------- */
async function expectedDays60(D, rangeStart, todayStr, istMins) {
  let hol = new Set();
  try {
    const { rows } = await D.db.query('SELECT date::text AS d FROM trading_holidays');
    hol = new Set(rows.map(r => r.d));
  } catch {}
  const out = [];
  const d = new Date(rangeStart + 'T00:00:00Z');
  const end = new Date(todayStr + 'T00:00:00Z');
  while (d <= end) {
    const ds = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    const isToday = ds === todayStr;
    if (dow !== 0 && dow !== 6 && !hol.has(ds) && !(isToday && istMins < 15 * 60 + 35)) out.push(ds);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const isSess60 = (D, e) => D.isSessionError(e) || /invalid token/i.test(e?.message || '');

/* ---------- DB truth per token: dates whose ws_60min_* holds ALL 7 slots
   (7 distinct block-end minutes AND max ts >= that date's 15:29 IST) ---------- */
async function completeDates60(D, rangeStart) {
  const { rows } = await D.db.query(
    `SELECT token, array_agg(d ORDER BY d) AS dates FROM (
       SELECT token, date::text AS d
       FROM strategy_bs_snapshot, unnest(ws_60min_ts) AS t
       WHERE strategy_id='momentum' AND date >= $1 AND ws_60min_close IS NOT NULL
       GROUP BY token, date
       HAVING count(DISTINCT to_char(t AT TIME ZONE 'Asia/Kolkata','HH24:MI')) >= 7
          AND max(t) >= (date::timestamp AT TIME ZONE 'Asia/Kolkata') + interval '15 hours 29 minutes'
     ) q GROUP BY token`,
    [rangeStart]
  );
  return new Map(rows.map(r => [String(r.token), new Set(r.dates)]));
}

/* ---------- one stock: ONE_HOUR → 15-min merge fallback; derive missing stub;
   merge into stored arrays per date (existing ts wins — NEVER overwritten) ---------- */
async function backfill60OneStock(D, stock, daysKeep, missingFrom) {
  const token = String(stock.token);
  const ist = getIST60();
  const todayStr = ist.toISOString().slice(0, 10);
  const nowMins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const fromMs = new Date(missingFrom + 'T00:00:00Z').getTime() - 5.5 * 3600 * 1000;
  const calDays = Math.max(1, Math.ceil((ist.getTime() - fromMs) / 86400000));

  let raw, raw15 = null;
  if (merge15Mode) {
    raw15 = await fetch60(D, token, 'FIFTEEN_MINUTE', calDays); // one call/stock: exact 4→1, stub included
    raw = raw15;
  } else {
    try {
      raw = await fetch60(D, token, 'ONE_HOUR', calDays);
    } catch (e) {
      if (D.isRateError(e) || isSess60(D, e)) throw e;         // never mask safety/session errors
      console.log(`🕛 ${stock.sym}: ONE_HOUR unavailable → merging FIFTEEN_MINUTE 4→1 (exact OHLCV)`);
      raw15 = await fetch60(D, token, 'FIFTEEN_MINUTE', calDays);
      raw = raw15;
    }
  }

  const by60 = group60OHLCV(raw);

  /* ---- derive the 15:15→15:30 stub when the reply has no 915 bucket ---- */
  const dates = Object.keys(by60).sort().filter(dt => dt >= missingFrom && dt <= todayStr);
  const noStub = dates.filter(dt => (dt !== todayStr || nowMins >= 15 * 60 + 30) && !by60[dt].some(x => x.mins === 915));
  if (noStub.length) {
    if (!raw15) {
      try {
        raw15 = await fetch60(D, token, 'FIFTEEN_MINUTE', calDays);
      } catch (e) {
        if (D.isRateError(e) || isSess60(D, e)) throw e;
        raw15 = await fetch60(D, token, 'FIVE_MINUTE', calDays); // exact 3→1 into 15-min
      }
    }
    const by15 = group15OHLCV60(raw15);
    for (const date of noStub) {
      const s = (by15[date] || []).find(x => x.mins === 915);
      if (s) {                                                 // stub = the 15:15 fifteen-min candle
        by60[date] = [...by60[date], { o: s.o, h: s.h, l: s.l, c: s.c, v: s.v, mins: 915, ts: tsEndOfBucket60(date, 915) }];
        by60[date].sort((a, b) => a.mins - b.mins);            // ts ASCENDING
      }
    }
  }

  /* ---- merge + write, dates ASCENDING ---- */
  let saved = 0;
  for (const date of dates.slice(-daysKeep)) {
    if (date === todayStr && nowMins < 15 * 60 + 35) continue; // WS owns today until 15:35
    const rowsArr = by60[date];
    if (!rowsArr.length) continue;

    const { rows: cur } = await D.db.query(
      `SELECT ws_60min_open, ws_60min_high, ws_60min_low, ws_60min_close, ws_60min_volume, ws_60min_ts
       FROM strategy_bs_snapshot
       WHERE date=$1 AND token=$2 AND strategy_id='momentum'`,
      [date, token]
    );
    const haveTs = cur[0]?.ws_60min_ts ?? [];
    const keep = new Map();                                     // existing GOOD slots win (never overwritten)
    for (let i = 0; i < haveTs.length; i++) {
      const ms = new Date(haveTs[i]).getTime();
      const c = +cur[0]?.ws_60min_close?.[i];
      if (!Number.isFinite(ms) || !(c > 0)) continue;           // corrupt/empty slot → refillable, not "good"
      keep.set(ms, {
        o: +cur[0].ws_60min_open[i], h: +cur[0].ws_60min_high[i], l: +cur[0].ws_60min_low[i],
        c, v: +cur[0].ws_60min_volume[i] || 0
      });
    }
    let added = 0;
    for (const x of rowsArr) {
      const k = new Date(x.ts).getTime();
      if (keep.has(k)) continue;
      keep.set(k, { o: x.o, h: x.h, l: x.l, c: x.c, v: x.v });
      added++;
    }
    if (!added) continue;                                       // nothing new — leave row untouched

    const keys = [...keep.keys()].sort((a, b) => a - b);         // ts ASCENDING
    const arr = k => keys.map(t => keep.get(t)[k]);
    await D.db.query(
      `INSERT INTO strategy_bs_snapshot AS s
         (date, sym, token, strategy_id,
          ws_60min_open, ws_60min_high, ws_60min_low, ws_60min_close, ws_60min_volume, ws_60min_ts, fetched_at)
       VALUES ($1,$2,$3,'momentum',$4::numeric[],$5::numeric[],$6::numeric[],$7::numeric[],$8::numeric[],$9::timestamptz[],NOW())
       ON CONFLICT (date, token, strategy_id) DO UPDATE SET
         ws_60min_open=EXCLUDED.ws_60min_open, ws_60min_high=EXCLUDED.ws_60min_high,
         ws_60min_low=EXCLUDED.ws_60min_low,   ws_60min_close=EXCLUDED.ws_60min_close,
         ws_60min_volume=EXCLUDED.ws_60min_volume, ws_60min_ts=EXCLUDED.ws_60min_ts, fetched_at=NOW()`,
      [date, stock.sym, token, arr('o'), arr('h'), arr('l'), arr('c'), arr('v'), keys.map(t => new Date(t).toISOString())]
    );
    saved++;
  }
  return saved;
}

/* ---------- one queue pass: main loop and the end-of-run retry share this ---------- */
async function runQueue60(D, queue, stats, isRetryPass) {
  while (queue.length) {
    if (D.getHistoricalRunning() || (D.getHist15Running && D.getHist15Running())) {
      console.warn('⏸️ 60-min fetch pausing — 5-min historical or 15-min backfill is running');
      await sleep60(30000);
      continue;
    }
    const stock = queue.shift();
    hist60Progress.current = stock.sym;

    if (!D.getSessionStatusREST()?.loggedIn) {
      try { await D.loginREST(); } catch (e) { console.error('🔑 60-min re-login failed:', e.message); }
    }

    try {
      await backfill60OneStock(D, stock, stats.daysKeep, stock.missingFrom);
      stats.ok++; hist60Failed.delete(String(stock.token));
    } catch (e) {
      if (isSess60(D, e)) {
        console.error(`🔑 60-min session error on ${stock.sym}: ${e.message} — re-login → wait 30s → retry`);
        try { await D.forceRelogin(); } catch {}
        await sleep60(30000);
        try {
          await backfill60OneStock(D, stock, stats.daysKeep, stock.missingFrom);
          stats.ok++; hist60Failed.delete(String(stock.token));
        } catch (e2) {
          console.warn(`🔑 Still failing on ${stock.sym}: ${e2.message} — re-login → wait 120s → last retry`);
          try { await D.forceRelogin(); } catch {}
          await sleep60(120000);
          try {
            await backfill60OneStock(D, stock, stats.daysKeep, stock.missingFrom);
            stats.ok++; hist60Failed.delete(String(stock.token));
          } catch (e3) {
            console.error(`🛑 Session truly dead on ${stock.sym} (${e3.message}) — STOPPING, leftovers resume next run`);
            hist60Failed.add(String(stock.token));
            for (const s of queue) hist60Failed.add(String(s.token));
            break;
          }
        }
      } else if (D.isRateError(e) || /403/.test(e?.message || '')) {
        console.warn(`⛔ 60-min rate-limit on ${stock.sym}: ${e.message} — 60s wait, 1 retry (last)`);
        await sleep60(60000);
        try {
          await backfill60OneStock(D, stock, stats.daysKeep, stock.missingFrom);
          stats.ok++; hist60Failed.delete(String(stock.token));
        } catch (e2) {
          console.error(`🛑 60-min still limited on ${stock.sym} (${e2.message}) — STOPPING, leftovers resume next run`);
          hist60Failed.add(String(stock.token));
          for (const s of queue) hist60Failed.add(String(s.token));
          break;
        }
      } else {
        stats.fail++;
        hist60Failed.add(String(stock.token));
        if (stats.fail <= 10) console.warn(`⚠️ 60-min skip ${stock.sym}: ${e.message}`);
      }
    }
    hist60Progress.done++;
    hist60Progress.ok = stats.ok; hist60Progress.fail = stats.fail;
    if (hist60Progress.done % 25 === 0) console.log(`🕛 60-min${isRetryPass ? ' retry' : ''}: ${hist60Progress.done}/${hist60Progress.total} | ok=${stats.ok} fail=${stats.fail}`);
    await sleep60(50);   // pacer already enforces Angel's 3/sec — this is just a breath
  }
}

/* ---------- post-backfill: first60_close (getQuote snapshot) vs ws_60min_close[1] ---------- */
async function crossCheckFirst60(D, rangeStart) {
  try {
    const { rows } = await D.db.query(
      `SELECT date::text AS d, sym, first60_close, ws_60min_close[1] AS b60c1, ws_60min_ts[1] AS b60t1
       FROM strategy_bs_snapshot
       WHERE strategy_id='momentum' AND date >= $1
         AND first60_close IS NOT NULL AND array_length(ws_60min_close,1) >= 1`,
      [rangeStart]
    );
    let bad = 0;
    for (const r of rows) {
      const a = +r.first60_close, b = +r.b60c1;
      if (!(a > 0) || !(b > 0)) continue;
      const diff = Math.abs(a - b) / a;
      if (diff > 0.001) {
        bad++;
        if (bad <= 15) {
          const t1 = r.b60t1 ? new Date(new Date(r.b60t1).getTime() + 5.5 * 3600 * 1000).toISOString().slice(11, 16) + ' IST' : '-';
          console.warn(`⚠️ 60-min verify ${r.d} ${r.sym}: first60_close=${a} vs ws_60min_close[1]=${b} → ${(diff * 100).toFixed(2)}% (ts[1]=${t1})`);
        }
      }
    }
    console.log(bad
      ? `⚠️ 60-min cross-check: ${bad}/${rows.length} rows mismatch first60_close vs ws_60min_close[1] >0.1%`
      : `✅ 60-min cross-check: ${rows.length} rows, 0 mismatches >0.1% vs first60_close`);
    return bad;
  } catch (e) { console.error('60-min cross-check failed:', e.message); return -1; }
}

/* ---------- the runner ---------- */
async function process60Fetch(D, body) {
  let lockClient = null;
  try {
    lockClient = await D.db.connect();
    const lk = await lockClient.query('SELECT pg_try_advisory_lock(7455) AS got');
    if (!lk.rows[0]?.got) {
      lockClient.release(); lockClient = null;
      hist60Running = false; hist60Progress.running = false;
      console.log('🕛 60-min: another 60-min run holds the lock — skipping');
      return;
    }
  } catch (e) {
    try { if (lockClient) lockClient.release(); } catch {}
    hist60Running = false; hist60Progress.running = false;
    return;
  }

  const daysKeep = Math.min(Math.max(+body?.days || 22, 1), 60);
  merge15Mode = body?.merge15 === true;
  const ist0 = getIST60();
  const todayStr = ist0.toISOString().slice(0, 10);
  const mins0 = ist0.getUTCHours() * 60 + ist0.getUTCMinutes();
  const rangeStart = new Date(ist0.getTime() - 66 * 86400000).toISOString().slice(0, 10);

  try {
    /* ---- DB cross-check: which stocks are complete, which day is each missing from
       (completeness is judged over the LAST daysKeep trading days only) ---- */
    const expected = (await expectedDays60(D, rangeStart, todayStr, mins0)).slice(-daysKeep);
    const fullMap = await completeDates60(D, expected[0] || rangeStart);

    const queue = [];
    let complete = 0;
    for (const s of D.STOCKS) {
      const t = String(s.token);
      const have = fullMap.get(t);
      let missingFrom = null;
      for (const dstr of expected) {
        if (!have || !have.has(dstr)) { missingFrom = dstr; break; }
      }
      if (!missingFrom && !hist60Failed.has(t)) { complete++; continue; }
      queue.push({ ...s, missingFrom: missingFrom || rangeStart });
    }
    queue.sort((a, b) => String(a.sym).localeCompare(String(b.sym)));   // SYMBOL ASCENDING (A→Z)

    hist60Progress.running = true;
    hist60Progress.done = 0; hist60Progress.total = queue.length;
    hist60Progress.ok = 0; hist60Progress.skip = complete; hist60Progress.fail = 0;
    hist60Progress.current = '';
    console.log(`🕛 60-min start: source=${merge15Mode ? 'FIFTEEN_MINUTE 4→1 merge (1 call/stock)' : 'ONE_HOUR (+15-min stub fallback)'} | pacer ≥450ms between calls (~2.2 req/s of Angel's 3/s limit)`);
    console.log(`🕛 60-min resume check: ${complete} stocks already COMPLETE (0 API calls) | ${queue.length} to fetch (each from its first missing day, expected ${expected.length} days × 7 slots)`);
    if (!queue.length) {
      console.log('✅ 60-min: nothing to fetch — all stocks complete');
      await crossCheckFirst60(D, expected[0] || rangeStart);
      return;
    }

    const stats = { ok: 0, fail: 0, daysKeep };
    const attempted = queue.map(s => ({ sym: s.sym, token: s.token }));
    await runQueue60(D, queue, stats, false);

    /* ---- END OF RUN: re-read stored ts coverage from the DB, retry failed/missing ONCE ---- */
    const recheck = await completeDates60(D, expected[0] || rangeStart);
    const retry = [];
    for (const s of attempted) {
      const t = String(s.token);
      const have = recheck.get(t);
      let missingFrom = null;
      for (const dstr of expected) {
        if (!have || !have.has(dstr)) { missingFrom = dstr; break; }
      }
      if (missingFrom || hist60Failed.has(t)) retry.push({ ...s, missingFrom: missingFrom || rangeStart });
    }
    retry.sort((a, b) => String(a.sym).localeCompare(String(b.sym)));
    if (retry.length) {
      console.log(`🔁 60-min retry pass (once): ${retry.length} stocks still missing/failed after main loop`);
      hist60Progress.total = hist60Progress.done + retry.length;   // continue progress
      await runQueue60(D, retry, { ok: 0, fail: 0, daysKeep }, true);
    } else {
      console.log('✅ 60-min: end-of-run DB re-check clean — no retry needed');
    }

    /* ---- final counts come from the DB itself (fetch times), not pass tallies ---- */
    const finalMap = await completeDates60(D, expected[0] || rangeStart);
    let okFinal = 0, failFinal = 0;
    for (const s of attempted) {
      const have = finalMap.get(String(s.token));
      const stillMissing = expected.some(dstr => !have || !have.has(dstr));
      if (stillMissing || hist60Failed.has(String(s.token))) failFinal++;
      else { okFinal++; hist60Failed.delete(String(s.token)); }
    }
    console.log(`✅ 60-min fetch DONE | ok=${okFinal} skip=${complete} fail=${failFinal} | retry_pending=${hist60Failed.size}`);
    hist60Progress.ok = okFinal; hist60Progress.skip = complete; hist60Progress.fail = failFinal;

    await crossCheckFirst60(D, expected[0] || rangeStart);
  } catch (e) {
    console.error('60-min fetch error:', e);
  } finally {
    hist60Running = false;
    hist60Progress.running = false;
    hist60Progress.current = '';
    try {
      if (lockClient) {
        await lockClient.query('SELECT pg_advisory_unlock(7455)').catch(() => {});
        lockClient.release();
      }
    } catch {}
  }
}

/* ---------- routes ---------- */
export function registerHourly60Routes(app, D) {
  app.post('/api/admin/fetch-hist60', D.auth, D.adminOnly, async (req, res) => {
    if (hist60Running) return res.status(409).json({ error: '1-hour history already running' });
    if (D.getHist15Running && D.getHist15Running()) return res.status(409).json({ error: '15-min history is running — wait for it to finish first' });
    if (D.getHistoricalRunning()) return res.status(409).json({ error: '5-min historical is running — try after it finishes' });
    hist60Running = true;
    res.json({ ok: true, message: '1-hour fetch started in background (DB-verified resume, ws_60min_* only)' });
    process60Fetch(D, req.body).catch(e => {
      console.error('🛑 60-min background error:', e.message);
      hist60Running = false;
      hist60Progress.running = false;
    });
  });

  app.get('/api/admin/fetch-hist60-progress', D.auth, (req, res) => {
    res.json({ running: hist60Running || hist60Progress.running, ...hist60Progress });
  });

  console.log('🕛 1-hour backfill routes registered (/api/admin/fetch-hist60) — DB-verified resume ON');
}
