/* ============================================================
   swingRoutes.js — SWING Engine (Weekly mother/inside bars)
   ------------------------------------------------------------
   Same pipeline as btstRoutes.js, but every bar is a WEEK:
   - bar  = date_trunc('week', date)  (Mon bucket)
   - high = MAX(day_high)  low = MIN(day_low)
   - open = first day's open, close = last day's close
   - "inside" bar = the selected week (may still be running = is_partial_week)
   - "mother" bar = last week before it that engulfs all weeks in between
   - breakout week = the week AFTER the inside week (next_week)
   Column aliases (mother_date / days_inside / t1_pct) are kept so the
   existing btst_setups table + frontend work unchanged.
   Mount: registerSwingRoutes(app, db, getSectorRanks)  -> /api/swing
   Run once:  swing/MIGRATION.md  (adds timeframe column)
   ============================================================ */

import express from 'express';
import { placeOrder } from './brokers/kotak/Kotak_Orders.js';
import { getTradeMode } from './tradeMode.js';   // 🔴 LIVE vs 📝 PAPER — single source of truth
import YahooFinance from 'yahoo-finance2';

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const activeTraders = new Map();
const swingPositions = new Map();

// ── ENTRY WINDOW (do-not-chase) ──────────────────────────────────────
// Entry = mother high se lekar mother_high * (1 + ENTRY_WINDOW_PCT/100) tak.
// 0.5% se upar = level miss, price ko wapas level pe aane ka wait (retest).
const ENTRY_WINDOW_PCT = 0.5;
// 10 EMA gate = same rule as the frontend '#emaOnly' filter:
// Above -> ok · Below & dist <= 3% -> ok · Below & dist > 3% -> block
// ema_state missing (Yahoo fail) -> allow + warn, warna setup blindly miss hote.
const EMA_GATE_MAX_BELOW = 3;
// Retest tolerance: breakout ke baad price level se kitna neeche aaye tab bhi
// "level pe wapas aaya" maana jaayega (0.1%). 0 = strict: sirf level ke upar.
const RETEST_TOL_PCT = 0.1;

const getIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000);
const todayIST = () => getIST().toISOString().split('T')[0];
const pkey = (userId, token) => `${userId}|${token}`;
/* v10.1 TZ-FIX (behaviour SAME rakha hai, sirf pin kar diya):
   Purana weekStart() server ki local timezone par nirbhar tha — UTC server par ye
   'YYYY-MM-DD' ke liye "date se 1 din pehle wala Monday" deta hai, aur IST server par
   Monday input ko 'Sunday' bana deta (rows = 0, table khaali).
   Live data se verify: saare scan_date MONDAY hain, aur chalti week ki entries
   PICHHLE Monday wali rows par stamp ho rahi hain (2026-12-21 ke hafte me 2026-12-14
   ki rows) — yaani aapka actual flow = "last completed week".
   Ab ye rule TZ se independent likh diya hai, TAAKI server/PM2 ka TZ badalne par bhi
   wahi rows,wahi levels,wahi entries milte rahen. */
const weekStart = (d) => {                      // Monday of (date - 1 day) = last completed week
  const s = (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
  const x = new Date(s + 'T00:00:00Z');
  x.setUTCDate(x.getUTCDate() - 1);             // aapke live flow ke mutabiq 1 din peeche
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));   // us din ka Monday
  return x.toISOString().slice(0, 10);
};

