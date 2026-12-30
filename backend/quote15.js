/* ============================================================
   quote15.js — v1.0  QUOTE-GRADE 15-MIN BOUNDARY CLOSES
   ------------------------------------------------------------
   WHY: the WS tick pipeline (ws_15min_*) keeps producing wrong
   candle OPEN/CLOSE on tick gaps, and the historical candle API
   takes 20+ min. getQuote returns the broker-official LTP, so a
   snapshot taken AT a 15-min boundary IS that candle's true close.

   MODEL (all stored in the EXISTING strategy_bs_snapshot table):
     slot i = candle #(i+1)  →  boundary IST minute = 570 + 15*i
     slot 0 = 09:15→09:30 (ORB candle, mirrored from first15_*)
     slot 1 = 09:30→09:45 (candle #2, the EARLY_BREAK candle)
     ...
     slot 24 = 15:15→15:30 (last candle)                       = 25 slots

     q15_close[i]      = LTP at boundary            = candle close
     q15_open[i]       = q15_close[i-1]  (derived, never stored —
                         a candle's open IS the previous boundary LTP)
     q15_volume[i]     = cumulative day volume at the boundary
                         candle volume = q15_volume[i] - q15_volume[i-1]
     q15_fetched_at[i] = real fetch time (drift audit)
     q15_flag[i]       = terminal remark written on the slot that killed
                         the stock: EARLY_BREAK | PREMATURE_BREAK |
                         TRIGGERED.  NULL = still alive.

   SHRINKING POOL: once a slot holds a flag the token is terminal for the
   day and is DROPPED from every later boundary fetch — ~70% of the
   universe is out by 10:00, so later rounds cost almost nothing.

   SAFETY:
     - a boundary with no/zero/stale quote keeps NULL (unknown) and the
       stock stays in the pool for the next round — never dropped on a
       failed fetch.
     - the funnel is recomputed from the stored closes every round (pure,
       idempotent) → a restart re-derives the same flags, nothing to sync.
     - a missed boundary is NOT back-filled from the WS pipeline; the slot
       simply stays NULL.
   Mount: initQuote15(deps) in server.js  →  startQ15Scheduler(),
          registerQ15Routes(app, deps) for the admin/force + status routes.
   ============================================================ */

const GATE_SLOTS = 3;               // slots 1..3 = 09:45,10:00,10:15 closes must stay inside the ORB
const Q15_SLOTS = 25;               // 09:15→09:30 … 15:15→15:30
const FIRST_BOUNDARY = 585;         // 09:45 — first round we fetch (slot 1)
const LAST_BOUNDARY = 930;          // 15:30 — last round (slot 24)
const FIRE_AFTER_SEC = 12;          // fire 12s past the boundary so the candle is closed
const MAX_LATE_SEC = 90;            // beyond this the "close" belongs to the next candle

