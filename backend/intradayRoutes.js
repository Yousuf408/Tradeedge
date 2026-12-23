/* ============================================================
   intradayRoutes.js — EMA10 PULLBACK SCREENER (Rule #1)
   ------------------------------------------------------------
   Rule:  PD candle ka LOW 10 EMA ko touch/pierce kare  (low <= ema+EPS)
          PD candle ka CLOSE 10 EMA ke UPAR rahe        (close > ema)
          → agle din pd_high TICK cross = TRIGGERED (entry alert)
   Data:  strategy_bs_snapshot (~50 din) se EMA10, seed = SMA(10)
          (TradingView ta.ema method). Yahoo sirf PASS hue setups ka
          official-close verify karta hai (targeted, ~20 calls max).
   Mount: registerIntradayRoutes(app, db, { auth })   -> /api/intraday
   Hooks: app.processIntradayTick(token, price) — server.js handleTick se
   Live : GET /api/screener/stream (server.js ka SSE) se frontend LTP ticks
   ============================================================ */

import express from 'express';
import YahooFinance from 'yahoo-finance2';

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

/* ---------- RULE CONSTANTS (docs/screener-req1-ema-pullback.md §2) ------ */
const EMA_LEN        = 10;
const EMA_K          = 2 / (EMA_LEN + 1);   // 2/11
const MIN_BARS       = 30;                  // 50-day history reality
const TOUCH_EPSILON  = 0.05;                // +1 tick: paisa-level data noise
const GAPUP_MISS_PCT = 0.5;                 // open > pd_high*1.005 -> MISSED
const VERIFY_WARN_PCT= 0.1;                 // db close vs official close
/* --- quality filters (23-Dec: pasted screener logic se add kiye) ------- */
const OPEN_ABOVE_EMA = true;                // PD open bhi EMA ke upar ho (strict pullback-reclaim)
const PRICE_MIN      = 100;                 // pd_close >= 100  (0 = off)
const PRICE_MAX      = 2000;                // pd_close <= 2000 (0 = off)
const VOL_MIN        = 100000;              // PD din ka volume > 1 lakh (liquidity)
const SCAN_HOUR_MIN  = 15 * 60 + 40;        // 15:40 IST EOD scan
const LOAD_HOUR_MIN  = 9  * 60 + 1;         // 09:01 IST watch-map load
const EXP_HOUR_MIN   = 15 * 60 + 31;        // 15:31 IST expire leftovers

const getIST   = () => new Date(Date.now() + 5.5 * 3600 * 1000);
const todayIST = () => getIST().toISOString().slice(0, 10);
const istMin   = () => getIST().getUTCHours() * 60 + getIST().getUTCMinutes();
const isWeekend= () => { const d = getIST().getUTCDay(); return d === 0 || d === 6; };

/* ---------- EMA10 (seed = SMA(10), then recursive) = TV ta.ema --------- */
function emaSeries(closes) {
  if (!closes || closes.length < EMA_LEN) return null;
  const out = new Array(closes.length).fill(null);
  let s = 0;
  for (let i = 0; i < EMA_LEN; i++) s += closes[i];
  out[EMA_LEN - 1] = s / EMA_LEN;
  for (let i = EMA_LEN; i < closes.length; i++)
    out[i] = (closes[i] - out[i - 1]) * EMA_K + out[i - 1];
  return out;
}

/* ---------- in-memory live watch map: token -> setup ------------------- */
const intradayWatch = new Map();
let dbRef = null;

