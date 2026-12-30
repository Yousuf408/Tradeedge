/* ============================================================
   intradayRoutes.js — 15-min ORB SETUP SCREENER  (screen only)
   ------------------------------------------------------------
   Funnel (exactly as specified, 15-min candles):
     0. ORB   = FIRST 15-min candle (09:15 → 09:30)
                high/low from first15_high / first15_low (getQuote
                snapshot), fallback = ws_15min_high[0] / ws_15min_low[0]
                MID = (ORB high + ORB low) / 2
     1. Candle #2 (09:30–09:45): CLOSE above ORB high or below
                ORB low  →  IGNORED (EARLY_BREAK), not tracked
     2. Any candle from #2 onward: OPEN or CLOSE below MID
                                 →  IGNORED (OPEN_BELOW_MID / CLOSE_BELOW_MID)
                (wicks below mid are tolerated — only open/close matter)
     3. Consolidation: candles holding in range ABOVE mid
                (open >= mid AND close >= mid AND close <= ORB high).
                Need >= 3 such candles before the high breaks.
     4. Trigger: price crosses ABOVE ORB high (live tick, or a candle
                high/close once confirmed) with >= 3 consolidation
                candles already done  →  TRIGGERED (the setup list).
                Cross with < 3 consolidation candles → IGNORED (PREMATURE_BREAK)

   States:
     TRIGGERED  high broken after >= 3 above-mid candles   ← the list
     READY      >= 3 above-mid candles done, still in range, awaiting break
     TRACKING   consolidation in progress (0–2 above-mid candles)
     IGNORED    rejected by rule 1/2/4 (reason in ignore_reason)
     PENDING    ORB not formed yet (before 09:30 / no data)

   NO trade logic — no orders, no qty, no broker call. Read-only.
   Mount: registerIntradayRoutes(app, db, auth)  ->  /api/intraday
   ============================================================ */

import express from 'express';
import { q15Funnel, Q15_META } from './quote15.js';

const SCAN_TTL_LIVE_MS = 45000;    // today  -> re-read DB after 45s
const SCAN_TTL_OLD_MS  = 30 * 60000; // past   -> 30 min cache

const MIN_CONS = 3;                // min consolidation candles above mid

const num  = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const numz = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/* ws_15min_ts convention differs by writer:
   - live WS flush (server.js)      -> stamps the LAST minute of the block (09:29, 09:44…)
   - 15-min backfill (fifteen.js)   -> stamps the bucket START      (09:15, 09:30…)
   Detected per row (see `conv`), then normalised to the CANDLE-END boundary —
   assuming one convention made past dates print a tape shifted one candle left. */
