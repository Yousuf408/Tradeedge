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
import YahooFinance from 'yahoo-finance2';

/* ============================================================
   ENTRY ZONE ENGINE (pure, no imports) — buy only NEAR the mother
   candle high. Fresh break inside the zone, or a retest that dips and
   bounces. Extended prices are never chased.
   ============================================================ */
// ZONE-BEGIN  (the test harness extracts everything between the markers)
export const DEFAULT_CAPS = {
  maxPct:    0.5,   // entry allowed only up to +0.5% above the mother high
  minPct:   -0.5,   // a retest may dip 0.5% below the high and still count
  failPct:    2,    // 2% below the high = breakout failed, drop the setup
  bouncePct:  0.3   // needs to lift 0.3% off the retest low = real bounce
};

export const clampCaps = (caps = {}) => ({
  maxPct:    Number.isFinite(+caps.maxPct)    ? Math.max(0, +caps.maxPct)      : DEFAULT_CAPS.maxPct,
  minPct:    Number.isFinite(+caps.minPct)    ? -Math.abs(+caps.minPct)      : DEFAULT_CAPS.minPct,   // always a dip BELOW the high
  failPct:   Number.isFinite(+caps.failPct)   ? Math.max(0, +caps.failPct)     : DEFAULT_CAPS.failPct,
  bouncePct: Number.isFinite(+caps.bouncePct) ? Math.max(0, +caps.bouncePct)   : DEFAULT_CAPS.bouncePct
});

const r2 = n => +Number(n).toFixed(2);

export function zoneOf(motherHigh, caps = DEFAULT_CAPS) {
  const mh = Number(motherHigh) || 0;
  if (!(mh > 0)) return null;
  const c = clampCaps(caps);
  return {
    mh,
    hi:   r2(mh * (1 + c.maxPct  / 100)),   // ceiling of the entry zone
    lo:   r2(mh * (1 + c.minPct  / 100)),   // deepest acceptable retest
    fail: r2(mh * (1 - c.failPct / 100))    // below this the setup is dead
  };
}

// how far the price sits above the mother high, in %
export const extPct = (price, motherHigh) => {
  const mh = Number(motherHigh) || 0, p = Number(price) || 0;
  return mh > 0 ? +(((p - mh) / mh) * 100).toFixed(2) : null;
};

/**
 * 5-minute close confirmation hook.
 * close above mother high  -> ARMED (fresh, still in zone)
 * ...but already beyond the zone ceiling -> WAIT_PULLBACK (never chase)
 * close back below the high -> disarm a plain ARMED row (WAIT_PULLBACK keeps
 * waiting: that dip is exactly what we are waiting for)
 */
export function armOn5mClose(stock, close, high, caps = DEFAULT_CAPS) {
  const z = zoneOf(stock.mother_high, caps);
  const out = { state: stock.state, fired: null };
  if (!z) return out;
  const c = r2(close);

  if (c > z.mh) {
    if (c > z.hi) {
      stock.state = 'WAIT_PULLBACK';
      stock.pb_low = Math.min(Number(stock.pb_low) || c, c);
      out.state = stock.state;
      out.fired = `extended +${extPct(c, z.mh)}% at the 5m close → waiting for a retest into ≤ ₹${z.hi}`;
      return out;
    }
    stock.state = 'ARMED';
    stock.armed_high = r2(high);
    out.state = stock.state;
    return out;
  }
  if (stock.state === 'ARMED') { stock.state = 'WAITING'; stock.armed_high = null; out.state = 'WAITING'; }
  return out;
}

/**
 * Per-tick gate. Mutates stock.state / stock.pb_low and answers:
 *   fire  -> place the entry order at this tick
 *   note  -> human-readable log line (state change / reason)
 */
