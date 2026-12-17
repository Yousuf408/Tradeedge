/* ============================================================
   brokers/margin.js — Multi-Broker Margin Service  |  v1.0
   ============================================================
   Broker-level margin/leverage cache + MAXQTY computation.
   v1.1 (2026-12-17): + SECTION 6 — Kotak MIS/MTF weekly leverage cache
   (public.kotak_margin_cache). Sections 1-5 unchanged.

   - Cache key = (broker, token) — shared across all users
   - First user of a broker triggers fetch → saved to DB
   - Other users of same broker → reuse cached data
   - Refresh: 9:15 full fetch + 30-min interval

   Adding a new broker (e.g. Dhan, Zerodha):
     → Add one entry in BROKER_CONFIG below
     → Everything else is broker-agnostic

   Angel One API:
     POST /rest/secure/angelbroking/margin/v1/batch
     Batch: 50 positions | Rate: 10 req/sec
     productType: INTRADAY

   Dhan API (future):
     POST /v2/margincalculator/multi
     Batch: 20 | productType: INTRADAY

   Zerodha Kite (future):
     POST /margins/basket
     Batch: 50 | product: MIS
   ============================================================ */

import pg from 'pg';
/* STEP 10 (2026-12-17): Kotak cache reuses the exact Kotak helpers watchlistRoutes.js
   already uses — same session, same /quick/user/check-margin endpoint. */
import { calculateOrderMargin } from './kotak/Kotak_Portfolio.js';

/* ============================================================
   SECTION 1 — BROKER CONFIG
   Add new brokers here. One object per broker. Nothing else changes.
   ============================================================ */
