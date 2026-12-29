/* ============================================================
   intradayRoutes.js — 15-min ORB INTRADAY SCREENER  (screen only)
   ------------------------------------------------------------
   Rules (exactly as specified):
     1. ORB  = FIRST 15-min candle (09:15 → 09:30)
               high/low from first15_high / first15_low (getQuote snapshot),
               fallback = ws_15min_high[1] / ws_15min_low[1] (array element #1)
     2. MID  = (ORB high + ORB low) / 2
     3. SCREEN = a 15-min candle CLOSES below MID (ws_15min_close, only the
               candles AFTER the ORB candle) + live LTP vs MID
     4. NO trade logic — no orders, no qty, no broker call. Read-only.

   States:
     BREAKOUT  price > ORB high            (ORB up)
     ABOVE_MID ORB low < price < mid       (inside range, upper half)
     BELOW_MID mid > price > ORB low       (inside range, lower half) ← screen
     BREAKDOWN price < ORB low             (ORB down)
     INSIDE    price sitting on the mid    (±0.05%)
     PENDING   ORB not formed yet (before 09:30 / no data)

   Mount: registerIntradayRoutes(app, db, auth)  ->  /api/intraday
   ============================================================ */

import express from 'express';

const SCAN_TTL_LIVE_MS = 45000;    // today  -> re-read DB after 45s
const SCAN_TTL_OLD_MS  = 30 * 60000; // past   -> 30 min cache

const num  = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const numz = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/* ws_15min_ts convention differs by writer:
   - live WS flush (server.js)      -> stamps the LAST minute of the block (09:29, 09:44…)
   - 15-min backfill (fifteen.js)   -> stamps the bucket START      (09:15, 09:30…)
   Normalise both to the CANDLE-END boundary so the UI prints one clean time. */
