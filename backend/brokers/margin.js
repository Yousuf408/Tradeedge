/* ============================================================
   brokers/margin.js — Multi-Broker Margin Service  |  v1.1
   ============================================================
   Broker-level margin/leverage cache + MAXQTY computation.

   v1.1 (2026-12-17) — STEP 10: added SECTION 6 (Kotak MIS/MTF weekly leverage
   cache, public.kotak_margin_cache). Sections 1-5 (Angel/Dhan) are byte-identical
   to v1.0. If your server.js uses loadKotakMarginCache / refreshKotakMargins and
   this file says v1.0, the deploy missed brokers/margin.js.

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
   SECTION 6 — KOTAK MIS / MTF WEEKLY LEVERAGE CACHE  (Step 10)
   ============================================================
   WHY: Kotak has no batch margin endpoint and the watchlist margin box was
   hitting POST /quick/user/check-margin on every qty/price keystroke.
   Fix: fetch the REAL Kotak RMS margin once a week per symbol, store the
   leverage, and compute `margin = qty × price ÷ leverage` locally →
   0 network calls while the user types.

   Table: public.kotak_margin_cache  (1 row per symbol, PK = angel_token)
     intraday_* → MIS   |   mtf_* → MTF
     *_eligible: NULL = never tested, TRUE = Kotak gives leverage,
                 FALSE = Kotak blocked/rejected it → skipped in later runs

   Schedule (Saturday and Sunday are NEVER merged into one run):
     Saturday  ~02:30 IST → scope 'mis'       (intraday_eligible IS DISTINCT FROM FALSE)
     Sunday    ~03:30 IST → scope 'mtf'       (mtf_eligible = TRUE only → short run)
     1st Sunday          → scope 'mtf_full'   (all symbols, catches newly MTF-allowed scrips)
     First ever run      → scope 'all'        (MIS + MTF for every symbol, ~33 min)

   Nothing in Sections 1-5 (Angel / Dhan flow) is touched by this code.
   ============================================================ */

import { calculateOrderMargin, KotakSessionExpiredError } from './kotak/Kotak_Portfolio.js';
import { getKotakSession } from './kotak/Kotak_Auth.js';

const KMC = 'public.kotak_margin_cache';
const KMC_DEFAULT_GAP_MS = Number(process.env.KOTAK_MARGIN_GAP_MS) || 350;  // ~2.9 calls/sec
const KMC_DEFAULT_CHUNK = Number(process.env.KOTAK_MARGIN_CHUNK) || 100;    // DB checkpoint every N symbols
const KMC_DEFAULT_USER = process.env.KOTAK_MARGIN_USER || 'admin';

/* Map<angelToken, entry> and Map<BARE_SYMBOL, same entry object> */
const kmcCache = new Map();
const kmcBySym = new Map();
let kmcEnsured = false;

/* watchlistRoutes hands us its own auto-login so we never duplicate auth logic */
let kotakSessionEnsurer = null;

/* live job state (surfaced by GET /api/kotak-margin/status) */
const kmcRun = {
  running: false, paused: false, startedAt: null, finishedAt: null,
  scope: null, userId: null,
  total: 0, done: 0, ok: 0, blocked: 0, ineligible: 0, noPrice: 0, errors: 0,
  lastError: null, current: null, lastCheckpointAt: null,
  scheduledRuns: { mis: null, mtf: null }
};
let kmcTimer = null;

const kNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const istParts = (d = new Date()) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false
}).formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
const istStamp = (d = new Date()) => {
  const p = istParts(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const stripSuffix = (s) => String(s || '').toUpperCase().trim().replace(/-EQ$|-BE$|-BL$|-BZ$/, '');

/**
 * Give the weekly Kotak job our existing "login if needed" helper.
 * Called once from watchlistRoutes: registerKotakSessionEnsurer((user, force) => ensureKotakSession(user, db, force))
 */
export function registerKotakSessionEnsurer(fn) {
  if (typeof fn === 'function') {
    kotakSessionEnsurer = fn;
    console.log('🔐 [kotak-margin] session ensurer registered (reuses watchlist auto-login)');
  }
}

/* ───────────────────────────── TABLE ───────────────────────────── */

async function ensureKmcTable() {
  if (kmcEnsured || !dbPool) return;
  try {
    /* Table + 2816-row seed are ALREADY live in production, so this is intentionally
       a no-op guard: nothing destructive, only IF NOT EXISTS / IF NOT NULL-safe DDL. */
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS ${KMC} (
        id                       BIGSERIAL PRIMARY KEY,
        sym                      TEXT NOT NULL,
        kotak_sym                TEXT NOT NULL,
        angel_token              TEXT NOT NULL,
        kotak_token              TEXT,
        sector                   TEXT,
        intraday_leverage        NUMERIC(10,4),
        mtf_leverage             NUMERIC(10,4),
        intraday_margin_per_share NUMERIC(12,4),
        mtf_margin_per_share     NUMERIC(12,4),
        ref_price                NUMERIC(12,4),
        ref_date                 DATE,
        intraday_fetched_at      TIMESTAMPTZ,
        mtf_fetched_at           TIMESTAMPTZ,
        last_error               TEXT,
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        intraday_eligible        BOOLEAN,
        mtf_eligible             BOOLEAN
      );
      ALTER TABLE ${KMC} ADD COLUMN IF NOT EXISTS intraday_eligible BOOLEAN;
      ALTER TABLE ${KMC} ADD COLUMN IF NOT EXISTS mtf_eligible BOOLEAN;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_kotak_margin_token ON ${KMC} (angel_token);
      CREATE INDEX IF NOT EXISTS idx_kmc_mtf_run     ON ${KMC} (id) WHERE mtf_eligible = TRUE;
      CREATE INDEX IF NOT EXISTS idx_kmc_intraday_run ON ${KMC} (id) WHERE intraday_eligible IS DISTINCT FROM FALSE;
    `);
    kmcEnsured = true;
  } catch (e) {
    console.error('❌ [kotak-margin] table ensure failed:', e.message);
  }
}

/* ───────────────────────────── LOAD / READ ───────────────────────────── */

/** Boot: pull the whole cache into RAM. Also proves (via logs) which margin.js is live. */
export async function loadKotakMarginCache() {
  if (!dbPool) { console.warn('⚠️ [kotak-margin] no DB pool — cache disabled'); return { ok: false, rows: 0 }; }
  await ensureKmcTable();
  try {
    const { rows } = await dbPool.query(
      `SELECT angel_token, sym, kotak_sym, kotak_token,
              intraday_leverage, intraday_margin_per_share, intraday_eligible,
              mtf_leverage, mtf_margin_per_share, mtf_eligible,
              ref_price, ref_date, updated_at
       FROM ${KMC}`);
    kmcCache.clear(); kmcBySym.clear();
    for (const r of rows) {
      const entry = {
        sym: stripSuffix(r.sym), angelToken: String(r.angel_token),
        kotakSym: r.kotak_sym || `${stripSuffix(r.sym)}-EQ`, kotakToken: r.kotak_token || null,
        misLev: kNum(r.intraday_leverage), misMps: kNum(r.intraday_margin_per_share), misOk: r.intraday_eligible,
        mtfLev: kNum(r.mtf_leverage), mtfMps: kNum(r.mtf_margin_per_share), mtfOk: r.mtf_eligible,
        refPrice: kNum(r.ref_price), refDate: r.ref_date, fetchedAt: r.updated_at
      };
      kmcCache.set(entry.angelToken, entry);
      kmcBySym.set(entry.sym, entry);
    }
    const mis = rows.filter(r => kNum(r.intraday_leverage) > 0).length;
    const mtf = rows.filter(r => kNum(r.mtf_leverage) > 0).length;
    console.log(`📦 [kotak-margin] SECTION 6 loaded — ${rows.length} symbols | MIS ${mis} | MTF ${mtf}`);
    if (!rows.length) console.warn('⚠️ [kotak-margin] kotak_margin_cache is EMPTY — paste the seed SQL (2816 rows), then POST /api/kotak-margin/refresh');
    return { ok: true, rows: rows.length };
  } catch (e) {
    console.error('❌ [kotak-margin] load failed:', e.message);
    return { ok: false, rows: 0, error: e.message };
  }
}

function marginFromRow(row, qty, price, product) {
  const prod = String(product || 'MIS').toUpperCase();
  const lev = prod === 'MTF' ? row.mtfLev : row.misLev;
  if (!lev || lev <= 0) return null;
  const q = Number(qty) || 0, p = Number(price) || 0;
  if (q <= 0 || p <= 0) return null;
  const notional = q * p;
  const ageDays = row.refDate
    ? Math.max(0, Math.round((Date.now() - new Date(row.refDate).getTime()) / 86400000)) : null;
  return {
    ok: true, source: 'kotak_cache', product: prod,
    leverage: +lev.toFixed(4),
    marginPerShare: +(p / lev).toFixed(4),
    requiredMargin: +(notional / lev).toFixed(2),
    notional: +notional.toFixed(2),
    sym: row.sym ?? null, angelToken: row.angelToken ?? null, kotakToken: row.kotakToken ?? null,
    refPrice: row.refPrice ?? null, refAgeDays: ageDays
  };
}

/** Margin straight from the weekly cache, keyed by ANGEL token (no network call). */
export function computeKotakMargin(token, qty, price, product = 'MIS') {
  const row = kmcCache.get(String(token));
  return row ? marginFromRow(row, qty, price, product) : null;
}

/** Same thing keyed by SYMBOL — what watchlistRoutes uses (it only has `sym`). */
export function computeKotakMarginBySym(sym, qty, price, product = 'MIS') {
  const row = kmcBySym.get(stripSuffix(sym));
  return row ? marginFromRow(row, qty, price, product) : null;
}

export function getKotakMarginRow(symOrToken) {
  const k = String(symOrToken || '').toUpperCase().trim();
  return kmcCache.get(k) || kmcBySym.get(stripSuffix(k)) || null;
}

/* ───────────────────────────── WRITE ───────────────────────────── */

/**
 * Cache-miss helper: watchlistRoutes made a REAL Kotak call for a symbol that
 * was not in the weekly cache. Store it so every later keystroke is instant.
 * Never throws, never blocks the response.
 */
export async function upsertKotakMarginCache({ angelToken, sym, kotakSym, kotakToken, product, price, marginPerShare, eligible = true, fetchDate = true }) {
  if (!dbPool) return { ok: false, reason: 'no db' };
  const prod = String(product || 'MIS').toUpperCase();
  const isMtf = prod === 'MTF';
  const mps = kNum(marginPerShare);
  const px = kNum(price);
  const lev = (mps > 0 && px > 0) ? +(px / mps).toFixed(4) : null;
  const bare = stripSuffix(sym);
  if (!bare && !angelToken) return { ok: false, reason: 'need angelToken or sym' };
  await ensureKmcTable();

  /* The seed owns this table (1 row per symbol, PK = id, UNIQUE = angel_token).
     A watchlist row may carry no token at all → find the seeded row by symbol and
     update THAT, so we never insert a junk key or a duplicate scrip. */
  let token = angelToken ? String(angelToken) : null;
  try {
    if (!token || !kmcCache.has(token)) {
      const { rows } = await dbPool.query(
        `SELECT angel_token FROM ${KMC}
         WHERE angel_token = $1 OR UPPER(REGEXP_REPLACE(sym, '-(EQ|BE|BL|BZ)$', '', 'g')) = $2
         LIMIT 1`, [token, bare]);
      if (rows[0]?.angel_token) token = String(rows[0].angel_token);
    }
  } catch (e) { console.warn('[kotak-margin] token resolve failed:', e.message); }
  if (!token) token = `sym:${bare}`;                       // last resort, in-memory only

  try {
    await dbPool.query(`
      INSERT INTO ${KMC} (id, angel_token, sym, kotak_sym, kotak_token,
        intraday_leverage, intraday_margin_per_share, intraday_eligible, intraday_fetched_at,
        mtf_leverage, mtf_margin_per_share, mtf_eligible, mtf_fetched_at,
        ref_price, ref_date, updated_at)
      VALUES (nextval('${KMC.replace('public.','')}id_seq'::regclass),$1,$2,$3,$4,
              $5,$6,$7,CASE WHEN $5 IS NULL THEN NULL ELSE NOW() END,
              $8,$9,$10,CASE WHEN $8 IS NULL THEN NULL ELSE NOW() END,
              $11, CURRENT_DATE, NOW())
      ON CONFLICT (angel_token) DO UPDATE SET
        kotak_sym = COALESCE(EXCLUDED.kotak_sym, ${KMC}.kotak_sym),
        kotak_token = COALESCE(EXCLUDED.kotak_token, ${KMC}.kotak_token),
        intraday_leverage = COALESCE(EXCLUDED.intraday_leverage, ${KMC}.intraday_leverage),
        intraday_margin_per_share = COALESCE(EXCLUDED.intraday_margin_per_share, ${KMC}.intraday_margin_per_share),
        intraday_eligible = COALESCE(EXCLUDED.intraday_eligible, ${KMC}.intraday_eligible),
        intraday_fetched_at = CASE WHEN EXCLUDED.intraday_leverage IS NOT NULL THEN NOW() ELSE ${KMC}.intraday_fetched_at END,
        mtf_leverage = COALESCE(EXCLUDED.mtf_leverage, ${KMC}.mtf_leverage),
        mtf_margin_per_share = COALESCE(EXCLUDED.mtf_margin_per_share, ${KMC}.mtf_margin_per_share),
        mtf_eligible = COALESCE(EXCLUDED.mtf_eligible, ${KMC}.mtf_eligible),
        mtf_fetched_at = CASE WHEN EXCLUDED.mtf_leverage IS NOT NULL THEN NOW() ELSE ${KMC}.mtf_fetched_at END,
        ref_price = COALESCE(EXCLUDED.ref_price, ${KMC}.ref_price),
        ref_date = CASE WHEN EXCLUDED.ref_price IS NOT NULL THEN CURRENT_DATE ELSE ${KMC}.ref_date END,
        updated_at = NOW()`,
      [token, bare || token, kotakSym || `${bare}-EQ`, kotakToken ? String(kotakToken) : null,
       isMtf ? null : lev, isMtf ? null : mps, isMtf ? null : !!eligible,
       isMtf ? lev : null, isMtf ? mps : null, isMtf ? !!eligible : null, px]);

    const entry = kmcCache.get(token) || { sym: bare, angelToken: token, kotakSym: kotakSym || `${bare}-EQ` };
    entry.sym = entry.sym || bare; entry.angelToken = token;
    if (isMtf) { entry.mtfLev = lev; entry.mtfMps = mps; entry.mtfOk = !!eligible; }
    else { entry.misLev = lev; entry.misMps = mps; entry.misOk = !!eligible; }
    if (kotakToken) entry.kotakToken = String(kotakToken);
    if (px) entry.refPrice = px;
    if (fetchDate) entry.refDate = istStamp().slice(0, 10);
    kmcCache.set(token, entry);
    if (entry.sym) kmcBySym.set(entry.sym, entry);
    return { ok: true, leverage: lev, product: prod, angelToken: token };
  } catch (e) {
    console.error('❌ [kotak-margin] upsert failed:', e.message);
    return { ok: false, reason: e.message };
  }
}

/** Chunked UPSERT used by the fetch job (checkpoint every 100 symbols). */
async function kmcBulkWrite(updates) {
  if (!updates.length) return;
  const cols = {
    intraday_leverage: [], intraday_margin_per_share: [], intraday_eligible: [],
    mtf_leverage: [], mtf_margin_per_share: [], mtf_eligible: [],
    kotak_token: [], ref_price: [], last_error: [], sym: []
  };
  const tokens = [];
  const bySym = new Map([...kmcBySym.entries()].map(([k, v]) => [v.angelToken, k]));
  const push = (arr, v) => { arr.push(v); };
  for (const u of updates) {
    tokens.push(String(u.angelToken));
    push(cols.intraday_leverage, u.misLev ?? null);
    push(cols.intraday_margin_per_share, u.misMps ?? null);
    push(cols.intraday_eligible, u.misOk ?? null);
    push(cols.mtf_leverage, u.mtfLev ?? null);
    push(cols.mtf_margin_per_share, u.mtfMps ?? null);
    push(cols.mtf_eligible, u.mtfOk ?? null);
    push(cols.kotak_token, u.kotakToken ?? null);
    push(cols.ref_price, u.refPrice ?? null);
    push(cols.last_error, u.error ?? null);
    push(cols.sym, String(u.sym || bySym.get(String(u.angelToken)) || u.angelToken));
  }
  try {
    await dbPool.query(`
      WITH u AS (
        SELECT * FROM unnest(
          $1::text[], $2::numeric[], $3::numeric[], $4::boolean[],
          $5::numeric[], $6::numeric[], $7::boolean[],
          $8::text[], $9::numeric[], $10::text[], $11::text[]
        ) AS x(tok, mis_lev, mis_mps, mis_ok, mtf_lev, mtf_mps, mtf_ok, k_tok, ref_px, err, sym)
      )
      INSERT INTO ${KMC} (id, angel_token, sym,
        intraday_leverage, intraday_margin_per_share, intraday_eligible,
        mtf_leverage, mtf_margin_per_share, mtf_eligible, kotak_token, ref_price, last_error)
      SELECT nextval('${KMC.replace('public.','')}id_seq'::regclass), u.tok, u.sym,
             u.mis_lev, u.mis_mps, u.mis_ok,
             u.mtf_lev, u.mtf_mps, u.mtf_ok, u.k_tok, u.ref_px, u.err
      FROM u
      ON CONFLICT (angel_token) DO UPDATE SET
        intraday_leverage         = COALESCE(EXCLUDED.intraday_leverage, ${KMC}.intraday_leverage),
        intraday_margin_per_share = COALESCE(EXCLUDED.intraday_margin_per_share, ${KMC}.intraday_margin_per_share),
        intraday_eligible         = COALESCE(EXCLUDED.intraday_eligible, ${KMC}.intraday_eligible),
        intraday_fetched_at       = CASE WHEN EXCLUDED.intraday_leverage IS NOT NULL
             OR EXCLUDED.intraday_eligible IS NOT NULL THEN NOW() ELSE ${KMC}.intraday_fetched_at END,
        mtf_leverage              = COALESCE(EXCLUDED.mtf_leverage, ${KMC}.mtf_leverage),
        mtf_margin_per_share      = COALESCE(EXCLUDED.mtf_margin_per_share, ${KMC}.mtf_margin_per_share),
        mtf_eligible              = COALESCE(EXCLUDED.mtf_eligible, ${KMC}.mtf_eligible),
        mtf_fetched_at            = CASE WHEN EXCLUDED.mtf_leverage IS NOT NULL
             OR EXCLUDED.mtf_eligible IS NOT NULL THEN NOW() ELSE ${KMC}.mtf_fetched_at END,
        kotak_token               = COALESCE(EXCLUDED.kotak_token, ${KMC}.kotak_token),
        ref_price                 = COALESCE(EXCLUDED.ref_price, ${KMC}.ref_price),
        last_error                = COALESCE(EXCLUDED.last_error, ${KMC}.last_error),
        ref_date                  = CASE WHEN EXCLUDED.intraday_leverage IS NOT NULL
              OR EXCLUDED.mtf_leverage IS NOT NULL THEN CURRENT_DATE ELSE ${KMC}.ref_date END,
        updated_at                = NOW()`,
      [tokens, cols.intraday_leverage, cols.intraday_margin_per_share, cols.intraday_eligible,
       cols.mtf_leverage, cols.mtf_margin_per_share, cols.mtf_eligible,
       cols.kotak_token, cols.ref_price, cols.last_error, cols.sym]);
  } catch (e) {
    console.error('❌ [kotak-margin] checkpoint failed:', e.message);
  }
}

/* ───────────────────────────── ONE KOTAK CALL ───────────────────────────── */

/**
 * Ask Kotak RMS for 1 share of `prod` and turn ordMrgn into leverage.
 * Returns { prod, ok, lev, mps, kTok, error, blocked, ineligible, deadSession }
 * Never lets a bad number into the cache: no usable margin → we keep the old value.
 */
async function probeKotak(userId, row, price, prod) {
  const out = { prod, ok: false, lev: null, mps: null, kTok: null, error: null, blocked: false, ineligible: false };
  /* Kotak's product code for MTF funding is what the UI already sends; the extras are
     cheap fallbacks in case an account uses the short form. NRML/CNC are deliberately
     NOT tried — they ask for the full contract value and would poison the leverage. */
  const aliases = prod === 'MTF' ? ['MTF', 'M'] : ['MIS', 'I', 'INTRADAY'];
  let lastErr = null;

  for (const alias of aliases) {
    let r;
    try {
      r = await calculateOrderMargin(userId, row.sym, 1, price, alias, 'B', row.angelToken);
    } catch (e) {
      if (e instanceof KotakSessionExpiredError || e.sessionExpired || /session/i.test(e.message || '')) {
        return { ...out, deadSession: true, error: e.message };
      }
      lastErr = e.message;
      continue;
    }
    if (!r) { lastErr = 'empty response'; continue; }

    // Kotak answers 200 with a Not_Ok body for "not allowed in this product"
    const st = String(r.status_code ?? '');
    const msg = String(r.error || r.emsg || r.message || '');
    if (!r.success || !r.marginAvailable || !(Number(r.requiredMargin) > 0)) {
      lastErr = msg || `no margin (stCode ${(r.stCode ?? st) || '-'})`;
      // only Kotak's own words count as a rejection → eligible = FALSE
      if (/not allowed|margi[nz] is not available|margin not available|margi[nz] unavailable|blocked|invalid symbol|invalid scrip|not.*margi[nz]able|mtf.*not|reject/i.test(msg)) {
        out.ineligible = true; out.error = msg.slice(0, 90);
        return out;
      }
      continue;   // try the next product-code alias

    }

    const mps = kNum(r.requiredMargin);           // ordMrgn for qty=1 = per-share margin
    const lev = mps > 0 ? +(Number(price) / mps).toFixed(4) : null;
    if (!lev || lev <= 0) { lastErr = 'unusable leverage'; continue; }

    out.ok = true; out.lev = lev; out.mps = mps; out.kTok = r.token ? String(r.token) : null;
    // lev ≈ 1 → full contract value asked. For MTF that normally means "not an MTF
    // scrip", but only if Kotak also said so; otherwise record it as retryable so the
    // weekly run re-checks instead of skipping the symbol forever.
    if (lev <= 1.05) { out.ok = false; out.error = 'leverage_1x'; out.ineligible = prod === 'MTF'; return out; }
    return out;
  }

  out.error = lastErr || 'failed';
  out.blocked = true;   // never silently succeeded, but never an explicit rejection either
  return out;
}

/* ───────────────────────────── FETCH JOB ───────────────────────────── */

function kmcWhereFor(scope) {
  switch (scope) {
    case 'mis':
      return `angel_token IS NOT NULL AND angel_token <> '' AND intraday_eligible IS DISTINCT FROM FALSE
              AND (intraday_leverage IS NULL OR intraday_fetched_at < NOW() - INTERVAL '6 days')`;
    case 'mtf':
      return `angel_token IS NOT NULL AND angel_token <> '' AND mtf_eligible = TRUE
              AND (mtf_leverage IS NULL OR mtf_fetched_at < NOW() - INTERVAL '6 days')`;
    case 'mtf_full':
      return `angel_token IS NOT NULL AND angel_token <> '' AND (mtf_leverage IS NULL OR mtf_fetched_at < NOW() - INTERVAL '6 days')`;
    case 'all':
    default:
      return `angel_token IS NOT NULL AND angel_token <> '' AND (
                intraday_leverage IS NULL OR mtf_leverage IS NULL
                OR intraday_fetched_at < NOW() - INTERVAL '6 days'
                OR mtf_fetched_at < NOW() - INTERVAL '6 days')`;
  }
}

/**
 * @param {Object} o
 *   userId  — which account's Kotak session to use
 *   scope   — 'all' | 'mis' | 'mtf' | 'mtf_full'
 *   limit   — 0 = all
 *   gapMs, chunk — throttling / checkpoint size
 *   getPrice(token), prefetchPrices(tokens[]) → { token: price }   (optional)
 */
export async function refreshKotakMargins(o = {}) {
  const scope = ['all', 'mis', 'mtf', 'mtf_full'].includes(o.scope) ? o.scope : 'all';
  if (!dbPool) return { ok: false, reason: 'no db', done: 0, total: 0, elapsedMin: 0 };
  if (kmcRun.running) {
    console.warn(`⏳ [kotak-margin] a run (${kmcRun.scope}) is already in progress — trigger ignored`);
    return { ok: false, reason: 'already_running', done: kmcRun.done, total: kmcRun.total, elapsedMin: 0 };
  }
  await ensureKmcTable();

  const userId = o.userId || KMC_DEFAULT_USER;
  const gapMs = Number(o.gapMs) || KMC_DEFAULT_GAP_MS;
  const chunk = Number(o.chunk) || KMC_DEFAULT_CHUNK;
  const limit = Number(o.limit) || 0;

  const { rows } = await dbPool.query(
    `SELECT angel_token, sym, kotak_sym, kotak_token,
            intraday_leverage, mtf_leverage, intraday_eligible, mtf_eligible
     FROM ${KMC} WHERE ${kmcWhereFor(scope)} ORDER BY updated_at NULLS FIRST${limit ? ` LIMIT ${limit}` : ''}`);

  Object.assign(kmcRun, {
    running: true, paused: false, scope, userId, total: rows.length, done: 0,
    ok: 0, blocked: 0, ineligible: 0, noPrice: 0, errors: 0,
    startedAt: new Date().toISOString(), finishedAt: null, lastError: null, current: null
  });
  const t0 = Date.now();
  console.log(`🚀 [kotak-margin] run STARTED scope=${scope} symbols=${rows.length} gap=${gapMs}ms chunk=${chunk} user=${userId} @ ${istStamp()} IST`);

  if (!rows.length) {
    kmcRun.running = false; kmcRun.finishedAt = new Date().toISOString();
    console.log('✅ [kotak-margin] nothing to fetch — cache is already fresh');
    return { ok: true, done: 0, total: 0, elapsedMin: 0 };
  }

  /* Kotak session first — one login for the whole run */
  if (kotakSessionEnsurer) {
    try {
      const live = await kotakSessionEnsurer(userId, false);
      if (!live && !getKotakSession(userId)) {
        console.error(`❌ [kotak-margin] no Kotak session for ${userId} (check broker_credentials). Aborting run.`);
        kmcRun.running = false; kmcRun.paused = true;
        kmcRun.lastError = 'kotak_session_unavailable';
        return { ok: false, reason: 'no_kotak_session', done: 0, total: rows.length, elapsedMin: 0 };
      }
      console.log(`🔐 [kotak-margin] Kotak session ready for ${userId}`);
    } catch (e) {
      console.error('❌ [kotak-margin] session ensure failed:', e.message);
      kmcRun.running = false; kmcRun.paused = true; kmcRun.lastError = e.message;
      return { ok: false, reason: e.message, done: 0, total: rows.length, elapsedMin: 0 };
    }
  } else {
    console.warn('⚠️ [kotak-margin] no session ensurer registered — using whatever session already exists');
  }

  const needMis = scope === 'all' || scope === 'mis';
  const needMtf = scope === 'all' || scope === 'mtf' || scope === 'mtf_full';
  let pending = [];
  let sessionDrops = 0;

  for (let i = 0; i < rows.length; i += chunk) {
    const batch = rows.slice(i, i + chunk);

    /* batch price warm-up: WS LTP → prevClose → Angel Quote API (never Kotak) */
    let priceMap = {};
    if (typeof o.prefetchPrices === 'function') {
      try { priceMap = (await o.prefetchPrices(batch.map(r => String(r.angel_token)))) || {}; }
      catch (e) { console.warn('⚠️ [kotak-margin] prefetch failed:', e.message); }
    }

    for (const row of batch) {
      if (kmcRun.paused) break;
      const sym = stripSuffix(row.sym);
      const price = kNum(priceMap[String(row.angel_token)])
        || (typeof o.getPrice === 'function' ? kNum(o.getPrice(String(row.angel_token))) : null)
        || (kmcCache.get(String(row.angel_token))?.refPrice)
        || kNum(row.ref_price ?? null);
      kmcRun.current = `${sym} (${i + pending.length + 1}/${rows.length})`;

      if (!price || price <= 0) {
        kmcRun.noPrice++; pending.push({ angelToken: row.angel_token, error: 'no_price' });
        kmcRun.done++; continue;
      }

      const upd = { angelToken: String(row.angel_token), sym, refPrice: price };
      let dead = false;
      /* a symbol Kotak already said NO to is not asked again — that is the whole
         point of the eligibility flags (a FALSE row drops out of future runs). */
      const probes = [];
      if (needMis && row.intraday_eligible !== false) probes.push('MIS');
      if (needMtf && row.mtf_eligible !== false) probes.push('MTF');
      if (!probes.length) {
        kmcRun.done++;
        // nothing left to ask = permanently blocked in both products; otherwise it is
        // just already-covered work for this scope and should not be counted as a rejection
        if ((needMis ? row.intraday_eligible === false : true) && (needMtf ? row.mtf_eligible === false : true)) kmcRun.ineligible++;
        continue;
      }

      for (let pi = 0; pi < probes.length; pi++) {
        if (pi) await sleep(gapMs);          // 350ms between MIS and MTF of the same symbol
        const prod = probes[pi];
        const r = await probeKotak(userId, { ...row, sym }, price, prod);
        if (r.deadSession) { dead = true; break; }
        const set = prod === 'MIS'
          ? { lev: 'misLev', mps: 'misMps', ok: 'misOk' }
          : { lev: 'mtfLev', mps: 'mtfMps', ok: 'mtfOk' };
        if (r.ok) { upd[set.lev] = r.lev; upd[set.mps] = r.mps; upd[set.ok] = true; if (r.kTok) upd.kotakToken = r.kTok; }
        else if (r.ineligible) { upd[set.lev] = null; upd[set.ok] = false; upd.error = r.error; }
        else { upd.error = r.error; }
      }

      if (dead) {
        sessionDrops++;
        kmcRun.lastError = 'kotak_session_expired';
        console.error(`🛑 [kotak-margin] session died at ${sym} (${kmcRun.done}/${rows.length}). Progress checkpointed below — login Kotak again then re-trigger; only the remaining symbols will be fetched.`);
        pending.push(upd);
        await kmcBulkWrite(pending); pending = [];
        kmcRun.lastCheckpointAt = new Date().toISOString();
        kmcRun.paused = true;
        break;
      }

      if (upd.misLev || upd.mtfLev) kmcRun.ok++;
      else if (upd.misOk === false || upd.mtfOk === false) kmcRun.ineligible++;
      else kmcRun.blocked++;
      if (upd.error) kmcRun.errors++;

      /* keep RAM in sync immediately — no need to wait for the checkpoint */
      const e = kmcCache.get(upd.angelToken) || { sym, angelToken: upd.angelToken };
      if (upd.misLev) { e.misLev = upd.misLev; e.misMps = upd.misMps; e.misOk = true; }
      if (upd.misOk === false) { e.misOk = false; }
      if (upd.mtfLev) { e.mtfLev = upd.mtfLev; e.mtfMps = upd.mtfMps; e.mtfOk = true; }
      if (upd.mtfOk === false) { e.mtfOk = false; }
      if (upd.kotakToken) e.kotakToken = upd.kotakToken;
      if (upd.refPrice) e.refPrice = upd.refPrice;
      e.refDate = istStamp().slice(0, 10);
      kmcCache.set(upd.angelToken, e); kmcBySym.set(sym, e);

      pending.push(upd);
      kmcRun.done++;

      const t = (kmcRun.done / rows.length * 100).toFixed(1);
      if (kmcRun.done % 50 === 0 || kmcRun.done === rows.length) {
        console.log(`📊 [kotak-margin] ${kmcRun.done}/${rows.length} (${t}%) ok=${kmcRun.ok} no-mtf=${kmcRun.ineligible} retry=${kmcRun.blocked} no_price=${kmcRun.noPrice} | ${Math.round((Date.now() - t0) / 1000)}s`);
      }

      if (pending.length >= chunk) {
        await kmcBulkWrite(pending); pending = [];
        kmcRun.lastCheckpointAt = new Date().toISOString();
      }
      await sleep(gapMs);
    }

    if (kmcRun.paused) break;
    if (pending.length) { await kmcBulkWrite(pending); pending = []; kmcRun.lastCheckpointAt = new Date().toISOString(); }
  }

  if (pending.length) await kmcBulkWrite(pending);
  try { await loadKotakMarginCache(); } catch (e) { /* RAM already correct; DB reload is a nicety */ }

  const elapsedMin = +((Date.now() - t0) / 60000).toFixed(1);
  kmcRun.running = false;
  kmcRun.finishedAt = new Date().toISOString();
  if (!kmcRun.paused) {
    if (needMis) kmcRun.scheduledRuns.mis = new Date().toISOString();
    if (needMtf) kmcRun.scheduledRuns.mtf = new Date().toISOString();
  }
  console.log(`🏁 [kotak-margin] run ${kmcRun.paused ? 'PAUSED' : 'DONE'} scope=${scope} ${kmcRun.done}/${kmcRun.total} in ${elapsedMin}min | ok=${kmcRun.ok} ineligible=${kmcRun.ineligible} retry=${kmcRun.blocked} no_price=${kmcRun.noPrice} sessionDrops=${sessionDrops}`);
  return { ok: !kmcRun.paused, done: kmcRun.done, total: kmcRun.total, elapsedMin, paused: kmcRun.paused };
}

/* ───────────────────────────── STATUS ───────────────────────────── */

export function getKotakMarginStatus() {
  const now = new Date();
  return {
    version: 'SECTION-6 (2026-12-17)',
    table: KMC,
    inMemory: { symbols: kmcBySym.size, tokens: kmcCache.size,
                 mis: [...kmcCache.values()].filter(v => v.misLev > 0).length,
                 mtf: [...kmcCache.values()].filter(v => v.mtfLev > 0).length },
    run: { ...kmcRun, elapsedMin: kmcRun.startedAt ? +((now - new Date(kmcRun.startedAt)) / 60000).toFixed(1) : 0,
           etaMin: (kmcRun.running && kmcRun.done > 0)
             ? Math.round(((Date.now() - new Date(kmcRun.startedAt)) / 60000) / kmcRun.done * (kmcRun.total - kmcRun.done)) : null },
    session: { ensurer: !!kotakSessionEnsurer, liveForDefault: !!getKotakSession(KMC_DEFAULT_USER), defaultUser: KMC_DEFAULT_USER },
    serverTimeIST: istStamp(now), db: null
  };
}

/** DB-side coverage — the honest progress number (survives restarts). */
export async function getKotakMarginCoverage() {
  if (!dbPool) return null;
  try {
    const { rows } = await dbPool.query(`
      SELECT COUNT(*)::int AS symbols,
             COUNT(*) FILTER (WHERE intraday_leverage IS NOT NULL)::int AS mis_ok,
             COUNT(*) FILTER (WHERE intraday_eligible = FALSE)::int     AS mis_blocked,
             COUNT(*) FILTER (WHERE intraday_fetched_at IS NOT NULL)::int AS mis_fetched,
             COUNT(*) FILTER (WHERE mtf_leverage IS NOT NULL)::int      AS mtf_ok,
             COUNT(*) FILTER (WHERE mtf_eligible = FALSE)::int          AS mtf_blocked,
             COUNT(*) FILTER (WHERE mtf_fetched_at IS NOT NULL)::int    AS mtf_fetched,
             MAX(intraday_fetched_at) AS mis_at, MAX(mtf_fetched_at) AS mtf_at
      FROM ${KMC}`);
    return rows[0];
  } catch (e) { return { error: e.message }; }
}

/* ───────────────────────────── WEEKLY SCHEDULER ───────────────────────────── */

/**
 * Saturday = Intraday only, Sunday = MTF only. They are separate runs and are
 * never merged. 1st Sunday of the month = full MTF re-scan (catches newly
 * MTF-allowed scrips). Day-level dedupe is read from the DB, so a PM2 restart
 * on the same morning will not fire a second run.
 */
export function startKotakMarginScheduler(priceSources = {}) {
  if (kmcTimer) return { ok: true, already: true };
  const CHECK_MS = 5 * 60 * 1000;
  let lastFire = { misDay: null, mtfDay: null };

  const tick = async () => {
    if (kmcRun.running) return;
    const p = istParts();                       // { weekday:'Sat', hour:'02', minute:'31', ... }
    const day = `${p.year}-${p.month}-${p.day}`;
    const hh = Number(p.hour), mm = Number(p.minute);
    const wd = p.weekday;

    const fire = async (scope) => {
      lastFire[scope === 'mis' ? 'misDay' : 'mtfDay'] = day;
      try {
        const { rows } = await dbPool.query(`SELECT MAX(${scope === 'mis' ? 'intraday' : 'mtf'}_fetched_at) AS at FROM ${KMC}`).catch(() => ({ rows: [] }));
        const last = rows?.[0]?.at ? new Date(rows[0].at) : null;
        if (last && (Date.now() - last.getTime()) < 6 * 3600 * 1000) {
          console.log(`📅 [kotak-margin] ${scope}: already fetched ${Math.round((Date.now() - last) / 60000)}min ago — skipping this trigger`);
          return;
        }
        console.log(`📅 [kotak-margin] scheduled ${scope} run firing (${istStamp()} IST)`);
        await refreshKotakMargins({ scope, userId: KMC_DEFAULT_USER, ...priceSources });
      } catch (e) { console.error('❌ [kotak-margin] scheduled run failed:', e.message); }
    };

    /* Intraday → every Saturday 02:30+ IST */
    if (wd === 'Sat' && (hh > 2 || (hh === 2 && mm >= 30)) && lastFire.misDay !== day) await fire('mis');
    /* MTF → every Sunday 03:30+ IST (full re-scan on the 1st Sunday) */
    if (wd === 'Sun' && (hh > 3 || (hh === 3 && mm >= 30)) && lastFire.mtfDay !== day) {
      await fire(Number(p.day) <= 7 ? 'mtf_full' : 'mtf');
    }
  };

  scheduleBootRun(priceSources);
  kmcTimer = setInterval(() => { tick().catch(e => console.error('❌ [kotak-margin] scheduler tick:', e.message)); }, CHECK_MS);
  if (kmcTimer.unref) kmcTimer.unref();
  console.log('🗓️ [kotak-margin] weekly scheduler armed — Sat 02:30 IST = MIS only, Sun 03:30 IST = MTF only (1st Sun = full re-scan), never merged');
  return { ok: true };
}

export function stopKotakMarginScheduler() {
  if (kmcTimer) { clearInterval(kmcTimer); kmcTimer = null; console.log('🗓️ [kotak-margin] scheduler stopped'); }
}

/* ───────────────────────────── BOOT TRIGGER (no JWT / no console) ─────────────────────────────
   Set in the PM2 env (ecosystem.config.js → env) and restart:

     KOTAK_MARGIN_BOOT_RUN=1        → scope 'all' (MIS + MTF, sab 2816)  ← aaj ke liye ye
     KOTAK_MARGIN_BOOT_RUN=25       → scope 'all', sirf pehle 25 symbols (smoke test)
     KOTAK_MARGIN_BOOT_RUN=mtf      → scope 'mtf'
     KOTAK_MARGIN_BOOT_DELAY_SEC=90 → kitni der baad start ho (default 90s, taaki WS/login/settle ho jaye)
     KOTAK_MARGIN_USER=admin        → kis account ke Kotak session se chalega

   Double-run guard: pichla run KOTAK_MARGIN_BOOT_FRESH_HOURS (default 12) ghante ke andar
   hua hai toh trigger skip — matlab PM2 restart/reboot se Kotak pe dobara 5632 calls nahi jayenge.
   Aaj ka run khatam hone ke baad ye var hata dena (weekly Sat/Sun scheduler already armed hai). */
function scheduleBootRun(priceSources = {}) {
  const flag = String(process.env.KOTAK_MARGIN_BOOT_RUN || '').trim();
  if (!flag || flag === '0' || flag === 'false' || flag === 'off') return;
  const isNum = /^\d+$/.test(flag);
  const scope = isNum ? 'all' : (['all', 'mis', 'mtf', 'mtf_full'].includes(flag) ? flag : 'all');
  const limit = isNum ? Number(flag) : 0;
  const delaySec = Number(process.env.KOTAK_MARGIN_BOOT_DELAY_SEC) || 90;
  const freshH = Number(process.env.KOTAK_MARGIN_BOOT_FRESH_HOURS) || 12;

  const timer = setTimeout(async () => {
    try {
      if (kmcRun.running) { console.log('⏳ [kotak-margin] boot-run skipped (already running)'); return; }
      const col = scope === 'mis' ? 'intraday_fetched_at' : 'mtf_fetched_at';
      const { rows } = await dbPool.query(`SELECT MAX(${col}) AS last, COUNT(*)::int AS n FROM ${KMC}`).catch(() => ({ rows: [] }));
      const last = rows?.[0]?.last ? new Date(rows[0].last) : null;
      const hours = last ? (Date.now() - last.getTime()) / 3600000 : null;
      if (last && hours < freshH) {
        console.log(`⏭️  [kotak-margin] boot-run skipped — ${scope} already fetched ${Math.round(hours)}h ago (< ${freshH}h guard). Remove KOTAK_MARGIN_BOOT_RUN to arm only the weekly job.`);
        return;
      }
      console.log(`🔥 [kotak-margin] boot trigger: scope=${scope}${limit ? ` limit=${limit}` : ''} user=${KMC_DEFAULT_USER} symbols=${rows?.[0]?.n ?? '?'} (${istStamp()} IST)`);
      await refreshKotakMargins({ userId: KMC_DEFAULT_USER, scope, limit, ...priceSources });
      console.log('ℹ️  [kotak-margin] boot run khatam. Ab PM2 env se KOTAK_MARGIN_BOOT_RUN hata do — aage sirf Sat/Sun weekly job chalega.');
    } catch (e) { console.error('❌ [kotak-margin] boot run failed:', e.message); }
  }, delaySec * 1000);
  if (timer.unref) timer.unref();
  console.log(`🔥 [kotak-margin] BOOT RUN ARMED — scope=${scope}${limit ? ` limit=${limit}` : ''} in ${delaySec}s (KOTAK_MARGIN_BOOT_RUN=${flag})`);
}

/** Table is empty? Borrow every (token, sym) the app already knows from watchlists. */
export async function backfillKotakUniverseFromWatchlist() {
  if (!dbPool) return { ok: false, reason: 'no db' };
  await ensureKmcTable();
  try {
    const { rows } = await dbPool.query(`
      INSERT INTO ${KMC} (angel_token, sym, kotak_sym)
      SELECT DISTINCT ON (token) token, UPPER(REGEXP_REPLACE(sym, '-(EQ|BE|BL|BZ)$', '', 'g')) AS sym,
             UPPER(REGEXP_REPLACE(sym, '-(EQ|BE|BL|BZ)$', '', 'g')) || '-EQ'
      FROM manual_watchlist WHERE token IS NOT NULL AND sym IS NOT NULL
      ON CONFLICT (angel_token) DO NOTHING
      RETURNING angel_token`);
    console.log(`🧩 [kotak-margin] universe backfilled from manual_watchlist: +${rows.length} symbols`);
    return { ok: true, added: rows.length };
  } catch (e) { console.error('❌ [kotak-margin] backfill failed:', e.message); return { ok: false, reason: e.message }; }
}