// ── 10 EMA (weekly, Yahoo) vs MOTHER CANDLE ──────────────────────────
// Fetches 2y weekly candles, computes EMA(10) on weekly closes, and compares
// the MOTHER week's candle against the EMA line that existed at that week:
//   state: candle CLOSE above/below the EMA
//   dist : max(|high-ema|, |ema-low|) as % of ema  → candle se EMA ki max doori
// Result cached per sym|week (Yahoo se baar-baar call bachane ke liye).
const emaCache = new Map();
const wkMonOf = (ts) => {                       // Yahoo candle ts -> its IST Monday
  const iso = new Date(new Date(ts).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  return weekStart(iso);
};
async function ema10VsMother(sym, motherDateRaw) {
  const mother = motherDateRaw instanceof Date
    ? motherDateRaw.toISOString().slice(0, 10) : String(motherDateRaw).slice(0, 10);
  const key = `${sym}|${mother}`;
  if (emaCache.has(key)) return emaCache.get(key);
  try {
    const q = sym.endsWith('.NS') ? sym : `${sym}.NS`;
    // Yahoo purane version ko Date object nahi, 'YYYY-MM-DD' STRING chahiye.
    // Window = mother date se ~160 din pehle (EMA10 warmup ke liye kaafi, ~22 weeks)
    // tak, aur mother ke 2 din aage — seedha mother-week fetch, 2 saal nahi.
    const _end = new Date(`${mother}T12:00:00+05:30`);
    if (isNaN(_end)) { emaCache.set(key, null); return null; }
    const _p1 = new Date(_end.getTime() - 160 * 86400000).toISOString().slice(0, 10);
    const _p2 = new Date(_end.getTime() + 2 * 86400000).toISOString().slice(0, 10);
    const chart = await yahooFinance.chart(q, { period1: _p1, period2: _p2, interval: '1wk' });
    // ── Normalize BOTH yahoo-finance2 shapes ─────────────────────────
    // v2: chart.quotes = [{ date, open, high, low, close }]
    // v1: raw  = { chart: { result: [{ timestamp: [], indicators: { quote: [{...}] } }] } }
    let qs = [];
    if (Array.isArray(chart?.quotes) && chart.quotes.length) {
      qs = chart.quotes.map(c => ({ ts: c.date ?? c.ts, high: c.high, low: c.low, close: c.close }));
    } else {
      const r0 = chart?.chart?.result?.[0] || chart?.result?.[0];
      const qi = r0?.indicators?.quote?.[0];
      if (r0 && Array.isArray(r0.timestamp) && qi) {
        qs = r0.timestamp.map((t, i) => ({
          ts: Number(t) * 1000, high: qi.high?.[i], low: qi.low?.[i], close: qi.close?.[i]
        }));
      }
    }
    qs = qs.filter(c => c && c.close != null)
      .sort((a, b) => new Date(a.ts) - new Date(b.ts));
    if (!qs.length) {
      console.error(`EMA10 ${sym}: chart empty for ${_p1}..${_p2}`);
      emaCache.set(key, null); return null;
    }
    const k = 2 / (10 + 1);
    let ema = null;
    const pts = [];
    for (const c of qs) {
      ema = ema === null ? c.close : (c.close - ema) * k + ema;
      pts.push({ wk: wkMonOf(c.ts), high: c.high, low: c.low, close: c.close, ema });
    }
    let mp = pts.find(p => p.wk === mother)
      || [...pts].reverse().find(p => p.wk <= mother);   // holiday week -> nearest past week
    if (!mp) { emaCache.set(key, null); return null; }
    const dist = Math.max(mp.high - mp.ema, mp.ema - mp.low) / mp.ema * 100;
    const res = {
      state: mp.close >= mp.ema ? 'Above' : 'Below',
      dist: Math.round(dist * 100) / 100,
      ema: Math.round(mp.ema * 100) / 100
    };
    emaCache.set(key, res);
    return res;
  } catch (e) {
    console.error(`EMA10 error ${sym}:`, e.message);
    return null;
  }
}

async function savePos(db, p) {
  try {
    await db.query(
      `INSERT INTO auto_positions
         (date, token, user_id, sym, qty, entry, sl, stage, peak, status, exit_price, exit_reason, entry_at, exit_at, updated_at, side, strategy, sector_name, sector_rank, is_real)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),$15,$16,$17,$18,$19)
       ON CONFLICT (date, token, user_id, strategy) DO UPDATE SET
         sl=EXCLUDED.sl, stage=EXCLUDED.stage, peak=EXCLUDED.peak,
         status=EXCLUDED.status, exit_price=EXCLUDED.exit_price,
         exit_reason=EXCLUDED.exit_reason, exit_at=EXCLUDED.exit_at, updated_at=NOW(), side=EXCLUDED.side,
         is_real=EXCLUDED.is_real`,
      [p.entryDate, p.token, p.userId, p.sym, p.qty, p.entry, p.sl, p.stage, p.peak,
       p.status, p.exitPrice, p.reason, p.entryAt, p.exitAt, p.side || 'BUY', 'SWING', p.sectorName || null, p.sectorRank || null, !!p.real]
    );
  } catch (e) { console.error('SWING DB Save Error:', e.message); }
}

export function registerSwingRoutes(app, db, getSectorRanks) {
  const router = express.Router();

  /* v10.1 boot migration: 10-EMA columns + last_scan_at (page ko batata hai
     rows kab taaza hue — scan ke bina freshness dikhane ke liye). */
  db.query(`ALTER TABLE btst_setups
              ADD COLUMN IF NOT EXISTS ema_state    TEXT,
              ADD COLUMN IF NOT EXISTS ema_dist_pct NUMERIC,
              ADD COLUMN IF NOT EXISTS last_scan_at TIMESTAMPTZ`)
    .then(() => db.query(`ALTER TABLE btst_setups ALTER COLUMN last_scan_at SET DEFAULT NOW()`))
    .then(() => db.query(`CREATE INDEX IF NOT EXISTS btst_setups_scan_tf_idx
                            ON btst_setups (scan_date, timeframe)`))
    .catch(e => console.error('SWING migration:', e.message));

  // ---------------------------------------------------------------- SCAN
  /* v10.1 — DB-FIRST. Ab browser se weekly scan KABHI trigger nahi hota.
     ------------------------------------------------------------
     - Har page load / refresh = ek indexed SELECT (btst_setups) — instant, 0 SQL agg, 0 Yahoo
     - Live-week rows is module ke andar wala post-close job banata hai (1x/day, 15:45 IST)
     - Jis week ki rows bilkul nahi (naya Monday / naya strategy / table wipe) -> ek baar scan,
       aur wo bhi single-flight (2 tab ek saath aayein to 1 hi scan chalega)
     - 🔍 Scan button (force=true) = manual rebuild, sirf jab aap khud maange
     Kyu post-close: chalta hua haftaadhhar me hi banta hai. Isi hafte me Monday ko
     scan ne 234 setups print kiye the, Friday tak sirf 101 sachche bache (133 ghost). */
  const AUTO_SCAN_HOUR_IST = 15, AUTO_SCAN_MIN_IST = 45;   // Mon-Fri, market close ke baad
  const PRUNE_GHOSTS = true;      // galat setup rows DB se hatao (tick-stamped rows ko chhedta nahi)
  let scanInflight = null;        // { week, strategyId, p } — single-flight guard
  let lastAutoScanDay = null;     // 'YYYY-MM-DD' (IST) — restart ke baad dobara scan na ho

  // IST wall-clock (server ki local TZ par nirbhar nahi)
  const istWall = () => new Date(Date.now() + 5.5 * 3600 * 1000);
  const istStamp = (d = istWall()) => d.toISOString().slice(0, 16).replace('T', ' ');

  router.get('/scan', async (req, res) => {
    try {
      const date = req.query.date;
      const strategyId = req.query.strategy || 'momentum';
      const forceRefresh = req.query.force === 'true';

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ success: false, error: 'date required' });
      }

      const week = weekStart(date);                       // <- any date maps to its week
      const thisWeek = weekStart(istWall().toISOString().slice(0, 10));

      // ---- 1) manual 🔍 Scan = asli rebuild (ek click = ek scan) ----
      if (forceRefresh) return res.json(await getWeekScan(week, strategyId, date, true));

      // ---- 2) normal page path: sirf DB padho (live week HOYA ya purana week) ----
      const db0 = await readWeekRows(week);
      if (db0.rows.length > 0) {
        return res.json({ success: true, source: 'database', date, week,
                          isLive: week >= thisWeek, scanMs: 0, scannedAt: db0.scannedAt,
                          count: db0.rows.length, data: db0.rows });
      }

      // ---- 3) is week ki rows pehle kabhi bani hi nahi -> ek baar scan (shared) ----
      console.log(`[SWING DB] ${week}: no rows yet — one-time scan (single-flight).`);
      return res.json(await getWeekScan(week, strategyId, date, false));
    } catch (err) {
      console.error('SWING Scan Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Pure indexed read — EK SELECT, same ordering jo frontend expect karta hai.
  async function readWeekRows(week) {
    const r = await db.query(
      `SELECT *, sector_name AS sector,
              to_char(MAX(last_scan_at) OVER () AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') AS scanned_at
       FROM btst_setups
       WHERE scan_date = $1::date AND COALESCE(timeframe,'DAILY') = 'WEEKLY'
       ORDER BY CASE WHEN is_breakout='Yes' THEN 0 WHEN is_breakout='False Break' THEN 1
                     WHEN is_breakout='No' THEN 2 ELSE 3 END ASC,
                change_pct DESC NULLS LAST`,
      [week]
    );
    return { rows: r.rows, scannedAt: r.rows[0]?.scanned_at || null };
  }

  // Single-flight: ek hi week ke liye ek hi scan chalega, baaki wait karke wahi payload paayenge.
  async function getWeekScan(week, strategyId, date, manual) {
    if (scanInflight && scanInflight.week === week && scanInflight.strategyId === strategyId) {
      console.log(`[SWING Single-Flight] ${week} scan pehle se chal raha hai — share kar rahe hain${manual ? ' (manual click)' : ''}.`);
      return scanInflight.p;
    }
    const p = runWeekScan(week, strategyId, date)
      .finally(() => { if (scanInflight && scanInflight.p === p) scanInflight = null; });
    scanInflight = { week, strategyId, p };
    return p;
  }

  // ---------------------------------------------------------------- FULL SCAN (ab sirf server-side se call hoti hai)
  async function runWeekScan(week, strategyId, date) {
    try {
      const thisWeek = weekStart(istWall().toISOString().slice(0, 10));
      console.log(`🌊 [SWING Scan] ${week} — weekly SQL + per-stock EMA/52w (source: ${date === week ? 'job/page' : 'page'}).`);
      const sql = `
        WITH weekly_data AS (
          SELECT sym,
                 date_trunc('week', date)::date AS week,
                 MAX(token) AS token,
                 (array_agg(day_open  ORDER BY date))[1]      AS open,
                 MAX(day_high)                                AS high,
                 MIN(day_low)                                 AS low,
                 (array_agg(day_close ORDER BY date DESC))[1] AS close,
                 COUNT(*)                                     AS days_in_week,
                 LEAD(date_trunc('week', date)::date)                  OVER w AS next_week,
                 LEAD((array_agg(day_open ORDER BY date))[1])          OVER w AS next_open,
                 LEAD((array_agg(day_close ORDER BY date DESC))[1])    OVER w AS next_close,
                 LEAD(MIN(day_low))                                    OVER w AS next_low,
                 LEAD(MAX(day_high), 2)                                OVER w AS next2_high
          FROM strategy_bs_snapshot
          WHERE day_high IS NOT NULL AND day_low IS NOT NULL AND strategy_id = $2
            AND date BETWEEN ($1::date - 119) AND ($1::date + 21)     -- 17 weeks back, 3 weeks forward
          GROUP BY sym, date_trunc('week', date)
          WINDOW w AS (PARTITION BY sym ORDER BY date_trunc('week', date))
        )
        SELECT t.sym, t.token,
          m.week AS mother_date, m.week AS mother_week, t.week AS inside_week,
          m.high AS mother_high, m.low AS mother_low,
          t.week AS scan_week,
          t.high AS inside_high, t.low AS inside_low,
          ((t.week - m.week) / 7)::int            AS days_inside,   -- = weeks_inside
          ((t.week - m.week) / 7)::int            AS weeks_inside,
          t.days_in_week,
          (t.week = date_trunc('week', CURRENT_DATE)) AS is_partial_week,
          t.next_week AS breakout_date, t.next_week AS breakout_week,
          t.next_open, t.next_close, t.next_low,
          CASE WHEN t.next_close > m.high
               THEN ROUND(((t.next_close - m.high) / NULLIF(m.high,0)) * 100, 2) ELSE NULL END AS change_pct,
          CASE WHEN t.next_close > m.high
               THEN ROUND(((t.next2_high - m.high) / NULLIF(m.high,0)) * 100, 2) ELSE NULL END AS t1_pct,   -- = 2nd week high
          bt.breakout_ts, bt.breakout_time_ist, bt.breakout_rvol,
          CASE
            WHEN bt.breakout_ts IS NOT NULL AND t.next_close IS NOT NULL AND t.next_close < m.high THEN 'False Break'
            WHEN bt.breakout_ts IS NOT NULL THEN 'Yes'
            ELSE 'No'
          END AS is_breakout
        FROM weekly_data t
        CROSS JOIN LATERAL (                       -- last engulfing (mother) weekly bar
          SELECT d.week, d.high, d.low FROM weekly_data d
          WHERE d.sym = t.sym AND d.week < t.week
            AND d.high >= (SELECT MAX(c.high) FROM weekly_data c WHERE c.sym = t.sym AND c.week > d.week AND c.week <= t.week)
            AND d.low  <= (SELECT MIN(c.low)  FROM weekly_data c WHERE c.sym = t.sym AND c.week > d.week AND c.week <= t.week)
          ORDER BY d.week DESC LIMIT 1
        ) m
        /* v7 (2026-12-22): the 5-MINUTE close rule is GONE. Entry is a tick/level event
           now, so the breakout bar must be the first 1-MINUTE close above Mother High
           (= within a minute of the real touch). Rows that never got 1-min arrays still
           fall back to their 5-min data, and breakout_time_ist now carries the DATE too
           (it was time-only, so a Tue breakout was indistinguishable from a Mon one). */
        LEFT JOIN LATERAL (
          SELECT x.ts AS breakout_ts,
                 to_char(x.ts AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI:SS') AS breakout_time_ist,
                 x.rvol AS breakout_rvol
          FROM (
            SELECT u.ts,
                   (SELECT r.rvol FROM UNNEST(s.ws_1min_ts, s.ws_1min_rvol) AS r(ts, rvol)
                     WHERE r.ts >= u.ts - INTERVAL '2 minutes' AND r.ts <= u.ts
                     ORDER BY r.ts DESC LIMIT 1) AS rvol
            FROM strategy_bs_snapshot s, UNNEST(s.ws_1min_close, s.ws_1min_ts) AS u(close_val, ts)
            WHERE s.sym = t.sym AND s.strategy_id = $2
              AND s.date::date >= t.next_week AND s.date::date < t.next_week + 7
              AND u.close_val > m.high
            UNION ALL
            SELECT u.ts, NULL::numeric AS rvol
            FROM strategy_bs_snapshot s, UNNEST(s.ws_5min_close, s.ws_5min_ts) AS u(close_val, ts)
            WHERE s.sym = t.sym AND s.strategy_id = $2
              AND s.date::date >= t.next_week AND s.date::date < t.next_week + 7
              AND u.close_val > m.high
              AND COALESCE(array_length(s.ws_1min_ts, 1), 0) = 0   -- only when 1-min data is absent
          ) x
          ORDER BY x.ts ASC LIMIT 1
        ) bt ON TRUE
        WHERE t.week = $1::date          -- $1 is already the Monday of the picked date
        ORDER BY
          CASE WHEN bt.breakout_ts IS NOT NULL THEN 0 ELSE 1 END ASC,
          change_pct DESC NULLS LAST;
      `;

      const t0 = Date.now();
      const { rows } = await db.query(sql, [week, strategyId]);

      const sectorMap = app.getSectorByToken ? app.getSectorByToken() : {};
      const ranks = getSectorRanks();

      const data = await Promise.all(rows.map(async (r) => {
        const sector = sectorMap[r.token] || 'MISC';
        const rank = ranks[sector] || null;
        let w52High = null, w52Low = null;
        try {
          const q = r.sym.endsWith('.NS') ? r.sym : `${r.sym}.NS`;
          const quote = await yahooFinance.quote(q);
          w52High = quote?.fiftyTwoWeekHigh ?? null;
          w52Low = quote?.fiftyTwoWeekLow ?? null;
        } catch (err) { console.error(`Yahoo 52w error ${r.sym}:`, err.message); }

        let finalStatus = r.is_breakout;
        const wkOpen = r.next_open != null ? Number(r.next_open) : null;   // breakout WEEK open
        if (w52Low != null && wkOpen != null && wkOpen <= Number(w52Low) * 1.10) finalStatus = 'Ignore';

        const emaInfo = r.mother_date ? await ema10VsMother(r.sym, r.mother_date) : null;

        return { ...r, timeframe: 'WEEKLY', week, is_breakout: finalStatus, sector, sector_rank: rank,
                 '52_week_high': w52High, '52_week_low': w52Low,
                 ema_state: emaInfo ? emaInfo.state : null,
                 ema_dist_pct: emaInfo ? emaInfo.dist : null,
                 ema_10_val: emaInfo ? emaInfo.ema : null };
      }));

      // ---- save (scan_date = week-start Monday, timeframe='WEEKLY') ----
      if (data.length > 0) {
        const values = [];
        const placeholders = data.map((d, i) => {
          const idx = i * 22;
          values.push(week, d.token, d.sym, d.mother_date, d.mother_high, d.mother_low,
            d.inside_high, d.inside_low, d.weeks_inside, d.change_pct, d.t1_pct,
            d.breakout_ts, d.breakout_time_ist, d.breakout_rvol, d.is_breakout,
            d.sector, d.sector_rank, d['52_week_high'], d['52_week_low'], 'WEEKLY',
            d.ema_state, d.ema_dist_pct);
          return `($${idx+1}::date,$${idx+2},$${idx+3},$${idx+4}::date,$${idx+5}::numeric,$${idx+6}::numeric,$${idx+7}::numeric,$${idx+8}::numeric,$${idx+9}::integer,$${idx+10}::numeric,$${idx+11}::numeric,$${idx+12}::timestamptz,$${idx+13},$${idx+14}::numeric,$${idx+15},$${idx+16},$${idx+17}::integer,$${idx+18}::numeric,$${idx+19}::numeric,$${idx+20},$${idx+21},$${idx+22}::numeric)`;
        }).join(',');

        await db.query(`
          INSERT INTO btst_setups
            (scan_date, token, sym, mother_date, mother_high, mother_low, inside_high, inside_low, days_inside, change_pct, t1_pct, breakout_ts, breakout_time_ist, breakout_rvol, is_breakout, sector_name, sector_rank, "52_week_high", "52_week_low", timeframe, ema_state, ema_dist_pct)
          VALUES ${placeholders}
          ON CONFLICT (scan_date, token) DO UPDATE SET
            is_breakout = EXCLUDED.is_breakout,
            ema_state = COALESCE(EXCLUDED.ema_state, btst_setups.ema_state),
            ema_dist_pct = COALESCE(EXCLUDED.ema_dist_pct, btst_setups.ema_dist_pct),
            change_pct = COALESCE(EXCLUDED.change_pct, btst_setups.change_pct),
            t1_pct = COALESCE(EXCLUDED.t1_pct, btst_setups.t1_pct),
            breakout_rvol = COALESCE(EXCLUDED.breakout_rvol, btst_setups.breakout_rvol),
            sector_name = COALESCE(EXCLUDED.sector_name, btst_setups.sector_name),
            sector_rank = COALESCE(EXCLUDED.sector_rank, btst_setups.sector_rank),
            breakout_ts = COALESCE(btst_setups.breakout_ts, EXCLUDED.breakout_ts),
            breakout_time_ist = COALESCE(btst_setups.breakout_time_ist, EXCLUDED.breakout_time_ist),
            "52_week_high" = COALESCE(btst_setups."52_week_high", EXCLUDED."52_week_high"),
            "52_week_low" = COALESCE(btst_setups."52_week_low", EXCLUDED."52_week_low"),
            last_scan_at = NOW()
        `, values);
      }

      // v10.1: jo rows ab setup list me nahi rahi (mother engulfing toot gaya) unhe
      // DB se hatao — warna pure hafte ghost setups armed dikhenge. Jo tick-stamped
      // hain (breakout ho chuka) ya 'Yes'/'Ignore' hain, unhe CHHEDA NAHI jaata.
      if (PRUNE_GHOSTS && data.length > 0) {
        try {
          const del = await db.query(
            `DELETE FROM btst_setups
              WHERE scan_date = $1::date AND COALESCE(timeframe,'DAILY') = 'WEEKLY'
                AND breakout_ts IS NULL AND COALESCE(is_breakout,'No') = 'No'
                AND token::text <> ALL($2::text[])`,
            [week, data.map(d => String(d.token))]
          );
          if (del.rowCount) console.log(`🧹 [SWING Scan] ${del.rowCount} ghost rows removed from ${week}`);
        } catch (e) { console.warn('SWING ghost prune failed:', e.message); }
      }

      // EMA jo Yahoo fail me chhoot gaye the — scan ke turant baad ek chhota backfill
      await backfillMissingEma(week);

      return { success: true, source: 'scan', date, week, isLive: week >= thisWeek,
               scanMs: Date.now() - t0, scannedAt: istStamp(), count: data.length, data };
    } catch (err) {
      console.error('SWING Scan Error:', err);
      throw err;
    }
  }

  // Sirf un rows ka EMA nikalo jisme column NULL hai (Yahoo calls kam, poora scan nahi).
  async function backfillMissingEma(week) {
    try {
      const { rows } = await db.query(
        `SELECT sym, mother_date FROM btst_setups
          WHERE scan_date = $1::date AND COALESCE(timeframe,'DAILY') = 'WEEKLY' AND ema_state IS NULL`,
        [week]
      );
      if (!rows.length) return;
      let fixed = 0;
      for (const r of rows) {
        const e = await ema10VsMother(r.sym, r.mother_date);
        if (!e) continue;
        await db.query(
          `UPDATE btst_setups SET ema_state = $1, ema_dist_pct = $2
            WHERE scan_date = $3::date AND sym = $4 AND mother_date::date = $5::date AND ema_state IS NULL`,
          [e.state, e.dist, week, r.sym, String(r.mother_date).slice(0, 10)]
        );
        fixed++;
      }
      console.log(`🧵 [SWING EMA backfill] ${week}: ${rows.length} missing me se ${fixed} bhar diye.`);
    } catch (e) { console.warn('SWING EMA backfill failed:', e.message); }
  }

  /* ── v10.1 — the ONLY weekly scan: har trading din market band hone ke baad
     ek baar (15:45 IST). Browser se scan aana band ho gaya hai, isliye live-week
     rows taaza rakhna isi job ka kaam hai. Din me 1 scan, pehle 900+ hote the. ── */
  setInterval(async () => {
    try {
      const t = istWall();
      const dow = t.getUTCDay();                              // 0 = Sunday
      if (dow === 0 || dow === 6) return;                      // weekends skip
      if (t.getUTCHours() < AUTO_SCAN_HOUR_IST) return;
      if (t.getUTCHours() === AUTO_SCAN_HOUR_IST && t.getUTCMinutes() < AUTO_SCAN_MIN_IST) return;

      const today = t.toISOString().slice(0, 10);
      if (lastAutoScanDay === today) return;

      const week = weekStart(today);
      const done = await db.query(
        `SELECT 1 FROM btst_setups
          WHERE scan_date = $1::date AND COALESCE(timeframe,'DAILY') = 'WEEKLY'
            AND (last_scan_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date LIMIT 1`,
        [week, today]
      );
      lastAutoScanDay = today;                                 // din me ek hi chance
      if (done.rows.length) { console.log(`🌊 [SWING Cron] ${week} aaj already scan ho chuka hai.`); return; }

      console.log(`🌊 [SWING Cron] post-close scan: ${week}`);
      const out = await getWeekScan(week, 'momentum', today, false);
      console.log(`🌊 [SWING Cron] ${week} done — ${out.count} rows saved · ${out.scanMs}ms`);
    } catch (e) { console.warn('SWING Cron:', e.message); }
  }, 60 * 1000);

  // ---------------------------------------------------------------- ARM / DISARM
  // v9: no more Start/Stop buttons in the UI — the frontend calls this SILENTLY
  // right after every scan (and when Budget/Product changes). It only REGISTERS
  // setups for monitoring; users.trade_mode (the LIVE toggle) decides AT ORDER
  // TIME: LIVE = real Kotak order, OFF = NO order at all (monitor only).
  router.post('/start', (req, res) => {
    const { userId, stocks, config } = req.body;
    if (!userId || !stocks) return res.status(400).json({ success: false, error: 'Invalid payload' });

    // FRESH WEEK: asli gate frontend ka breakout_time (Mon-Fri of current week) hai.
    // scanWeek sirf informational hai — mother candle kitni bhi purani week ka ho
    // sakta hai, isliye usse kabhi reject nahi karte.
    const thisWeek = weekStart(todayIST());
    const _pw = new Date(thisWeek + 'T00:00:00+05:30'); _pw.setUTCDate(_pw.getUTCDate() - 7);
    const prevWeek = _pw.toISOString().slice(0, 10);
    const scanWeek = req.body.scanWeek ? String(req.body.scanWeek).slice(0, 10) : null;
    if (scanWeek && scanWeek !== thisWeek && scanWeek !== prevWeek) {
      console.warn(`⚠️ [SWING] start: scanWeek ${scanWeek} is older than ${prevWeek} — rows are still filtered by breakout_time on the frontend`);
    }

    const list = stocks.map(s => ({
      sym: s.sym, token: String(s.token),
      qty: Number(s.qty) > 0 ? Math.floor(Number(s.qty)) : null,   // Budget-derived / pinned qty (frontend)
      mother_high: Number(s.mother_high),
      mother_low: s.mother_low != null ? Number(s.mother_low) : null,   // weekly stop = mother week low
      ema_state: s.ema_state || null,        // 10 EMA vs mother candle (scan se aata hai)
      ema_dist_pct: s.ema_dist_pct != null ? Number(s.ema_dist_pct) : null,
      breakout_time: s.breakout_time_ist || null,   // IS week ka breakout? (frontend isko filter karta hai)
      scanDate: s.scanDate || s.scan_date || s.week || null,   // v7: which btst_setups row to stamp
      sector: s.sector || 'MISC',
      state: 'WAITING', armed_high: null, triggered: false, breakout_seen: false
    }));

    // v9: the frontend re-arms silently after every scan/refresh. MERGE the new
    // list into the existing one so already-triggered setups keep their state
    // (a plain replace would re-arm fired setups and double the paper trades).
    const existing = activeTraders.get(String(userId));
    if (existing) {
      for (const s of list) {
        const prev = existing.watchlist.find(e => e.token === s.token);
        if (prev) Object.assign(s, {
          triggered: prev.triggered, state: prev.state,
          breakout_seen: prev.breakout_seen, armed_high: prev.armed_high
        });
      }
    }

    activeTraders.set(String(userId), { watchlist: list, config });
    res.json({ success: true, count: list.length });
  });

  router.post('/stop', (req, res) => {
    activeTraders.delete(String(req.body.userId));
    res.json({ success: true });
  });

  // ---------------------------------------------------------------- MANUAL ENTRY
  // "🎯 Entry" button on the BTST page. Delegates everything to the watchlist
  // engine's Kotak plumbing (app.placeBtstEntry, registered by watchlistRoutes)
  // so there is exactly ONE place in the app that talks to the broker.
  router.post('/entry', async (req, res) => {
    try {
      const userId = String(req.body?.userId || req.user?.username || '').trim();
      const { sym, token, qty, product, ltp, entryPrice, scanDate, week, motherDate } = req.body || {};
      if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
      if (!sym) return res.status(400).json({ success: false, error: 'Missing sym' });
      if (typeof app.placeBtstEntry !== 'function') {
        return res.status(503).json({ success: false, error: 'Broker entry helper not registered (watchlistRoutes not loaded)' });
      }

      const out = await app.placeBtstEntry(userId, {
        sym, token, qty, product,
        ltp: Number(ltp) > 0 ? Number(ltp) : null,   // server-side LTP fallback below
        entryPrice: Number(entryPrice) > 0 ? Number(entryPrice) : null,  // manual popup: exact LIMIT
        scanDate, week, motherDate
      });
      return res.status(out.ok ? 200 : 400).json(out);
    } catch (err) {
      console.error('BTST entry error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Today's BTST-tagged entries -> so the Action column can show "✅ #order"
  // instead of a second BUY button (same rows the watchlist page uses).
  router.get('/entries', async (req, res) => {
    try {
      const userId = String(req.query.userId || req.user?.username || '').trim();
      if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
      const { rows } = await db.query(
        `SELECT id, sym, token, qty, product, status, order_id, fill_price, executed_at, rej_reason, note, target_price
           FROM manual_watchlist
          WHERE user_id = $1 AND note LIKE 'BTST|%'
            AND created_at::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          ORDER BY created_at DESC LIMIT 300`,
        [userId]
      );
      res.json({ success: true, data: rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ---------------------------------------------------------------- LIVE
  // LEVEL-ONLY entry (5m-close confirmation hata di):
  //   entry = live price jab mother_high ke upar jaye AUR mother_high*(1+0.5%)
  //   ke andar ho. 0.5% se upar = NO CHASE — stock ARMED/LEVEL_UP rahega, tab tak
  //   wait jab tak price wapas level (retest) ke zone me na aaye.
  // Arming: weekly setup -> confirm on a 5m close above the WEEKLY mother high.
  // (5m hook ab sirf UI/logging ke liye hai — entry tick se hi hoti hai.)
  /* v7: the 5-min hook used to be the ENTRY gate (state = ARMED). Entry is
     tick-based now and the breakout time is stamped in processBtstTick, so this
     stays a no-op — server.js still calls it on every 5m candle. */
  app.processBtst5mClose = () => {};
  app.processSwing5mClose = app.processBtst5mClose;   // new name, same hook

  /* v7: the first tick above Mother High IS the breakout moment. Write Date+Time
     once into btst_setups so the Breakout column fills without waiting for the
     next /scan and survives a refresh (in-memory copy for the live table too). */
  async function stampBreakoutTime(stock, px) {
    if (!stock || !stock.token) return;
    try {
      const { rowCount } = await db.query(
        `UPDATE btst_setups
            SET breakout_ts       = NOW(),
                breakout_time_ist = to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI:SS'),
                is_breakout       = CASE WHEN is_breakout = 'Ignore' THEN is_breakout ELSE 'Yes' END
          WHERE token::text = $1 AND breakout_ts IS NULL
            AND COALESCE(timeframe,'DAILY') = 'WEEKLY'
            AND ($2::date IS NULL OR scan_date = $2::date)
            AND scan_date >= (date_trunc('week', CURRENT_DATE))::date - 30`,
        [String(stock.token), stock.scanDate || null]
      );
      console.log(`🕒 [SWING] ${stock.sym} breakout STAMPED @ ₹${Number(px).toFixed(2)} → ${rowCount ? 'btst_setups saved' : 'no weekly row for this token (memory only)'}`);
    } catch (e) { console.warn(`🕒 [SWING] stamp failed for ${stock.sym}:`, e.message); }
  }

  /* ── retired: 5m-close arming (kept commented for reference) ──
  app.processBtst5mClose = (token, close, high) => {
    const tk = String(token);
    for (const [, data] of activeTraders.entries()) {
      const stock = data.watchlist.find(s => s.token === tk && !s.triggered);
      if (!stock) continue;
      if (stock.state === 'LEVEL_UP') continue;   // retest wait — tick hi decide karega
      if (close > stock.mother_high) {
        if (stock.state !== 'ARMED') console.log(`⏳ [SWING] ${stock.sym} 5m closed above WEEKLY Mother High (₹${close} > ₹${stock.mother_high}).`);
        stock.state = 'ARMED'; stock.armed_high = high;
      } else if (stock.state === 'ARMED') {
        console.log(`❌ [SWING] ${stock.sym} 5m closed below weekly Mother High. Disarmed.`);
        stock.state = 'WAITING'; stock.armed_high = null;
      }
    }
  };
  ── retired ── */

  // qty resolution for the auto engine: per-stock size (Budget-derived or pinned
  // in the Entry popup) > legacy config.qty > nothing (order is skipped)
  const sizeOf = (stock, config = {}) => {
    const q = Number(stock.qty) > 0 ? Math.floor(Number(stock.qty))
          : Number(config.qty) > 0 ? Math.floor(Number(config.qty)) : 0;
    return q;
  };

  // 10 EMA = 2nd mandatory requirement (same rule as the UI's "10 EMA filter")
  const emaGateOk = (stock) => {
    if (!stock.ema_state) return true;                                  // no data -> allow + warn
    if (stock.ema_state === 'Above') return true;
    return !(stock.ema_dist_pct != null && Number(stock.ema_dist_pct) > EMA_GATE_MAX_BELOW);
  };

  app.processBtstTick = async (token, price) => {
    const tk = String(token);

    for (const [userId, data] of activeTraders.entries()) {
      const stock = data.watchlist.find(s => s.token === tk && !s.triggered);
      if (!stock) continue;

      const px = Number(price);
      if (!(px > 0)) continue;
      const level = Number(stock.mother_high);
      if (!(level > 0)) continue;

      // Entry window = [Mother High, Mother High * 1.005].
      // 1) Price abhi level ke neeche -> nothing. Agar level touch/break ho chuka
      //    hai aur price wapas level pe aaya (RETEST) -> ye window bhi entry deta hai
      //    (thoda neeche 0.1% tak tolerance, kyunki "at" level rarely exact milta hai).
      if (px < level) {
        if (stock.state === 'LEVEL_UP' && stock.breakout_seen && px >= level * (1 - RETEST_TOL_PCT / 100)) {
          // retest touch zone -> fall through to entry below
        } else {
          if (stock.state === 'LEVEL_UP') stock.state = 'WAITING';
          continue;
        }
      }

      // 2) DO NOT CHASE: mother high se >0.5% upar = zyada mehnga.
      //    ARMED mat todo — price wapas level pe aaye tab entry.
      // v7: yahi REAL breakout moment hai — ek baar hi stamp hota hai (Date + Time)
      if (!stock.breakout_seen) {
        stock.breakout_seen = true;
        stock.breakout_ts = new Date().toISOString();
        stampBreakoutTime(stock, px);
      }

      const overPct = ((px - level) / level) * 100;
      if (overPct > ENTRY_WINDOW_PCT) {
        stock.breakout_seen = true;
        if (stock.state !== 'LEVEL_UP') {
          stock.state = 'LEVEL_UP';
          console.log(`🚫 [SWING] ${stock.sym} ₹${px} = +${overPct.toFixed(2)}% over Mother High (> ${ENTRY_WINDOW_PCT}%) -> NOT chasing, waiting for retest at ₹${level}`);
        }
        continue;
      }
      stock.breakout_seen = true;

      // 3) 10 EMA gate (2nd requirement)
      if (!emaGateOk(stock)) {
        stock.triggered = true;
        console.log(`⛔ [SWING] ${stock.sym}: 10 EMA FAIL (${stock.ema_state} · ${stock.ema_dist_pct}%) -> entry skipped`);
        continue;
      }

      // 4) IN-ENTRY WINDOW: mother_high se +0.5% tak -> MARKET BUY
      if (stock.state === 'LEVEL_UP') console.log(`↩️ [SWING] ${stock.sym} retest ₹${px} (+${overPct.toFixed(2)}%) -> entry`);
      else console.log(`⚡ [SWING] ${stock.sym} crossed weekly Mother High ₹${level} @ ₹${px} (+${overPct.toFixed(2)}%)`);

      /* v9.1 — THE LIVE TOGGLE (BTST page only):
         OFF  = MONITOR ONLY. No order, NO paper trade either. Checked BEFORE
                the setup is consumed, so if you flip LIVE later the breakout is
                still tradeable (no chasing: the +0.5% window rule still applies).
         LIVE = the entry goes to Kotak as a real MARKET BUY. */
      if ((await getTradeMode(userId)) !== 'LIVE') {
        console.log(`⏸️ [SWING] ${stock.sym} breakout ₹${px} @ level ₹${level} — LIVE toggle OFF → MONITOR ONLY, no order (setup stays armed)`);
        continue;
      }

      const config = data.config || {};
      // A setup with no explicit size must NOT become a mystery 1-lot order.
      if (!(sizeOf(stock, config) > 0)) {
        stock.triggered = true;
        console.warn(`⛔ [SWING] ${stock.sym}: no qty (Budget/size missing) -> skipped instead of trading 1 lot`);
        continue;
      }
      stock.triggered = true; stock.state = 'TRIGGERED';

      // ── DEDUP (exactly the watchlist engine's guard) ────────────────
      // 1) memory lock = already triggered + live position in swingPositions
      if (swingPositions.has(pkey(userId, tk))) {
        stock.triggered = true;
        continue;
      }
      // 2) DB lock     = koi LIVE BUY (PENDING/EXECUTING/EXECUTED/OPEN/FILLED)
      //                  is sym+product pe pehle se hai? -> STOP.
      // Restart ke baad bhi safe: memory reset hoti hai par DB row nahi.
      // Dead rows (REJECTED/SKIPPED/CANCELLED/EXITED) retry block NAHI karti.
      // v9: auto_positions lock bhi (paper fills live wahan, manual_watchlist
      // me nahi) — restart ke baad duplicate paper position na bane.
      const { rows: posDup } = await db.query(
        `SELECT 1 FROM auto_positions
          WHERE user_id = $1 AND token::text = $2 AND strategy = 'SWING'
            AND status = 'open' LIMIT 1`,
        [userId, tk]
      );
      if (posDup.length > 0) {
        console.log(`⏭️ [SWING] ${stock.sym}: open position already tracked in auto_positions -> skipping duplicate entry`);
        continue;
      }
      const product = (config.productType || 'MTF').toUpperCase();
      const { rows: liveDup } = await db.query(
        `SELECT id, status, order_id FROM manual_watchlist
          WHERE user_id = $1 AND UPPER(sym) = UPPER($2) AND UPPER(side) = 'BUY'
            AND product = $3
            AND status IN ('PENDING','EXECUTING','EXECUTED','OPEN','FILLED')
          ORDER BY created_at DESC LIMIT 1`,
        [userId, stock.sym, product]
      );
      if (liveDup.length > 0) {
        console.log(`⏭️ [SWING] ${stock.sym}: already LIVE (${liveDup[0].status}${liveDup[0].order_id ? ' #' + liveDup[0].order_id : ''}) as ${product} -> skipping duplicate entry`);
        continue;
      }
      // ── ENTRY-TIME FRESH RE-CHECK (mode is LIVE here — toggle checked above) ──
      // Qty table ke cache se aayi thi. Market me actually kitna lagta hai, wo
      // ek LIVE Kotak RMS call se confirm hota hai (~200-400ms, 1 stock) — aur
      // uska result cache me wapas save ho jata hai (agli baar DB se).
      // Call fail = cached qty pe entry (breakout miss na ho) + warn log.
      let finalQty = sizeOf(stock, config);
      if (typeof app.checkMarginFresh === 'function') {
        try {
          const fm = await app.checkMarginFresh(userId, {
            sym: stock.sym, token: tk, price: +Number(price).toFixed(2),
            product: config.productType || 'MTF', qty: finalQty
          });
          if (fm && fm.perShare > 0) {
            const budget = Number(config.budget) > 0 ? Number(config.budget) : fm.perShare * finalQty;
            const fit = Math.floor(budget / fm.perShare);
            if (fit < 1) {
              console.warn(`⛔ [SWING] ${stock.sym}: fresh margin ₹${fm.perShare}/share > Budget ₹${budget} -> entry skipped`);
              continue;
            }
            if (fit < finalQty) {
              console.log(`🔻 [SWING] ${stock.sym}: fresh ₹${fm.perShare}/share (cached ₹${(budget / finalQty).toFixed(2)}) -> qty ${finalQty} → ${fit}`);
              finalQty = fit;
            } else {
              console.log(`✅ [SWING] ${stock.sym}: fresh margin ₹${fm.perShare}/share verified · qty ${finalQty}`);
            }
          } else {
            console.warn(`⚠️ [SWING] ${stock.sym}: fresh margin nahi mila -> cached qty ${finalQty} pe entry`);
          }
        } catch (e) {
          console.warn(`⚠️ [SWING] ${stock.sym}: fresh check failed (${e.message}) -> cached qty ${finalQty}`);
        }
      }

      let sectorName = 'MISC', sectorRank = null;
      try { sectorName = stock.sector || 'MISC'; sectorRank = getSectorRanks()[sectorName] || null; }
      catch (e) { console.error('Sector Rank error:', e.message); }

      const entry = +Number(price).toFixed(2);
      const risk = Math.max(entry * 0.06, entry - (stock.mother_low || entry * 0.94));  // weekly stop distance
      const pos = {
        userId, token: tk, sym: stock.sym, qty: finalQty, side: 'BUY',
        entry, sl: +(entry - risk).toFixed(2), target: +(entry + 2 * risk).toFixed(2),
        peak: entry, stage: 0, status: 'open', reason: null, exitPrice: null,
        entryAt: new Date().toISOString(), exitAt: null, entryDate: todayIST(),
        sectorName, sectorRank,
        real: true      // v9.1: BTST engine only opens REAL positions (LIVE mode)
      };

      swingPositions.set(pkey(userId, tk), pos);
      savePos(db, pos);

      console.log(`💸 [SWING] REAL: ${stock.sym} qty=${pos.qty} @ ₹${entry} (SL ${pos.sl} / T1 ${pos.target})`);
      placeOrder(userId, { sym: stock.sym, qty: pos.qty, side: 'BUY', price: 0, type: 'MKT', product: config.productType || 'MTF' })
        .catch(e => { console.error(`🤖 [SWING] BUY failed ${stock.sym}:`, e.message); pos.real = false; });
    }

    // trailing: swing holds days-weeks, so trail off the peak, not a fixed +4%
    for (const [key, pos] of swingPositions.entries()) {
      if (pos.token !== tk || pos.status !== 'open') continue;
      if (price > pos.peak) pos.peak = price;

      if (pos.stage === 0 && price >= pos.target) {                 // +2R -> move SL to cost
        pos.stage = 1; pos.sl = pos.entry; savePos(db, pos);
        console.log(`🤖 SWING ${pos.sym}: T1 hit → SL to cost ₹${pos.sl}`);
      }
      if (pos.stage >= 1) {                                         // then trail 12% below peak
        const trail = +(pos.peak * 0.88).toFixed(2);
        if (trail > pos.sl) { pos.sl = trail; savePos(db, pos); }
      }

      if (price <= pos.sl) {
        pos.status = 'closed';
        pos.reason = pos.stage >= 1 ? 'PEAK_TRAIL' : 'SL';
        pos.exitPrice = +Number(price).toFixed(2);
        pos.exitAt = new Date().toISOString();
        savePos(db, pos); swingPositions.delete(key);
        console.log(`🤖 SWING ${pos.sym}: Exited ₹${price} (${pos.reason})`);
        // v9: EXITS FOLLOW THE POSITION, not the toggle — a real entry is always
        // squarable even if the user flipped to PAPER meanwhile; a paper entry
        // never touches the broker, even if the toggle is now LIVE.
        if (pos.real) {
          const cfg = activeTraders.get(pos.userId)?.config;
          placeOrder(pos.userId, { sym: pos.sym, qty: pos.qty, side: 'SELL', price: 0, type: 'MKT', product: cfg?.productType || 'MTF' }).catch(console.error);
        }
      }
    }
  };
  app.processSwingTick = app.processBtstTick;

  // Same router on BOTH paths: /api/btst = aapka purana frontend bilkul as-is chalega,
  // /api/swing naya/optional. (Dono ek hi weekly pipeline par point karte hain.)
  app.use('/api/btst', router);
  app.use('/api/swing', router);
  console.log('🌊 SWING (weekly) routes mounted on /api/btst + /api/swing');
}

// Backward-compat alias: server.js me purana import hi rakho ->
//   import { registerBtstRoutes } from './btstRoutes.js';
export const registerBtstRoutes = registerSwingRoutes;