function candleLabel(t) {
  if (!t) return null;
  const d = new Date(new Date(t).getTime() + 5.5 * 3600 * 1000);
  if (isNaN(d)) return null;
  let hh = d.getUTCHours(), mm = d.getUTCMinutes();
  if (mm % 15 === 14) { mm += 1; if (mm === 60) { mm = 0; hh += 1; } }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/* ---------- the whole per-stock calc: pure, testable, no I/O ---------- */
export function buildOrbRow(r, sectorMap) {
  const closesArr = Array.isArray(r.ws_15min_close) ? r.ws_15min_close : [];
  const tsArr     = Array.isArray(r.ws_15min_ts)     ? r.ws_15min_ts     : [];
  const highArr   = Array.isArray(r.ws_15min_high)   ? r.ws_15min_high   : [];
  const lowArr    = Array.isArray(r.ws_15min_low)    ? r.ws_15min_low    : [];
  const volArr    = Array.isArray(r.ws_15min_volume) ? r.ws_15min_volume : [];

  /* ── 1. FIRST 15-MIN CANDLE = the opening range ───────────────────── */
  let orb_high = num(r.first15_high), orb_low = num(r.first15_low);
  let orb_open = num(r.first15_open), orb_close = num(r.first15_close);
  let orb_src  = orb_high && orb_low ? 'first15' : null;

  if (!orb_high || !orb_low) {                                  // fallback: array #1
    orb_high = orb_high ?? num(highArr[0]);
    orb_low  = orb_low  ?? num(lowArr[0]);
    orb_open = orb_open ?? num(Array.isArray(r.ws_15min_open) ? r.ws_15min_open[0] : null);
    if (!orb_close) {
      const c0 = closesArr[0];
      orb_close = (c0 !== undefined && c0 !== null && +c0 > 0) ? +c0 : null;
    }
    if (orb_high && orb_low) orb_src = 'ws_15min[1]';
  }
  const orb_volume = num(r.first15_volume) ?? num(volArr[0]);

  /* ── 2. MID of the opening range ──────────────────────────────────── */
  const orb_mid = (orb_high && orb_low && orb_high >= orb_low)
    ? +(((orb_high + orb_low) / 2)).toFixed(4) : null;

  /* ── 3. 15-min candles AFTER the ORB candle ───────────────────────── */
  const after = closesArr.slice(1)
    .map((c, i) => ({ c: numz(c), ts: tsArr[i + 1] ?? null }))
    .filter(x => Number.isFinite(x.c) && x.c > 0);

  const lastCandle  = after.length ? after[after.length - 1] : null;
  const last_close  = lastCandle ? lastCandle.c : null;
  const last_close_ts = lastCandle ? candleLabel(lastCandle.ts) : null;

  // candles that CLOSED below the mid (the requested screen)
  const belowIdx = [];
  after.forEach((x, i) => { if (orb_mid != null && x.c < orb_mid) belowIdx.push(i); });
  const below_mid_candles = belowIdx.length;
  const first_below_mid_ts = belowIdx.length ? candleLabel(after[belowIdx[0]].ts) : null;

  // trailing streak of closes below the mid (1 = the newest candle just closed below)
  let below_streak = 0;
  for (let i = after.length - 1; i >= 0; i--) {
    if (orb_mid != null && after[i].c < orb_mid) below_streak++; else break;
  }

  /* ── 4. reference price: completed candle close (DB) ──────────────── */
  const ltp_db = numz(r.ltp);
  const ref_price = last_close ?? ltp_db;

  const prev_close = num(r.prev_close);
  const day_open   = num(r.day_open);
  const avg_vol    = numz(r.avg_vol);
  const volume     = numz(r.volume);

  const rvol = (avg_vol > 0 && volume != null) ? +(volume / avg_vol).toFixed(2) : null;
  const day_chg_pct = (prev_close && ref_price != null)
    ? +(((ref_price - prev_close) / prev_close) * 100).toFixed(2) : null;

  const stateOf = px => {
    if (orb_mid == null || px == null) return 'PENDING';
    if (!after.length) return 'PENDING';      // ORB formed but NO 15-min close after it yet
    if (px > orb_high) return 'BREAKOUT';
    if (px < orb_low)  return 'BREAKDOWN';
    if (Math.abs(px - orb_mid) / orb_mid * 100 <= 0.05) return 'INSIDE';
    return px >= orb_mid ? 'ABOVE_MID' : 'BELOW_MID';
  };

  // first post-ORB candle that CLOSED below the mid (already-known cross)
  const first_below_close = belowIdx.length ? after[belowIdx[0]].c : null;
  // first post-ORB candle that CLOSED above high / below low (confirmed breaks)
  const boIdx = after.findIndex(x => orb_high && x.c > orb_high);
  const bdIdx = after.findIndex(x => orb_low && x.c < orb_low);

  return {
    token: String(r.token),
    sym: r.sym,
    sector: (sectorMap && sectorMap[String(r.token)]) || 'MISC',

    orb_high, orb_low, orb_mid, orb_open, orb_close, orb_volume, orb_src,
    orb_range_pct: (orb_mid && orb_high && orb_low) ? +(((orb_high - orb_low) / orb_mid) * 100).toFixed(2) : null,

    candles_after: after.length,
    last_close, last_close_ts,
    ref_price,                                  // DB-side price the state is judged on
    state: stateOf(ref_price),

    below_mid_candles,                          // how many 15m closes ended below mid
    below_streak,                               // consecutive closes below mid (newest first)
    first_below_mid_ts,                         // IST time of the FIRST close below mid
    first_below_mid_close: first_below_close,
    breakout_ts: boIdx >= 0 ? candleLabel(after[boIdx].ts) : null,
    breakdown_ts: bdIdx >= 0 ? candleLabel(after[bdIdx].ts) : null,
    is_below_mid: orb_mid != null && ref_price != null && ref_price < orb_mid,

    ltp: ltp_db,
    day_chg_pct,
    vs_mid_pct: (orb_mid && ref_price != null) ? +(((ref_price - orb_mid) / orb_mid) * 100).toFixed(2) : null,
    vs_high_pct: (orb_high && ref_price != null) ? +(((ref_price - orb_high) / orb_high) * 100).toFixed(2) : null,
    vs_low_pct: (orb_low && ref_price != null) ? +(((ref_price - orb_low) / orb_low) * 100).toFixed(2) : null,
    mid_gap_pct: (orb_mid && ref_price != null) ? +(Math.abs(ref_price - orb_mid) / orb_mid * 100).toFixed(2) : null,

    prev_close, day_open,
    day_high: num(r.day_high), day_low: num(r.day_low),
    volume, rvol, rsi: numz(r.rsi), rank_no: r.rank_no ?? null,
    fetched_at: r.fetched_at ?? null,

    // full candle tape for the detail popup
    candles: after.map(x => ({
      ts: candleLabel(x.ts), close: x.c,
      below_mid: orb_mid != null ? x.c < orb_mid : null
    }))
  };
}

const SCAN_SQL = `
  WITH cur AS (
    SELECT token, sym,
           first15_high, first15_low, first15_open, first15_close, first15_volume, first15_ts,
           ws_15min_open, ws_15min_high, ws_15min_low, ws_15min_close, ws_15min_volume, ws_15min_ts,
           ltp, volume, rsi, prev_close, day_open, day_high, day_low, rank_no, fetched_at
    FROM strategy_bs_snapshot
    WHERE date = $1::date AND strategy_id = $2
  ),
  avg5 AS (
    SELECT token, AVG(volume) AS avg_vol
    FROM strategy_bs_snapshot
    WHERE strategy_id = $2 AND volume > 0
      AND date < $1::date AND date >= $1::date - 12
    GROUP BY token
  )
  SELECT c.*, a.avg_vol
  FROM cur c LEFT JOIN avg5 a ON a.token = c.token`;

export function registerIntradayRoutes(app, db, auth) {
  const router = express.Router();
  if (auth) router.use(auth);           // must come BEFORE the routes to guard them
  const scanCache = new Map();          // date|strategy -> { at, payload }

  const istNow = () => new Date(Date.now() + 5.5 * 3600 * 1000);
  const todayIST = () => istNow().toISOString().slice(0, 10);

  // ----------------------------------------------------------------- SCAN
  router.get('/scan', async (req, res) => {
    try {
      const date = (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date))
        ? req.query.date : todayIST();
      const strategyId = req.query.strategy || 'momentum';
      const force = req.query.force === 'true';
      const key = `${date}|${strategyId}`;
      const ttl = date >= todayIST() ? SCAN_TTL_LIVE_MS : SCAN_TTL_OLD_MS;

      const hit = scanCache.get(key);
      if (!force && hit && Date.now() - hit.at < ttl) {
        return res.json({ ...hit.payload, cached: true });
      }

      const { rows } = await db.query(SCAN_SQL, [date, strategyId]);
      const sectorMap = app.getSectorByToken ? app.getSectorByToken() : {};

      const data = rows
        .filter(r => r.first15_high != null || (Array.isArray(r.ws_15min_close) && r.ws_15min_close.length > 0))
        .map(r => buildOrbRow(r, sectorMap));

      const counts = data.reduce((m, d) => (m[d.state] = (m[d.state] || 0) + 1, m), {});
      const payload = {
        success: true,
        date, strategy: strategyId,
        scanned_at: istNow().toISOString().slice(11, 19),
        is_today: date === todayIST(),
        total: data.length,
        counts: {
          pending:   counts.PENDING   || 0,
          below_mid: counts.BELOW_MID || 0,
          breakdown: counts.BREAKDOWN || 0,
          above_mid: counts.ABOVE_MID || 0,
          breakout:  counts.BREAKOUT  || 0,
          inside:    counts.INSIDE    || 0,
          screened_below_mid: (counts.BELOW_MID || 0) + (counts.BREAKDOWN || 0)
        },
        data
      };

      scanCache.set(key, { at: Date.now(), payload });
      res.json({ ...payload, cached: false });
    } catch (err) {
      console.error('INTRADAY Scan Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // --------------------------------------------------- ONE STOCK (popup)
  router.get('/stock', async (req, res) => {
    try {
      const token = String(req.query.token || '').trim();
      if (!token) return res.status(400).json({ success: false, error: 'token required' });
      const date = (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date))
        ? req.query.date : todayIST();
      const strategyId = req.query.strategy || 'momentum';

      const { rows } = await db.query(
        `SELECT token, sym,
                first15_high, first15_low, first15_open, first15_close, first15_volume,
                ws_15min_high, ws_15min_low, ws_15min_close, ws_15min_ts, ws_15min_volume,
                ltp, volume, rsi, prev_close, day_open, day_high, day_low
         FROM strategy_bs_snapshot
         WHERE date=$1::date AND strategy_id=$2 AND token=$3`,
        [date, strategyId, token]
      );
      if (!rows.length) return res.json({ success: true, data: null, date });

      const sectorMap = app.getSectorByToken ? app.getSectorByToken() : {};
      res.json({ success: true, date, data: buildOrbRow(rows[0], sectorMap) });
    } catch (err) {
      console.error('INTRADAY Stock Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.use('/api/intraday', router);
  console.log('🕘 INTRADAY 15-min ORB screener routes mounted on /api/intraday');
}