const BROKER_CONFIG = {

  /* ---- Angel One (SmartAPI) ---- */
  angelone: {
    name: 'Angel One',
    url: 'https://apiconnect.angelbroking.com/rest/secure/angelbroking/margin/v1/batch',
    batchSize: 1,
    rateLimitMs: 130,            

    buildHeaders: (session) => ({
      'Authorization': `Bearer ${session.jwt}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1',
      'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00',
      'X-PrivateKey': session.apiKey
    }),

   buildBody: (positions) => ({
  positions: positions.map(p => ({
    exchange: 'NSE',
    qty: 1,
    price: +p.price,
    productType: 'INTRADAY',
    token: String(p.token),
    tradeType: 'BUY',
    orderType: 'MARKET'
  }))
}),

       parse: (json, batch) => {
      if (!json.status || !json.data) {
        throw new Error(`Angel margin API: ${json.message || 'bad response'}`);
      }

      // data can be array (per-position) or object (single/basket)
      const items = Array.isArray(json.data) ? json.data : [json.data];

      const out = [];
      for (let i = 0; i < batch.length; i++) {
        const p = batch[i];
        const d = items[i] || items[0] || {};
        const totalMargin = +(d.totalMarginRequired ?? d.totalMargin ?? 0);
        const notional = (+p.price) * 1;
        const leverage = totalMargin > 0 ? notional / totalMargin : null;
        out.push({
          token: String(p.token),
          leverage: leverage ? +leverage.toFixed(4) : null,
          marginPerShare: totalMargin > 0 ? +totalMargin.toFixed(4) : null,
          raw: d
        });
      }
      return out;
    }
  },

  /* ---- Dhan (future — placeholder) ---- */
  dhan: {
    name: 'Dhan',
    url: 'https://api.dhan.co/v2/margincalculator/multi',
    batchSize: 20,
    rateLimitMs: 200,
    buildHeaders: (session) => ({
      'access-token': session.jwt,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    }),
    buildBody: (positions) => ({
      dhanClientId: positions[0]?.clientId || '',
      scripList: positions.map(p => ({
        exchangeSegment: 'NSE_EQ',
        transactionType: 'BUY',
        quantity: 1,
        productType: 'INTRADAY',
        securityId: String(p.token),
        price: +p.price
      }))
    }),
    parse: (json, batch) => {
      if (!json || !json.data) throw new Error('Dhan margin API: bad response');
      const arr = Array.isArray(json.data) ? json.data : [json.data];
      const out = [];
      for (let i = 0; i < batch.length; i++) {
        const p = batch[i];
        const d = arr[i] || {};
        const totalMargin = +(d.totalMargin ?? 0);
        const notional = (+p.price) * 1;
        const leverage = totalMargin > 0 ? notional / totalMargin : (d.leverage ? +d.leverage : null);
        out.push({
          token: String(p.token),
          leverage: leverage ? +leverage.toFixed(4) : null,
          marginPerShare: totalMargin > 0 ? +totalMargin.toFixed(4) : null,
          raw: d
        });
      }
      return out;
    }
  }

  /* ---- Zerodha (future — placeholder) ---- */
  // zerodha: {
  //   name: 'Zerodha',
  //   url: 'https://api.kite.trade/margins/basket',
  //   batchSize: 50,
  //   rateLimitMs: 150,
  //   buildHeaders: (session) => ({
  //     'Authorization': `token ${session.apiKey}:${session.jwt}`,
  //     'Content-Type': 'application/json',
  //     'X-Kite-Version': '3'
  //   }),
  //   buildBody: (positions) => positions.map(p => ({
  //     exchange: 'NSE',
  //     tradingsymbol: p.sym,
  //     transaction_type: 'BUY',
  //     quantity: 1,
  //     product: 'MIS',
  //     order_type: 'MARKET',
  //     price: +p.price
  //   })),
  //   parse: (json, batch) => {
  //     // Zerodha returns basket-level margin, not per-position.
  //     // Would need per-token calls or notional split.
  //     throw new Error('Zerodha adapter not yet implemented');
  //   }
  // }
};


/* ============================================================
   SECTION 2 — SERVICE (core, broker-agnostic)
   ============================================================ */
let dbPool = null;
let getSessionFn = null;   // (broker) => { jwt, apiKey, clientId } | null

/* In-memory cache: Map<broker, Map<token, { leverage, marginPerShare, fetchedAt }>> */
const memoryCache = new Map();

/* Track last refresh time per broker */
const lastRefreshAt = new Map();

const REFRESH_INTERVAL_MS = 30 * 60 * 1000;   // 30 min

/**
 * Init margin service.
 * @param {pg.Pool} db
 * @param {Function} getSession — returns session credentials for a broker
 */
export function initMarginService(db, getSession) {
  dbPool = db;
  getSessionFn = getSession;
  console.log('📊 MarginService initialised');
}

/* ---- DB helpers ---- */
async function ensureTable() {
  try {
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS broker_margin_cache (
        broker          TEXT NOT NULL,
        token           TEXT NOT NULL,
        sym             TEXT,
        product_type    TEXT DEFAULT 'INTRADAY',
        leverage        NUMERIC(10,4),
        margin_per_share NUMERIC(14,4),
        total_margin    NUMERIC(14,4),
        raw_json        JSONB,
        fetched_at      TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (broker, token)
      )
    `);
  } catch (e) { console.error('margin table create failed:', e.message); }
}

async function loadFromDB(broker) {
  try {
    const { rows } = await dbPool.query(
      `SELECT token, sym, leverage, margin_per_share, total_margin, fetched_at
       FROM broker_margin_cache WHERE broker = $1`,
      [broker]
    );
    if (!memoryCache.has(broker)) memoryCache.set(broker, new Map());
    const m = memoryCache.get(broker);
    for (const r of rows) {
      m.set(String(r.token), {
        leverage: r.leverage != null ? +r.leverage : null,
        marginPerShare: r.margin_per_share != null ? +r.margin_per_share : null,
        totalMargin: r.total_margin != null ? +r.total_margin : null,
        fetchedAt: r.fetched_at
      });
    }
    console.log(`📊 Margin cache loaded: ${broker} → ${rows.length} tokens`);
  } catch (e) { console.error('margin load failed:', e.message); }
}

async function saveToDB(broker, results) {
  if (!results.length) return;
  const tokens = [], syms = [], levs = [], mps = [], tms = [], raws = [];
  for (const r of results) {
    tokens.push(String(r.token));
    syms.push(r.sym || null);
    levs.push(r.leverage);
    mps.push(r.marginPerShare);
    tms.push(r.totalMargin ?? null);
    raws.push(JSON.stringify(r.raw || {}));
  }
  try {
    await dbPool.query(
      `INSERT INTO broker_margin_cache (broker, token, sym, leverage, margin_per_share, total_margin, raw_json, fetched_at)
       SELECT $1, v.token, v.sym, v.lev, v.mps, v.tm, v.raw::jsonb, NOW()
       FROM unnest($2::text[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::text[])
         AS v(token, sym, lev, mps, tm, raw)
       ON CONFLICT (broker, token) DO UPDATE SET
         sym = EXCLUDED.sym,
         leverage = EXCLUDED.leverage,
         margin_per_share = EXCLUDED.margin_per_share,
         total_margin = EXCLUDED.total_margin,
         raw_json = EXCLUDED.raw_json,
         fetched_at = NOW()`,
      [broker, tokens, syms, levs, mps, tms, raws]
    );
  } catch (e) { console.error('margin save failed:', e.message); }
}


/* ============================================================
   SECTION 3 — FETCH (adapter-driven)
   ============================================================ */
async function fetchBrokerMargins(broker, positions) {
  const cfg = BROKER_CONFIG[broker];
  if (!cfg) throw new Error(`Unknown broker: ${broker}`);

  const session = getSessionFn(broker);
  if (!session || !session.jwt) throw new Error(`No session for ${broker}`);

  const headers = cfg.buildHeaders(session);
  const allResults = [];

  for (let i = 0; i < positions.length; i += cfg.batchSize) {
    const batch = positions.slice(i, i + cfg.batchSize);
    const body = cfg.buildBody(batch);

    const res = await fetch(cfg.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`${broker} margin HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }

    const json = await res.json();
    const parsed = cfg.parse(json, batch);
    allResults.push(...parsed);

    if (i + cfg.batchSize < positions.length) {
      await new Promise(r => setTimeout(r, cfg.rateLimitMs));
    }
  }

  return allResults;
}


/* ============================================================
   SECTION 4 — PUBLIC API
   ============================================================ */

/**
 * Refresh margins for a broker (fetches all tokens).
 * @param {string} broker — e.g. 'angelone'
 * @param {Array}  stocks — [{ token, sym }]
 * @param {Object} ltpMap — { token: price }
 */
export async function refreshMargins(broker, stocks, ltpMap) {
  await ensureTable();

  const positions = stocks
    .map(s => ({
      token: String(s.token),
      sym: s.sym,
      price: ltpMap[String(s.token)] || 0
    }))
    .filter(p => p.price > 0);

  if (!positions.length) {
    console.log(`📊 Margin refresh [${broker}]: no valid prices`);
    return { ok: false, reason: 'no_prices', count: 0 };
  }

  console.log(`📊 Margin refresh [${broker}]: ${positions.length} tokens...`);

  try {
    const results = await fetchBrokerMargins(broker, positions);
    await saveToDB(broker, results);

    if (!memoryCache.has(broker)) memoryCache.set(broker, new Map());
    const m = memoryCache.get(broker);
    for (const r of results) {
      m.set(String(r.token), {
        leverage: r.leverage,
        marginPerShare: r.marginPerShare,
        totalMargin: r.totalMargin,
        fetchedAt: new Date()
      });
    }

    lastRefreshAt.set(broker, Date.now());
    console.log(`📊 Margin refresh [${broker}]: ${results.length} tokens saved`);
    return { ok: true, count: results.length };
  } catch (e) {
    console.error(`📊 Margin refresh [${broker}] failed:`, e.message);
    return { ok: false, reason: e.message, count: 0 };
  }
}

/**
 * Get leverage for a token (from cache).
 * Returns number | null.
 */
export function getLeverage(broker, token) {
  const m = memoryCache.get(broker);
  if (!m) return null;
  const entry = m.get(String(token));
  return entry?.leverage ?? null;
}

/**
 * Get full margin entry for a token.
 */
export function getMarginInfo(broker, token) {
  const m = memoryCache.get(broker);
  if (!m) return null;
  return m.get(String(token)) || null;
}

/**
 * Compute MAXQTY = floor(capital × leverage / LTP)
 * Returns number | null (null if data missing).
 */
export function computeMaxQty(capital, ltp, leverage) {
  if (!capital || capital <= 0) return null;
  if (!ltp || ltp <= 0) return null;
  if (!leverage || leverage <= 0) return null;
  return Math.floor((capital * leverage) / ltp);
}

/**
 * Check if a broker needs refresh (30-min interval).
 */
export function shouldRefresh(broker) {
  const last = lastRefreshAt.get(broker);
  if (!last) return true;
  return (Date.now() - last) > REFRESH_INTERVAL_MS;
}

/**
 * Load cached margins from DB into memory (call at startup).
 */
export async function loadCachedMargins(broker) {
  await ensureTable();
  await loadFromDB(broker);
}

/**
 * Get session status for all configured brokers.
 */
export function getMarginStatus() {
  const out = {};
  for (const [broker, m] of memoryCache.entries()) {
    out[broker] = {
      tokens: m.size,
      lastRefresh: lastRefreshAt.get(broker)
        ? new Date(lastRefreshAt.get(broker)).toISOString()
        : null
    };
  }
  return out;
}


/* ============================================================
   SECTION 6 — KOTAK MARGIN / LEVERAGE CACHE   (STEP 10 — v1.0)
   ============================================================
   Why: the watchlist tab used to ask Kotak /quick/user/check-margin on EVERY
   keystroke (qty and price inputs), and Kotak has no batch endpoint → slow
   entries, missed trades.

   What: one row per NSE symbol in public.kotak_margin_cache holding the
   leverage (= notional / margin) for MIS and for MTF, fetched once a week.
   The UI then computes margin locally:   margin = qty × price ÷ leverage
   so typing qty/price costs ZERO network calls. CNC is deliberately absent —
   CNC needs the full contract value, there is no leverage to cache.

   Schedule (kept strictly separated, never merged):
     Saturday  ~02:30 IST → MIS only  (all symbols)
     Sunday    ~03:30 IST → MTF only  (eligible symbols; 1st Sunday = full re-scan)
     Today's first run  → POST /api/kotak-margin/refresh  { scope: "all" }

   Everything in Sections 1-5 (Angel/Dhan) above is untouched — this only ADDS.
   ============================================================ */

const KMC = 'public.kotak_margin_cache';
const KMC_GAP_MS  = Number(process.env.KOTAK_MARGIN_GAP_MS || 350);   // ~2.8 calls/sec
const KMC_CHUNK   = Number(process.env.KOTAK_MARGIN_CHUNK  || 100);   // DB checkpoint every 100 symbols
const KMC_STALE_MS = 6 * 24 * 3600 * 1000;                            // "older than 6 days = refresh due"

/* Map<angel_token, { misLev, mtfLev, misMps, mtfMps, misOk, mtfOk, refPrice, refDate }> */
const kmcCache = new Map();
const kmcBySym = new Map();   // bare symbol (no -EQ) -> same entry object
let kmcEnsured = false;
let ktcEnsurer = null;   // (userId, force) => bool — registered by watchlistRoutes.js (owns Kotak login)
let ktcRun = null;       // current job state
let ktcTimer = null;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const kNum  = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const istStamp = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString();

/** watchlistRoutes.js hands us its Kotak auto-login, so this job never duplicates auth code. */
export function registerKotakSessionEnsurer(fn) {
  if (typeof fn === 'function') {
    ktcEnsurer = fn;
    console.log('📊 Kotak margin job: session ensurer registered');
  }
}

async function ensureKmcTable() {
  if (kmcEnsured || !dbPool) return;
  try {
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS ${KMC} (
        id BIGSERIAL PRIMARY KEY,
        sym TEXT NOT NULL,
        kotak_sym TEXT NOT NULL,
        angel_token TEXT NOT NULL,
        kotak_token TEXT,
        sector TEXT,
        intraday_leverage NUMERIC(10,4),
        mtf_leverage NUMERIC(10,4),
        intraday_margin_per_share NUMERIC(12,4),
        mtf_margin_per_share NUMERIC(12,4),
        ref_price NUMERIC(12,4),
        ref_date DATE,
        intraday_fetched_at TIMESTAMPTZ,
        mtf_fetched_at TIMESTAMPTZ,
        intraday_eligible BOOLEAN,
        mtf_eligible BOOLEAN,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT uq_kotak_margin_token UNIQUE (angel_token)
      )`);
    await dbPool.query(`ALTER TABLE ${KMC} ADD COLUMN IF NOT EXISTS intraday_eligible BOOLEAN`).catch(() => {});
    await dbPool.query(`ALTER TABLE ${KMC} ADD COLUMN IF NOT EXISTS mtf_eligible BOOLEAN`).catch(() => {});
    await dbPool.query(`CREATE INDEX IF NOT EXISTS idx_kmc_sym ON ${KMC} (upper(sym))`).catch(() => {});
    kmcEnsured = true;
  } catch (e) {
    console.error('❌ [kotak-margin] table ensure failed:', e.message);
  }
}

/** Load the whole Kotak cache into RAM — call once at boot (~2.8k rows). */
export async function loadKotakMarginCache() {
  if (!dbPool) return { ok: false, reason: 'margin service not initialised' };
  await ensureKmcTable();
  try {
    const { rows } = await dbPool.query(
      `SELECT angel_token, sym, kotak_sym, kotak_token, intraday_leverage, mtf_leverage,
              intraday_margin_per_share, mtf_margin_per_share, intraday_eligible, mtf_eligible,
              ref_price, ref_date, updated_at
       FROM ${KMC}`);
    kmcCache.clear();
    kmcBySym.clear();
    for (const r of rows) {
      kmcCache.set(String(r.angel_token), {
        sym: r.sym, kotakSym: r.kotak_sym, kotakToken: r.kotak_token,
        misLev: kNum(r.intraday_leverage), mtfLev: kNum(r.mtf_leverage),
        misMps: kNum(r.intraday_margin_per_share), mtfMps: kNum(r.mtf_margin_per_share),
        misOk: r.intraday_eligible, mtfOk: r.mtf_eligible,
        refPrice: kNum(r.ref_price), refDate: r.ref_date, fetchedAt: r.updated_at
      });
      const e = kmcCache.get(String(r.angel_token));
      e.angelToken = String(r.angel_token);
      if (r.sym) kmcBySym.set(String(r.sym).toUpperCase(), e);
    }
    const mis = rows.filter(r => r.intraday_leverage != null).length;
    const mtf = rows.filter(r => r.mtf_leverage != null).length;
    console.log(`📊 Kotak margin cache loaded: ${rows.length} symbols | MIS ${mis} | MTF ${mtf}`);
    return { ok: true, symbols: rows.length, mis, mtf };
  } catch (e) {
    console.error('❌ [kotak-margin] load failed:', e.message);
    return { ok: false, reason: e.message };
  }
}

/* ───────────── READ PATH — this is what makes the watchlist instant ───────────── */

export function getKotakMarginRow(token) {
  return kmcCache.get(String(token)) || null;
}

/** product: 'MIS' | 'MTF' → cached leverage number, or null when unknown. */
export function getKotakLeverage(token, product = 'MIS') {
  const r = kmcCache.get(String(token));
  if (!r) return null;
  const lev = String(product).toUpperCase() === 'MTF' ? r.mtfLev : r.misLev;
  return lev && lev > 0 ? lev : null;
}

/**
 * Margin straight from the weekly cache — no network call at all.
 * Returns null when we have no leverage for that (token, product), and the
 * caller (watchlistRoutes) then makes ONE live Kotak call and stores it.
 */
function marginFromRow(row, qty, price, product) {
  const prod = String(product || 'MIS').toUpperCase();
  const lev  = prod === 'MTF' ? row.mtfLev : row.misLev;
  if (!lev || lev <= 0) return null;
  const q = Number(qty) || 0, p = Number(price) || 0;
  if (q <= 0 || p <= 0) return null;
  const notional = q * p;
  const ageDays = row.refDate
    ? Math.max(0, Math.round((Date.now() - new Date(row.refDate).getTime()) / 86400000))
    : null;
  return {
    ok: true,
    source: 'kotak_cache',            // real Kotak RMS value, ≤ 7 days old
    product: prod,
    leverage: +lev.toFixed(4),
    marginPerShare: +(p / lev).toFixed(4),
    requiredMargin: +(notional / lev).toFixed(2),
    notional: +notional.toFixed(2),
    sym: row.sym ?? null,
    angelToken: row.angelToken ?? null,
    kotakToken: row.kotakToken ?? null,
    refPrice: row.refPrice ?? null,
    refAgeDays: ageDays
  };
}

/** Margin straight from the weekly cache, keyed by ANGEL token (no network call). */
export function computeKotakMargin(token, qty, price, product = 'MIS') {
  const row = kmcCache.get(String(token));
  return row ? marginFromRow(row, qty, price, product) : null;
}

/** Same thing keyed by SYMBOL — for computeBudgets(), which only has `sym`. */
export function computeKotakMarginBySym(sym, qty, price, product = 'MIS') {
  const bare = String(sym || '').toUpperCase().trim().replace(/-EQ$|-BE$|-BL$|-BZ$/, '');
  const row = kmcBySym.get(bare);
  return row ? marginFromRow(row, qty, price, product) : null;
}

/* ───────────────────────────── FETCH JOB ───────────────────────────── */

/* Kotak says "token not found / not allowed" for scrips that cannot be traded
   in that product → remember it so we stop wasting calls on them. */
const INELIGIBLE_RE = /not found|invalid|not allowed|not permitted|not permitted|unsupported|no data|blocked|stale/i;

function scopeWhere(scope) {
  if (scope === 'mis')      return `WHERE intraday_eligible IS DISTINCT FROM FALSE`;
  if (scope === 'mtf')      return `WHERE mtf_eligible IS DISTINCT FROM FALSE`;
  return '';   // 'all' (first run) and 'mtf_full' (monthly re-scan) → every symbol
}
function scopeProducts(scope) {
  if (scope === 'mis') return ['MIS'];
  if (scope === 'mtf' || scope === 'mtf_full') return ['MTF'];
  return ['MIS', 'MTF'];
}

/**
 * Fetch Kotak MIS/MTF leverage for the cached universe.
 * @param {string}   userId         app user whose Kotak session is used (or env KOTAK_MARGIN_USER)
 * @param {string}   scope          'all' | 'mis' | 'mtf' | 'mtf_full'
 * @param {Function} getPrice       (angelToken) => price|null        — single-symbol price source
 * @param {Function} prefetchPrices (tokens[]) => ({token:price})     — bulk quote loader (recommended)
 * @param {number}   limit          cap rows, for a test batch
 * @param {number}   gapMs          throttle between calls
 */
export async function refreshKotakMargins({ userId, scope = 'all', getPrice, prefetchPrices, limit = 0, gapMs = KMC_GAP_MS } = {}) {
  if (!dbPool) return { ok: false, reason: 'margin service not initialised' };
  if (ktcRun?.running) return { ok: false, reason: 'a Kotak margin run is already in progress', progress: getKotakMarginStatus() };

  await ensureKmcTable();
  const uid = userId || process.env.KOTAK_MARGIN_USER;
  if (!uid) return { ok: false, reason: 'no Kotak user — pass userId or set KOTAK_MARGIN_USER' };

  const products = scopeProducts(scope);
  const cap = Number(limit) > 0 ? ` LIMIT ${Number(limit)}` : '';
  const { rows } = await dbPool.query(
    `SELECT angel_token, sym, kotak_sym FROM ${KMC} ${scopeWhere(scope)} ORDER BY sym${cap}`);

  if (!rows.length) return { ok: false, reason: 'kotak_margin_cache is empty — run the seed SQL first' };

  ktcRun = {
    running: true, scope, userId: uid, products,
    total: rows.length, done: 0, ok: 0, ineligible: 0, noPrice: 0, failed: 0,
    startedAt: Date.now(), finishedAt: null, current: null, paused: false, errors: []
  };
  const etaMin = Math.round(rows.length * products.length * gapMs / 60000);
  console.log(`📊 [kotak-margin] START scope=${scope} rows=${rows.length} products=${products.join('+')} gap=${gapMs}ms → ETA ~${etaMin} min`);

  // one login for the whole run
  try {
    if (ktcEnsurer) { const live = await ktcEnsurer(uid, false); if (!live) await ktcEnsurer(uid, true); }
  } catch (e) { console.warn('⚠️  [kotak-margin] session ensure:', e.message); }

  let buffer = [];
  const flush = async () => {
    if (!buffer.length) return;
    const client = await dbPool.connect();
    try {
      await client.query('BEGIN');
      for (const p of buffer) {
        await client.query(
          `UPDATE ${KMC} SET
             kotak_token                 = COALESCE($2, kotak_token),
             intraday_leverage           = COALESCE($3, intraday_leverage),
             mtf_leverage                = COALESCE($4, mtf_leverage),
             intraday_margin_per_share   = COALESCE($5, intraday_margin_per_share),
             mtf_margin_per_share        = COALESCE($6, mtf_margin_per_share),
             intraday_eligible           = COALESCE($7, intraday_eligible),
             mtf_eligible                = COALESCE($8, mtf_eligible),
             ref_price                   = COALESCE($9, ref_price),
             ref_date                    = COALESCE($10, ref_date),
             intraday_fetched_at         = CASE WHEN $3::numeric IS NOT NULL THEN NOW() ELSE intraday_fetched_at END,
             mtf_fetched_at              = CASE WHEN $4::numeric IS NOT NULL THEN NOW() ELSE mtf_fetched_at END,
             last_error                  = $11,
             updated_at                  = NOW()
           WHERE angel_token = $1`,
          p);
      }
      await client.query('COMMIT');
      console.log(`💾 [kotak-margin] checkpoint saved: ${buffer.length} symbols`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('❌ [kotak-margin] checkpoint failed:', e.message);
    } finally {
      client.release();
      buffer = [];
    }
  };

  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      ktcRun.current = row.sym;
      ktcRun.done++;

      // bulk-warm prices once per checkpoint so we do 1 quote call per 100 symbols
      let priceMap = null;
      if (i % KMC_CHUNK === 0 && typeof prefetchPrices === 'function') {
        try { priceMap = await prefetchPrices(rows.slice(i, i + KMC_CHUNK).map(r => r.angel_token)); }
        catch (e) { priceMap = null; }
      }
      let price = priceMap ? kNum(priceMap[String(row.angel_token)]) : null;
      if (price == null && typeof getPrice === 'function') price = kNum(getPrice(row.angel_token));

      if (!price || price <= 0) {
        ktcRun.noPrice++;
        buffer.push([row.angel_token, null, null, null, null, null, null, null, null, null, 'no_price']);
        if (buffer.length >= KMC_CHUNK) await flush();
        continue;
      }

      const patch = { kotakToken: null, misLev: null, mtfLev: null, misMps: null, mtfMps: null, misOk: null, mtfOk: null };
      let err = null;

      for (let pi = 0; pi < products.length; pi++) {
        const product = products[pi];
        try {
          const res = await calculateOrderMargin(uid, row.kotak_sym, 1, price, product, 'B', null);
          if (res && res.token) patch.kotakToken = String(res.token);
          const mps = kNum(res && res.requiredMargin);

          if (res && res.success && res.marginAvailable && mps > 0) {
            const lev = +(price / mps).toFixed(4);
            if (product === 'MTF') { patch.mtfMps = mps; patch.mtfLev = lev; patch.mtfOk = true; }
            else                   { patch.misMps = mps; patch.misLev = lev; patch.misOk = true; }
            ktcRun.ok++;
          } else if (res && res.sessionExpired) {
            throw Object.assign(new Error('Kotak session expired'), { sessionExpired: true });
          } else {
            const msg = String((res && res.error) || 'no usable margin').slice(0, 180);
            if (INELIGIBLE_RE.test(msg)) {
              if (product === 'MTF') patch.mtfOk = false; else patch.misOk = false;
              ktcRun.ineligible++;
            } else ktcRun.failed++;
            err = msg;
          }
        } catch (e) {
          if (e && e.sessionExpired) throw e;
          const msg = String(e.message || 'error').slice(0, 180);
          if (INELIGIBLE_RE.test(msg)) {
            if (product === 'MTF') patch.mtfOk = false; else patch.misOk = false;
            ktcRun.ineligible++;
          } else ktcRun.failed++;
          err = msg;
        }
        if (pi < products.length - 1) await sleep(gapMs);
      }

      if (err) {
        ktcRun.errors.push(`${row.sym}/${products.join('+')}: ${err}`);
        if (ktcRun.errors.length > 25) ktcRun.errors.shift();
      }

      buffer.push([
        row.angel_token, patch.kotakToken, patch.misLev, patch.mtfLev,
        patch.misMps, patch.mtfMps, patch.misOk, patch.mtfOk,
        price, istStamp().slice(0, 10), err
      ]);

      // RAM cache stays hot → UI sees fresh values with no restart
      const c = kmcCache.get(String(row.angel_token)) || {};
      kmcCache.set(String(row.angel_token), {
        sym: c.sym ?? row.sym,
        kotakSym: c.kotakSym ?? row.kotak_sym,
        kotakToken: patch.kotakToken ?? c.kotakToken,
        misLev: patch.misLev ?? c.misLev,   mtfLev: patch.mtfLev ?? c.mtfLev,
        misMps: patch.misMps ?? c.misMps,   mtfMps: patch.mtfMps ?? c.mtfMps,
        misOk:  patch.misOk  ?? c.misOk,    mtfOk:  patch.mtfOk  ?? c.mtfOk,
        refPrice: price, refDate: istStamp().slice(0, 10), fetchedAt: new Date()
      });
      kmcCache.get(String(row.angel_token)).angelToken = String(row.angel_token);
      kmcBySym.set(String(row.sym).toUpperCase(), kmcCache.get(String(row.angel_token)));

      if (buffer.length >= KMC_CHUNK) await flush();
      if (i && i % 200 === 0) {
        console.log(`📊 [kotak-margin] ${ktcRun.done}/${rows.length} | ok=${ktcRun.ok} ineligible=${ktcRun.ineligible} no_price=${ktcRun.noPrice} fail=${ktcRun.failed}`);
      }

      await sleep(gapMs);
    }
  } catch (e) {
    const msg = String(e.message || e);
    if (e && e.sessionExpired) {
      ktcRun.paused = true;
      ktcRun.errors.push('Kotak session expired — login, then POST /api/kotak-margin/refresh again (it resumes from what is still missing)');
      console.error('⏸️  [kotak-margin] PAUSED: Kotak session expired. Saved progress is kept.');
    } else {
      ktcRun.errors.push(msg);
      console.error('❌ [kotak-margin] aborted:', msg);
    }
  } finally {
    await flush();
    ktcRun.running = false;
    ktcRun.finishedAt = Date.now();
    console.log(`📊 [kotak-margin] ${ktcRun.paused ? 'PAUSED' : 'DONE'} scope=${scope} done=${ktcRun.done}/${ktcRun.total} ok=${ktcRun.ok} ineligible=${ktcRun.ineligible} no_price=${ktcRun.noPrice} fail=${ktcRun.failed} in ${Math.round((Date.now() - ktcRun.startedAt) / 60000)} min`);
    await loadKotakMarginCache().catch(() => {});
  }
  return { ok: !ktcRun.paused, ...getKotakMarginStatus() };
}