const slotOf = b => (b - 570) / 15;
const boundaryOf = i => 570 + i * 15;
const labelOf = i => {
  const m = boundaryOf(i);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/* ============================================================
   PURE FUNNEL — one source of truth for quote15 + intradayRoutes
   ENTRY RULE: the 3 candles after the ORB (closes at the 09:45,
   10:00 and 10:15 boundaries = slots 1..3) must NOT close outside
   the ORB range; from 10:15 onward any price above the ORB high
   (boundary close here, live LTP in intradayRoutes) = TRIGGERED.
   No mid / consolidation condition — a missed (NULL) boundary is
   unknown, not a break, so gaps can never kill a setup.
   closes: (number|null)[25]   high/low: ORB from first15_*
   returns { state, reason, slot, cons, flags:[25], tape:[...] }
   cons = gate candles observed inside the range (0..GATE_SLOTS)
   ============================================================ */
export function q15Funnel({ high, low, closes }) {
  const flags = new Array(Q15_SLOTS).fill(null);
  const tape = [];
  let cons = 0;

  if (!(high > 0) || !(low > 0) || low > high) {
    return { state: 'PENDING', reason: null, slot: null, cons: 0, flags, tape };
  }

  for (let i = 1; i < Q15_SLOTS; i++) {
    const c = closes[i];
    if (!(c > 0)) continue;                       // boundary never fetched → unknown, keep walking
    const o = closes[i - 1] > 0 ? closes[i - 1] : null;
    const row = { slot: i, ts: labelOf(i), open: o, close: c };

    if (i <= GATE_SLOTS) {                        // pre-10:15 gate: closes stay inside the ORB
      if (c > high) {
        flags[i] = 'PREMATURE_BREAK';
        tape.push({ ...row, flag: 'IGNORED' });
        return { state: 'IGNORED', reason: 'PREMATURE_BREAK', slot: i, cons, flags, tape };
      }
      if (c < low) {
        flags[i] = 'EARLY_BREAK';
        tape.push({ ...row, flag: 'IGNORED' });
        return { state: 'IGNORED', reason: 'EARLY_BREAK', slot: i, cons, flags, tape };
      }
      cons++;
      tape.push({ ...row, flag: 'GATE' });
      continue;
    }
    if (c > high) {                               // post-10:15: price above ORB high = entry
      flags[i] = 'TRIGGERED';
      tape.push({ ...row, flag: 'TRIGGER' });
      return { state: 'TRIGGERED', reason: null, slot: i, cons, flags, tape };
    }
    tape.push({ ...row, flag: 'TRACK' });
  }

  return { state: 'TRACKING', reason: null, slot: null, cons, flags, tape };
}

export const Q15_META = { Q15_SLOTS, GATE_SLOTS, FIRST_BOUNDARY, LAST_BOUNDARY, labelOf, boundaryOf, slotOf };

/* ============================================================
   SCHEMA — same table, 5 new columns
   ============================================================ */
export async function ensureQ15Columns(D) {
  try {
    await D.db.query(`ALTER TABLE strategy_bs_snapshot
      ADD COLUMN IF NOT EXISTS q15_close      numeric[],
      ADD COLUMN IF NOT EXISTS q15_volume     numeric[],
      ADD COLUMN IF NOT EXISTS q15_fetched_at timestamptz[],
      ADD COLUMN IF NOT EXISTS q15_flag       text[],
      ADD COLUMN IF NOT EXISTS q15_updated_at timestamptz`);
    console.log('🧱 q15_* columns ready');
  } catch (e) { console.error('q15 columns ensure failed:', e.message); }
}

/* ============================================================
   DAY STATE (memory = authoritative, DB = durable copy)
   ============================================================ */
let q15Date = null;
const q15Cache = new Map();     // token -> { c:[], v:[], a:[], f:[] }

const blanks = () => ({
  c: new Array(Q15_SLOTS).fill(null),
  v: new Array(Q15_SLOTS).fill(null),
  a: new Array(Q15_SLOTS).fill(null),
  f: new Array(Q15_SLOTS).fill(null)
});

function rec(tk, create = true) {
  let r = q15Cache.get(tk);
  if (!r && create) { r = blanks(); q15Cache.set(tk, r); }
  return r || null;
}

const isTerminal = r => Array.isArray(r?.f) && r.f.some(x => x);

export function getQ15(tk) {
  const r = q15Cache.get(String(tk));
  return r ? { ...r, c: [...r.c], v: [...r.v], a: [...r.a], f: [...r.f] } : null;
}

function resetDay(date) {
  q15Date = date;
  q15Cache.clear();
}

/* boot / restart — reload today's arrays so the pool rebuilds itself */
export async function loadQ15FromDB(D, date) {
  try {
    if (date !== q15Date) resetDay(date);
    const { rows } = await D.db.query(
      `SELECT token, q15_close, q15_volume, q15_fetched_at, q15_flag
       FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id='momentum' AND q15_close IS NOT NULL`,
      [date]
    );
    let n = 0;
    for (const r of rows) {
      const tk = String(r.token);
      const x = blanks();
      for (let i = 0; i < Q15_SLOTS; i++) {
        const c = r.q15_close?.[i], v = r.q15_volume?.[i];
        const a = r.q15_fetched_at?.[i], f = r.q15_flag?.[i];
        x.c[i] = c != null ? +c : null;
        x.v[i] = v != null ? +v : null;
        x.a[i] = iso(a);
        x.f[i] = f || null;
      }
      q15Cache.set(tk, x); n++;
    }
    if (rows.length) console.log(`🕘 q15 restored from DB: ${rows.length} tokens (${date})`);
    return n;
  } catch (e) { console.error('q15 DB restore failed:', e.message); return 0; }
}

/* pg returns timestamptz[] elements as JS Date objects and first15_fetchedAt
   is a Date too — String(Date) is NOT a valid timestamptz, so normalise here
   once instead of at every writer/reader. */
const iso = x => {
  if (x == null || x === '') return null;
  if (x instanceof Date) return isNaN(x) ? null : x.toISOString();
  const d = new Date(x);
  return isNaN(d) ? null : d.toISOString();
};

/* slot 0 = the ORB candle; mirror it from the 09:30 first15 snapshot */
function seedSlot0(D, tk, r) {
  if (r.c[0] > 0) return;
  const f = D.getFirst15?.(tk);
  if (f && f.c > 0) { r.c[0] = +f.c; r.v[0] = +f.v || null; r.a[0] = iso(f.fetchedAt); }
}

/* ============================================================
   ONE BOUNDARY ROUND
   ============================================================ */
async function runQ15Round(D, boundary, { force = false, silent = false } = {}) {
  const ist = D.getIST();
  const date = ist.toISOString().slice(0, 10);
  if (!force) {
    if (!D.isTradingDay(ist)) { if (!silent) console.log(`🕘 q15 ${labelOf(slotOf(boundary))}: non-trading day — skip`); return 0; }
    const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
    const late = secs - boundary * 60;
    if (late < 0 || late > MAX_LATE_SEC) {
      if (!silent) console.warn(`🕘 q15: refusing boundary ${labelOf(slotOf(boundary))} — ${late}s off the clock (> ${MAX_LATE_SEC}s would be the next candle's price)`);
      return 0;
    }
  }
  if (date !== q15Date) { resetDay(date); await loadQ15FromDB(D, date); }

  const slot = slotOf(boundary);
  if (!(slot >= 1 && slot <= Q15_SLOTS - 1)) return 0;

  /* ---- shrinking pool: alive + ORB formed ---- */
  const pool = [];
  let noOrb = 0, dead = 0;
  for (const s of D.STOCKS) {
    const tk = String(s.token);
    const r = rec(tk);
    seedSlot0(D, tk, r);
    if (isTerminal(r)) { dead++; continue; }
    const f = D.getFirst15?.(tk);
    if (!(f?.h > 0) || !(f?.l > 0)) { noOrb++; continue; }   // no opening range → nothing to screen
    pool.push({ tk, sym: D.SYM_BY_TOKEN[tk] || s.sym, f });
  }
  if (!pool.length) {
    if (!silent) console.log(`🕘 q15 ${labelOf(slot)}: pool empty (terminal=${dead}, no-ORB=${noOrb}) — 0 quote calls`);
    return 0;
  }

  const t0 = Date.now();
  const quotes = await D.fetchQuotesForTokens(pool.map(p => p.tk));
  if (!quotes || !quotes.length) {
    console.error(`🕘 q15 ${labelOf(slot)}: quote API returned 0 — nothing written, pool stays alive for the next round`);
    return 0;
  }

  const fetchedAt = new Date().toISOString();
  const byTok = new Map(quotes.map(q => [String(q.token), q]));

  const killed = { EARLY_BREAK: 0, PREMATURE_BREAK: 0, TRIGGERED: 0 };
  let ok = 0, unknown = 0;

  for (const p of pool) {
    const q = byTok.get(p.tk);
    const c = +(q?.ltp ?? 0);
    if (!(c > 0)) { unknown++; continue; }        // halted / no trade / bad payload → stay alive
    const r = rec(p.tk);
    r.c[slot] = c;
    r.v[slot] = +(q.volume || 0) || null;
    r.a[slot] = fetchedAt;

    const res = q15Funnel({ high: p.f.h, low: p.f.l, closes: r.c });
    r.f = res.flags;                              // fully derived from stored closes
    if (res.slot === slot && (res.state === 'IGNORED' || res.state === 'TRIGGERED')) {
      killed[res.state === 'TRIGGERED' ? 'TRIGGERED' : res.reason]++;
    }
    ok++;
  }

  const wrote = await saveQ15(D, date, pool.filter(p => rec(p.tk, false)));
  const alive = D.STOCKS.filter(s => { const r = q15Cache.get(String(s.token)); return r && !isTerminal(r); }).length;
  console.log(`🕘 q15 ${labelOf(slot)} saved ${ok} (db=${wrote}) | killed: ${killed.TRIGGERED} triggered, ${killed.EARLY_BREAK} early-break, ${killed.PREMATURE_BREAK} premature | unknown=${unknown} | next pool=${alive} | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return ok;
}

/* arrays travel as comma-joined text → NULL = empty field (no driver quirks) */
const enc = arr => arr.map(x => {
  if (x === null || x === undefined || x === '') return '';
  if (x instanceof Date) return iso(x) || '';
  if (typeof x === 'string' && /GMT|\b( mon| tue| wed| thu| fri| sat| sun)/i.test(x)) return iso(x) || '';
  return String(x);
}).join(',');

async function saveQ15(D, date, rows) {
  if (!rows.length) return 0;
  const tk = [], syms = [], cs = [], vs = [], as_ = [], fs = [];
  for (const r of rows) {
    const x = q15Cache.get(r.tk);
    if (!x) continue;
    tk.push(r.tk); syms.push(r.sym || '?');
    cs.push(enc(x.c)); vs.push(enc(x.v)); as_.push(enc(x.a)); fs.push(enc(x.f));
  }
  if (!tk.length) return 0;
  try {
    await D.db.query(
      `INSERT INTO strategy_bs_snapshot AS s
         (date, sym, token, strategy_id,
          q15_close, q15_volume, q15_fetched_at, q15_flag, q15_updated_at)
       SELECT $7, x.sym, x.token, 'momentum', x.c, x.v, x.a, x.f, NOW()
       FROM (
         SELECT u.token, u.sym,
           (SELECT array_agg(NULLIF(e,'')::numeric     ORDER BY n) FROM unnest(string_to_array(u.pc,',')) WITH ORDINALITY t(e,n)) AS c,
           (SELECT array_agg(NULLIF(e,'')::numeric     ORDER BY n) FROM unnest(string_to_array(u.pv,',')) WITH ORDINALITY t(e,n)) AS v,
           (SELECT array_agg(NULLIF(e,'')::timestamptz ORDER BY n) FROM unnest(string_to_array(u.pa,',')) WITH ORDINALITY t(e,n)) AS a,
           (SELECT array_agg(NULLIF(e,'')::text        ORDER BY n) FROM unnest(string_to_array(u.pf,',')) WITH ORDINALITY t(e,n)) AS f
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
              AS u(token, sym, pc, pv, pa, pf)
       ) x
       ON CONFLICT (date, token, strategy_id) DO UPDATE SET
         q15_close=EXCLUDED.q15_close, q15_volume=EXCLUDED.q15_volume,
         q15_fetched_at=EXCLUDED.q15_fetched_at, q15_flag=EXCLUDED.q15_flag,
         q15_updated_at=NOW()`,
      [tk, syms, cs, vs, as_, fs, date]
    );
    return tk.length;
  } catch (e) {
    console.error('q15 DB save failed:', e.message);
    return 0;
  }
}

/* ============================================================
   SCHEDULER — next 15-min boundary, every trading day
   ============================================================ */
function msToNextBoundary(ist) {
  const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  for (let b = FIRST_BOUNDARY; b <= LAST_BOUNDARY; b += 15) {
    if (b * 60 + FIRE_AFTER_SEC > secs) return (b * 60 + FIRE_AFTER_SEC - secs) * 1000;
  }
  return null;                                  // session over → reschedule for tomorrow
}

export function startQ15Scheduler(D) {
  const secsNow = ist => ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();

  const arm = () => {
    const ist = D.getIST();
    const wait = msToNextBoundary(ist);

    if (wait == null) {                                   // 15:30 round done → tomorrow 09:45
      const ms = (86400 - secsNow(ist) + FIRST_BOUNDARY * 60 + FIRE_AFTER_SEC) * 1000;
      console.log(`⏰ q15: session over — next round (09:45) in ${Math.round(ms / 60000)} min`);
      setTimeout(() => { resetDay(null); arm(); }, ms);
      return;
    }

    let nb = null;
    for (let x = FIRST_BOUNDARY; x <= LAST_BOUNDARY; x += 15) {
      if (x * 60 + FIRE_AFTER_SEC > secsNow(ist)) { nb = x; break; }
    }
    setTimeout(async () => {
      const now = D.getIST();
      /* re-derive the boundary at fire time — a stalled event loop must never
         write a stale price into a newer slot (runQ15Round re-checks the drift) */
      const b = Math.floor(secsNow(now) / 900) * 15;
      try { await runQ15Round(D, b); } catch (e) { console.error('q15 round failed:', e.message); }
      arm();
    }, wait);
    console.log(`⏰ q15: next boundary snapshot (${nb ? labelOf(slotOf(nb)) : '—'}) in ${Math.round(wait / 1000)}s`);
  };
  arm();
}

/* ============================================================
   STATS + ROUTES (admin)
   ============================================================ */
export function getQ15Stats(D) {
  let alive = 0, terminal = 0;
  const byReason = {};
  for (const s of D.STOCKS) {
    const r = q15Cache.get(String(s.token));
    if (!r) { alive++; continue; }
    const f = (r.f || []).find(Boolean);
    if (f) { terminal++; byReason[f] = (byReason[f] || 0) + 1; } else alive++;
  }
  return { date: q15Date, alive, terminal, byReason, slots: Q15_SLOTS, lastBoundaryLabel: labelOf(Q15_SLOTS - 1) };
}

export function registerQ15Routes(app, D) {
  app.post('/api/admin/force-q15', D.auth, D.adminOnly, async (req, res) => {
    try {
      const b = Number(req.body?.boundary) || null;
      const saved = await runQ15Round(D, b ?? Math.floor((D.getIST().getUTCHours() * 60 + D.getIST().getUTCMinutes()) / 15) * 15,
        { force: true, silent: false });
      res.json({ ok: true, saved, stats: getQ15Stats(D) });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.get('/api/admin/q15-status', D.auth, (req, res) => {
    res.json({ ok: true, ...getQ15Stats(D) });
  });

  console.log('🕘 q15 quote-grade boundary routes registered (/api/admin/force-q15, /api/admin/q15-status)');
}

export default { ensureQ15Columns, loadQ15FromDB, runQ15Round, startQ15Scheduler, getQ15Stats, registerQ15Routes, getQ15, q15Funnel };