export function registerIntradayRoutes(app, db, opts = {}) {
  dbRef = db;
  const auth = opts.auth || ((req, res, next) => next());
  const router = express.Router();
  const scanLock = new Set();               // date -> in-flight scan

  /* ---- boot migration (btstRoutes pattern) ---- */
  db.query(`CREATE TABLE IF NOT EXISTS intraday_setups (
    id               SERIAL PRIMARY KEY,
    pd_date          DATE NOT NULL,
    sym              TEXT NOT NULL,
    token            TEXT,
    pd_open          NUMERIC, pd_high NUMERIC, pd_low NUMERIC, pd_close NUMERIC,
    ema10            NUMERIC,
    touch_depth_pct  NUMERIC,               -- EMA se low kitna neeche (info)
    close_margin_pct NUMERIC,               -- close EMA se kitna upar (info)
    status           TEXT DEFAULT 'WATCH',  -- WATCH/TRIGGERED/GAPUP/EXPIRED
    trigger_px       NUMERIC, trigger_at TIMESTAMPTZ,
    next_date        DATE, next_open NUMERIC, next_high NUMERIC, next_close NUMERIC,
    outcome_pct      NUMERIC,               -- next close vs pd_high
    verify_pct       NUMERIC, warn BOOLEAN DEFAULT FALSE,
    scanned_at       TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (pd_date, sym))`).catch(e => console.error('intraday_setups migration:', e.message));

  /* ---------- last FULL data day ---------- */
  async function lastDataDate() {
    const { rows } = await db.query(
      `SELECT MAX(date)::text d FROM strategy_bs_snapshot
       WHERE strategy_id='momentum' AND day_close > 0`);
    return rows[0]?.d || null;
  }
  async function prevDataDate(d) {
    const { rows } = await db.query(
      `SELECT MAX(date)::text d FROM strategy_bs_snapshot
       WHERE strategy_id='momentum' AND day_close > 0 AND date < $1`, [d]);
    return rows[0]?.d || null;
  }

  /* ============================================================
     SCAN — PD = given date (last COMPLETED candle of that date)
     ============================================================ */
  async function scanPullback(pdDate) {
    const t0 = Date.now();
    // DISTINCT ON: ek sym+date ke multiple rows (different token / 3D-backfill
    // overwrite) ho to SABSE NAYA fetched_at wala hi chalega — 613.50 wala bug
    const { rows: bars } = await db.query(
      `SELECT DISTINCT ON (sym, date) sym, token, date::text d,
              day_open o, day_high h, day_low l, day_close c, volume v, fetched_at
       FROM strategy_bs_snapshot
       WHERE strategy_id='momentum' AND day_close > 0 AND date <= $1
       ORDER BY sym, date, fetched_at DESC NULLS LAST, token`, [pdDate]);

    // group by sym
    const bySym = new Map();
    for (const b of bars) {
      if (!bySym.has(b.sym)) bySym.set(b.sym, []);
      bySym.get(b.sym).push(b);
    }

    const hits = [];
    for (const [sym, g] of bySym) {
      const pd = g[g.length - 1];
      if (pd.d !== pdDate) continue;                 // us din trade nahi hua
      if (g.length < MIN_BARS) continue;             // EMA warmup nahi -> skip
      const ema = emaSeries(g.map(x => +x.c));
      const e = ema[ema.length - 1];
      const low = +pd.l, close = +pd.c, high = +pd.h, open = +pd.o, vol = +pd.v || 0;
      // CORE (rule #1): wick EMA ko touch/pierce + close EMA ke upar
      if (!(low <= e + TOUCH_EPSILON && close > e)) continue;
      // QUALITY (pasted screener logic, 23-Dec):
      if (OPEN_ABOVE_EMA && !(open > e)) continue;          // poora body EMA ke upar
      if (PRICE_MIN && close < PRICE_MIN) continue;         // price band
      if (PRICE_MAX && close > PRICE_MAX) continue;
      if (VOL_MIN && vol <= VOL_MIN) continue;              // liquidity
      hits.push({
        sym, token: pd.token, pd_date: pdDate,
        o: +pd.o, h: high, l: low, c: close,
        ema10: +e.toFixed(2),
        touch_pct: +(((e - low) / e) * 100).toFixed(2),
        margin_pct: +(((close - e) / e) * 100).toFixed(2),
      });
    }

    /* next-day evaluation (backtest proxy) — PAST dates only */
    const isTodayPD = pdDate === todayIST() && istMin() < SCAN_HOUR_MIN;  // PD abhi forming -> skip eval
    let nextInfo = new Map();
    if (hits.length && !isTodayPD) {
      const syms = hits.map(h => h.sym);
      const { rows: nx } = await db.query(
        `SELECT sym, date::text d, day_open o, day_high h, day_close c
         FROM strategy_bs_snapshot
         WHERE strategy_id='momentum' AND date > $1 AND sym = ANY($2)
         ORDER BY sym, date`, [pdDate, syms]);
      for (const r of nx) {
        if (!nextInfo.has(r.sym)) nextInfo.set(r.sym, r);   // pehla next bar
      }
    }

    const liveDay = todayIST();
    for (const h of hits) {
      let status = 'WATCH', trigPx = null, nd = null, nO = null, nH = null,
          nC = null, outcome = null;
      const nx = nextInfo.get(h.sym);
      if (nx) { nd = nx.d; nO = +nx.o; nH = +nx.h; nC = +nx.c; }   // info always store
      // VERDICT sirf COMPLETED next bar pe — aaj ki forming bar se EXPIRED/GAPUP
      // galat aata hai; live tick hi aaj ka sahi trigger karega.
      if (nx && String(nx.d).slice(0, 10) < liveDay) {
        if (nO > h.h * (1 + GAPUP_MISS_PCT / 100)) { status = 'GAPUP';  trigPx = nO; }
        else if (nH > h.h)                           { status = 'TRIGGERED'; trigPx = h.h; }
        else                                         { status = 'EXPIRED'; }
        if (status !== 'EXPIRED')
          outcome = +((nC - h.h) / h.h * 100).toFixed(2);
      }
      await db.query(
        `INSERT INTO intraday_setups
         (pd_date,sym,token,pd_open,pd_high,pd_low,pd_close,ema10,
          touch_depth_pct,close_margin_pct,status,trigger_px,
          next_date,next_open,next_high,next_close,outcome_pct,scanned_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
         ON CONFLICT (pd_date,sym) DO UPDATE SET
           token=EXCLUDED.token, pd_open=EXCLUDED.pd_open, pd_high=EXCLUDED.pd_high,
           pd_low=EXCLUDED.pd_low, pd_close=EXCLUDED.pd_close, ema10=EXCLUDED.ema10,
           touch_depth_pct=EXCLUDED.touch_depth_pct, close_margin_pct=EXCLUDED.close_margin_pct,
           status=CASE WHEN intraday_setups.status='TRIGGERED' AND EXCLUDED.status<>'TRIGGERED'
                       THEN intraday_setups.status ELSE EXCLUDED.status END,
           trigger_px=COALESCE(EXCLUDED.trigger_px, intraday_setups.trigger_px),
           next_date=EXCLUDED.next_date, next_open=EXCLUDED.next_open,
           next_high=EXCLUDED.next_high, next_close=EXCLUDED.next_close,
           outcome_pct=EXCLUDED.outcome_pct, scanned_at=NOW()`,
        [h.pd_date, h.sym, h.token, h.o, h.h, h.l, h.c, h.ema10, h.touch_pct,
         h.margin_pct, status, trigPx, nd, nO, nH, nC, outcome]);
    }

    /* stale cleanup: is date ki aisi WATCH rows jo AB rule pass nahi karti
       (filters badalne ke baad purane hits table me nahi dikhne chahiye).
       TRIGGERED/GAPUP/EXPIRED history delete nahi hoti. */
    const keep = hits.map(h => h.sym);
    const del = await db.query(
      `DELETE FROM intraday_setups
       WHERE pd_date=$1 AND status='WATCH' AND NOT (sym = ANY($2))`,
      [pdDate, keep]);
    if (del.rowCount) console.log(`🧹 [INTRA] removed ${del.rowCount} stale WATCH rows (${pdDate})`);

    console.log(`🔍 [INTRA] pullback scan ${pdDate}: ${hits.length} setups (${Date.now() - t0}ms)`);
    await loadWatch();
    return hits.length;
  }

  /* ---------- live watch map (token -> pd_high) ---------- */
  async function loadWatch() {
    try {
      const { rows } = await dbRef.query(
        `SELECT id, sym, token, pd_high FROM intraday_setups
         WHERE status='WATCH' AND pd_date >= CURRENT_DATE - 7 AND token IS NOT NULL`);
      intradayWatch.clear();
      for (const r of rows) intradayWatch.set(String(r.token), {
        id: r.id, sym: r.sym, pdHigh: +r.pd_high, done: false });
      console.log(`🔍 [INTRA] watch map loaded: ${intradayWatch.size} tokens`);
    } catch (e) { console.error('loadWatch:', e.message); }
  }

  /* ---------- TICK HOOK (handleTick se call, btstTick jaisa) ---------- */
  app.processIntradayTick = (token, price) => {
    const e = intradayWatch.get(String(token));
    if (!e || e.done || !(price > 0)) return;
    if (price > e.pdHigh) {
      e.done = true;
      intradayWatch.delete(String(token));
      dbRef.query(
        `UPDATE intraday_setups SET status='TRIGGERED', trigger_px=$1,
         trigger_at=NOW(), scanned_at=NOW() WHERE id=$2 AND status='WATCH'`,
        [price, e.id]).catch(er => console.error('trigger update:', er.message));
      console.log(`⚡ [INTRA] TRIGGERED ${e.sym} @ ${price} > ${e.pdHigh}`);
    }
  };

  /* ---------- Yahoo verify — SIRF pass hue setups (targeted) ---------- */
  async function verifySetups(pdDate) {
    const { rows } = await db.query(
      `SELECT id, sym, pd_date, pd_close FROM intraday_setups WHERE pd_date=$1`, [pdDate]);
    const out = [];
    // pg DATE ko JS Date de deta hai -> string compare ke liye pdDate param use karo
    const p1 = String(new Date(new Date(pdDate + 'T12:00:00+05:30').getTime() - 6 * 864e5).toISOString().slice(0, 10));
    const p2 = String(new Date(new Date(pdDate + 'T12:00:00+05:30').getTime() + 2 * 864e5).toISOString().slice(0, 10));
    for (const r of rows) {
      try {
        const q = r.sym.endsWith('.NS') ? r.sym : `${r.sym}.NS`;
        const chart = await yahooFinance.chart(q, { period1: p1, period2: p2, interval: '1d' });
        // dono yahoo-finance2 shapes (btstRoutes pattern)
        let qs = [];
        if (Array.isArray(chart?.quotes) && chart.quotes.length)
          qs = chart.quotes.map(c => ({ d: c.date, c: c.close }));
        else {
          const r0 = chart?.chart?.result?.[0] || chart?.result?.[0];
          const qi = r0?.indicators?.quote?.[0];
          if (r0 && Array.isArray(r0.timestamp) && qi)
            qs = r0.timestamp.map((t, i) => ({ d: new Date(t * 1000), c: qi.close?.[i] }));
        }
        const bar = qs.find(x => {
          const iso = new Date(x.d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
          return iso === String(r.pd_date).slice(0, 10);
        });
        if (!bar || bar.c == null) { out.push({ sym: r.sym, note: 'no yahoo bar' }); continue; }
        const delta = Math.abs((+r.pd_close - bar.c) / bar.c * 100);
        const warn = delta > VERIFY_WARN_PCT;
        await db.query(`UPDATE intraday_setups SET verify_pct=$1, warn=$2 WHERE id=$3`,
          [+delta.toFixed(3), warn, r.id]);
        out.push({ sym: r.sym, db_close: +r.pd_close, yahoo_close: bar.c, delta_pct: +delta.toFixed(3), warn });
        await new Promise(s => setTimeout(s, 250));   // rate limit
      } catch (e) { out.push({ sym: r.sym, note: e.message }); }
    }
    console.log(`🔍 [INTRA] verify ${pdDate}: ${out.length} checked, ${out.filter(o => o.warn).length} warned`);
    return out;
  }

  /* ---------- 15:31 expire leftovers, 15:40 fresh scan ---------- */
  async function expireLeftovers() {
    const { rowCount } = await dbRef.query(
      `UPDATE intraday_setups SET status='EXPIRED' WHERE status='WATCH' AND pd_date < CURRENT_DATE`);
    if (rowCount) console.log(`🔍 [INTRA] expired ${rowCount} untriggered WATCH rows`);
    intradayWatch.clear();
  }

  /* ---------- scheduler (1-min poll; server.js ke scheduler jaisa) ---------- */
  let lastRun = {};
  setInterval(async () => {
    if (isWeekend() || !dbRef) return;
    const m = istMin(), day = todayIST(), w = `${day}|`;
    if (m >= LOAD_HOUR_MIN && m < LOAD_HOUR_MIN + 2 && !lastRun[w + 'load']) {
      lastRun = { [w + 'load']: 1 }; await loadWatch();
    }
    if (m >= EXP_HOUR_MIN && m < EXP_HOUR_MIN + 2 && !lastRun[w + 'exp']) {
      lastRun = { ...lastRun, [w + 'exp']: 1 }; await expireLeftovers();
    }
    if (m >= SCAN_HOUR_MIN && m < SCAN_HOUR_MIN + 3 && !lastRun[w + 'scan']) {
      lastRun = { ...lastRun, [w + 'scan']: 1 };
      try {
        const ld = await lastDataDate();
        if (ld === day) { await scanPullback(day); await loadWatch(); }
      } catch (e) { console.error('scheduled scan:', e.message); }
    }
  }, 60000);

  /* ============================================================
     ROUTES
     ============================================================ */

  // calendar: trading dates (last 45) + setup counts
  router.get('/dates', auth, async (req, res) => {
    try {
      const { rows } = await db.query(
        `SELECT d.date::text date, COALESCE(c.n,0) setups,
                COALESCE(c.trig,0) triggered, COALESCE(c.wn,0) warned
         FROM (SELECT DISTINCT date FROM strategy_bs_snapshot
               WHERE strategy_id='momentum' AND day_close > 0
               ORDER BY date DESC LIMIT 45) d
         LEFT JOIN (SELECT pd_date, COUNT(*) n,
                    COUNT(*) FILTER (WHERE status='TRIGGERED') trig,
                    COUNT(*) FILTER (WHERE warn) wn
                    FROM intraday_setups GROUP BY pd_date) c ON c.pd_date = d.date
         ORDER BY d.date DESC`);
      const ldd = await lastDataDate();
      res.json({ ok: true, dates: rows, lastDataDate: ldd });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // scan result for a PD date (auto-scan on first visit = backtest click)
  router.get('/', auth, async (req, res) => {
    try {
      let date = String(req.query.date || '').trim();
      let note = null;
      const ldd = await lastDataDate();
      const today = todayIST();

      /* us date ki snapshot row KAB likhi gayi (bar freshness) */
      const freshAt = async (d) => {
        const q = await db.query(
          `SELECT MAX(fetched_at) mf FROM strategy_bs_snapshot
             WHERE strategy_id='momentum' AND date=$1 AND day_close > 0`, [d]);
        return q.rows[0].mf ? new Date(String(q.rows[0].mf)).getTime() : 0;
      };

      if (!date) date = (istMin() >= SCAN_HOUR_MIN && ldd === today) ? ldd : await prevDataDate(ldd);

      /* ⚡ CALENDAR CONTRACT (BTST-jaisa): jis date pe click = USI date ka
         scan. Ek hi exception — 'today' market-close se pehle (bar adhoora,
         15:31 fetch baaki) -> pichhla completed din + screen pe note. */
      if (date === today) {
        const ready = (await freshAt(today)) >= new Date(today + 'T15:25:00').getTime();
        if (!ready) {
          const prev = await prevDataDate(ldd);
          if (prev && prev !== today) { note = 'Today ' + today + ' ka bar abhi complete nahi (15:31 ke baad ready hoga) — showing ' + prev; date = prev; }
        }
      }

      /* ⚡ stale-scan auto-refresh: scan ke BAAD us date ka data dobara
         aaya (15:31 final fetch / 3D rewrite) -> rows khud re-scan hongi. */
      const cnt = await db.query(`SELECT COUNT(*)::int n, MAX(scanned_at) m FROM intraday_setups WHERE pd_date=$1`, [date]);
      const mf = await freshAt(date);
      const ms = cnt.rows[0].m ? new Date(String(cnt.rows[0].m)).getTime() : 0;
      const staleScan = !!mf && !!ms && ms < mf;
      if ((!cnt.rows[0].n || staleScan) && !scanLock.has(date)) {
        scanLock.add(date);
        try { await scanPullback(date); } finally { scanLock.delete(date); }
      }
      const { rows } = await db.query(
        `SELECT * FROM intraday_setups WHERE pd_date=$1
         ORDER BY status='TRIGGERED' DESC, touch_depth_pct ASC, sym`, [date]);
      // live = PD kal hai aur monitor-day AAJ (ticks chal rahe hain)
      const liveDay = ldd === todayIST() && date === await prevDataDate(ldd);
      res.json({ ok: true, date, rows, scanned: true, liveDay, lastDataDate: ldd, note });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // force re-scan (live refresh button)
  router.post('/scan', auth, async (req, res) => {
    try {
      let date = String(req.body?.date || '').trim();
      if (!date) {
        const ldd = await lastDataDate();
        date = (istMin() >= SCAN_HOUR_MIN && ldd === todayIST()) ? ldd : await prevDataDate(ldd);
      }
      const n = await scanPullback(date);
      res.json({ ok: true, date, setups: n });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // targeted Yahoo official-close verify (sirf is din ke setups)
  router.post('/verify', auth, async (req, res) => {
    try {
      const date = String(req.body?.date || '').trim() || todayIST();
      const out = await verifySetups(date);
      res.json({ ok: true, date, results: out });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // DEBUG: scan ko ek sym ke liye kaunsi rows dikh rahi hain (dup/data-check)
  router.get('/dbg', auth, async (req, res) => {
    try {
      const sym = String(req.query.sym || '').toUpperCase().trim();
      if (!sym) return res.json({ ok: false, error: 'sym required' });
      const { rows } = await db.query(
        `SELECT DISTINCT ON (sym, date) sym, token, date::text d, day_low, day_close,
                fetched_at, (SELECT COUNT(*) FROM strategy_bs_snapshot x
                 WHERE x.sym=s.sym AND x.date=s.date AND x.strategy_id='momentum') dupes
         FROM strategy_bs_snapshot s
         WHERE strategy_id='momentum' AND sym=$1 AND day_close > 0 AND date >= CURRENT_DATE - 40
         ORDER BY sym, date, fetched_at DESC NULLS LAST, token`, [sym]);
      res.json({ ok: true, bars: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // rule doc (self-describing page footer / debug)
  router.get('/rule', (req, res) => res.json({
    name: 'EMA10 Pullback -> PD High Break',
    conditions: [
      `pd_low  <= EMA${EMA_LEN}(pd) + ${TOUCH_EPSILON}`,
      `pd_close >  EMA${EMA_LEN}(pd)`,
      OPEN_ABOVE_EMA ? `pd_open > EMA${EMA_LEN}(pd)` : null,
      PRICE_MIN ? `pd_close >= ${PRICE_MIN}` : null,
      PRICE_MAX ? `pd_close <= ${PRICE_MAX}` : null,
      VOL_MIN ? `pd_volume > ${VOL_MIN}` : null,
      `bars(pd) >= ${MIN_BARS}`,
      `trigger: next-day LTP > pd_high (tick)`,
      `gapup: open > pd_high * ${1 + GAPUP_MISS_PCT / 100} -> MISSED`,
    ].filter(Boolean),
    ema: { seed: 'SMA(10)', k: EMA_K.toFixed(4), source: 'strategy_bs_snapshot raw closes' },
  }));

  app.use('/api/intraday', router);
  setTimeout(loadWatch, 5000);   // boot load (auth routes ke liye wait nahi)
  console.log('🔍 [INTRA] pullback routes mounted on /api/intraday');
}