export function getKotakMarginStatus() {
  return {
    running: !!(ktcRun && ktcRun.running),
    scope: ktcRun ? ktcRun.scope : null,
    total: ktcRun ? ktcRun.total : 0,
    done: ktcRun ? ktcRun.done : 0,
    ok: ktcRun ? ktcRun.ok : 0,
    ineligible: ktcRun ? ktcRun.ineligible : 0,
    noPrice: ktcRun ? ktcRun.noPrice : 0,
    failed: ktcRun ? ktcRun.failed : 0,
    paused: ktcRun ? !!ktcRun.paused : false,
    current: ktcRun ? ktcRun.current : null,
    elapsedMin: ktcRun ? Math.round((Date.now() - ktcRun.startedAt) / 60000) : 0,
    recentErrors: ktcRun ? ktcRun.errors.slice(-8) : [],
    cachedSymbols: kmcCache.size,
    withMis: Array.from(kmcCache.values()).filter(v => v.misLev).length,
    withMtf: Array.from(kmcCache.values()).filter(v => v.mtfLev).length,
    mtfEligible: Array.from(kmcCache.values()).filter(v => v.mtfOk === true).length,
    nowIST: istStamp().slice(0, 19).replace('T', ' ')
  };
}

/**
 * Cache-miss helper — watchlistRoutes made a REAL Kotak call for a symbol that
 * was not in the weekly cache (new listing, or a row the seed missed).
 * Store it so every later keystroke is instant. Never throws.
 */