export function gate(stock, price, caps = DEFAULT_CAPS) {
  const z = zoneOf(stock.mother_high, caps);
  const p = Number(price);
  if (!z || !(p > 0)) return { fire: false };

  if (stock.state === 'DROPPED' || stock.triggered) return { fire: false };

  // dead setup first: below the fail line, no entry today
  if (p < z.fail) {
    stock.state = 'DROPPED';
    return { fire: false, note: `₹${r2(p)} < fail line ₹${z.fail} (${extPct(p, z.mh)}% vs mother high) → setup dropped` };
  }

  if (stock.state === 'ARMED') {
    // ran away above the zone -> stop chasing, wait for the retest
    if (p > z.hi) {
      stock.state = 'WAIT_PULLBACK';
      stock.pb_low = p;
      return { fire: false, note: `₹${r2(p)} is +${extPct(p, z.mh)}% above the high (> +${clampCaps(caps).maxPct}%) → waiting for a retest into ≤ ₹${z.hi}` };
    }
    if (p > (Number(stock.armed_high) || z.hi)) return { fire: true };
    return { fire: false };
  }

  if (stock.state === 'WAIT_PULLBACK') {
    const low = Number(stock.pb_low);
    if (!(low > 0) || p < low) stock.pb_low = r2(p);            // track the retest low
    const l = stock.pb_low;
    const c = clampCaps(caps);
    const reached  = l <= z.hi;                                  // it did come back to the high
    const stillIn  = p <= z.hi;                                  // and we are not buying the chase
    const bounced  = p >= l * (1 + c.bouncePct / 100);           // off-the-low bounce = retest holding
    if (reached && stillIn && bounced) {
      return { fire: true, note: `retest low ₹${l} (+${extPct(l, z.mh)}%) bounced to ₹${r2(p)} (+${extPct(p, z.mh)}%) → entry` };
    }
    return { fire: false };
  }

  return { fire: false };   // WAITING — still needs the 5m close confirmation
}
// ZONE-END


const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const activeTraders = new Map();
const swingPositions = new Map();

const getIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000);
const todayIST = () => getIST().toISOString().split('T')[0];
const pkey = (userId, token) => `${userId}|${token}`;
const weekStart = (d) => {                      // Monday of that date (IST)
  const x = new Date(d + 'T00:00:00+05:30');
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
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
         (date, token, user_id, sym, qty, entry, sl, stage, peak, status, exit_price, exit_reason, entry_at, exit_at, updated_at, side, strategy, sector_name, sector_rank)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),$15,$16,$17,$18)
       ON CONFLICT (date, token, user_id, strategy) DO UPDATE SET
         sl=EXCLUDED.sl, stage=EXCLUDED.stage, peak=EXCLUDED.peak,
         status=EXCLUDED.status, exit_price=EXCLUDED.exit_price,
         exit_reason=EXCLUDED.exit_reason, exit_at=EXCLUDED.exit_at, updated_at=NOW(), side=EXCLUDED.side`,
      [p.entryDate, p.token, p.userId, p.sym, p.qty, p.entry, p.sl, p.stage, p.peak,
       p.status, p.exitPrice, p.reason, p.entryAt, p.exitAt, p.side || 'BUY', 'SWING', p.sectorName || null, p.sectorRank || null]
    );
  } catch (e) { console.error('SWING DB Save Error:', e.message); }
}

export function registerSwingRoutes(app, db, getSectorRanks) {
  const router = express.Router();

  // One-time safe migration for the 10-EMA column (runs at boot).
  db.query(`ALTER TABLE btst_setups
              ADD COLUMN IF NOT EXISTS ema_state    TEXT,
              ADD COLUMN IF NOT EXISTS ema_dist_pct NUMERIC`)
    .catch(e => console.error('SWING EMA columns migration:', e.message));

  // ---------------------------------------------------------------- SCAN
  router.get('/scan', async (req, res) => {
    try {
      const date = req.query.date;
      const strategyId = req.query.strategy || 'momentum';
      const forceRefresh = req.query.force === 'true';

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ success: false, error: 'date required' });
      }

      const week = weekStart(date);                       // <- any date maps to its week
      const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
      const thisWeek = weekStart(istNow.toISOString().slice(0, 10));

      // ---- DB cache: weeks fully in the past ----
      if (week < thisWeek && !forceRefresh) {
        const cached = await db.query(
          `SELECT *, sector_name AS sector FROM btst_setups
           WHERE scan_date = $1 AND COALESCE(timeframe,'DAILY') = 'WEEKLY'
           ORDER BY CASE WHEN is_breakout='Yes' THEN 0 WHEN is_breakout='False Break' THEN 1
                         WHEN is_breakout='No' THEN 2 ELSE 3 END ASC,
                    change_pct DESC NULLS LAST`,
          [week]
        );
        if (cached.rows.length > 0) {
          // Purane cache me EMA columns null hain (feature aane se pehle save hua tha)
          // -> ek baar fresh scan karwa ke backfill karo.
          const needEmaBackfill = cached.rows.every(r => r.ema_state == null);
          if (!needEmaBackfill) {
            console.log(`[SWING Cache Hit] ${week} (week) served from btst_setups.`);
            return res.json({ success: true, source: 'database', date, week, isLive: false, scanMs: 0,
                             count: cached.rows.length, data: cached.rows });
          }
          console.log(`[SWING Cache] ${week} rows lack EMA — re-scanning to backfill.`);
        }
      }

      // ---- Fresh weekly scan ----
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
        LEFT JOIN LATERAL (                        -- first 5m close above Mother High inside the breakout WEEK
          SELECT u.ts AS breakout_ts,
            to_char(u.ts AT TIME ZONE 'Asia/Kolkata','HH24:MI:SS') AS breakout_time_ist,
            (SELECT r.rvol FROM UNNEST(s.ws_1min_ts, s.ws_1min_rvol) AS r(ts, rvol)
              WHERE r.ts >= u.ts - INTERVAL '4 minutes' AND r.ts <= u.ts ORDER BY r.ts DESC LIMIT 1) AS breakout_rvol
          FROM strategy_bs_snapshot s, UNNEST(s.ws_5min_close, s.ws_5min_ts) AS u(close_val, ts)
          WHERE s.sym = t.sym AND s.strategy_id = $2
            AND s.date::date >= t.next_week AND s.date::date < t.next_week + 7
            AND u.close_val > m.high
          ORDER BY u.ts ASC LIMIT 1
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
            "52_week_low" = COALESCE(btst_setups."52_week_low", EXCLUDED."52_week_low")
        `, values);
      }

      res.json({ success: true, date, week, isLive: week >= thisWeek, scanMs: Date.now() - t0,
                 count: data.length, data });
    } catch (err) {
      console.error('SWING Scan Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ---------------------------------------------------------------- START / STOP
  router.post('/start', (req, res) => {
    const { userId, stocks, config } = req.body;
    if (!userId || !stocks) return res.status(400).json({ success: false, error: 'Invalid payload' });

    // Entry zone: buy only near the mother HIGH (fresh break) or on its retest.
    // Anything already extended beyond +maxPct is never chased -> WAIT_PULLBACK.
    const caps = clampCaps({
      maxPct:    config?.entryMaxPct,
      minPct:    config?.entryMinPct,
      failPct:   config?.entryFailPct,
      bouncePct: config?.entryBouncePct
    });

    const list = stocks.map(st => {
      const row = {
        sym: st.sym, token: String(st.token),
        qty: Number(st.qty) > 0 ? Math.floor(Number(st.qty)) : null,   // Budget-derived / pinned qty (frontend)
        mother_high: Number(st.mother_high),
        mother_low: st.mother_low != null ? Number(st.mother_low) : null,   // weekly stop = mother week low
        sector: st.sector || 'MISC',
        state: 'WAITING', armed_high: null, pb_low: null, triggered: false
      };
      const z = zoneOf(row.mother_high, caps);
      const ltp = Number(st.ltp) > 0 ? Number(st.ltp) : 0;
      row.zone = z ? { hi: z.hi, lo: z.lo, fail: z.fail } : null;
      row.ext_pct = ltp > 0 ? extPct(ltp, row.mother_high) : null;
      row.extended = !!(z && ltp > z.hi);        // already away from the high at arm time
      return row;
    });

    activeTraders.set(String(userId), { watchlist: list, config, caps });
    const waiting = list.filter(r => r.extended);
    if (waiting.length) {
      console.log(`🚦 [SWING] ${waiting.length}/${list.length} setups are above the +${caps.maxPct}% entry zone -> waiting for a retest into <= ₹${waiting.slice(0, 4).map(w => w.zone.hi).join(', ')}${waiting.length > 4 ? ', …' : ''}`);
    }
    res.json({ success: true, count: list.length, caps,
               in_zone: list.length - waiting.length,
               waiting_retest: waiting.map(r => ({ sym: r.sym, token: r.token, ext_pct: r.ext_pct, ceiling: r.zone.hi })) });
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
        `SELECT sym, token, qty, product, status, order_id, fill_price, executed_at, rej_reason, note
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
  // Arming: weekly setup -> confirm on a 5m close above the WEEKLY mother high.
  app.processBtst5mClose = (token, close, high) => {
    const tk = String(token);
    for (const [, data] of activeTraders.entries()) {
      const stock = data.watchlist.find(s => s.token === tk && !s.triggered);
      if (!stock) continue;
      const before = stock.state;
      const out = armOn5mClose(stock, close, high, data.caps || DEFAULT_CAPS);
      if (out.fired) { console.log(`🚦 [SWING] ${stock.sym}: ${out.fired}`); continue; }
      if (stock.state === 'ARMED' && before !== 'ARMED') {
        console.log(`⏳ [SWING] ${stock.sym} 5m closed above WEEKLY Mother High (₹${close} > ₹${stock.mother_high}) and inside the entry zone. Armed at ₹${high}`);
      } else if (before === 'ARMED' && stock.state === 'WAITING') {
        console.log(`❌ [SWING] ${stock.sym} 5m closed below weekly Mother High. Disarmed.`);
      }
    }
  };
  app.processSwing5mClose = app.processBtst5mClose;   // new name, same hook

  // qty resolution for the auto engine: per-stock size (Budget-derived or pinned
  // in the Entry popup) > legacy config.qty > nothing (order is skipped)
  const sizeOf = (stock, config = {}) => {
    const q = Number(stock.qty) > 0 ? Math.floor(Number(stock.qty))
          : Number(config.qty) > 0 ? Math.floor(Number(config.qty)) : 0;
    return q;
  };

  app.processBtstTick = async (token, price) => {
    const tk = String(token);

    for (const [userId, data] of activeTraders.entries()) {
      const stock = data.watchlist.find(s => s.token === tk && !s.triggered);
      if (!stock) continue;

      // entry-zone gate: fire on a fresh break INSIDE the zone, or on a retest
      // that bounced. An extended price never fires - it waits for the pullback.
      const g = gate(stock, price, data.caps || DEFAULT_CAPS);
      if (g.note) console.log(`🚦 [SWING] ${stock.sym}: ${g.note}`);
      if (!g.fire) continue;

      const config = data.config || {};
      // A setup with no explicit size must NOT become a mystery 1-lot order.
      if (!(sizeOf(stock, config) > 0)) {
        stock.triggered = true;
        console.warn(`⛔ [SWING] ${stock.sym}: no qty (Budget/size missing) -> skipped instead of trading 1 lot`);
        continue;
      }
      stock.triggered = true;
      let sectorName = 'MISC', sectorRank = null;
      try { sectorName = stock.sector || 'MISC'; sectorRank = getSectorRanks()[sectorName] || null; }
      catch (e) { console.error('Sector Rank error:', e.message); }

      const entry = +Number(price).toFixed(2);
      const risk = Math.max(entry * 0.06, entry - (stock.mother_low || entry * 0.94));  // weekly stop distance
      const pos = {
        userId, token: tk, sym: stock.sym, qty: sizeOf(stock, config), side: 'BUY',
        entry, sl: +(entry - risk).toFixed(2), target: +(entry + 2 * risk).toFixed(2),
        peak: entry, stage: 0, status: 'open', reason: null, exitPrice: null,
        entryAt: new Date().toISOString(), exitAt: null, entryDate: todayIST(),
        sectorName, sectorRank
      };

      swingPositions.set(pkey(userId, tk), pos);
      savePos(db, pos);

      if (config.tradeMode === 'REAL') {
        console.log(`💸 [SWING] REAL: ${stock.sym} @ ₹${entry} (SL ${pos.sl} / T1 ${pos.target})`);
        placeOrder(userId, { sym: stock.sym, qty: pos.qty, side: 'BUY', price: 0, type: 'MKT', product: config.productType || 'MTF' }).catch(console.error);
      } else {
        console.log(`📝 [SWING] PAPER: ${pos.qty} x ${stock.sym} @ ₹${entry} (SL ${pos.sl} / T1 ${pos.target})`);
      }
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
        const cfg = activeTraders.get(pos.userId)?.config;
        if (cfg?.tradeMode === 'REAL') {
          placeOrder(pos.userId, { sym: pos.sym, qty: pos.qty, side: 'SELL', price: 0, type: 'MKT', product: cfg.productType || 'MTF' }).catch(console.error);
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
