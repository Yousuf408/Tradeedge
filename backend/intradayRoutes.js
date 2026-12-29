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

const SCAN_TTL_LIVE_MS = 45000;    // today  -> re-read DB after 45s
const SCAN_TTL_OLD_MS  = 30 * 60000; // past   -> 30 min cache

const MIN_CONS = 3;                // min consolidation candles above mid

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
  const openArr   = Array.isArray(r.ws_15min_open)   ? r.ws_15min_open   : [];
  const highArr   = Array.isArray(r.ws_15min_high)   ? r.ws_15min_high   : [];
  const lowArr    = Array.isArray(r.ws_15min_low)    ? r.ws_15min_low    : [];
  const volArr    = Array.isArray(r.ws_15min_volume) ? r.ws_15min_volume : [];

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
  const last_close_ts = lastCandle ? candleLabel(lastCandle.ts) : null;

  /* ── the funnel: walk candles #2… in order, first rejection wins ──── */
  let state = 'PENDING', ignore_reason = null, ignore_ts = null;
  let trigger_ts = null, trigger_mode = null, cons = 0;
  const tape = [];
  let settled = false;

  if (orb_mid != null && orb_high != null && orb_low != null) {
    state = 'TRACKING';                       // ORB formed, funnel running
    for (let i = 0; i < after.length; i++) {
      const cd  = after[i];
      const lbl = candleLabel(cd.ts);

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
                ws_15min_open, ws_15min_high, ws_15min_low, ws_15min_close, ws_15min_ts, ws_15min_volume,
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
  console.log('🕘 INTRADAY 15-min ORB setup screener routes mounted on /api/intraday');
}