export async function upsertKotakMarginCache({ angelToken, sym, kotakSym, kotakToken, product, price, marginPerShare, eligible = true }) {
  if (!dbPool) return { ok: false, reason: 'no db' };
  const prod  = String(product || 'MIS').toUpperCase();
  const mps   = kNum(marginPerShare);
  const px    = kNum(price);
  const lev   = (mps > 0 && px > 0) ? +(px / mps).toFixed(4) : null;
  const bare  = String(sym || '').toUpperCase().trim().replace(/-EQ$|-BE$|-BL$|-BZ$/, '');
  const token = angelToken ? String(angelToken) : (bare ? `sym:${bare}` : null);
  if (!token) return { ok: false, reason: 'need angelToken or sym' };

  await ensureKmcTable();
  const isMtf = prod === 'MTF';
  try {
    await dbPool.query(
      `INSERT INTO ${KMC}
         (sym, kotak_sym, angel_token, kotak_token,
          intraday_leverage, intraday_margin_per_share, intraday_eligible,
          mtf_leverage, mtf_margin_per_share, mtf_eligible,
          ref_price, ref_date, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
       ON CONFLICT (angel_token) DO UPDATE SET
         sym         = EXCLUDED.sym,
         kotak_sym   = EXCLUDED.kotak_sym,
         kotak_token = COALESCE(EXCLUDED.kotak_token, ${KMC}.kotak_token),
         intraday_leverage         = COALESCE(EXCLUDED.intraday_leverage, ${KMC}.intraday_leverage),
         intraday_margin_per_share = COALESCE(EXCLUDED.intraday_margin_per_share, ${KMC}.intraday_margin_per_share),
         intraday_eligible         = COALESCE(EXCLUDED.intraday_eligible, ${KMC}.intraday_eligible),
         mtf_leverage              = COALESCE(EXCLUDED.mtf_leverage, ${KMC}.mtf_leverage),
         mtf_margin_per_share      = COALESCE(EXCLUDED.mtf_margin_per_share, ${KMC}.mtf_margin_per_share),
         mtf_eligible              = COALESCE(EXCLUDED.mtf_eligible, ${KMC}.mtf_eligible),
         ref_price = COALESCE(EXCLUDED.ref_price, ${KMC}.ref_price),
         ref_date  = COALESCE(EXCLUDED.ref_date, ${KMC}.ref_date),
         intraday_fetched_at = CASE WHEN EXCLUDED.intraday_leverage IS NOT NULL THEN NOW() ELSE ${KMC}.intraday_fetched_at END,
         mtf_fetched_at      = CASE WHEN EXCLUDED.mtf_leverage      IS NOT NULL THEN NOW() ELSE ${KMC}.mtf_fetched_at END,
         updated_at = NOW()`,
      [bare || token, kotakSym || `${bare}-EQ`, token, kotakToken ? String(kotakToken) : null,
       isMtf ? null : lev,   isMtf ? null : mps,  isMtf ? null : eligible,
       isMtf ? lev : null,   isMtf ? mps : null,  isMtf ? eligible : null,
       px, istStamp().slice(0, 10)]);

    const entry = kmcCache.get(token) || { sym: bare || token, kotakSym: kotakSym || `${bare}-EQ` };
    if (isMtf) { entry.mtfLev = lev; entry.mtfMps = mps; entry.mtfOk = eligible; }
    else       { entry.misLev = lev; entry.misMps = mps; entry.misOk = eligible; }
    if (kotakToken) entry.kotakToken = String(kotakToken);
    entry.refPrice = px ?? entry.refPrice;
    entry.refDate  = istStamp().slice(0, 10);
    kmcCache.set(token, entry);
    if (bare) kmcBySym.set(bare, entry);
    return { ok: true, leverage: lev, product: prod };
  } catch (e) {
    console.error('❌ [kotak-margin] upsert failed:', e.message);
    return { ok: false, reason: e.message };
  }
}