function candleLabel(t, conv) {
  if (!t) return null;
  const d = new Date(new Date(t).getTime() + 5.5 * 3600 * 1000);
  if (isNaN(d)) return null;
  let hh = d.getUTCHours(), mm = d.getUTCMinutes();
  if (conv === 'start') mm += 15;                       // bucket start -> candle end
  else if (mm % 15 === 14) mm += 1;                     // last-minute stamp -> boundary
  if (mm >= 60) { hh += Math.floor(mm / 60); mm %= 60; }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

const pct2 = (v, base) => (base && v != null) ? +(((v - base) / base) * 100).toFixed(2) : null;

/* ============================================================
   QUOTE-GRADE PATH (q15_* columns — getQuote LTP at every 15-min boundary)
   Preferred whenever q15_close holds data: these are broker-official candle
   closes, so no WS tick-loss can corrupt them. Candle open = previous
   boundary close (never stored twice). Per-candle high/low are NOT available
   from the quote, so the intrabar cross is still judged by the live LTP.
   ============================================================ */
export function buildOrbRowQuote(r, sectorMap, { live = false } = {}) {
  const S = Q15_META.Q15_SLOTS;
  const raw  = Array.isArray(r.q15_close)      ? r.q15_close      : [];
  const qv   = Array.isArray(r.q15_volume)     ? r.q15_volume     : [];
  const qa   = Array.isArray(r.q15_fetched_at) ? r.q15_fetched_at : [];

  const orb_high = num(r.first15_high), orb_low = num(r.first15_low);
  const orb_open = num(r.first15_open);
  const orb_mid  = (orb_high && orb_low && orb_high >= orb_low)
    ? +(((orb_high + orb_low) / 2)).toFixed(4) : null;

  const closes = new Array(S).fill(null);
  for (let i = 0; i < S; i++) if (raw[i] != null && +raw[i] > 0) closes[i] = +raw[i];
  const f15c = num(r.first15_close);
  if (closes[0] == null && f15c != null) closes[0] = f15c;      // ORB candle = slot 0

  const cum = new Array(S).fill(null);
  for (let i = 0; i < S; i++) if (qv[i] != null) cum[i] = +qv[i];

  const res = q15Funnel({ high: orb_high, low: orb_low, mid: orb_mid, closes });

  let lastSlot = 0;
  for (let i = S - 1; i >= 1; i--) if (closes[i] != null) { lastSlot = i; break; }
  const last_close    = closes[lastSlot] ?? closes[0] ?? null;
  const last_close_ts = lastSlot >= 1 && closes[lastSlot] != null ? Q15_META.labelOf(lastSlot) : null;

  let state = res.state, ignore_reason = res.reason;
  let ignore_ts = (state === 'IGNORED' && res.slot) ? Q15_META.labelOf(res.slot) : null;
  let trigger_ts  = (state === 'TRIGGERED' && res.slot) ? Q15_META.labelOf(res.slot) : null;
  let trigger_mode = trigger_ts ? 'close' : null;

  const ltpLive   = live ? numz(r.ltp) : null;      // past date: DB ltp is EOD, not a tick
  const ref_price = ltpLive ?? last_close;

  if (live && (state === 'TRACKING' || state === 'READY') && orb_high && ltpLive != null && ltpLive > orb_high) {
    if (res.cons >= Q15_META.MIN_CONS) { state = 'TRIGGERED'; trigger_ts = 'LIVE'; trigger_mode = 'tick'; }
    else { state = 'IGNORED'; ignore_reason = 'PREMATURE_BREAK'; ignore_ts = 'LIVE'; }
  }

  const prevCum = lastSlot > 0 ? (cum[lastSlot - 1] ?? num(r.first15_volume) ?? 0) : 0;
  const candleVolume = (cum[lastSlot] != null && lastSlot >= 1) ? cum[lastSlot] - prevCum : null;
  const avg_vol = numz(r.avg_vol);
  const volume  = numz(r.volume) ?? cum[lastSlot] ?? null;
  const prev_close = num(r.prev_close);

  return {
    token: String(r.token), sym: r.sym,
    sector: (sectorMap && sectorMap[String(r.token)]) || 'MISC',
    grade: 'quote',

    orb_high, orb_low, orb_mid, orb_open, orb_close: closes[0],
    orb_volume: num(r.first15_volume) ?? cum[0],
    orb_src: 'first15 + q15 boundary closes',
    orb_range_pct: (orb_high && orb_low) ? pct2(orb_high - orb_low, orb_mid) : null,

    candles_after: closes.filter((x, i) => i > 0 && x != null).length,
    last_close, last_close_ts, ref_price,

    state, ignore_reason, ignore_ts,
    above_mid_candles: res.cons,
    min_cons: Q15_META.MIN_CONS,
    trigger_ts, trigger_mode,

    ltp: numz(r.ltp),
    day_chg_pct: pct2(ref_price, prev_close),
    vs_mid_pct:  pct2(ref_price, orb_mid),
    vs_high_pct: pct2(ref_price, orb_high),
    vs_low_pct:  pct2(ref_price, orb_low),

    prev_close, day_open: num(r.day_open) ?? orb_open,
    day_high: num(r.day_high), day_low: num(r.day_low),
    volume,
    candle_volume: (candleVolume != null && candleVolume > 0) ? candleVolume : null,
    rvol: (avg_vol > 0 && volume != null) ? +(volume / avg_vol).toFixed(2) : null,
    rsi: numz(r.rsi), rank_no: r.rank_no ?? null,
    fetched_at: r.fetched_at ?? null,
    q15_at: qa[lastSlot] ?? null,

    candles: res.tape.map(x => ({
      ts: x.ts, open: x.open, close: x.close, high: null, low: null,
      above_mid: orb_mid != null ? x.close >= orb_mid : null, flag: x.flag
    }))
  };
}

/* ---------- the whole per-stock calc: pure, testable, no I/O ----------
   opts.live = true ONLY when the scanned date is today. */
export function buildOrbRow(r, sectorMap, opts = {}) {
  const live = opts.live === true;
  const qc = Array.isArray(r.q15_close) ? r.q15_close : [];
  if (qc.filter(x => x != null && +x > 0).length >= 2) return buildOrbRowQuote(r, sectorMap, { live });

  const closesArr = Array.isArray(r.ws_15min_close) ? r.ws_15min_close : [];
  const tsArr     = Array.isArray(r.ws_15min_ts)     ? r.ws_15min_ts     : [];
  const openArr   = Array.isArray(r.ws_15min_open)   ? r.ws_15min_open   : [];
  const highArr   = Array.isArray(r.ws_15min_high)   ? r.ws_15min_high   : [];
  const lowArr    = Array.isArray(r.ws_15min_low)    ? r.ws_15min_low    : [];
  const volArr    = Array.isArray(r.ws_15min_volume) ? r.ws_15min_volume : [];

  const conv = (() => {
    const t0 = tsArr.find(Boolean);
    if (!t0) return 'end';
    const d = new Date(new Date(t0).getTime() + 5.5 * 3600 * 1000);
    return (!isNaN(d) && d.getUTCMinutes() % 15 === 14) ? 'end' : 'start';
  })();

  /* ── 0. FIRST 15-MIN CANDLE = the opening range ───────────────────── */
  let orb_high = num(r.first15_high), orb_low = num(r.first15_low);
  let orb_open = num(r.first15_open), orb_close = num(r.first15_close);
  let orb_src  = orb_high && orb_low ? 'first15' : null;

  if (!orb_high || !orb_low) {                                  // fallback: array #0
    orb_high = orb_high ?? num(highArr[0]);
    orb_low  = orb_low  ?? num(lowArr[0]);
    orb_open = orb_open ?? num(openArr[0]);
    if (!orb_close) {
      const c0 = closesArr[0];
      orb_close = (c0 !== undefined && c0 !== null && +c0 > 0) ? +c0 : null;
    }
    if (orb_high && orb_low) orb_src = 'ws_15min[1]';
  }
  const orb_volume = num(r.first15_volume) ?? num(volArr[0]);

  const orb_mid = (orb_high && orb_low && orb_high >= orb_low)
    ? +(((orb_high + orb_low) / 2)).toFixed(4) : null;

  /* ── candles AFTER the ORB candle (#2, #3, …) with full OHLC ──────── */
  const after = closesArr.slice(1)
    .map((c, i) => ({
      o: numz(openArr[i + 1]),
      h: numz(highArr[i + 1]),
      l: numz(lowArr[i + 1]),
      c: numz(c),
      ts: tsArr[i + 1] ?? null
    }))
    .filter(x => Number.isFinite(x.c) && x.c > 0);

  const lastCandle    = after.length ? after[after.length - 1] : null;
  const last_close    = lastCandle ? lastCandle.c : null;
  const last_close_ts = lastCandle ? candleLabel(lastCandle.ts, conv) : null;

  /* ── the funnel: walk candles #2… in order, first rejection wins ──── */
  let state = 'PENDING', ignore_reason = null, ignore_ts = null;
  let trigger_ts = null, trigger_mode = null, cons = 0;
  const tape = [];
  let settled = false;

  if (orb_mid != null && orb_high != null && orb_low != null) {
    state = 'TRACKING';                       // ORB formed, funnel running
    for (let i = 0; i < after.length; i++) {
      const cd  = after[i];
      const lbl = candleLabel(cd.ts, conv);

      // rule 1 — candle #2 closes outside the ORB range
      if (i === 0 && (cd.c > orb_high || cd.c < orb_low)) {
        state = 'IGNORED'; ignore_reason = 'EARLY_BREAK'; ignore_ts = lbl;
        tape.push({ lbl, ...cd, flag: 'IGNORED' });
        settled = true; break;
      }
      // rule 2 — open or close below mid (wicks tolerated)
      if (cd.o != null && cd.o < orb_mid) {
        state = 'IGNORED'; ignore_reason = 'OPEN_BELOW_MID'; ignore_ts = lbl;
        tape.push({ lbl, ...cd, flag: 'IGNORED' });
        settled = true; break;
      }
      if (cd.c < orb_mid) {
        state = 'IGNORED'; ignore_reason = 'CLOSE_BELOW_MID'; ignore_ts = lbl;
        tape.push({ lbl, ...cd, flag: 'IGNORED' });
        settled = true; break;
      }
      // rule 4 — the high got crossed during this candle (its high > ORB high)
      if (cd.h != null && cd.h > orb_high) {
        if (cons >= MIN_CONS) {
          state = 'TRIGGERED'; trigger_ts = lbl;
          trigger_mode = cd.c > orb_high ? 'close' : 'tick';
          tape.push({ lbl, ...cd, flag: 'TRIGGER' });
        } else {
          state = 'IGNORED'; ignore_reason = 'PREMATURE_BREAK'; ignore_ts = lbl;
          tape.push({ lbl, ...cd, flag: 'IGNORED' });
        }
        settled = true; break;
      }
      // consolidation candle: open & close above mid, still inside the range
      cons++;
      tape.push({ lbl, ...cd, flag: 'CONS' });
    }

    if (!settled) {
      // running candle: live snapshot price crossing the high right now
      const live = numz(r.ltp);
      if (live != null && live > orb_high) {
        if (cons >= MIN_CONS) { state = 'TRIGGERED'; trigger_ts = 'LIVE'; trigger_mode = 'tick'; }
        else                  { state = 'IGNORED';  ignore_reason = 'PREMATURE_BREAK'; ignore_ts = 'LIVE'; }
      } else {
        state = cons >= MIN_CONS ? 'READY' : 'TRACKING';
      }
    }
  }

  /* ── reference / display prices ───────────────────────────────────── */
  const ltp_db      = numz(r.ltp);
  const ref_price   = ltp_db ?? last_close;          // live-first: trigger is tick-based
  const prev_close  = num(r.prev_close);
  const day_open    = num(r.day_open);
  const avg_vol     = numz(r.avg_vol);
  const volume      = numz(r.volume);

  const rvol = (avg_vol > 0 && volume != null) ? +(volume / avg_vol).toFixed(2) : null;
  const day_chg_pct = (prev_close && ref_price != null)
    ? +(((ref_price - prev_close) / prev_close) * 100).toFixed(2) : null;

  return {
    token: String(r.token),
    sym: r.sym,
    sector: (sectorMap && sectorMap[String(r.token)]) || 'MISC',
    grade: 'ws',                                   // WS-derived candle arrays (fallback grade)

    orb_high, orb_low, orb_mid, orb_open, orb_close, orb_volume, orb_src,
    orb_range_pct: (orb_mid && orb_high && orb_low) ? +(((orb_high - orb_low) / orb_mid) * 100).toFixed(2) : null,

    candles_after: after.length,
    last_close, last_close_ts,
    ref_price,

    state,                                          // TRIGGERED|READY|TRACKING|IGNORED|PENDING
    ignore_reason, ignore_ts,
    above_mid_candles: cons,                        // consolidation candles done (open&close > mid)
    min_cons: MIN_CONS,
    trigger_ts, trigger_mode,                       // 'tick' = live cross, 'close' = confirmed close

    ltp: ltp_db,
    day_chg_pct,
    vs_mid_pct:  (orb_mid  && ref_price != null) ? +(((ref_price - orb_mid)  / orb_mid)  * 100).toFixed(2) : null,
    vs_high_pct: (orb_high && ref_price != null) ? +(((ref_price - orb_high) / orb_high) * 100).toFixed(2) : null,
    vs_low_pct:  (orb_low  && ref_price != null) ? +(((ref_price - orb_low)  / orb_low)  * 100).toFixed(2) : null,

    prev_close, day_open,
    day_high: num(r.day_high), day_low: num(r.day_low),
    volume, rvol, rsi: numz(r.rsi), rank_no: r.rank_no ?? null,
    fetched_at: r.fetched_at ?? null,

    // candle-by-candle funnel tape for the detail popup
    candles: tape.map(x => ({
      ts: x.lbl,
      open: x.o, close: x.c, high: x.h, low: x.l,
      above_mid: orb_mid != null ? (x.c >= orb_mid) : null,
      flag: x.flag                                    // CONS | TRIGGER | IGNORED
    }))
  };
}

const SCAN_SQL = `
  WITH cur AS (
    SELECT token, sym,
           first15_high, first15_low, first15_open, first15_close, first15_volume, first15_ts,
           q15_close, q15_volume, q15_fetched_at, q15_flag, q15_updated_at,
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
      const live = date === todayIST();   // past date = static session, no live-tick rules

      const data = rows
        .filter(r => r.first15_high != null
                  || (Array.isArray(r.q15_close) && r.q15_close.length > 0)
                  || (Array.isArray(r.ws_15min_close) && r.ws_15min_close.length > 0))
        .map(r => buildOrbRow(r, sectorMap, { live }));

      const counts = data.reduce((m, d) => (m[d.state] = (m[d.state] || 0) + 1, m), {});
      const grades = data.reduce((m, d) => (m[d.grade] = (m[d.grade] || 0) + 1, m), {});
      const payload = {
        success: true,
        date, strategy: strategyId,
        scanned_at: istNow().toISOString().slice(11, 19),
        is_today: live,
        grade: grades.quote ? 'quote' : 'ws',           // quote = q15 boundary closes (accurate)
        grades,
        total: data.length,
        counts: {
          pending:   counts.PENDING   || 0,
          tracking:  counts.TRACKING  || 0,
          ready:     counts.READY     || 0,
          triggered: counts.TRIGGERED || 0,
          ignored:   counts.IGNORED   || 0,
          setups:    (counts.READY || 0) + (counts.TRIGGERED || 0)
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
                q15_close, q15_volume, q15_fetched_at, q15_flag,
                ws_15min_open, ws_15min_high, ws_15min_low, ws_15min_close, ws_15min_ts, ws_15min_volume,
                ltp, volume, rsi, prev_close, day_open, day_high, day_low,
                (SELECT AVG(volume) FROM strategy_bs_snapshot
                  WHERE strategy_id=$2 AND volume>0 AND token=$4 AND date<$1::date AND date>=$1::date-12) AS avg_vol
         FROM strategy_bs_snapshot
         WHERE date=$1::date AND strategy_id=$2 AND token=$4`,
        [date, strategyId, token, token]
      );
      if (!rows.length) return res.json({ success: true, data: null, date });

      const sectorMap = app.getSectorByToken ? app.getSectorByToken() : {};
      res.json({ success: true, date, data: buildOrbRow(rows[0], sectorMap, { live: date === todayIST() }) });
    } catch (err) {
      console.error('INTRADAY Stock Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.use('/api/intraday', router);
  console.log('🕘 INTRADAY 15-min ORB setup screener routes mounted on /api/intraday');
}