/* ──────── WEEKLY SCHEDULER — Saturday = MIS, Sunday = MTF, never merged ──────── */

export function startKotakMarginScheduler({ getPrice, prefetchPrices, userId } = {}) {
  if (ktcTimer) return;
  ktcTimer = setInterval(() => {
    tickKotakScheduler({ getPrice, prefetchPrices, userId }).catch(e => console.error('kotak scheduler tick:', e.message));
  }, 30 * 60 * 1000);
  ktcTimer.unref?.();
  console.log('📅 Kotak margin scheduler armed (Sat ~02:30 IST = MIS, Sun ~03:30 IST = MTF, 1st Sun = full MTF re-scan)');
}

async function tickKotakScheduler(opts) {
  if (!dbPool || (ktcRun && ktcRun.running)) return;
  const now = new Date(Date.now() + 5.5 * 3600 * 1000);   // IST fields via getUTC*
  const day = now.getUTCDay(), hour = now.getUTCHours(), dom = now.getUTCDate();

  let scope = null;
  if (day === 6 && hour >= 2 && hour < 5) scope = 'mis';                                  // Saturday
  else if (day === 0 && hour >= 3 && hour < 6) scope = (dom <= 7) ? 'mtf_full' : 'mtf';   // Sunday

  if (!scope) return;

  // restart-safe: ask the DB when that scope was last fetched, so a PM2 restart
  // on the same morning cannot fire a second 30-minute Kotak storm
  const col = scope === 'mis' ? 'intraday_fetched_at' : 'mtf_fetched_at';
  try {
    const { rows } = await dbPool.query(`SELECT MAX(${col}) AS last FROM ${KMC}`);
    const last = rows[0] && rows[0].last ? new Date(rows[0].last).getTime() : 0;
    if (last && Date.now() - last < KMC_STALE_MS) {
      console.log(`📅 [kotak-margin] ${scope} skipped — last fetch ${Math.round((Date.now() - last) / 86400000)}d ago`);
      return;
    }
  } catch (e) { console.error('kotak scheduler check failed:', e.message); return; }

  console.log(`📅 [kotak-margin] scheduled ${scope} run starting`);
  await refreshKotakMargins({ scope, ...opts });
}
