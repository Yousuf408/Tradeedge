/* ============================================================
   server.js — TradeAlgo Pro backend  |  v5.53 (Ultra Clean)
   Removed: VC, ORB, Rank, RSI, 1-Min Flush, REST Cache, Strategies
   ============================================================ */

import './env.js';
// === GLOBAL ERROR HANDLERS ===
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception:', err.message);
});

//import dotenv from 'dotenv';
//dotenv.config({ path: '/opt/app/backend/.env' }); // <-- EXPLICIT PATH

import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import crypto from 'crypto';

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import {
  loginPlatform as loginREST,
  setCachedLTP,
  getCachedLTP,
  getSessionStatus as getSessionStatusREST,
  getFeedToken as getFeedTokenREST,
  getJwt as getJwtREST,
  forceRelogin as forceReloginREST
} from './brokers/angelone/Angel_REST.js';

import {
  loginPlatform as loginQuote,
  fetchQuotesForTokens,
  getSessionStatus as getSessionStatusQuote,
  getFeedToken as getFeedTokenQuote,
  getJwt as getJwtQuote
} from './brokers/angelone/Angel_Quote.js';

import {
  loginPlatform as loginBS,
  getSessionStatus as getSessionStatusBS,
  fetchBuySellForTokens,
  getJwt as getJwtBS
} from './brokers/angelone/Angel_BS.js';

import { startWS, stopWS, getWSStatus, addTokens } from './brokers/angelone/Angel_WS.js';
/* STEP 4 — dynamic watchlist subscriptions (new file, additive only) */
import { initDynFeed, addDynamicTokens, restoreDynamicTokens, getDynStats, noteDynSym } from './brokers/angelone/Angel_DynFeed.js';
import { startDepthWS, resubscribeDepth, getDepthStatus } from './brokers/angelone/Angel_Depth.js';
import * as AngelDepth from './brokers/angelone/Angel_Depth.js';

import {
  initAutoTrader, onTickPos, loadOpenPositions, getPositions, getPositionDate
} from './autoTrader.js';

import { registerAdminRoutes } from './admin.js';
import { registerBtstRoutes } from './btstRoutes.js'; 
import { registerWatchlistRoutes, markKotakLoginAttempt } from './watchlistRoutes.js'; // <-- ADD THIS
import { registerIntradayRoutes } from './intradayRoutes.js'; // <-- ADD THIS (intraday ORB setup screener)
/* QUOTE-GRADE 15-min boundary closes (q15_* columns in strategy_bs_snapshot).
   Replaces the WS-bucketed closes for the ORB funnel: one getQuote snapshot at
   every 15-min boundary, terminal stocks dropped from later rounds. */
import {
  ensureQ15Columns, loadQ15FromDB, getQ15,
  startQ15Scheduler, registerQ15Routes
} from './quote15.js';
import { registerHourly60Routes } from './hourly60.js';  // 🕛 1-hour ws_60min_* REST backfill (own lock 7455)
import { ensureTradeModeColumn, registerTradeModeRoutes, getTradeMode } from './tradeMode.js';
import { generateAIPlan } from './aiAnalyzer.js';
import { registerRealSectors } from './realSectors.js';   // REAL sector data (TV scan + broker-WS LTP)

import {
  initMarginService,
  refreshMargins,
  getLeverage,
  getMarginInfo,
  computeMaxQty,
  shouldRefresh,
  loadCachedMargins,
  getMarginStatus
} from './brokers/margin.js';




/* ============================================================
   SECTION 2 — CONFIG
   ============================================================ */
const app = express();
app.use(express.json());
app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));

// ── IPv6 fix (2026-12-28) ────────────────────────────────────────────────
// The log showed:  errno -101 ENETUNREACH  connect 2406:da18:… :5432
// Node ≥18 returns IPv6 (AAAA) first, and this Hetzner box has no working
// IPv6 route, so every Neon connection attempt tries the dead family first —
// that is what "BS snapshot failed:" / the occasional 15s connectTimeout was.
// Force IPv4 for DNS answers AND for the pool's own lookup (double safety).
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
const ipv4OnlyLookup = (hostname, opts, cb) =>
  dns.lookup(hostname, typeof opts === 'function' ? cb : { ...(opts || {}), family: 4 },
    typeof opts === 'function' ? opts : cb);

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  lookup: ipv4OnlyLookup,          // never try the unroutable AAAA again
  max: 10,
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 5000
});

db.on('error', (err) => {
  console.error('💥 DB pool error:', err.message);
});

const SECRET = process.env.JWT_SECRET;
const __dir = dirname(fileURLToPath(import.meta.url));

const RAW_STOCKS = JSON.parse(
  readFileSync(join(__dir, 'brokers/angelone/Angel_nifty500.json'), 'utf8')
);
// 1. Flatten the JSON sectors
const RAW_FLAT_STOCKS = Array.isArray(RAW_STOCKS)
  ? RAW_STOCKS
  : Object.entries(RAW_STOCKS).flatMap(([sector, arr]) => arr.map(s => ({ ...s, sector })));

// 2. Remove duplicates based on Token (This fixes the root cause!)
const ALL_STOCKS = Array.from(new Map(RAW_FLAT_STOCKS.map(s => [String(s.token), s])).values());

// 3. Filter disabled
const STOCKS = ALL_STOCKS.filter(s => !s.disabled);

const SECTOR_BY_TOKEN = {};
ALL_STOCKS.forEach(s => { SECTOR_BY_TOKEN[String(s.token)] = s.sector || 'MISC'; });
console.log(`📋 Stocks: ${STOCKS.length} active / ${ALL_STOCKS.length} total`);

const SYM_BY_TOKEN = {};
STOCKS.forEach(s => { SYM_BY_TOKEN[String(s.token)] = s.sym; });

const TOKEN_BY_SYM = {};
STOCKS.forEach(s => {
  const key = String(s.sym).toUpperCase().trim().replace(/-EQ$|-BE$|-BL$|-BZ$/, '');
  TOKEN_BY_SYM[key] = s.token;
});

/* ============================================================
   STEP 2 — DYNAMIC UNIVERSE CATALOG (added 2026-12-16)
   Angel_all_stocks.json = SEARCH CATALOG ONLY. Nothing in it is
   subscribed at boot. A token gets WS-subscribed only when a user
   adds it to the watchlist (Step 4/7) and then stays subscribed.
   ⚠️ MASTER symbols must NEVER enter STOCKS loops (minute/15-min
      DB flush, refreshMargins, computeDepthList) — they are
      LTP-only and must produce zero DB rows.
   ============================================================ */
let MASTER_STOCKS = [];
try {
  const RAW_MASTER = JSON.parse(
    readFileSync(join(__dir, 'brokers/angelone/Angel_all_stocks.json'), 'utf8')
  );
  if (Array.isArray(RAW_MASTER)) MASTER_STOCKS = RAW_MASTER;
} catch (e) {
  console.warn('⚠️  Angel_all_stocks.json missing — dynamic universe disabled:', e.message);
}

const CORE_TOKEN_SET = new Set(STOCKS.map(s => String(s.token)));
const DYN_TOKEN_SET  = new Set(
  MASTER_STOCKS.map(s => String(s.token)).filter(t => !CORE_TOKEN_SET.has(t))
);
// bare symbol -> angel token, dynamic list only (never overrides core)
const TOKEN_BY_SYM_DYN = {};
MASTER_STOCKS.forEach(s => {
  const key = String(s.sym).toUpperCase().trim().replace(/-EQ$|-BE$|-BL$|-BZ$/, '');
  if (key && !TOKEN_BY_SYM[key]) TOKEN_BY_SYM_DYN[key] = String(s.token);
});

// single source of truth for "this token is LTP-only, do not persist"
const isDynToken = t => DYN_TOKEN_SET.has(String(t));
app.isDynToken = isDynToken;   // STEP 2: watchlistRoutes.js / engines read it from here

const UNIVERSE_STOCKS = [
  ...STOCKS.map(s => ({
    sym: s.sym, token: String(s.token), sector: s.sector || 'MISC', dyn: false
  })),
  ...MASTER_STOCKS
    .filter(s => !CORE_TOKEN_SET.has(String(s.token)))
    .map(s => ({ sym: String(s.sym), token: String(s.token), sector: 'DYNAMIC', dyn: true }))
];

console.log(`🌐 Universe: ${STOCKS.length} core + ${DYN_TOKEN_SET.size} dynamic = ${UNIVERSE_STOCKS.length} searchable symbols`);

const NIFTY50_TOKEN = '99926000';
const BANKNIFTY_TOKEN = '99926009';
const INDIAVIX_TOKEN = '99926017';
const INDEX_TOKENS = [NIFTY50_TOKEN, BANKNIFTY_TOKEN, INDIAVIX_TOKEN];
const INDEX_SYMS = {
  [NIFTY50_TOKEN]: 'NIFTY 50',
  [BANKNIFTY_TOKEN]: 'BANKNIFTY',
  [INDIAVIX_TOKEN]: 'INDIA VIX'
};

/* ============================================================
   SECTION 3 — TIME / PHASES / HOLIDAYS
   ============================================================ */
const getIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000);

let holidaySet = new Set();

async function loadHolidaysFromDB() {
  try {
    const { rows } = await db.query('SELECT date::text AS d FROM trading_holidays');
    holidaySet = new Set(rows.map(r => r.d));
    console.log(`📅 Loaded ${holidaySet.size} holidays`);
  } catch (e) { console.error('Holiday load failed:', e.message); }
}

const isHoliday = s => holidaySet.has(s);

const isTradingDay = d => {
  const ds = d.toISOString().split('T')[0];
  return !isHoliday(ds); 
};

function getPreviousTradingDay(dateObj) {
  const d = new Date(dateObj);
  for (let i = 0; i < 15; i++) {
    d.setUTCDate(d.getUTCDate() - 1);
    if (isTradingDay(d)) return d.toISOString().split('T')[0];
  }
  return d.toISOString().split('T')[0];
}

function getScreenerPhase() {
  const ist = getIST();
  const today = ist.toISOString().split('T')[0];
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  if (!isTradingDay(ist)) return { phase: 'weekend', date: getPreviousTradingDay(ist) };
  if (mins < 555) return { phase: 'closed',  date: getPreviousTradingDay(ist) };
  if (mins < 570) return { phase: 'forming', date: today };
  return { phase: 'ready', date: today };
}

function shouldStartWS() {
  const ist = getIST();
  if (!isTradingDay(ist)) return false;
  const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  const start = 9 * 3600 + 14 * 60 + 55;
  const end   = 15 * 3600 + 30 * 60;
  return secs >= start && secs < end;
}

/* ============================================================
   SECTION 4.1 — PREV CLOSE & PDH/PDL CACHES
   ============================================================ */
const prevCloseCache = new Map();
const prevHighCache = new Map();
const prevLowCache = new Map();
const avgVolume5D = new Map();
const lastEodVolume = new Map();

async function loadLastEodVolumeFromDB() {
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (token) token,
              (SELECT COALESCE(SUM(x),0) FROM unnest(ws_1min_volume) x) AS vol
       FROM strategy_bs_snapshot
       WHERE strategy_id='momentum' AND ws_1min_volume IS NOT NULL
         AND array_length(ws_1min_volume,1) > 0 AND date < CURRENT_DATE
       ORDER BY token, date DESC`
    );
    for (const r of rows) if (+r.vol > 0) lastEodVolume.set(String(r.token), +r.vol);
    console.log(`📊 Last EOD volume loaded: ${lastEodVolume.size} tokens`);
  } catch (e) { console.error('EOD volume load failed:', e.message); }
}

async function loadPrevCloseFromDB() {
  try {
    const activeTokens = [...STOCKS.map(s => String(s.token)), ...INDEX_TOKENS];
    const istNow = getIST();
    
    const prevDate = getPreviousTradingDay(istNow);
    
    const { rows } = await db.query(
      `SELECT DISTINCT ON (token) token, day_close AS prev_close
       FROM strategy_bs_snapshot
       WHERE day_close IS NOT NULL
         AND token = ANY($1)
         AND date = $2
       ORDER BY token, date DESC`,
      [activeTokens, prevDate]
    );

    for (const r of rows) prevCloseCache.set(String(r.token), +r.prev_close);
    console.log(`💾 prevClose (from prev day ${prevDate}): ${rows.length} tokens`);

    if (rows.length < activeTokens.length) {
      const missingTokens = activeTokens.filter(t => !prevCloseCache.has(String(t)));
      console.log(`🔄 Fetching prevClose via Quote API for ${missingTokens.length} missing tokens...`);
      try {
        const quotes = await fetchQuotesForTokens(missingTokens);
        if (quotes && quotes.length > 0) {
          let count = 0;
          for (const q of quotes) {
            if (q.close && q.close > 0) {
              prevCloseCache.set(String(q.token), +q.close);
              count++;
            }
            if (q.ltp && q.ltp > 0) {
              setCachedLTP(String(q.token), +q.ltp);
            }
          }
          console.log(`✅ Quote API Fallback: Fetched data for ${count} tokens`);
        }
      } catch (apiErr) {
        console.error('⚠️ Quote API fallback failed:', apiErr.message);
      }
    }

    const { rows: hlRows } = await db.query(
      `SELECT token, day_high, day_low
       FROM strategy_bs_snapshot
       WHERE date = $1 AND token = ANY($2)`,
      [prevDate, activeTokens]
    );
    for (const r of hlRows) {
      if (r.day_high) prevHighCache.set(String(r.token), +r.day_high);
      if (r.day_low) prevLowCache.set(String(r.token), +r.day_low);
    }
    console.log(`📈 Loaded PDH/PDL for ${hlRows.length} tokens (from ${prevDate})`);

  } catch (e) { 
    console.error('prevClose load failed:', e.message); 
  }
}

async function loadAvgVolumeFromDB() {
  try {
    const { rows } = await db.query(`
      SELECT token, AVG(volume) as avg_vol 
      FROM strategy_bs_snapshot 
      WHERE date < CURRENT_DATE AND date >= CURRENT_DATE - 10
        AND strategy_id = 'momentum' AND volume > 0 
      GROUP BY token
    `);
    for (const r of rows) avgVolume5D.set(String(r.token), +r.avg_vol);
    console.log(`📊 Loaded 5-day Avg Volume for ${rows.length} tokens`);
  } catch (e) { console.error('Avg Volume load failed:', e.message); }
}

/* ============================================================
   SECTION 4.4 — BUY/SELL CACHE + WS SHADOW SAMPLER
   ============================================================ */
const bsCache = new Map();
const wsTodayCloses = new Map();
const wsTodayVols = new Map();
const wsTodayHighs = new Map();
const wsTodayLows = new Map();

const currentMinHighs = new Map();
const currentMinLows = new Map();
// NEW: Track 5-min Open, High, Low
const temp5MinOpen = new Map();
const temp5MinHigh = new Map();
const temp5MinLow = new Map();

/* FIX A (2026-12-30): 15-min candles are now bucketed by their 15-min block
   start instead of "whatever ticks arrived since the last flush":
     candle15:    token -> Map(bucketStartMin -> { o, h, l, c, vBase, vCum })
     last15Close: token -> { min, close }   (last flushed block's close)
   A block's OPEN is seeded from the last known price at the boundary
   (previous block's close), NOT from the first tick that happens to arrive —
   that was the source of wrong opens (a day-low/high print becoming "open").
   Replaces temp15MinOpen/High/Low. */
const candle15 = new Map();
const last15Close = new Map();
let last15FlushBucket = null;   // last block start (IST minutes) successfully flushed
let last15FlushDate = null;

/* current 15-min block start in IST minutes since midnight
   (555 = 09:15 … 915 = 15:15), or null outside candle hours */
function bucket15Start() {
  const ist = getIST();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins < 555 || mins >= 930) return null;
  return 555 + Math.floor((mins - 555) / 15) * 15;
}

/* Restart / day-rollover alignment: largest ws_15min_ts already stored per
   token. The 15-min flush never re-appends a block at or before this ts, so
   a mid-day server restart cannot duplicate candles that are already in DB. */
const last15StoredTs = new Map();
let last15TsDate = null;
let last15TsLoading = false;

async function loadLast15TsFromDB(date) {
  try {
    const { rows } = await db.query(
      `SELECT token, MAX(t) AS mx
       FROM strategy_bs_snapshot, unnest(ws_15min_ts) AS t
       WHERE date = $1 AND strategy_id = 'momentum' AND ws_15min_ts IS NOT NULL
       GROUP BY token`,
      [date]
    );
    last15StoredTs.clear();
    for (const r of rows) {
      const ms = new Date(r.mx).getTime();
      if (Number.isFinite(ms)) last15StoredTs.set(String(r.token), ms);
    }
    last15TsDate = date;
    console.log(`🕒 ws_15min alignment loaded: ${rows.length} tokens (${date})`);
  } catch (e) {
    console.error('ws_15min alignment load failed:', e.message);
  } finally {
    last15TsLoading = false;
  }
}

/* 60-min OHLC — exact same FIX A pattern as candle15, bucketed by the hourly
   block start (555=09:15, 615=10:15 … 855=14:15, 915=15:15 stub→15:30).
   Stored in ws_60min_* arrays (7 slots/day), ts = last minute of the block,
   same convention as ws_15min_ts. Columns are added by hand (SQL), not code. */
const candle60 = new Map();
const last60Close = new Map();
let last60FlushBucket = null;
let last60FlushDate = null;

function bucket60Start() {
  const ist = getIST();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins < 555 || mins >= 930) return null;
  return 555 + Math.floor((mins - 555) / 60) * 60;
}

/* restart guard: largest ws_60min_ts already stored per token */
const last60StoredTs = new Map();
let last60TsDate = null;
let last60TsLoading = false;

async function loadLast60TsFromDB(date) {
  try {
    const { rows } = await db.query(
      `SELECT token, MAX(t) AS mx
       FROM strategy_bs_snapshot, unnest(ws_60min_ts) AS t
       WHERE date = $1 AND strategy_id = 'momentum' AND ws_60min_ts IS NOT NULL
       GROUP BY token`,
      [date]
    );
    last60StoredTs.clear();
    for (const r of rows) {
      const ms = new Date(r.mx).getTime();
      if (Number.isFinite(ms)) last60StoredTs.set(String(r.token), ms);
    }
    last60TsDate = date;
    console.log(`🕒 ws_60min alignment loaded: ${rows.length} tokens (${date})`);
  } catch (e) {
    console.error('ws_60min alignment load failed:', e.message);
  } finally {
    last60TsLoading = false;
  }
}

// NEW: Quote-based first 15-min candle snapshot (09:15→09:30) — ORB source of truth
const first15Cache = new Map(); // token -> { o, h, l, c, v, ts, fetchedAt }

const chipList = new Map();
let chipDate = null;

let latestBreadth = { adv: 0, dec: 0 };
const firstMinuteRvol = new Map(); // For Bigplayer

async function loadBSCacheFromDB() {
  try {
    const p = getScreenerPhase();
    if (!p.date) return;
    
    const activeTokens = [...STOCKS.map(s => String(s.token)), ...INDEX_TOKENS];
    const { rows } = await db.query(
      `SELECT token, buy_qty, sell_qty, ltp, volume, day_open
       FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id=$2 AND token = ANY($3)`,
      [p.date, 'momentum', activeTokens]
    );
    for (const r of rows) {
      bsCache.set(String(r.token), {
        buyQty: r.buy_qty != null ? +r.buy_qty : null,
        sellQty: r.sell_qty != null ? +r.sell_qty : null,
        ltp: r.ltp != null ? +r.ltp : null,
        volume: r.volume != null ? +r.volume : null,
        dayOpen: r.day_open != null ? +r.day_open : null
      });
    }
    console.log(`💹 Loaded buy/sell for ${rows.length} tokens`);
  } catch (e) { console.error('BS cache load failed:', e.message); }
}

async function loadTodayWSClosesFromDB() {
  try {
    const today = getIST().toISOString().split('T')[0];
    const activeTokens = STOCKS.map(s => String(s.token));
    const { rows } = await db.query(
      `SELECT token, ws_1min_close, ws_1min_volume FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id='momentum' AND ws_1min_close IS NOT NULL
         AND token = ANY($2)`,
      [today, activeTokens]
    );
    wsTodayCloses.clear();
    wsTodayVols.clear();
    wsTodayHighs.clear();
    wsTodayLows.clear();
    prevCumVol.clear(); 

    for (const r of rows) {
      if (Array.isArray(r.ws_1min_close) && r.ws_1min_close.length > 0) {
        wsTodayCloses.set(String(r.token), r.ws_1min_close.map(c => +c));
        const vols = Array.isArray(r.ws_1min_volume) ? r.ws_1min_volume.map(v => +v || 0) : [];
        wsTodayVols.set(String(r.token), vols);
      }
    }
    console.log(`📊 WS today closes: ${wsTodayCloses.size} tokens`);
  } catch (e) { console.error('WS today closes load failed:', e.message); }
}

function computeVWAP(token) {
  const c = wsTodayCloses.get(String(token));
  const v = wsTodayVols.get(String(token));
  if (!c || !v || !c.length) return null;
  let pv = 0, vv = 0;
  for (let i = 0; i < c.length; i++) {
    const vol = v[i] || 0;
    pv += c[i] * vol;
    vv += vol;
  }
  return vv > 0 ? +(pv / vv).toFixed(2) : null;
}

/* ============================================================
   SECTION 4.6 — WS MINUTE-CLOSE SHADOW SAMPLER
   ============================================================ */
const lastLtpAt = new Map();
const lastWsVolume = new Map();
const tickMeta = new Map();      // token -> { open, prev } from first WS quote packet of the IST day
let tickMetaDate = null;
const lastWsAvg = new Map();
const vwapPV = new Map();
const vwapV = new Map();
let vwapDate = null;
const prevCumVol = new Map();
const prev5mCumVol = new Map(); // NEW: Tracks cumulative volume at the end of last 5m block
let wsMinuteKey = null;

async function flushWSMinuteClose(prevKey, prevTs, date) {
  const tokens = [], closes = [], minVols = [], minRvols = [];
  
  for (const s of STOCKS) {
    const token = String(s.token);
    const age = Date.now() - (lastLtpAt.get(token) || 0);
    let close = age < 75000 ? getCachedLTP(token) : null;
    if (close == null) close = bsCache.get(token)?.ltp ?? null;
    if (!Number.isFinite(close) || close <= 0) continue;

    const cumRaw = lastWsVolume.get(token) ?? bsCache.get(token)?.volume ?? null;
    const cum = (cumRaw != null && cumRaw > 0) ? cumRaw : null;
    
    const prev = prevCumVol.get(token) ?? 0;
    let mv = 0;
    if (cum != null) {
      if (cum >= prev) mv = cum - prev;
      else mv = cum; 
    }
    if (cum != null) prevCumVol.set(token, cum);
         
    const histAvg = avgVolume5D.get(token) || 0;
    const officialCumVol = cum || bsCache.get(token)?.volume || 0;
    const rvol = histAvg > 0 ? +(officialCumVol / histAvg).toFixed(2) : 0;

    tokens.push(token);
    closes.push(close);
    minVols.push(mv);
    minRvols.push(rvol);

    // Save the 1st minute RVOL to memory
    if (prevKey === '09:15') {
      firstMinuteRvol.set(token, rvol);
    }

    // REMOVED minVolRing logic entirely
  }
  if (!tokens.length) return;

  // --- NEW: Track 5-min OHLC ---
  for (const tk of tokens) {
    const close = closes[tokens.indexOf(tk)];
    const minHigh = currentMinHighs.get(tk) || close;
    const minLow = currentMinLows.get(tk) || close;

    if (!temp5MinOpen.has(tk)) temp5MinOpen.set(tk, close);
    const prevHigh = temp5MinHigh.get(tk) || minHigh;
    const prevLow = temp5MinLow.get(tk) || minLow;
    
    temp5MinHigh.set(tk, Math.max(prevHigh, minHigh));
    temp5MinLow.set(tk, Math.min(prevLow, minLow));
  }
  // -----------------------------

  const isFive = Number(prevKey.slice(3)) % 5 === 4;
  const tss = tokens.map(() => prevTs);
  
  // NEW: Calculate exact 5-min volume using Cumulative Volume Difference
  let vols5 = [];
  if (isFive) {
    vols5 = tokens.map((t, index) => {
      const cum = lastWsVolume.get(t) ?? bsCache.get(t)?.volume ?? null;
      const prev = prev5mCumVol.get(t) || 0;
      
      let vol = 0;
      if (cum !== null && cum > 0) {
        vol = cum - prev;
        prev5mCumVol.set(t, cum); // Save current cum for the next 5m block
      } else {
        // Fallback: If cumulative volume is missing, sum up the 1-min volumes!
        vol = minVols[index];
      }
      
      // Never return 0 if we have 1-min volume data
      return vol > 0 ? vol : (minVols[index] || 0);
    });
  }
  
  const vwaps = tokens.map(t => lastWsAvg.get(t) ?? 0);
  
  const opens5 = isFive ? tokens.map(t => temp5MinOpen.get(t)) : [];
  const highs5 = isFive ? tokens.map(t => temp5MinHigh.get(t)) : [];
  const lows5 = isFive ? tokens.map(t => temp5MinLow.get(t)) : [];
   
  try {
    await db.query(
      `UPDATE strategy_bs_snapshot AS s
       SET ws_1min_close  = COALESCE(s.ws_1min_close,  ARRAY[]::numeric[]) || v.c,
           ws_1min_ts     = COALESCE(s.ws_1min_ts,     ARRAY[]::timestamptz[]) || v.t,
           ws_1min_volume = COALESCE(s.ws_1min_volume, ARRAY[]::numeric[]) || v.vol,
           ws_1min_vwap   = COALESCE(s.ws_1min_vwap,   ARRAY[]::numeric[]) || v.w,
           ws_1min_rvol   = COALESCE(s.ws_1min_rvol,   ARRAY[]::numeric[]) || v.rvol
       FROM unnest($1::text[], $2::numeric[], $3::timestamptz[], $4::numeric[], $5::numeric[], $6::numeric[]) AS v(token, c, t, vol, w, rvol)
       WHERE s.date = $7 AND s.token = v.token AND s.strategy_id = 'momentum'`,
      [tokens, closes, tss, minVols, vwaps, minRvols, date]
    );
         if (isFive) {
      await db.query(
        `UPDATE strategy_bs_snapshot AS s
         SET ws_5min_open   = COALESCE(s.ws_5min_open,   ARRAY[]::numeric[]) || v.o,
             ws_5min_high   = COALESCE(s.ws_5min_high,   ARRAY[]::numeric[]) || v.h,
             ws_5min_low    = COALESCE(s.ws_5min_low,    ARRAY[]::numeric[]) || v.l,
             ws_5min_close  = COALESCE(s.ws_5min_close,  ARRAY[]::numeric[]) || v.c,
             ws_5min_ts     = COALESCE(s.ws_5min_ts,     ARRAY[]::timestamptz[]) || v.t,
             ws_5min_volume = COALESCE(s.ws_5min_volume, ARRAY[]::numeric[]) || v.vol
         FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[], $6::timestamptz[], $7::numeric[]) 
         AS v(token, o, h, l, c, t, vol)
         WHERE s.date = $8 AND s.token = v.token AND s.strategy_id = 'momentum'`,
        [tokens, opens5, highs5, lows5, closes, tss, vols5, date]
      );
      
      // --- ADD THIS BLOCK ---
      if (app.processBtst5mClose) {
        for (let i = 0; i < tokens.length; i++) {
          app.processBtst5mClose(tokens[i], closes[i], highs5[i]);
        }
      }
      // ----------------------

      // Clear the 5-min temp maps after saving
      for (const tk of tokens) {
        temp5MinOpen.delete(tk);
        temp5MinHigh.delete(tk);
        temp5MinLow.delete(tk);
      }
    }
     for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      const arr = wsTodayCloses.get(tk) || [];
      arr.push(closes[i]);
      wsTodayCloses.set(tk, arr);
      
      const va = wsTodayVols.get(tk) || [];
      va.push(minVols[i]);
      wsTodayVols.set(tk, va);

      const h = currentMinHighs.get(tk) ?? closes[i];
      const l = currentMinLows.get(tk) ?? closes[i];
      const arrH = wsTodayHighs.get(tk) || []; arrH.push(h); wsTodayHighs.set(tk, arrH);
      const arrL = wsTodayLows.get(tk) || []; arrL.push(l); wsTodayLows.set(tk, arrL);
      
      currentMinHighs.delete(tk);
      currentMinLows.delete(tk);
    }

    console.log(`🕐 WS minute-close: ${tokens.length} tokens @ ${prevKey}${isFive ? ' (5m)' : ''}`);
  } catch (e) { console.error('WS minute-close flush failed:', e.message); }
}

/* FIX A: Independent 15-Minute Flush — flushes EVERY completed block on each
   minute roll, keyed by its own block start. The old version only ran when
   the 1-second timer happened to observe a :14/:29/:44/:59 roll; a missed
   roll (event-loop stall / WS hiccup) silently merged two blocks into one
   candle and skipped a rule-check candle. Now a missed roll self-heals on
   the next minute: each block gets its own correct ts, nothing merges,
   nothing vanishes. Blocks with no ticks (true WS gap) emit a flat candle
   at the last known price so the arrays stay aligned (25 blocks/day). */
async function flush15MinClose(date) {
  const ist = getIST();
  const minsNow = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  if (last15FlushDate !== date) {          // new trading day -> fresh state
    last15FlushDate = date;
    last15FlushBucket = null;
    candle15.clear();
    last15Close.clear();
  }

  // alignment guard (see last15StoredTs): skip until the DB map is loaded
  if (last15TsDate !== date) {
    if (last15TsLoading) return;
    last15TsLoading = true;
    loadLast15TsFromDB(date);
    return;
  }

  const upTo = Math.min(915, minsNow - 15);            // last fully closed block
  if (upTo < 555) return;
  const from = last15FlushBucket == null ? 555 : last15FlushBucket + 15;
  if (from > upTo) return;
  const buckets = [];
  for (let b = from; b <= upTo; b += 15) buckets.push(b);

  // same "last minute of the block" ts convention as the old live flush
  const tsOf = (b) => {
    const d = new Date(ist);
    d.setUTCHours(Math.floor((b + 14) / 60), (b + 14) % 60, 0, 0);
    return d.toISOString().replace('Z', '+05:30');
  };
  const bMsOf = {};
  for (const b of buckets) bMsOf[b] = new Date(tsOf(b)).getTime();

  const tokens = [], opens = [], highs = [], lows = [], closes = [], vols = [], tss = [];
  const done = [];   // [token, bucketStart, close] — cleared only after the DB write succeeds

  for (const s of STOCKS) {
    const tk = String(s.token);
    const bm = candle15.get(tk);
    let prevClose = last15Close.get(tk)?.close ?? null;

    for (const b of buckets) {
      if (bMsOf[b] <= (last15StoredTs.get(tk) ?? 0)) continue;   // already stored (restart guard)
      const cd = bm && bm.get(b);
      let o, h, l, c, vol;
      if (cd) {
        o = cd.o; h = cd.h; l = cd.l; c = cd.c;
        vol = Math.max(0, (cd.vCum || cd.vBase) - cd.vBase);
      } else {
        // no ticks in this block (WS gap) -> flat candle at last known price
        const ref = prevClose ?? getCachedLTP(tk) ?? bsCache.get(tk)?.ltp ?? null;
        if (!(ref > 0)) continue;
        o = h = l = c = ref; vol = 0;
      }
      if (!(o > 0) || !(c > 0)) continue;

      tokens.push(tk);
      opens.push(o);
      highs.push(Math.max(o, h, l, c));
      lows.push(Math.min(o, h, l, c));
      closes.push(c);
      vols.push(vol);
      tss.push(tsOf(b));
      done.push([tk, b, c, bMsOf[b]]);
      prevClose = c;
    }
  }

  if (!tokens.length) return;

  try {
    await db.query(
      `UPDATE strategy_bs_snapshot AS s
       SET ws_15min_open   = COALESCE(s.ws_15min_open,   ARRAY[]::numeric[]) || v.o,
           ws_15min_high   = COALESCE(s.ws_15min_high,   ARRAY[]::numeric[]) || v.h,
           ws_15min_low    = COALESCE(s.ws_15min_low,    ARRAY[]::numeric[]) || v.l,
           ws_15min_close  = COALESCE(s.ws_15min_close,  ARRAY[]::numeric[]) || v.c,
           ws_15min_ts     = COALESCE(s.ws_15min_ts,     ARRAY[]::timestamptz[]) || v.t,
           ws_15min_volume = COALESCE(s.ws_15min_volume, ARRAY[]::numeric[]) || v.vol
       FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[], $6::timestamptz[], $7::numeric[]) 
       AS v(token, o, h, l, c, t, vol)
       WHERE s.date = $8 AND s.token = v.token AND s.strategy_id = 'momentum'`,
      [tokens, opens, highs, lows, closes, tss, vols, date]
    );

    console.log(`🕒 WS 15-min close saved: ${tokens.length} rows @ ${buckets.map(b => tsOf(b).slice(11, 16)).join(',')}`);

    // advance + clear ONLY after a successful write (a DB failure retries next minute)
    last15FlushBucket = upTo;
    for (const [tk, b, c, ms] of done) {
      const bm = candle15.get(tk);
      if (bm) bm.delete(b);
      last15Close.set(tk, { min: b, close: c });
      if (ms > (last15StoredTs.get(tk) ?? 0)) last15StoredTs.set(tk, ms);
    }
  } catch (e) {
    console.error('WS 15-min flush failed:', e.message);
  }
}

/* 60-min flush — exact mirror of flush15MinClose: writes only hourly blocks
   that FULLY closed since its last run (missed rolls self-heal), flat-fills
   WS-gap blocks at the last known price, restart-safe via last60StoredTs.
   The last block (15:15→15:30) is a 15-min stub, flushed at/after 15:30. */
async function flush60MinClose(date) {
  const ist = getIST();
  const minsNow = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  if (last60FlushDate !== date) {          // new trading day -> fresh state
    last60FlushDate = date;
    last60FlushBucket = null;
    candle60.clear();
    last60Close.clear();
  }

  // alignment guard (see last60StoredTs): skip until the DB map is loaded
  if (last60TsDate !== date) {
    if (last60TsLoading) return;
    last60TsLoading = true;
    loadLast60TsFromDB(date);
    return;
  }

  let upTo = Math.min(855, minsNow - 60);  // full hourly blocks: 555..855
  if (minsNow >= 930) upTo = 915;          // 15:15→15:30 stub once the session is over
  if (upTo < 555) return;
  const from = last60FlushBucket == null ? 555 : last60FlushBucket + 60;
  if (from > upTo) return;
  const buckets = [];
  for (let b = from; b <= upTo; b += 60) buckets.push(b);

  // same "last minute of the block" ts convention as ws_15min (stub ends 15:29)
  const tsOf = (b) => {
    const d = new Date(ist);
    const end = Math.min(b + 59, 929);
    d.setUTCHours(Math.floor(end / 60), end % 60, 0, 0);
    return d.toISOString().replace('Z', '+05:30');
  };
  const bMsOf = {};
  for (const b of buckets) bMsOf[b] = new Date(tsOf(b)).getTime();

  const tokens = [], opens = [], highs = [], lows = [], closes = [], vols = [], tss = [];
  const done = [];   // [token, bucketStart, close, tsMs] — cleared only after the DB write succeeds

  for (const s of STOCKS) {
    const tk = String(s.token);
    const bm = candle60.get(tk);
    let prevClose = last60Close.get(tk)?.close ?? null;

    for (const b of buckets) {
      if (bMsOf[b] <= (last60StoredTs.get(tk) ?? 0)) continue;   // already stored (restart guard)
      const cd = bm && bm.get(b);
      let o, h, l, c, vol;
      if (cd) {
        o = cd.o; h = cd.h; l = cd.l; c = cd.c;
        vol = Math.max(0, (cd.vCum || cd.vBase) - cd.vBase);
      } else {
        // no ticks in this block (WS gap) -> flat candle at last known price
        const ref = prevClose ?? getCachedLTP(tk) ?? bsCache.get(tk)?.ltp ?? null;
        if (!(ref > 0)) continue;
        o = h = l = c = ref; vol = 0;
      }
      if (!(o > 0) || !(c > 0)) continue;

      tokens.push(tk);
      opens.push(o);
      highs.push(Math.max(o, h, l, c));
      lows.push(Math.min(o, h, l, c));
      closes.push(c);
      vols.push(vol);
      tss.push(tsOf(b));
      done.push([tk, b, c, bMsOf[b]]);
      prevClose = c;
    }
  }

  if (!tokens.length) return;

  try {
    await db.query(
      `UPDATE strategy_bs_snapshot AS s
       SET ws_60min_open   = COALESCE(s.ws_60min_open,   ARRAY[]::numeric[]) || v.o,
           ws_60min_high   = COALESCE(s.ws_60min_high,   ARRAY[]::numeric[]) || v.h,
           ws_60min_low    = COALESCE(s.ws_60min_low,    ARRAY[]::numeric[]) || v.l,
           ws_60min_close  = COALESCE(s.ws_60min_close,  ARRAY[]::numeric[]) || v.c,
           ws_60min_ts     = COALESCE(s.ws_60min_ts,     ARRAY[]::timestamptz[]) || v.t,
           ws_60min_volume = COALESCE(s.ws_60min_volume, ARRAY[]::numeric[]) || v.vol
       FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[], $6::timestamptz[], $7::numeric[])
       AS v(token, o, h, l, c, t, vol)
       WHERE s.date = $8 AND s.token = v.token AND s.strategy_id = 'momentum'`,
      [tokens, opens, highs, lows, closes, tss, vols, date]
    );

    console.log(`🕒 WS 60-min close saved: ${tokens.length} rows @ ${buckets.map(b => tsOf(b).slice(11, 16)).join(',')}`);

    // advance + clear ONLY after a successful write (a DB failure retries next minute)
    last60FlushBucket = upTo;
    for (const [tk, b, c, ms] of done) {
      const bm = candle60.get(tk);
      if (bm) bm.delete(b);
      last60Close.set(tk, { min: b, close: c });
      if (ms > (last60StoredTs.get(tk) ?? 0)) last60StoredTs.set(tk, ms);
    }
  } catch (e) {
    console.error('WS 60-min flush failed:', e.message);
  }
}

setInterval(() => {
   
  const ist = getIST();
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  const key = `${hh}:${mm}`;

  if (wsMinuteKey === null) { wsMinuteKey = key; return; }
  if (key === wsMinuteKey) return;

  const prevKey = wsMinuteKey;
  wsMinuteKey = key;

  if (!isTradingDay(ist)) return;
  const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  if (secs < 9 * 3600 + 15 * 60 || secs > 15 * 3600 + 31 * 60) return;

  const d = new Date(ist);
  d.setUTCMinutes(d.getUTCMinutes() - 1);
  d.setUTCSeconds(0, 0);
  const prevTs = d.toISOString().replace('Z', '+05:30');
  const date = ist.toISOString().split('T')[0];

  flushWSMinuteClose(prevKey, prevTs, date).catch(() => {});

  /* FIX A: flush on EVERY minute roll (not only when a :14/:29/:44/:59 roll
     is observed). flush15MinClose writes only blocks that actually completed
     since its last run, so a missed roll can no longer drop or merge a candle. */
  flush15MinClose(date).catch(() => {});
  flush60MinClose(date).catch(() => {});
}, 1000);

/* ============================================================
   SECTION 4.65 — FIRST 15-MIN CANDLE VIA getQuote (ORB source of truth)
   ------------------------------------------------------------
   At 09:30 the FULL-mode quote's day-so-far OHLC + cumulative volume
   IS the 09:15→09:30 candle (day-so-far == first candle). Saved in
   dedicated first15_* columns so source is never ambiguous:
     first15_*   = getQuote snapshot (broker-official, WS-gap-proof)
     ws_15min_*  = WebSocket tick pipeline (untouched, incl. fifteen.js)
   Accepted: sweep takes ~6-10s (10 batches × 400ms) — later batches'
   H/L/C/V may include a few post-09:30 ticks. Open is exact (official
   day open). Window guard refuses late runs so a day-to-date snapshot
   can never be stored as the first candle.
   ============================================================ */

const FIRST15_TOKENS = [...STOCKS.map(s => String(s.token)), ...INDEX_TOKENS];

async function ensureFirst15Columns() {
  try {
    await db.query(`ALTER TABLE strategy_bs_snapshot
      ADD COLUMN IF NOT EXISTS first15_open       numeric,
      ADD COLUMN IF NOT EXISTS first15_high       numeric,
      ADD COLUMN IF NOT EXISTS first15_low        numeric,
      ADD COLUMN IF NOT EXISTS first15_close      numeric,
      ADD COLUMN IF NOT EXISTS first15_volume     numeric,
      ADD COLUMN IF NOT EXISTS first15_ts         timestamptz,
      ADD COLUMN IF NOT EXISTS first15_fetched_at timestamptz`);
    console.log('🧱 first15_* columns ready');
  } catch (e) { console.error('first15 columns ensure failed:', e.message); }
}

async function fetchFirst15Candle({ silent = false, allowLate = false } = {}) {
  const ist = getIST();
  if (!isTradingDay(ist)) { if (!silent) console.log('🕘 first15: non-trading day — skip'); return 0; }

  const p = getScreenerPhase();
  if (p.phase !== 'ready') { if (!silent) console.log('🕘 first15: phase not ready — skip'); return 0; }

  const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  const winStart = 9 * 3600 + 30 * 60, winEnd = 9 * 3600 + 33 * 60;
  if (!allowLate && (secs < winStart || secs > winEnd)) {
    if (!silent) console.warn('🕘 first15: outside 09:30–09:33 window — refusing (quote H/L/V would be day-to-date, not candle #1). Pass allowLate:true to force.');
    return 0;
  }

  const date = p.date;
  const candleTs = `${date}T09:15:00.000+05:30`;
  const fetchedAt = new Date();

  const quotes = await fetchQuotesForTokens(FIRST15_TOKENS); // Angel_Quote.js — FULL mode, 50/batch
  if (!quotes || !quotes.length) { console.error('🕘 first15: quote API returned 0 — nothing saved'); return 0; }

  const tokens = [], syms = [], os = [], hs = [], ls = [], cs = [], vs = [];
  for (const q of quotes) {
    const tk = String(q.token);
    const o = +q.open, h = +q.high, l = +q.low, c = +q.ltp, v = +q.volume || 0;
    if (!(o > 0) || !(h > 0) || !(l > 0) || !(c > 0) || h < l) continue; // halted / no trades yet

    first15Cache.set(tk, { o, h, l, c, v, ts: candleTs, fetchedAt });
    tokens.push(tk);
    syms.push(SYM_BY_TOKEN[tk] || INDEX_SYMS[tk] || '?');
    os.push(o); hs.push(h); ls.push(l); cs.push(c); vs.push(v);
  }
  if (!tokens.length) { console.error('🕘 first15: no valid quotes — nothing saved'); return 0; }

  try {
    await db.query(
      `INSERT INTO strategy_bs_snapshot AS s (
           date, sym, token, strategy_id,
           first15_open, first15_high, first15_low, first15_close, first15_volume,
           first15_ts, first15_fetched_at
         )
       SELECT $1, v.sym, v.token, 'momentum',
              v.o, v.h, v.l, v.c, v.vol, $9::timestamptz, $10::timestamptz
       FROM unnest(
         $2::text[], $3::text[], $4::numeric[], $5::numeric[],
         $6::numeric[], $7::numeric[], $8::numeric[]
       ) AS v(token, sym, o, h, l, c, vol)
       ON CONFLICT (date, token, strategy_id) DO UPDATE SET
         first15_open      = EXCLUDED.first15_open,
         first15_high      = EXCLUDED.first15_high,
         first15_low       = EXCLUDED.first15_low,
         first15_close     = EXCLUDED.first15_close,
         first15_volume    = EXCLUDED.first15_volume,
         first15_ts        = EXCLUDED.first15_ts,
         first15_fetched_at= EXCLUDED.first15_fetched_at`,
      [date, tokens, syms, os, hs, ls, cs, vs, candleTs, fetchedAt]
    );
    const driftSec = Math.round((getIST().getTime() - Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 9, 30, 0)) / 1000);
    console.log(`🕘 first15 snapshot saved: ${tokens.length}/${FIRST15_TOKENS.length} tokens (${driftSec}s past 09:30 IST)`);
  } catch (e) {
    console.error('🕘 first15 DB save failed:', e.message);
    return 0;
  }
  return tokens.length;
}

/* boot/restart recovery — restore today's snapshot from DB (quote values are
   no longer the first candle after 09:33, so we NEVER re-fetch late) */
async function loadFirst15FromDB(date) {
  try {
    const { rows } = await db.query(
      `SELECT token, first15_open, first15_high, first15_low, first15_close,
              first15_volume, first15_ts, first15_fetched_at
       FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id='momentum' AND first15_close IS NOT NULL`,
      [date]
    );
    first15Cache.clear();
    for (const r of rows) {
      first15Cache.set(String(r.token), {
        o: +r.first15_open, h: +r.first15_high, l: +r.first15_low,
        c: +r.first15_close, v: +r.first15_volume || 0,
        ts: r.first15_ts, fetchedAt: r.first15_fetched_at, fromDb: true
      });
    }
    if (rows.length) console.log(`🕘 first15 restored from DB: ${rows.length} tokens (${date})`);
    return rows.length;
  } catch (e) { console.error('first15 DB restore failed:', e.message); return 0; }
}

function scheduleFirst15Fetch() {
  const ms = msUntil(9, 30) + 1500; // fire ~09:30:01.5 IST
  console.log(`⏰ Next first-15-min quote snapshot in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    let n = 0;
    try { n = await fetchFirst15Candle(); } catch (e) { console.error('first15 snapshot failed:', e.message); }
    if (!n && isTradingDay(getIST())) { // one retry for session/rate hiccups (stays inside 09:30–09:33 guard; refuses after it)
      console.warn('🕘 first15: retrying in 60s…');
      setTimeout(() => fetchFirst15Candle({ silent: true })
        .catch(e => console.error('first15 retry failed:', e.message)), 60000);
    }
    scheduleFirst15Fetch();
  }, ms);
}

// engines/ORB read the authoritative first candle synchronously (same app.* pattern as isDynToken)
app.getFirst15 = (t) => first15Cache.get(String(t)) ?? null;

/* ============================================================
   SECTION 4.65b — FIRST 1-HOUR CANDLE VIA getQuote (09:15→10:15)
   ------------------------------------------------------------
   Same trick as first15: at 10:15 the FULL-mode quote's day-so-far
   OHLC + cumulative volume IS the 09:15→10:15 candle, because it is
   the first hour of the session — no WS ticks, no candle API.
   Stored in dedicated first60_* columns so source is never ambiguous.
   Window guard 10:15–10:18 refuses late runs: after that the quote
   H/L/V spans more than the first hour and would poison the candle.
   first60_ts = the candle's CLOSE boundary (10:15), matching the q15
   slot labelling; first15_ts keeps its own start-time convention.
   ============================================================ */

const first60Cache = new Map(); // token -> { o, h, l, c, v, ts, fetchedAt }

async function ensureFirst60Columns() {
  try {
    await db.query(`ALTER TABLE strategy_bs_snapshot
      ADD COLUMN IF NOT EXISTS first60_open       numeric,
      ADD COLUMN IF NOT EXISTS first60_high       numeric,
      ADD COLUMN IF NOT EXISTS first60_low        numeric,
      ADD COLUMN IF NOT EXISTS first60_close      numeric,
      ADD COLUMN IF NOT EXISTS first60_volume     numeric,
      ADD COLUMN IF NOT EXISTS first60_ts         timestamptz,
      ADD COLUMN IF NOT EXISTS first60_fetched_at timestamptz`);
    console.log('🧱 first60_* columns ready');
  } catch (e) { console.error('first60 columns ensure failed:', e.message); }
}

async function fetchFirst60Candle({ silent = false, allowLate = false } = {}) {
  const ist = getIST();
  if (!isTradingDay(ist)) { if (!silent) console.log('🕘 first60: non-trading day — skip'); return 0; }

  const p = getScreenerPhase();
  if (p.phase !== 'ready') { if (!silent) console.log('🕘 first60: phase not ready — skip'); return 0; }

  const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  const winStart = 10 * 3600 + 15 * 60, winEnd = 10 * 3600 + 18 * 60;
  if (!allowLate && (secs < winStart || secs > winEnd)) {
    if (!silent) console.warn('🕘 first60: outside 10:15–10:18 window — refusing (quote H/L/V would span more than the first hour). Pass allowLate:true to force.');
    return 0;
  }

  const date = p.date;
  const candleTs = `${date}T10:15:00.000+05:30`;
  const fetchedAt = new Date();

  const quotes = await fetchQuotesForTokens(FIRST15_TOKENS); // same universe as first15
  if (!quotes || !quotes.length) { console.error('🕘 first60: quote API returned 0 — nothing saved'); return 0; }

  const tokens = [], syms = [], os = [], hs = [], ls = [], cs = [], vs = [];
  for (const q of quotes) {
    const tk = String(q.token);
    const o = +q.open, h = +q.high, l = +q.low, c = +q.ltp, v = +q.volume || 0;
    if (!(o > 0) || !(h > 0) || !(l > 0) || !(c > 0) || h < l) continue; // halted / no trades yet

    first60Cache.set(tk, { o, h, l, c, v, ts: candleTs, fetchedAt });
    tokens.push(tk);
    syms.push(SYM_BY_TOKEN[tk] || INDEX_SYMS[tk] || '?');
    os.push(o); hs.push(h); ls.push(l); cs.push(c); vs.push(v);
  }
  if (!tokens.length) { console.error('🕘 first60: no valid quotes — nothing saved'); return 0; }

  try {
    await db.query(
      `INSERT INTO strategy_bs_snapshot AS s (
           date, sym, token, strategy_id,
           first60_open, first60_high, first60_low, first60_close, first60_volume,
           first60_ts, first60_fetched_at
         )
       SELECT $1, v.sym, v.token, 'momentum',
              v.o, v.h, v.l, v.c, v.vol, $9::timestamptz, $10::timestamptz
       FROM unnest(
         $2::text[], $3::text[], $4::numeric[], $5::numeric[],
         $6::numeric[], $7::numeric[], $8::numeric[]
       ) AS v(token, sym, o, h, l, c, vol)
       ON CONFLICT (date, token, strategy_id) DO UPDATE SET
         first60_open       = EXCLUDED.first60_open,
         first60_high       = EXCLUDED.first60_high,
         first60_low        = EXCLUDED.first60_low,
         first60_close      = EXCLUDED.first60_close,
         first60_volume     = EXCLUDED.first60_volume,
         first60_ts         = EXCLUDED.first60_ts,
         first60_fetched_at = EXCLUDED.first60_fetched_at`,
      [date, tokens, syms, os, hs, ls, cs, vs, candleTs, fetchedAt]
    );
    const driftSec = Math.round((getIST().getTime() - Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 10, 15, 0)) / 1000);
    console.log(`🕘 first60 snapshot saved: ${tokens.length}/${FIRST15_TOKENS.length} tokens (${driftSec}s past 10:15 IST)`);
  } catch (e) {
    console.error('🕘 first60 DB save failed:', e.message);
    return 0;
  }
  return tokens.length;
}

/* boot/restart recovery — restore today's snapshot from DB (quote values are
   no longer the first hour after 10:18, so we NEVER re-fetch late) */
async function loadFirst60FromDB(date) {
  try {
    const { rows } = await db.query(
      `SELECT token, first60_open, first60_high, first60_low, first60_close,
              first60_volume, first60_ts, first60_fetched_at
       FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id='momentum' AND first60_close IS NOT NULL`,
      [date]
    );
    first60Cache.clear();
    for (const r of rows) {
      first60Cache.set(String(r.token), {
        o: +r.first60_open, h: +r.first60_high, l: +r.first60_low,
        c: +r.first60_close, v: +r.first60_volume || 0,
        ts: r.first60_ts, fetchedAt: r.first60_fetched_at, fromDb: true
      });
    }
    if (rows.length) console.log(`🕘 first60 restored from DB: ${rows.length} tokens (${date})`);
    return rows.length;
  } catch (e) { console.error('first60 DB restore failed:', e.message); return 0; }
}

function scheduleFirst60Fetch() {
  const ms = msUntil(10, 15) + 1500; // fire ~10:15:01.5 IST
  console.log(`⏰ Next first-1-hour quote snapshot in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    let n = 0;
    try { n = await fetchFirst60Candle(); } catch (e) { console.error('first60 snapshot failed:', e.message); }
    if (!n && isTradingDay(getIST())) { // one retry for session/rate hiccups (stays inside 10:15–10:18 guard; refuses after it)
      console.warn('🕘 first60: retrying in 60s…');
      setTimeout(() => fetchFirst60Candle({ silent: true })
        .catch(e => console.error('first60 retry failed:', e.message)), 60000);
    }
    scheduleFirst60Fetch();
  }, ms);
}

app.getFirst60 = (t) => first60Cache.get(String(t)) ?? null;

/* ============================================================
   SECTION 4.66 — QUOTE-GRADE 15-MIN BOUNDARY CLOSES (q15_*)
   ------------------------------------------------------------
   One getQuote FULL snapshot at every 15-min boundary (09:45 … 15:30).
   q15_close[i] = broker LTP at that boundary = that candle's TRUE close
   (candle open = previous boundary LTP, per-candle volume = volume delta),
   so the ORB funnel no longer depends on WS tick continuity.
   A stock that closes outside the range / below mid / breaks the high is
   terminal for the day (q15_flag) and leaves the fetch pool → the pool
   shrinks every round instead of re-fetching all ~500 tokens 21x.
   Same table, 5 new columns; ws_15min_* stays untouched as fallback.
   ============================================================ */
const Q15_DEPS = {
  db,
  STOCKS,
  SYM_BY_TOKEN,
  getIST,
  isTradingDay,
  fetchQuotesForTokens,
  getFirst15: (t) => first15Cache.get(String(t)) ?? null,
  auth,
  adminOnly
};
app.getQ15 = getQ15;                                  // { c, v, a, f } arrays per token

/* ============================================================
   SECTION 4.7 — MARGIN SERVICE INTEGRATION
   ============================================================ */
function getBrokerSession(broker) {
  if (broker !== 'angelone') return null;
  const jwt = getJwtREST();
  if (!jwt) return null;
  return {
    jwt,
    apiKey: process.env.ANGEL_API_KEY,
    clientCode: process.env.ANGEL_CLIENT_ID
  };
}

function buildLtpMap() {
  const map = {};
  for (const s of STOCKS) {
    const t = String(s.token);
    const ltp = getCachedLTP(t) ?? bsCache.get(t)?.ltp ?? null;
    if (ltp && ltp > 0) map[t] = ltp;
  }
  return map;
}

async function maybeRefreshMargins(broker = 'angelone', { force = false } = {}) {
  let markerAge = null;
  try {
    const { rows } = await db.query(`SELECT value FROM kv_store WHERE key = $1`, ['margin_refresh_' + broker]);
    if (rows.length) markerAge = Date.now() - new Date(rows[0].value).getTime();
  } catch {}
  let cacheOk = false;
  for (let i = 0; i < 20 && !cacheOk; i++) {
    if (STOCKS[i]) cacheOk = !!getMarginInfo(broker, String(STOCKS[i].token));
  }
  if (!force) {
    if (cacheOk && markerAge === null) {
      await db.query(
        `INSERT INTO kv_store (key, value) VALUES ($1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = kv_store.value`,
        ['margin_refresh_' + broker]
      ).catch(() => {});
      return;
    }
    if (markerAge !== null && markerAge < 7 * 24 * 3600 * 1000) return;
    if (!shouldRefresh(broker)) return;
  }
  const ltpMap = buildLtpMap();
  if (!Object.keys(ltpMap).length) {
    console.log(`📊 Margin refresh [${broker}]: skipped (no LTPs yet)`);
    return;
  }
  await refreshMargins(broker, STOCKS, ltpMap);
  await db.query(
    `INSERT INTO kv_store (key, value) VALUES ($1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = NOW()`,
    ['margin_refresh_' + broker]
  ).catch(() => {});
  console.log(`📊 Margin refreshed [${broker}] — agla auto refresh 7 din baad`);
}

/* ============================================================
   SECTION 5 — WEBSOCKET + SSE + BATCHED LTP
   ============================================================ */
let wsStarted = false;
let depthStarted = false;
const depthCache = new Map();
const depthSec = new Map();
let depthPend = new Map();
let depthTimer = null;
let lastDepthPacket = 0;
let depthPktCount = 0;
let depthRestarts = 0;
let depthWatchdog = null;

const activeDepthTokens = new Set();
setInterval(() => {
  if (activeDepthTokens.size > 0) {
    const total = getDepthStatus().tokenCount || 300;
    console.log(`🧿 Depth Active: ${activeDepthTokens.size} / ${total} tokens`);
    activeDepthTokens.clear();
  }
}, 10000);

const sseClients = new Set();
let ssePending = new Map();
let sseFlushTimer = null;

function sseSend(payload) {
  for (const c of sseClients) {
    try { c.res.write(payload); } catch { sseClients.delete(c); }
  }
}

const ssePendingVwap = new Map();
const ssePendingPrevClose = new Map();

function updateMarketBreadth() {
  let adv = 0, dec = 0;
  for (const s of STOCKS) {
    const token = String(s.token);
    const ltp = getCachedLTP(token) || bsCache.get(token)?.ltp;
    const pc = prevCloseCache.get(token);
    if (ltp && pc && pc > 0) {
      if (ltp > pc) adv++;
      else if (ltp < pc) dec++;
    }
  }
  latestBreadth = { adv, dec };
}

function broadcastLTP(token, ltp) {
  if (!sseClients.size) return;
  ssePending.set(String(token), ltp);
  const vw = lastWsAvg.get(String(token));
  if (vw != null) ssePendingVwap.set(String(token), vw);
  
  const pc = prevCloseCache.get(String(token));
  if (pc != null) ssePendingPrevClose.set(String(token), pc);

  if (sseFlushTimer) return;
  sseFlushTimer = setTimeout(() => {
    sseFlushTimer = null;
    if (!ssePending.size) return;
    const payload = `data: ${JSON.stringify({
      type: 'ltp',
      ticks: Object.fromEntries(ssePending),
      vwaps: Object.fromEntries(ssePendingVwap),
      prevCloses: Object.fromEntries(ssePendingPrevClose),
      breadth: latestBreadth
    })}\n\n`;
    ssePending.clear();
    ssePendingVwap.clear();
    ssePendingPrevClose.clear();
    sseSend(payload);
  }, 50);
}

function broadcastBS(fetchedAt) {
  if (!sseClients.size) return;
  sseSend(`data: ${JSON.stringify({
    type: 'bs', fetchedAt,
    bs: Object.fromEntries([...bsCache.entries()].map(([t, v]) => {
      const lev = getLeverage('angelone', t);
      const wsV = (wsTodayVols.get(t) || []).reduce((a, b) => a + (+b || 0), 0);
      const eodV = lastEodVolume.get(t) > 0 ? lastEodVolume.get(t) : null;
      const volV = (v.volume > 0 ? +v.volume : (wsV > 0 ? wsV : eodV));
      return [t, {
        buyQty: v.buyQty, sellQty: v.sellQty, ltp: v.ltp,
        volume: volV,
        rvol: volV && avgVolume5D.get(t) ? +(volV / avgVolume5D.get(t)).toFixed(1) : null,
        dayOpen: v.dayOpen ?? null,
        leverage: lev ?? null,
        marginPerShare: lev && v.ltp ? +(v.ltp / lev).toFixed(4) : null,
        prevClose: prevCloseCache.get(t) ?? null
      }];
    }))
  })}\n\n`);
}

function broadcastChip() {
  if (!sseClients.size) return;
  sseSend(`data: ${JSON.stringify({ type: 'chip', chips: [...chipList.values()] })}\n\n`);
}

function handleTick(token, ltp, tickMs, extra) {
  if (!Number.isFinite(ltp) || ltp < 1 || ltp > 1000000) return;
  
  const tk = String(token);

  /* ── STEP 6 (2026-12-16) — DYNAMIC catalog symbols = LTP ONLY ──────────
     Subscribed for live price + direct-buy. Deliberately skipped:
       ✗ 1-min / 15-min candle Maps   ✗ VWAP accumulators   ✗ BTST engine
     Still running (must not break):
       ✓ LTP cache  ✓ SSE broadcast  ✓ position P&L  ✓ watchlist trigger engine
     DB stays clean because flushWSMinuteClose()/flush15MinClose() iterate STOCKS
     only and a dynamic token is never in STOCKS. Index path left untouched. */
  if (isDynToken(tk) && !INDEX_TOKENS.includes(tk)) {
    setCachedLTP(token, ltp);
    broadcastLTP(token, ltp);
    lastLtpAt.set(tk, Date.now());
    onTickPos(token, ltp);
    if (app.processWatchlistTick) app.processWatchlistTick(token, ltp);
    return;
  }
  if (!currentMinHighs.has(tk) || ltp > currentMinHighs.get(tk)) currentMinHighs.set(tk, ltp);
  if (!currentMinLows.has(tk) || ltp < currentMinLows.get(tk)) currentMinLows.set(tk, ltp);

  /* FIX A: 15-min OHLC bucketed by the CURRENT 15-min block. The block OPEN
     is seeded once from the last known price at the boundary (previous
     block's close), never from this tick — first-tick-as-open was storing
     day-low/day-high prints as "open". First block of the day (09:15) has
     no previous close, so its open = first tick received there. */
  const b15 = bucket15Start();
  if (b15 != null) {
    let bm = candle15.get(tk);
    if (!bm) { bm = new Map(); candle15.set(tk, bm); }
    let cd = bm.get(b15);
    if (!cd) {
      let seed = null;
      if (b15 === 555) seed = ltp;
      else {
        let bestK = -1;
        for (const [k, v] of bm) if (k < b15 && k > bestK) { bestK = k; seed = v.c; }
        if (seed == null) seed = last15Close.get(tk)?.close ?? getCachedLTP(tk) ?? ltp;
      }
      const v0 = lastWsVolume.get(tk) ?? bsCache.get(tk)?.volume ?? 0;
      const ev = extra && Number.isFinite(extra.volume) && extra.volume > 0 ? extra.volume : v0;
      cd = { o: seed, h: Math.max(seed, ltp), l: Math.min(seed, ltp), c: ltp, vBase: v0, vCum: ev };
      bm.set(b15, cd);
    }
    if (ltp > cd.h) cd.h = ltp;
    if (ltp < cd.l) cd.l = ltp;
    cd.c = ltp;
    if (extra && Number.isFinite(extra.volume) && extra.volume > 0) cd.vCum = extra.volume;
  }

  /* 60-min OHLC — same bucketing/seed logic as the 15-min block above:
     block OPEN seeded from the last known price at the hour boundary,
     never from this tick; last block 15:15→15:30 is a 15-min stub. */
  const b60 = bucket60Start();
  if (b60 != null) {
    let bm = candle60.get(tk);
    if (!bm) { bm = new Map(); candle60.set(tk, bm); }
    let cd = bm.get(b60);
    if (!cd) {
      let seed = null;
      if (b60 === 555) seed = ltp;
      else {
        let bestK = -1;
        for (const [k, v] of bm) if (k < b60 && k > bestK) { bestK = k; seed = v.c; }
        if (seed == null) seed = last60Close.get(tk)?.close ?? getCachedLTP(tk) ?? ltp;
      }
      const v0 = lastWsVolume.get(tk) ?? bsCache.get(tk)?.volume ?? 0;
      const ev = extra && Number.isFinite(extra.volume) && extra.volume > 0 ? extra.volume : v0;
      cd = { o: seed, h: Math.max(seed, ltp), l: Math.min(seed, ltp), c: ltp, vBase: v0, vCum: ev };
      bm.set(b60, cd);
    }
    if (ltp > cd.h) cd.h = ltp;
    if (ltp < cd.l) cd.l = ltp;
    cd.c = ltp;
    if (extra && Number.isFinite(extra.volume) && extra.volume > 0) cd.vCum = extra.volume;
  }
   
  if (extra && Number.isFinite(extra.volume) && extra.volume > 0) {
    const today = getIST().toISOString().split('T')[0];
    if (vwapDate !== today) { vwapPV.clear(); vwapV.clear(); vwapDate = today; }
    const prevVol = lastWsVolume.get(tk);
    const dv = prevVol == null ? extra.volume : (extra.volume - prevVol);
    lastWsVolume.set(tk, extra.volume);
    if (dv > 0) {
      vwapPV.set(tk, (vwapPV.get(tk) || 0) + ltp * dv);
      vwapV.set(tk, (vwapV.get(tk) || 0) + dv);
      const vv = vwapV.get(tk);
      if (vv > 0) lastWsAvg.set(tk, +((vwapPV.get(tk)) / vv).toFixed(2));
    }
  }

  // Capture today's open + prev close from the Angel quote packet (first tick wins).
  // realSectors' local builder reads these instead of the TradingView scan.
  if (extra) {
    const day = getIST().toISOString().slice(0, 10);
    if (tickMetaDate !== day) { tickMeta.clear(); tickMetaDate = day; }
    if (!tickMeta.has(tk)) {
      const o = Number(extra.open), c = Number(extra.close);
      if (o > 0 || c > 0) tickMeta.set(tk, { open: o > 0 ? o : null, prev: c > 0 ? c : null });
    }
  }

  if (INDEX_TOKENS.includes(String(token))) {
    setCachedLTP(token, ltp);
    broadcastLTP(token, ltp);
    return;
  }

  setCachedLTP(token, ltp);
  broadcastLTP(token, ltp);
  lastLtpAt.set(String(token), Date.now());
  onTickPos(token, ltp);
  
  // Send tick to BTST Engine
  if (app.processBtstTick) app.processBtstTick(token, ltp); 
  
  // Send tick to Watchlist Engine
  if (app.processWatchlistTick) app.processWatchlistTick(token, ltp);
}

function startWebSocketForReadyPhase() {
  if (wsStarted) return;
  if (!shouldStartWS()) return;

  const restSession = getSessionStatusREST();
  let feedToken = restSession.loggedIn ? getFeedTokenREST() : getFeedTokenQuote();
  
  if (!feedToken) { 
    console.log('⚠️  WS skipped — no feed token. Attempting re-login in 2s...'); 
    setTimeout(async () => {
      try {
        await loginREST();
        console.log('✅ WS Re-login successful, starting WS...');
        startWebSocketForReadyPhase();
      } catch(e) { console.error('WS relogin failed:', e.message); }
    }, 2000);
    return; 
  }

  const tokens = [...STOCKS.map(s => String(s.token)), ...INDEX_TOKENS];
  try {
    startWS({
      apiKey: process.env.ANGEL_API_KEY,
      clientCode: process.env.ANGEL_CLIENT_ID,
      feedToken, tokens, onTick: handleTick,
      onDisconnect: async (gapStart, gapEnd) => {
        console.log(`🔁 WS gap ${Math.round((gapEnd - gapStart) / 1000)}s — reconnecting`);
      }
    });
    wsStarted = true;
    console.log(`🔌 WS started for ${tokens.length} tokens`);

    if (String(process.env.DEPTH_LIVE || 'true') === 'true' && !depthStarted) {
      depthStarted = true;
      setTimeout(() => startDepthLive(feedToken), 45000);
      console.log('🧿 Depth engine scheduled (45s delay)');
    }
  } catch (e) { 
    console.error('WS start failed:', e.message); 
  }
}

function stopWebSocketIfNeeded() {
  if (!wsStarted) return;
  if (!shouldStartWS()) return;

  stopWS();
  wsStarted = false;
  console.log('🔌 WS stopped');
}

setInterval(() => {
  if (shouldStartWS()) startWebSocketForReadyPhase();
  else stopWebSocketIfNeeded();
}, 5 * 1000);

/* ============================================================
   SECTION 5.9 — DEPTH ENGINE
   ============================================================ */
function onDepthPacket(d) {
  if (d.buyQty == null || d.sellQty == null) return;
  lastDepthPacket = Date.now();
  depthPktCount++;
  depthCache.set(d.token, d);

  if (d.shouldValidate) {
    activeDepthTokens.add(d.token);
  }

  const tot = (d.buyQty || 0) + (d.sellQty || 0);
  const r = tot > 0 ? d.buyQty / tot : 0.5;
  const secKey = Math.floor(Date.now() / 1000);
  let arr = depthSec.get(d.token);
  if (!arr) { arr = []; depthSec.set(d.token, arr); }
  if (!arr.length || arr[arr.length - 1].sec !== secKey) {
    arr.push({ sec: secKey, r });
    if (arr.length > 60) arr.shift();
  } else {
    arr[arr.length - 1].r = r;
  }

  broadcastDepth(d.token, d, r);
}

function broadcastDepth(token, d, r) {
  if (!sseClients.size) return;
  depthPend.set(token, { b: d.buyQty, s: d.sellQty, r: +r.toFixed(3), ltp: d.ltp });
  if (depthTimer) return;
  depthTimer = setTimeout(() => {
    depthTimer = null;
    if (!depthPend.size) return;
    sseSend(`data: ${JSON.stringify({ type: 'depth', depth: Object.fromEntries(depthPend) })}\n\n`);
    depthPend.clear();
  }, 500);
}

function computeDepthList() {
  const scored = STOCKS.map(s => {
    const t = String(s.token);
    const ltp = getCachedLTP(t) ?? bsCache.get(t)?.ltp ?? null;
    const pc = prevCloseCache.get(t) || null;
    const chg = (ltp && pc && pc > 0) ? ((ltp - pc) / pc) * 100 : -Infinity;
    return { t, chg };
  }).sort((a, b) => b.chg - a.chg);
  const set = new Set(scored.slice(0, 300).map(x => x.t));
  for (const t of chipList.keys()) set.add(String(t));
  for (const p of getPositions()) {
    if (p.status === 'open') set.add(String(p.token));
  }
  const cap = depthRestarts >= 3 ? 150 : (depthRestarts >= 1 ? 250 : 330);
  return [...set].slice(0, cap);
}

function startDepthLive(feedToken) {
  const list = computeDepthList();
  startDepthWS({
    feedToken,
    apiKey: process.env.ANGEL_API_KEY,
    clientCode: process.env.ANGEL_CLIENT_ID,
    tokens: list,
    onDepth: onDepthPacket
  });
  setInterval(() => {
    if (!shouldStartWS() || !depthStarted) return;
    resubscribeDepth(computeDepthList());
  }, 10 * 60 * 1000);

  if (!depthWatchdog) {
    depthWatchdog = setInterval(() => {
      if (!shouldStartWS()) return;
      const st = getDepthStatus();
      const silentMs = Date.now() - lastDepthPacket;
      if (depthPktCount > 0 || lastDepthPacket) {
        console.log(`🧿 depth rate: ${depthPktCount} pkt/min | connected=${st.connected} | tokens=${st.tokenCount}`);
      }
      depthPktCount = 0;
      if (!st.connected || silentMs > 90000) {
        depthRestarts++;
        console.warn(`🧿 Depth WATCHDOG: restart #${depthRestarts} (connected=${st.connected}, silent=${Math.round(silentMs / 1000)}s)`);
        try {
          if (typeof AngelDepth.stopDepthWS === 'function') AngelDepth.stopDepthWS();
          else console.warn('🧿 stopDepthWS not exported by Angel_Depth.js — skipping clean stop');
        } catch {}
        startDepthLive(getLastFeedToken());
      }
    }, 60000);
  }
}

function getLastFeedToken() {
  const restSession = getSessionStatusREST();
  return restSession.loggedIn ? getFeedTokenREST() : getFeedTokenQuote();
}

/* ============================================================
   SECTION 6 — MIDDLEWARE + HELPERS
   ============================================================ */
function auth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token' });
  try { req.user = jwt.verify(token, SECRET); next(); }
  catch { res.status(401).json({ error: 'Invalid token' }); }
}

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

async function log(actor, action, details = '', level = 'info') {
  try {
    await db.query('INSERT INTO audit_log (actor, action, details, level) VALUES ($1,$2,$3,$4)',
      [actor, action, details, level]);
  } catch {}
}

/* ============================================================
   SECTION 7 — SCREENER ROUTES (public)
   ============================================================ */
app.get('/api/stocks', auth, (req, res) => res.json(STOCKS));

/* STEP 2 — full searchable universe (core Nifty 500 + 2405-stock catalog).
   /api/stocks is left untouched so screener.js keeps its current behaviour.
   ?q= is for the frontend if a 2800-item <datalist> ever feels laggy. */
app.get('/api/stocks/all', auth, (req, res) => {
  const q = String(req.query.q || '').toUpperCase().trim();
  if (!q) return res.json(UNIVERSE_STOCKS);
  res.json(UNIVERSE_STOCKS.filter(s => s.sym.includes(q)).slice(0, 60));
});

/* STEP 4 — quota visibility: /api/dynfeed/status  (debug only, no logic here) */
app.get('/api/dynfeed/status', auth, (req, res) => res.json({ ...getDynStats(), ws: getWSStatus() }));

app.get('/api/broker/status', auth, async (req, res) => {
  try {
    const username = req.user.username || req.user.name || 'admin';
    // NEW: Fetch the active broker for this specific user from the DB
    const { rows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [username]);
    
    res.json({
      rest: getSessionStatusREST(),
      quote: getSessionStatusQuote(),
      bs: getSessionStatusBS(),
      margins: getMarginStatus(),
      active_broker: rows[0]?.active_broker || null // <-- Sends the broker name (e.g., 'kotak')
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/ws/status', auth, (req, res) => res.json(getWSStatus()));

app.get('/api/screener/status', auth, (req, res) => {
  const p = getScreenerPhase();
  res.json({
    phase: p.phase, date: p.date || null,
    total: STOCKS.length,
    ws: getWSStatus()
  });
});

/* REAL sector data — realSectors.js
   membership/open/prev/volume/RVOL = TradingView scan (poori market, ~1600 stocks)
   LTP = aapke broker WebSocket (Angel) ka realtime tick overlay (TV 15-min delayed hai)
   Response shape purane jaisa hi -> frontend/sectors.html me koi change nahi. */
registerRealSectors(app, auth, {
  ltp: (t) => getCachedLTP(String(t)) ?? bsCache.get(String(t))?.ltp ?? null,
  // local sector builder: open/prev/volume/avgVol from broker WS + strategy_bs_snapshot caches
  tick: (t) => {
    const k = String(t), m = tickMeta.get(k), b = bsCache.get(k);
    return {
      ltp: getCachedLTP(k) ?? b?.ltp ?? null,
      open: m?.open ?? b?.dayOpen ?? null,
      prev: m?.prev ?? prevCloseCache.get(k) ?? null,
      volume: lastWsVolume.get(k) ?? b?.volume ?? null,
      avgVol: avgVolume5D.get(k) ?? 0,
    };
  },
});

app.get('/api/screener/chips', auth, (req, res) => {
  const chips = [...chipList.values()].map(c => ({
    token: c.token,
    sym: c.sym,
    rank: c.rank,
    gapPct: c.gapPct,
    ltp: getCachedLTP(c.token) ?? null
  }));
  res.json({ ok: true, date: chipDate, locked: chipDate != null, chips });
});
app.get('/api/ai-plans', auth, async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT * FROM ai_trade_plans WHERE date = CURRENT_DATE ORDER BY sym`);
    res.json({ ok: true, plans: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const userCapital = new Map();

app.post('/api/auto/capital', auth, (req, res) => {
  const uid = req.user?.id || req.user?.username || 'admin';
  const val = Number(req.body?.value);
  if (!Number.isFinite(val) || val <= 0) return res.status(400).json({ error: 'invalid capital' });
  userCapital.set(uid, val);
  res.json({ ok: true, userId: uid, capital: val });
});

app.get('/api/auto/capital', auth, (req, res) => {
  const uid = req.user?.id || req.user?.username || 'admin';
  res.json({ ok: true, capital: userCapital.get(uid) ?? Number(process.env.AUTO_PER_TRADE || 25000) });
});

app.post('/api/auto/side-mode', auth, async (req, res) => {
  const uid = req.user?.id || req.user?.username || 'admin';
  const mode = String(req.body?.value || 'MIX').toUpperCase();
  if (!['BUY', 'SELL', 'MIX'].includes(mode)) return res.status(400).json({ error: 'Invalid mode' });
  
  try {
    await db.query(`UPDATE users SET side_mode = $1 WHERE id = $2`, [mode, uid]);
    res.json({ ok: true, userId: uid, mode });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/auto/side-mode', auth, async (req, res) => {
  const uid = req.user?.id || req.user?.username || 'admin';
  try {
    const { rows } = await db.query(`SELECT side_mode FROM users WHERE id = $1`, [uid]);
    res.json({ ok: true, mode: rows[0]?.side_mode || 'MIX' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/screener/buyers', auth, (req, res) => {
  res.json({ ok: true, buyers: Object.fromEntries(buyersInfo) });
});

app.get('/api/auto/positions', auth, async (req, res) => {
  try {
    const date = req.query.date || getIST().toISOString().split('T')[0];
    const uid = req.user?.id || req.user?.username || 'admin';
    
     const { rows } = await db.query(
      `SELECT date::text AS date, token, sym, qty, entry, sl, stage, peak, side,
              status, exit_price, exit_reason, entry_at, exit_at
       FROM auto_positions 
       WHERE (date=$1 AND user_id=$2) OR (status='open' AND user_id=$2) 
       ORDER BY entry_at DESC`,
      [date, uid]
    );
     
    const live = getPositions(uid);
    const out = rows.map(r => {
      const lp = live.find(p => p.token === String(r.token) && p.side === r.side);
      const ltp = getCachedLTP(String(r.token)) ?? bsCache.get(String(r.token))?.ltp ?? null;
      const ref = r.status === 'open' ? (ltp ?? +r.entry) : (r.exit_price != null ? +r.exit_price : +r.entry);
      const pnl = r.side === 'SELL' 
        ? +((+r.entry - ref) * r.qty).toFixed(2)
        : +((ref - +r.entry) * r.qty).toFixed(2);
      const pnlPct = +(((pnl / (r.entry * r.qty)) * 100)).toFixed(2);
      return {
        date: r.date, token: String(r.token), sym: r.sym, qty: +r.qty, side: r.side || 'BUY',
        entry: +r.entry, sl: +r.sl, t1: null, t2: null,
        stage: lp ? lp.stage : +r.stage,
        slLive: lp ? lp.sl : +r.sl,
        peak: lp ? lp.peak : (r.peak != null ? +r.peak : null),
        status: r.status, exitPrice: r.exit_price != null ? +r.exit_price : null,
        exitReason: r.exit_reason, entryAt: r.entry_at, exitAt: r.exit_at,
        ltp, pnl, pnlPct
      };
    });
    const total = +out.reduce((a, b) => a + b.pnl, 0).toFixed(2);
    res.json({ ok: true, date, total, positions: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/screener/margins', auth, (req, res) => {
  res.json({ ok: true, status: getMarginStatus() });
});

app.post('/api/user/broker-credentials', auth, async (req, res) => {
  const { broker, client_id, user_api_key, totp_secret, mpin } = req.body;
  const username = req.user.username || req.user.name; 

  try {
    await db.query(`
      INSERT INTO broker_credentials (username, broker, client_id, user_api_key, totp_secret, mpin)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (username, broker) DO UPDATE SET
        client_id = EXCLUDED.client_id,
        user_api_key = EXCLUDED.user_api_key,
        totp_secret = EXCLUDED.totp_secret,
        mpin = EXCLUDED.mpin
    `, [username, broker, client_id, user_api_key, totp_secret, mpin]);

    // v7: fresh creds saved → drop the watchlist's in-memory creds copy and
    // force a re-login with the new ones on the next Kotak call
    if (typeof app.invalidateBrokerCreds === 'function') app.invalidateBrokerCreds(username);

    res.json({ success: true });
  } catch (e) {
    console.error('Save Credentials Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// --- NEW: BROKER TEST CONNECTION ROUTE ---
app.post('/api/broker/test-connection', auth, async (req, res) => {
  const { broker } = req.body;
  const username = req.user.username || req.user.name || 'admin';

  try {
    // 1. Fetch saved credentials from DB
    const { rows } = await db.query(
      `SELECT client_id, user_api_key, totp_secret, mpin FROM broker_credentials WHERE username = $1 AND broker = $2`,
      [username, broker]
    );

    if (rows.length === 0) {
      return res.json({ success: false, error: 'No credentials saved. Please save them first.' });
    }

    const creds = rows[0];

    // 2. Test Connection based on Broker
    if (broker === 'kotak') {
      // Import Kotak Auth dynamically
      const { loginKotak, describeKotakLoginState } = await import('./brokers/kotak/Kotak_Auth.js');

      // NOTE: Since your DB schema does NOT have a "mobile" column yet, 
      // we will use the mobile number from the frontend payload OR a dummy.
      // Make sure to add mobile to the save route later if needed.
      const mobile = req.body.mobile || '+919241112146'; // Fallback to your number

      /* v12.1 — this is a HUMAN clicking "Test Connection": it is the one
         place allowed to bypass the mute (force:true), and it is also the
         cheapest way to run the "is Kotak still refusing us?" probe. It now
         answers in plain language (loginKind + verdict) instead of only an
         error string, so a single click tells you: WAIT for the edge block,
         FIX the stored TOTP/MPIN/key/mobile, or check the VPS network. */
      if (req.body.clearMute === true) {
        const { resetKotakLoginBackoff } = await import('./brokers/kotak/Kotak_Auth.js');
        resetKotakLoginBackoff(username);   // human override, after fixing creds
        console.log(`🔓 [Kotak] login mute cleared for ${username} by hand (Test Connection)`);
      }

      const loginRes = await loginKotak(username, {
        apiKey: creds.user_api_key,
        mobile: mobile,
        ucc: creds.client_id,
        totpSecret: creds.totp_secret,
        mpin: creds.mpin
      }, { force: true });

           if (loginRes.success) {
        // NEW: Save the active broker to the database
        await db.query('UPDATE users SET active_broker = $1 WHERE username = $2', [broker, username]);
        
        return res.json({ success: true, message: 'Kotak Connected Successfully' });
      } else {
        // Return the exact error from Kotak (e.g., "MPIN Validation Failed")
        // v12: now includes the REAL HTTP status, so "blocked" is unmistakable
        // from "wrong TOTP/MPIN" — no log grep needed.
        const kind = loginRes.loginKind ?? (loginRes.blocked ? 'muted' : 'network');
        const verdict = loginRes.verdict ?? describeKotakLoginState(username).message;
        const retrySec = loginRes.retryInMs ? Math.ceil(loginRes.retryInMs / 1000) : null;
        // the UI only renders `error` in a toast, so the whole answer goes there
        // v12.2: transient / totp are their own answers now — "wait 60s" and
        // "your credentials are wrong" are opposite actions, and the old code
        // called both of them a credential problem.
        const friendly = `${kind === 'edge' ? '🚫 Kotak ka edge/WAF block chal raha hai — retry nahi, wait karo' :
                          kind === 'creds' ? '🔑 Saved TOTP/MPIN/API key/mobile Kotak ko manzoor nahi' :
                          kind === 'transient' ? '⏳ Kotak ne temporary mana kiya (424/internal/rate-limit) — credentials theek ho sakte hain' :
                          kind === 'totp' ? '⏱️ TOTP code time pe refuse hua — VPS clock sync karo (skew neeche diya hai)' :
                          kind === 'muted' ? '⏸️ Login cooldown chal raha hai (storm guard)' :
                          '🌐 Kotak tak network hi nahi ja raha'} — ${verdict}${retrySec ? ` | next attempt in ${retrySec}s` : ''}`;
        return res.json({
          success: false,
          error: friendly,
          detail: loginRes.error,
          httpStatus: loginRes.httpStatus ?? null,
          blockedByWaf: !!loginRes.blockedByWaf,
          loginKind: kind,
          verdict,
          retryInSec: retrySec,
          retryInMin: retrySec ? Math.ceil(retrySec / 60) : null,
          // v12.2 — everything you need for a Kotak support ticket, in one click:
          transid: loginRes.transid ?? null,
          errorCode: loginRes.errorCode ?? null,
          clockSkewMs: loginRes.clockSkewMs ?? null,      // >2000 ⇒ fix `timedatectl set-ntp true`
          soft: kind === 'transient' || kind === 'totp',  // a mute that is only politeness, not a fault
          // never a value, only presence — this response goes to the browser
          credsPresent: {
            apiKey: !!creds.user_api_key, ucc: !!creds.client_id,
            totpSecret: !!creds.totp_secret, mpin: !!creds.mpin
          }
        });
      }
    } 
    else {
      return res.json({ success: false, error: `Testing for ${broker} is not implemented yet.` });
    }
     
  } catch (err) {
    console.error('Broker Test Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});
// ------------------------------------------


app.get('/api/screener/stream', (req, res) => {
  const token = req.query.token;
     
   if (!token) return res.status(401).end();
  try { jwt.verify(token, SECRET); } catch { return res.status(401).end(); }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const client = { res };
  sseClients.add(client);
  console.log(`📡 SSE client connected (total: ${sseClients.size})`);

  res.write(`event: hello\ndata: {"ok":true}\n\n`);

  const keepAlive = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(client);
    console.log(`📡 SSE client disconnected (total: ${sseClients.size})`);
  });
});

app.post('/api/screener/ltp', auth, async (req, res) => {
  const { tokens } = req.body;
  if (!Array.isArray(tokens) || !tokens.length) return res.status(400).json({ error: 'tokens array required' });
  const p = getScreenerPhase();
  if (!p.date) return res.json({ ok: true, results: [] });

  const serverTime = new Date().toISOString();
  const enriched = tokens.map(t => {
    const token = String(t);
    const ltp = getCachedLTP(token) ?? bsCache.get(token)?.ltp ?? null;
    const prevClose = prevCloseCache.get(token) || null;
    const bs = bsCache.get(token) || null;
    const lev = getLeverage('angelone', token);
    const wsVol = (wsTodayVols.get(token) || []).reduce((a, b) => a + (+b || 0), 0);
    const eodVol = lastEodVolume.get(token) > 0 ? lastEodVolume.get(token) : null;
    const vol = (bs?.volume > 0 ? +bs.volume : (wsVol > 0 ? wsVol : eodVol));
    const rvol = vol && avgVolume5D.get(token) ? +(vol / avgVolume5D.get(token)).toFixed(1) : null;
    return {
      token, ltp, prevClose,
      buyQty: bs?.buyQty ?? null,
      sellQty: bs?.sellQty ?? null,
      bsVolume: vol,
      rvol,
      dayOpen: bs?.dayOpen ?? null,
      leverage: lev ?? null,
      marginPerShare: lev && ltp ? +(ltp / lev).toFixed(4) : null,
      vwap: lastWsAvg.get(token) ?? computeVWAP(token),
      serverTime
    };
  });

  res.json({ ok: true, count: enriched.length, breadth: latestBreadth, results: enriched });
});

/* ORB common data — first 15-min candle (getQuote snapshot) for every token */
app.get('/api/screener/first15', auth, (req, res) => {
  const results = [];
  for (const [token, c] of first15Cache) {
    results.push({
      token,
      sym: SYM_BY_TOKEN[token] || INDEX_SYMS[token] || '?',
      open: c.o, high: c.h, low: c.l, close: c.c, volume: c.v,
      ts: c.ts, fetchedAt: c.fetchedAt
    });
  }
  res.json({ ok: true, count: results.length, source: 'getQuote FULL snapshot @09:30', results });
});

app.post('/api/screener/maxqty', auth, (req, res) => {
  const { token, capital, broker = 'angelone' } = req.body || {};
  if (!token) return res.status(400).json({ error: 'token required' });
  const capitalNum = +capital;
  if (!capitalNum || capitalNum <= 0) return res.status(400).json({ error: 'invalid capital' });

  const ltp = getCachedLTP(String(token));
  const lev = getLeverage(broker, String(token));
  const qty = computeMaxQty(capitalNum, ltp, lev);

  res.json({
    ok: true, token: String(token), broker, capital: capitalNum,
    ltp, leverage: lev, maxQty: qty,
    marginPerShare: lev && ltp ? +(ltp / lev).toFixed(4) : null
  });
});

/* ============================================================
   SECTION 7.1 — ADMIN TRIGGERS
   ============================================================ */
app.post('/api/admin/force-day-hlc', auth, adminOnly, async (req, res) => {
  try {
    await fetchDayHLC();
    const p = getScreenerPhase();
    const { rows } = await db.query(
      `SELECT COUNT(*) AS cnt FROM strategy_bs_snapshot WHERE date=$1 AND day_high IS NOT NULL`,
      [p.date]
    );
    res.json({ ok: true, date: p.date, saved: +rows[0].cnt, total: STOCKS.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/force-first15', auth, adminOnly, async (req, res) => {
  try {
    const saved = await fetchFirst15Candle({ allowLate: !!req.body?.allowLate });
    const p = getScreenerPhase();
    res.json({ ok: true, saved, cached: first15Cache.size, date: p.date });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/force-first60', auth, adminOnly, async (req, res) => {
  try {
    const saved = await fetchFirst60Candle({ allowLate: !!req.body?.allowLate });
    const p = getScreenerPhase();
    res.json({ ok: true, saved, cached: first60Cache.size, date: p.date });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/force-bs', auth, adminOnly, async (req, res) => {
  try {
    await autoFetchBS();
    const p = getScreenerPhase();
    const { rows } = await db.query(
      `SELECT COUNT(*) AS cnt FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id=$2 AND buy_qty IS NOT NULL`,
      [p.date, 'momentum']
    );
    res.json({ ok: true, date: p.date, saved: +rows[0].cnt, total: STOCKS.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/refresh-margins', auth, adminOnly, async (req, res) => {
  try {
    const broker = req.body?.broker || 'angelone';
    const result = await maybeRefreshMargins(broker, { force: true });
    res.json({ ok: true, broker, status: getMarginStatus(), detail: result || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ============================================================
   SECTION 7.2 — HISTORICAL BACKFILL (5-MIN ONLY, MANUAL)
   ============================================================ */
const HISTORICAL_DAYS_DEFAULT = 5;
const ANGEL_HISTORICAL_URL = 'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData';
let historicalRunning = false;
let historicalProgress = { running: false, total: 0, done: 0, current: '' };
const historicalFailed = new Set();

app.get('/api/admin/fetch-progress', auth, (req, res) => {
  res.json(historicalProgress);
});

async function getAnyAngelJwt() {
  if (getSessionStatusREST()?.loggedIn && getJwtREST?.()) return getJwtREST();
  try {
    await loginREST();
    if (getSessionStatusREST()?.loggedIn && getJwtREST?.()) {
      console.log('🔑 getAnyAngelJwt: fresh login done (session had died)');
      return getJwtREST();
    }
  } catch (e) {
    console.error('🔑 getAnyAngelJwt: re-login failed:', e.message);
  }
  return process.env.ANGEL_JWT || null;
}

async function fetchAngelInterval(token, interval, daysBack) {
  const nowIST = getIST();
  const toDate = nowIST.toISOString().split('T')[0];
  const fromMs = nowIST.getTime() - (daysBack + 6) * 24 * 3600 * 1000;
  const fromDate = new Date(fromMs).toISOString().split('T')[0];

  const doRequest = async (jwt) => {
    const r = await fetch(ANGEL_HISTORICAL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '127.0.0.1',
        'X-ClientPublicIP': '127.0.0.1',
        'X-MACAddress': '00:00:00:00:00:00',
        'X-PrivateKey': process.env.ANGEL_API_KEY,
        'Authorization': 'Bearer ' + jwt
      },
      body: JSON.stringify({
        exchange: 'NSE',
        symboltoken: String(token),
        interval,
        fromdate: `${fromDate} 09:15`,
        todate: `${toDate} 15:30`
      })
    });
    if (r.status === 401 || r.status === 403 || r.status === 429) {
      let m = `HTTP ${r.status}`;
      try {
        const j = await r.json();
        if (j && (j.message || j.errorcode)) m += ` [${j.errorcode || '-'}] ${j.message || ''}`.trim();
      } catch {}
      return { authFail: true, msg: m };
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!j.status || !Array.isArray(j.data)) {
      if (/invalid token|session expired|token expired|too many requests|rate limit/i.test(j.message || '')) return { authFail: true, msg: j.message };
      throw new Error(j.message || 'no data');
    }
    return { data: j.data };
  };

  let jwt = await getAnyAngelJwt();
  if (!jwt) throw new Error('No Angel JWT');
  let out = await doRequest(jwt);
  
  if (out.authFail) {
    throw new Error(out.msg + ' (Auth fail)');
  }
  return out.data;
}

function groupCandlesByDate(raw, shiftMin = 0) {
  const byDate = {};
  for (const b of raw) {
    let ms;
    if (typeof b[0] === 'number') ms = b[0];
    else ms = new Date(b[0]).getTime();
    if (!Number.isFinite(ms)) continue;

    const istD = new Date(ms + 5.5 * 3600 * 1000 + shiftMin * 60000);
    const date = istD.toISOString().slice(0, 10);
    const hh = istD.getUTCHours();
    const mm = istD.getUTCMinutes();
    const mins = hh * 60 + mm;

    if (mins < 9 * 60 + 15 || mins > 15 * 60 + 30) continue;

    if (!byDate[date]) byDate[date] = { closes: [], ts: [], vols: [], minutes: [] };
    const tsStr = `${date}T${String(hh).padStart(2,'0')}:${String(mm).padStart(2,'0')}:00.000+05:30`;
    byDate[date].closes.push(+b[4]);
    byDate[date].ts.push(tsStr);
    byDate[date].vols.push(+b[5] || 0);
    byDate[date].minutes.push(mins);
  }
  return byDate;
}

function fillMissingMinutes(by1m, step = 1, first = 555, last = 929) {
  for (const date in by1m) {
    const src = by1m[date];
    if (!src.minutes || !src.minutes.length) continue;
    const have = new Map();
    for (let i = 0; i < src.minutes.length; i++) have.set(src.minutes[i], i);
    const closes = [], ts = [], vols = [], minutes = [];
    let prevClose = src.closes[0];
    for (let m = first; m <= last; m += step) {
      const idx = have.get(m);
      let c, v;
      if (idx !== undefined) { c = src.closes[idx]; v = src.vols[idx]; }
      else { c = prevClose; v = 0; }
      prevClose = c;
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mm = String(m % 60).padStart(2, '0');
      closes.push(c); vols.push(v); minutes.push(m);
      ts.push(idx !== undefined ? src.ts[idx] : `${date}T${hh}:${mm}:00.000+05:30`);
    }
    by1m[date] = { closes, ts, vols, minutes };
  }
  return by1m;
}

async function backfillOneStock(stock, daysBack) {
  const sym = stock.sym;
  const token = String(stock.token);

  const raw5m = await fetchAngelInterval(token, 'FIVE_MINUTE', daysBack);
  const by5m = fillMissingMinutes(groupCandlesByDate(raw5m, 4), 5, 559, 929);

  const dates = Object.keys(by5m).sort().slice(-daysBack);
  let saved = 0;

  for (const date of dates) {
    const d5 = by5m[date];
    if (!d5 || d5.closes.length < 15) continue;

    await db.query(
      `INSERT INTO strategy_bs_snapshot
         (date, sym, token, strategy_id,
          ws_5min_close, ws_5min_ts, ws_5min_volume,
          fetched_at)
       VALUES ($1, $2, $3, 'momentum',
               $4::numeric[], $5::timestamptz[], $6::numeric[],
               NOW())
       ON CONFLICT (date, token, strategy_id) DO UPDATE SET
         ws_5min_close  = EXCLUDED.ws_5min_close,
         ws_5min_ts     = EXCLUDED.ws_5min_ts,
         ws_5min_volume = EXCLUDED.ws_5min_volume,
         fetched_at     = NOW()`,
      [
        date, sym, token,
        d5.closes, d5.ts, d5.vols
      ]
    );
    saved++;
  }
  return { sym, days_saved: saved, dates };
}

const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const isSessionError = e => /401|ab1010|invalid session|session.{0,20}expired|please re-?login/i.test(e?.message || '');
const isRateError = e => /429|ab1021|too many requests|rate limit/i.test(e?.message || '');

async function processHistoricalFetch(body) {
  let lockClient = null;
  try {
    lockClient = await db.connect();
    const lk = await lockClient.query('SELECT pg_try_advisory_lock(7451) AS got');
    if (!lk.rows[0]?.got) {
      lockClient.release();
      lockClient = null;
      historicalRunning = false;
      console.log('📥 Historical: another run already holds the lock — skipping');
      return;
    }
  } catch (e) {
    try { if (lockClient) lockClient.release(); } catch {}
    historicalRunning = false;
    return;
  }

  const days = Math.min(Math.max(+body?.days || HISTORICAL_DAYS_DEFAULT, 1), 15);
  const t0 = Date.now();
  const summary = { ok: 0, failed: 0, skipped: 0, days_saved: 0, total: STOCKS.length };
  const errors = [];

  const DELAY_MS = 1500;
  const retryOnly = body?.all !== true && historicalFailed.size > 0;
  const queue = retryOnly
    ? STOCKS.filter(s => historicalFailed.has(String(s.token)))
    : [...STOCKS];
  if (!retryOnly) historicalFailed.clear();
  queue.sort((a, b) => String(a.sym).localeCompare(String(b.sym)));
  
  historicalProgress = { running: true, total: queue.length, done: 0, current: '' };
  
  console.log(`📥 Historical start: ${queue.length} stocks (${retryOnly ? 'retry-failed only' : 'full run'}) | window=${days} working days | 5-MIN ONLY`);
  let processed = 0;

  try {
    try { 
      await loginREST(); 
      console.log('✅ Fresh login successful before starting bulk fetch'); 
    } catch(e) { 
      console.log('❌ Initial login failed:', e.message); 
    }

    while (queue.length) {
      const stock = queue.shift();
      historicalProgress.current = stock.sym;

      if (!getSessionStatusREST()?.loggedIn) {
        try {
          await loginREST();
          console.log('🔑 Session refreshed mid-run (token had died)');
        } catch (e) { console.error('🔑 Mid-run re-login failed:', e.message); }
      }
      if (processed > 0 && processed % 100 === 0) {
        try {
          await loginREST();
          console.log(`🔑 Scheduled re-login after ${processed} stocks`);
        } catch (e) { console.error('🔑 Scheduled re-login failed:', e.message); }
      }

      try {
        const r = await backfillOneStock(stock, days);
        if (r.days_saved > 0) {
          summary.ok++;
          summary.days_saved += r.days_saved;
        } else {
          summary.skipped++;
        }
        historicalFailed.delete(String(stock.token));
      } catch (e) {
        if (isSessionError(e)) {
          console.error(`🔑 Session error on ${stock.sym}: ${e.message} — forcing shared re-login`);
          try { await forceReloginREST(); } catch (le) { console.error('🔑 Re-login failed:', le.message); }
          try {
            const r2 = await backfillOneStock(stock, days);
            if (r2.days_saved > 0) { summary.ok++; summary.days_saved += r2.days_saved; }
            else summary.skipped++;
            historicalFailed.delete(String(stock.token));
          } catch (e2) {
            console.error(`🛑 Session still dead after re-login (${e2.message}). Stopping historical fetch.`);
            historicalFailed.add(String(stock.token));
            for (const s of queue) historicalFailed.add(String(s.token));
            break;
          }
        }
        else if (isRateError(e) || /403/.test(e?.message || '')) {
          console.warn(`⛔ Rate-limit on ${stock.sym}: ${e.message} — waiting 60s, then 1 retry (2nd & last attempt)`);
          await sleepMs(60000);
          try {
            const r2 = await backfillOneStock(stock, days);
            if (r2.days_saved > 0) { summary.ok++; summary.days_saved += r2.days_saved; }
            else summary.skipped++;
            historicalFailed.delete(String(stock.token));
          } catch (e2) {
            console.error(`🛑 Rate-limit again on ${stock.sym}: ${e2.message} — STOPPING run to protect the API key. Leftover stocks resume next run.`);
            historicalFailed.add(String(stock.token));
            for (const s of queue) historicalFailed.add(String(s.token));
            break;
          }
        }
        else {
          await new Promise(r => setTimeout(r, 5000));
          try {
            const r2 = await backfillOneStock(stock, days);
            if (r2.days_saved > 0) { summary.ok++; summary.days_saved += r2.days_saved; }
            else summary.skipped++;
            historicalFailed.delete(String(stock.token));
          } catch (e2) {
            summary.failed++;
            historicalFailed.add(String(stock.token));
            if (errors.length < 20) errors.push(`${stock.sym}: ${e2.message}`);
          }
        }
      }
      
      processed++;
      historicalProgress.done = processed;

      if (processed % 25 === 0) {
        console.log(`📥 Historical: ${processed}/${STOCKS.length} | ok=${summary.ok} fail=${summary.failed}`);
      }
      await new Promise(r => setTimeout(r, DELAY_MS));
    }

    const elapsed = Math.round((Date.now() - t0) / 1000);
    console.log(`✅ Historical DONE ${elapsed}s | ok=${summary.ok} skip=${summary.skipped} fail=${summary.failed} days=${summary.days_saved} | retry_pending=${historicalFailed.size}`);

    try {
      await loadTodayWSClosesFromDB();
      const t0 = getIST().toISOString().split('T')[0];
      vwapDate = t0;
      for (const [tk, closes] of wsTodayCloses) {
        const vols = wsTodayVols.get(tk) || [];
        let pv = 0, vv = 0;
        for (let i = 0; i < closes.length; i++) { const v = vols[i] || 0; pv += closes[i] * v; vv += v; }
        if (vv > 0) { vwapPV.set(tk, pv); vwapV.set(tk, vv); lastWsAvg.set(tk, +(pv / vv).toFixed(2)); }
      }
      console.log('🔄 WS caches reloaded after backfill');
    } catch (e) { console.error('Post-backfill reload failed:', e.message); }

  } catch (e) {
    console.error('Historical fetch error:', e);
  } finally {
    historicalRunning = false;
    historicalProgress.running = false;
    try {
      if (lockClient) {
        await lockClient.query('SELECT pg_advisory_unlock(7451)').catch(() => {});
        lockClient.release();
      }
    } catch {}
  }
}

app.post('/api/admin/fetch-historical', auth, adminOnly, async (req, res) => {
  if (historicalRunning) {
    return res.status(409).json({ error: 'Historical fetch already running' });
  }
  if (hist15Running) {
    return res.status(409).json({ error: '15-min history is running — wait for it to finish first' });
  }
  historicalRunning = true;
  
  res.json({ ok: true, message: 'Historical fetch started in background. Check server logs for progress.' });

  processHistoricalFetch(req.body).catch(e => {
    console.error('🛑 Historical Background Error:', e.message);
    historicalRunning = false;
  });
});

/* ============================================================
   SECTION 7.3 — 15-MIN HISTORY BACKFILL (MANUAL, OVERWRITE)
   ------------------------------------------------------------
   Reuses the 5-min historical concept (SECTION 7.2) but for
   15-min candles: fetches FIFTEEN_MINUTE (falls back to merging
   FIVE_MINUTE 3→1 if Angel refuses), then OVERWRITES per date:
     ws_15min_open/high/low/close/volume/ts  (full 15-min series)
     first15_open/high/low/close/volume/ts   (09:15 bucket = candle #1)
   Default window = 22 working days (~1 calendar month), max 45.
   Today is only touched after 15:35 IST (incomplete before that).
   ============================================================ */
const HIST15_DAYS_DEFAULT = 22;
const HIST15_LOCK_KEY = 7454;
let hist15Running = false;
let hist15Progress = { running: false, total: 0, done: 0, current: '' };
const hist15Failed = new Set();

app.get('/api/admin/fetch-hist15-progress', auth, (req, res) => {
  res.json({ running: hist15Running || hist15Progress.running, ...hist15Progress });
});

/* Group raw Angel candles into 15-min buckets (IST). Works for
   FIFTEEN_MINUTE rows as-is AND for FIVE_MINUTE rows (3 merge into 1). */
function group15OHLCV(raw) {
  const byDate = {};
  for (const b of raw) {
    const ms = typeof b[0] === 'number' ? b[0] : new Date(b[0]).getTime();
    if (!Number.isFinite(ms)) continue;
    const d = new Date(ms + 5.5 * 3600 * 1000);
    const date = d.toISOString().slice(0, 10);
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (mins < 555 || mins > 929) continue;
    const bucket = mins - ((mins - 555) % 15);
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
      const hh = String(Math.floor(k / 60)).padStart(2, '0');
      const mm = String(k % 60).padStart(2, '0');
      return { o: x.o, h: x.h, l: x.l, c: x.c, v: x.v, ts: `${date}T${hh}:${mm}:00.000+05:30`, mins: k };
    });
  }
  return out;
}

async function backfill15OneStock(stock, daysBack) {
  const token = String(stock.token);
  const ist = getIST();
  const todayStr = ist.toISOString().slice(0, 10);
  const nowMins = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  let raw;
  try {
    raw = await fetchAngelInterval(token, 'FIFTEEN_MINUTE', daysBack);
  } catch (e) {
    if (isSessionError(e) || isRateError(e)) throw e; // never mask safety errors
    raw = await fetchAngelInterval(token, 'FIVE_MINUTE', daysBack); // exact 3→1 merge
  }

  const by15 = group15OHLCV(raw);
  const dates = Object.keys(by15).sort().slice(-daysBack);
  let saved = 0;

  for (const date of dates) {
    if (date === todayStr && nowMins < 15 * 60 + 35) continue; // today incomplete before 15:35
    const rowsArr = by15[date];
    if (!rowsArr.length) continue;

    const first = rowsArr.find(x => x.mins === 555) || null; // 09:15 bucket = candle #1

    await db.query(
      `INSERT INTO strategy_bs_snapshot AS s
         (date, sym, token, strategy_id,
          ws_15min_open, ws_15min_high, ws_15min_low, ws_15min_close, ws_15min_volume, ws_15min_ts,
          first15_open, first15_high, first15_low, first15_close, first15_volume, first15_ts, first15_fetched_at,
          fetched_at)
       VALUES ($1,$2,$3,'momentum',
               $4::numeric[],$5::numeric[],$6::numeric[],$7::numeric[],$8::numeric[],$9::timestamptz[],
               $10,$11,$12,$13,$14,$15::timestamptz,NOW(),
               NOW())
       ON CONFLICT (date, token, strategy_id) DO UPDATE SET
         ws_15min_open=EXCLUDED.ws_15min_open,   ws_15min_high=EXCLUDED.ws_15min_high,
         ws_15min_low=EXCLUDED.ws_15min_low,     ws_15min_close=EXCLUDED.ws_15min_close,
         ws_15min_volume=EXCLUDED.ws_15min_volume, ws_15min_ts=EXCLUDED.ws_15min_ts,
         first15_open=COALESCE(EXCLUDED.first15_open, s.first15_open),
         first15_high=COALESCE(EXCLUDED.first15_high, s.first15_high),
         first15_low=COALESCE(EXCLUDED.first15_low, s.first15_low),
         first15_close=COALESCE(EXCLUDED.first15_close, s.first15_close),
         first15_volume=COALESCE(EXCLUDED.first15_volume, s.first15_volume),
         first15_ts=COALESCE(EXCLUDED.first15_ts, s.first15_ts),
         first15_fetched_at=COALESCE(EXCLUDED.first15_fetched_at, s.first15_fetched_at),
         fetched_at=NOW()`,
      [date, stock.sym, token,
       rowsArr.map(x => x.o), rowsArr.map(x => x.h), rowsArr.map(x => x.l),
       rowsArr.map(x => x.c), rowsArr.map(x => x.v), rowsArr.map(x => x.ts),
       first ? first.o : null, first ? first.h : null, first ? first.l : null,
       first ? first.c : null, first ? first.v : null,
       first ? `${date}T09:15:00.000+05:30` : null]
    );
    saved++;
  }
  return { sym: stock.sym, days_saved: saved };
}

async function processHist15Fetch(body) {
  let lockClient = null;
  try {
    lockClient = await db.connect();
    const lk = await lockClient.query(`SELECT pg_try_advisory_lock($1) AS got`, [HIST15_LOCK_KEY]);
    if (!lk.rows[0]?.got) {
      lockClient.release(); lockClient = null;
      hist15Running = false; hist15Progress.running = false;
      console.log('🕒 15-min hist: another run holds the lock — skipping');
      return;
    }
  } catch {
    try { if (lockClient) lockClient.release(); } catch {}
    hist15Running = false; hist15Progress.running = false;
    return;
  }

  const days = Math.min(Math.max(+body?.days || HIST15_DAYS_DEFAULT, 1), 45);
  const t0 = Date.now();
  const summary = { ok: 0, failed: 0, skipped: 0, days_saved: 0 };
  const DELAY_MS = 1500;
  const retryOnly = body?.all !== true && hist15Failed.size > 0;
  const queue = retryOnly ? STOCKS.filter(s => hist15Failed.has(String(s.token))) : [...STOCKS];
  if (!retryOnly) hist15Failed.clear();
  queue.sort((a, b) => String(a.sym).localeCompare(String(b.sym)));
  hist15Progress = { running: true, total: queue.length, done: 0, current: '' };

  console.log(`🕒 15-min hist start: ${queue.length} stocks (${retryOnly ? 'retry-failed only' : 'full run'}) | window=${days} working days | OVERWRITE ws_15min_* + first15_*`);
  let processed = 0;

  try {
    try { await loginREST(); } catch (e) { console.error('🕒 15-min hist init login:', e.message); }

    while (queue.length) {
      if (historicalRunning) { // don't fight the 5-min backfill for the same Angel session
        console.warn('⏸️ 15-min hist pausing — 5-min historical is running');
        await sleepMs(30000);
        continue;
      }
      const stock = queue.shift();
      hist15Progress.current = stock.sym;

      if (!getSessionStatusREST()?.loggedIn) {
        try { await loginREST(); } catch (e) { console.error('🔑 15-min hist re-login failed:', e.message); }
      }

      try {
        const r = await backfill15OneStock(stock, days);
        if (r.days_saved > 0) { summary.ok++; summary.days_saved += r.days_saved; } else summary.skipped++;
        hist15Failed.delete(String(stock.token));
      } catch (e) {
        if (isSessionError(e)) {
          console.error(`🔑 15-min hist session error on ${stock.sym}: ${e.message} — re-login → 30s → retry`);
          try { await forceReloginREST(); } catch {}
          await sleepMs(30000);
          try {
            const r2 = await backfill15OneStock(stock, days);
            if (r2.days_saved > 0) { summary.ok++; summary.days_saved += r2.days_saved; } else summary.skipped++;
            hist15Failed.delete(String(stock.token));
          } catch (e2) {
            console.error(`🛑 15-min hist session dead on ${stock.sym} (${e2.message}) — STOPPING, leftovers resume next run`);
            hist15Failed.add(String(stock.token));
            for (const s of queue) hist15Failed.add(String(s.token));
            break;
          }
        } else if (isRateError(e) || /403/.test(e?.message || '')) {
          console.warn(`⛔ 15-min hist rate-limit on ${stock.sym}: ${e.message} — 60s wait, 1 retry`);
          await sleepMs(60000);
          try {
            const r2 = await backfill15OneStock(stock, days);
            if (r2.days_saved > 0) { summary.ok++; summary.days_saved += r2.days_saved; } else summary.skipped++;
            hist15Failed.delete(String(stock.token));
          } catch (e2) {
            console.error(`🛑 15-min hist still limited on ${stock.sym} (${e2.message}) — STOPPING, leftovers resume next run`);
            hist15Failed.add(String(stock.token));
            for (const s of queue) hist15Failed.add(String(s.token));
            break;
          }
        } else {
          summary.failed++;
          hist15Failed.add(String(stock.token));
          if (summary.failed <= 10) console.warn(`⚠️ 15-min hist skip ${stock.sym}: ${e.message}`);
        }
      }

      processed++;
      hist15Progress.done = processed;
      if (processed % 25 === 0) console.log(`🕒 15-min hist: ${processed}/${hist15Progress.total} | ok=${summary.ok} fail=${summary.failed}`);
      await sleepMs(DELAY_MS);
    }

    console.log(`✅ 15-min hist DONE ${Math.round((Date.now() - t0) / 1000)}s | ok=${summary.ok} skip=${summary.skipped} fail=${summary.failed} days=${summary.days_saved} | retry_pending=${hist15Failed.size}`);
  } catch (e) {
    console.error('15-min hist error:', e);
  } finally {
    hist15Running = false;
    hist15Progress.running = false;
    hist15Progress.current = '';
    try {
      if (lockClient) {
        await lockClient.query(`SELECT pg_advisory_unlock($1)`, [HIST15_LOCK_KEY]).catch(() => {});
        lockClient.release();
      }
    } catch {}
  }
}

app.post('/api/admin/fetch-hist15', auth, adminOnly, async (req, res) => {
  if (hist15Running) return res.status(409).json({ error: '15-min history already running' });
  if (historicalRunning) return res.status(409).json({ error: '5-min historical is running — wait for it to finish first' });
  hist15Running = true;
  res.json({ ok: true, message: '15-min history backfill started (overwrite ws_15min_* + first15_*)' });
  processHist15Fetch(req.body).catch(e => {
    console.error('🛑 15-min hist bg error:', e.message);
    hist15Running = false;
    hist15Progress.running = false;
  });
});

/* ============================================================
   ANGEL ONE 3-DAY OHLCV FETCH (Manual Button)
   ============================================================ */
let angel3dRunning = false;
let angel3dProgress = { running: false, done: 0, total: 0, current: '', saved: 0 };

async function processAngel3dFetch() {
  if (angel3dRunning) return;
  angel3dRunning = true;

  const queue = [...STOCKS].sort((a, b) => String(a.sym).localeCompare(String(b.sym)));
  angel3dProgress = { running: true, total: queue.length, done: 0, current: '', saved: 0 };

  try {
    console.log(`📥 Angel 3D Fetch Start`);
    try { await loginREST(); } catch (e) { console.error('init login:', e.message); }

    const nowIST = getIST();
    const toDate = nowIST.toISOString().split('T')[0];
    const fromMs = nowIST.getTime() - 4 * 24 * 3600 * 1000;
    const fromDate = new Date(fromMs).toISOString().split('T')[0];

    while (queue.length) {
      const stock = queue.shift();
      angel3dProgress.current = stock.sym;

      if (!getSessionStatusREST()?.loggedIn) {
        try { await loginREST(); } catch {}
      }

      try {
        const jwt = await getAnyAngelJwt();
        
        const res = await fetch('https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json', 'X-UserType': 'USER', 'X-SourceID': 'WEB',
            'X-ClientLocalIP': '127.0.0.1', 'X-ClientPublicIP': '127.0.0.1', 'X-MACAddress': '00:00:00:00:00:00',
            'X-PrivateKey': process.env.ANGEL_API_KEY, 'Authorization': 'Bearer ' + jwt
          },
          body: JSON.stringify({
            exchange: 'NSE', symboltoken: String(stock.token), interval: 'ONE_DAY',
            fromdate: `${fromDate} 09:15`, todate: `${toDate} 15:30`
          })
        });
        
        const json = await res.json();
        
        if (json.status && json.data) {
          let savedRows = 0;
          for (const b of json.data) {
            const ms = typeof b[0] === 'number' ? b[0] : new Date(b[0]).getTime();
            if (!Number.isFinite(ms)) continue;
            
            /* ⚡ 3D-date FIX: Angel ka candle ts UTC hota hai (9:15 IST = 03:45Z,
               15:30 IST = 10:00Z). Purana +5.5h evening ts (18:30Z+ wale) ko AGLE
               din ke bucket me daal deta tha -> 21-Dec ka candle 22-Dec row me
               overwrite (fetched_at chhooTa tak nahi). Ab: string ts -> direct
               date part; number ts -> seconds/ms detect, NO +5.5h. */
            const date = typeof b[0] === 'string'
              ? b[0].slice(0, 10)
              : new Date(ms < 1e12 ? ms * 1000 : ms).toISOString().slice(0, 10);
            const vol = +b[5] || 0;
            if (vol <= 0) continue;

            await db.query(
              `INSERT INTO strategy_bs_snapshot (date, sym, token, strategy_id, day_open, day_high, day_low, day_close, volume)
               VALUES ($1, $2, $3, 'momentum', $4, $5, $6, $7, $8)
               ON CONFLICT (date, token, strategy_id) DO UPDATE SET
               day_open = EXCLUDED.day_open,
               day_high = EXCLUDED.day_high,
               day_low = EXCLUDED.day_low,
               day_close = EXCLUDED.day_close,
               volume = EXCLUDED.volume,
               fetched_at = NOW()`,
              [date, stock.sym, String(stock.token), +b[1], +b[2], +b[3], +b[4], vol]
            );
            savedRows++;
          }
          angel3dProgress.saved += savedRows;
        }
      } catch (e) {
        console.warn(`Angel 3D fetch ${stock.sym} failed: ${e.message}`);
      }

      angel3dProgress.done++;
      if (angel3dProgress.done % 25 === 0) {
        console.log(`📥 Angel 3D Fetch: ${angel3dProgress.done}/${angel3dProgress.total} | saved=${angel3dProgress.saved}`);
      }
      await sleepMs(400);
    }
    console.log(`✅ Angel 3D Fetch DONE | saved=${angel3dProgress.saved} rows`);
  } catch (e) {
    console.error('Angel 3D Fetch Error:', e);
  } finally {
    angel3dRunning = false;
    angel3dProgress.running = false;
  }
}

app.post('/api/admin/fetch-angel-3d', auth, adminOnly, (req, res) => {
  if (angel3dRunning) return res.status(409).json({ error: 'Fetch already running' });
  angel3dRunning = true;
  res.json({ ok: true, message: 'Angel 3D Fetch started' });
  processAngel3dFetch().catch(e => {
    console.error('🛑 Angel 3D bg error:', e.message);
    angel3dRunning = false;
  });
});

app.get('/api/admin/fetch-angel-3d-progress', auth, (req, res) => {
  res.json(angel3dProgress);
});

/* ============================================================
   SECTION 8 — DAY H/L/C FETCH (AUTO @ 15:31 — KEPT)
   ============================================================ */
async function fetchDayHLC() {
  try {
    const p = getScreenerPhase();
    if (!p.date) { console.log('❌ [HLC] No date'); return; }
    
    const allTokens = [...STOCKS.map(s => String(s.token)), ...INDEX_TOKENS];
    console.log(`🔔 [HLC] Fetching day H/L/C + Volume for ${allTokens.length} stocks & indices...`);

    const savedTokens = new Set();
    const t0 = Date.now();
    const dbErrors = [];

    const quotes = await fetchQuotesForTokens(allTokens);
    if (!quotes || !quotes.length) { console.log('❌ [HLC] Angel returned 0'); return; }

    for (const q of quotes) {
      if (!q || !q.token) continue;
      if (!Number.isFinite(q.high) || !Number.isFinite(q.low) || q.high <= 0 || q.low <= 0) continue;

      const token = String(q.token);
      const close = q.ltp || q.close;
      const vol = q.volume || 0;
      const sym = SYM_BY_TOKEN[token] || INDEX_SYMS[token] || '?';

      setCachedLTP(token, close);
      if (q.close && q.close > 0) prevCloseCache.set(token, +q.close);

      try {
        await db.query(
          `INSERT INTO strategy_bs_snapshot AS s 
             (date, token, sym, strategy_id, day_high, day_low, day_close, prev_close, volume, fetched_at)
           VALUES ($1, $2, $3, 'momentum', $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (date, token, strategy_id) DO UPDATE SET
             day_high=EXCLUDED.day_high,
             day_low=EXCLUDED.day_low,
             day_close=EXCLUDED.day_close,
             prev_close=EXCLUDED.prev_close,
             volume=CASE WHEN EXCLUDED.volume > 0 THEN EXCLUDED.volume ELSE s.volume END,
             fetched_at=NOW()`,
          [p.date, token, sym, q.high, q.low, close, q.close, vol]
        );
        savedTokens.add(token);
      } catch (e) { dbErrors.push(`${token}: ${e.message}`); }
    }

    if (dbErrors.length) console.log(`❌ [HLC] DB errors (first 5):`, dbErrors.slice(0, 5));
    broadcastBS(new Date());
    console.log(`✅ Day H/L/C + Volume: ${savedTokens.size}/${allTokens.length} saved in ${Math.round((Date.now() - t0) / 1000)}s`);
  } catch (e) { console.error('❌ Day H/L/C fetch failed:', e.message); }
}

/* ============================================================
   SECTION 11 — BS FETCH (AUTO @ 9:15 + 1-min loop — KEPT)
   ============================================================ */
let bsIntervalTimer = null;
let bsRunning = false;
let prevSyncDate = null;
let bsFreshDate = null;

async function autoFetchBS({ volumeOnly = false, silent = false } = {}) {
  if (bsRunning) { if (!silent) console.log('💹 Auto-BS: previous run in progress — skipping'); return; }
  bsRunning = true;
  try {
    if (!isTradingDay(getIST())) { if (!silent) console.log('💹 Auto-BS: non-trading day'); return; }
    const p = getScreenerPhase();
    if (!p.date) { if (!silent) console.log('❌ [BS] No date'); return; }

    const allTokens = STOCKS.map(s => String(s.token));
    if (!silent) console.log(`💹 Auto-BS: fetching ${allTokens.length} tokens...`);
    const t0 = Date.now();

    const fetchedAt = new Date();
    const results = await fetchBuySellForTokens(allTokens);
    if (!results || !results.length) {
      if (!silent) console.log('❌ [BS] Angel returned 0');
      return;
    }
   

    // This line removes duplicate stocks so PostgreSQL doesn't crash
    const uniqueResults = Array.from(new Map(results.map(r => [String(r.token), r])).values());

    const dbErrors = [];

    const bTokens = [], bSyms = [], bBuy = [], bSell = [], bLtp = [], bVol = [], bOpen = [];
    const bHigh = [], bLow = [], bClose = [], bPivot = [], bPrevClose = [];
    const vTokens = [], vVols = [];

    for (const r of uniqueResults) {
       
      if (volumeOnly) {
        if (!Number.isFinite(r.volume) || r.volume <= 0) continue;
        vTokens.push(String(r.token));
        vVols.push(r.volume);
        const existing = bsCache.get(String(r.token)) || {};
        existing.volume = r.volume;
        bsCache.set(String(r.token), existing);
      } else {
        const existing = bsCache.get(String(r.token)) || {};

        const todayVol = r.volume || 0;
        const histAvg = avgVolume5D.get(String(r.token)) || 0;
        const rvol = histAvg > 0 ? +(todayVol / histAvg).toFixed(1) : 0;

        bsCache.set(String(r.token), {
          buyQty: r.buyQty,
          sellQty: r.sellQty,
          ltp: r.ltp,
          volume: todayVol,
          rvol: rvol,
          dayOpen: r.dayOpen ?? null
        });

        if (r.prevClose && r.prevClose > 0) {
          prevCloseCache.set(String(r.token), +r.prevClose);
        }

        const pivot = (r.dayHigh && r.dayLow && r.ltp)
          ? +(((r.dayHigh + r.dayLow + r.ltp) / 3).toFixed(4))
          : null;

        bTokens.push(String(r.token));
        bSyms.push(SYM_BY_TOKEN[r.token] || '?');
        bBuy.push(r.buyQty ?? null);
        bSell.push(r.sellQty ?? null);
        bLtp.push(r.ltp ?? null);
        bVol.push(r.volume ?? null);
        bOpen.push(r.dayOpen ?? null);
        bHigh.push(r.dayHigh ?? null);
        bLow.push(r.dayLow ?? null);
        bClose.push(r.ltp ?? null);
        bPivot.push(pivot);
        bPrevClose.push(r.prevClose ?? null);
      }
    }

    if (volumeOnly && vTokens.length) {
      try {
        await db.query(
          `UPDATE strategy_bs_snapshot AS s SET volume=v.volume, fetched_at=NOW()
           FROM unnest($1::text[], $2::numeric[]) AS v(token, volume)
           WHERE s.date=$3 AND s.token=v.token AND s.strategy_id = 'momentum'`,
          [vTokens, vVols, p.date]
        );
      } catch (e) { dbErrors.push(`bulk-vol: ${e.message}`); }
    }

    if (!volumeOnly && bTokens.length) {
      try {
        await db.query(
          `INSERT INTO strategy_bs_snapshot AS s (
             date, sym, token, strategy_id,
             buy_qty, sell_qty, ltp, volume,
             day_open, day_high, day_low, day_close, pivot, prev_close,
             fetched_at
           )
           SELECT $1, v.sym, v.token, 'momentum',
                  v.buy_qty, v.sell_qty, v.ltp, v.volume,
                  v.day_open, v.day_high, v.day_low, v.day_close, v.pivot, v.prev_close,
                  $14
           FROM unnest(
             $2::text[], $3::text[], $4::numeric[], $5::numeric[],
             $6::numeric[], $7::numeric[], $8::numeric[], $9::numeric[],
             $10::numeric[], $11::numeric[], $12::numeric[], $13::numeric[]
           ) AS v(token, sym, buy_qty, sell_qty, ltp, volume, day_open, day_high, day_low, day_close, pivot, prev_close)
           ON CONFLICT (date, token, strategy_id) DO UPDATE SET
             sym=EXCLUDED.sym,
             buy_qty=EXCLUDED.buy_qty,
             sell_qty=EXCLUDED.sell_qty,
             ltp=EXCLUDED.ltp,
             volume=EXCLUDED.volume,
             day_open=COALESCE(EXCLUDED.day_open, s.day_open),
             day_high=COALESCE(EXCLUDED.day_high, s.day_high),
             day_low=COALESCE(EXCLUDED.day_low, s.day_low),
             day_close=COALESCE(EXCLUDED.day_close, s.day_close),
             pivot=COALESCE(EXCLUDED.pivot, s.pivot),
             prev_close=COALESCE(EXCLUDED.prev_close, s.prev_close),
             fetched_at=EXCLUDED.fetched_at`,
          [p.date, bTokens, bSyms, bBuy, bSell, bLtp, bVol, bOpen, bHigh, bLow, bClose, bPivot, bPrevClose, fetchedAt]
        );
        bsFreshDate = p.date;
      } catch (e) { dbErrors.push(`bulk-bs: ${e.message}`); }
    }

    if (!volumeOnly && prevSyncDate !== p.date) {
      await loadPrevCloseFromDB();
      prevSyncDate = p.date;
    }

    if (dbErrors.length) console.log(`❌ [BS] DB errors (first 5):`, dbErrors.slice(0, 5));

    broadcastBS(fetchedAt);
    if (!silent) console.log(`✅ Auto-BS: ${results.length}/${allTokens.length} in ${Math.round((Date.now() - t0) / 1000)}s`);

    if (!volumeOnly) {
      maybeRefreshMargins('angelone').catch(e => console.error('margin refresh:', e.message));
    }
  } catch (e) { console.error('Auto-BS failed:', e.message); }
  finally { bsRunning = false; }
}

async function buildAutoUsers() {
  const { rows: dbUsers } = await db.query(`SELECT id, username, side_mode FROM users`);
  const users = dbUsers.map(dbU => {
    const uid = String(dbU.id || dbU.username);
    const capital = userCapital.get(uid) || userCapital.get(dbU.username) || Number(process.env.AUTO_PER_TRADE || 25000);
    return { userId: uid, capital, sideMode: dbU.side_mode || 'MIX' };
  });
  if (!users.length) users.push({ userId: 'admin', capital: Number(process.env.AUTO_PER_TRADE || 25000), sideMode: 'MIX' });
  return users;
}

function msUntil(targetHour, targetMin, dayOffsetIfPassed = 1) {
  const ist = getIST();
  const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  const target = targetHour * 3600 + targetMin * 60;
  let diff = target - secs;
  if (diff <= 0) diff += dayOffsetIfPassed * 86400;
  for (let i = 0; i < 15; i++) {
    const candidate = new Date(ist.getTime() + diff * 1000);
    if (isTradingDay(candidate)) break;
    diff += 86400;
  }
  return diff * 1000;
}

function scheduleDailyHLC() {
  const ms = msUntil(15, 31);
  console.log(`⏰ Next HLC fetch in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    await fetchDayHLC();
    scheduleDailyHLC();
  }, ms);
}

function msToNextMinute01() {
  const ist = getIST();
  const s = ist.getUTCSeconds();
  const ms = ist.getUTCMilliseconds();
  return (60 - s) * 1000 - ms + 1000;
}

const bsMinBuy = new Map();
const bsMinSell = new Map();
const buyersInfo = new Map();

async function loadBSMinuteArrays(date) {
  try {
    const activeTokens = STOCKS.map(s => String(s.token));
    const { rows } = await db.query(
      `SELECT token, bs_1min_buy, bs_1min_sell FROM strategy_bs_snapshot
       WHERE date=$1 AND strategy_id='momentum' AND bs_1min_buy IS NOT NULL AND token = ANY($2)`,
      [date, activeTokens]
    );
    bsMinBuy.clear(); bsMinSell.clear();
    for (const r of rows) {
      bsMinBuy.set(String(r.token), (r.bs_1min_buy || []).map(x => +x));
      bsMinSell.set(String(r.token), (r.bs_1min_sell || []).map(x => +x));
    }
    if (rows.length) console.log(`⚖️ BS minute arrays loaded: ${rows.length} tokens`);
  } catch (e) { console.error('BS minute arrays load failed:', e.message); }
}

function computeBuyersGroups() {
  buyersInfo.clear();
  for (const [token, buys] of bsMinBuy) {
    const sells = bsMinSell.get(token) || [];
    const n = Math.min(buys.length, sells.length);
    if (n < 1) continue;
    let strongMin = 0;
    let latest = 0;
    for (let i = 0; i < n; i++) {
      const tot = buys[i] + sells[i];
      if (tot <= 0) continue;
      const r = buys[i] / tot;
      if (i === n - 1) latest = r;
      if (r >= 0.55) strongMin++;
    }
    if (latest < 0.55) continue;
    const cont = strongMin >= Math.max(1, Math.ceil(n * 0.6));
    buyersInfo.set(token, { ratio: +latest.toFixed(3), cont, n });
  }
  for (const [token, arr] of depthSec) {
    if (!arr.length) continue;
    const latest = arr[arr.length - 1].r;
    if (latest < 0.55) continue;
    const strong = arr.filter(x => x.r >= 0.55).length;
    const cont = strong >= Math.max(1, Math.ceil(arr.length * 0.6));
    buyersInfo.set(token, { ratio: +latest.toFixed(3), cont, n: arr.length, src: 'depth' });
  }
  return buyersInfo;
}

function broadcastBuyers() {
  if (!sseClients.size) return;
  sseSend(`data: ${JSON.stringify({
    type: 'buyers',
    buyers: Object.fromEntries([...buyersInfo.entries()].map(([t, v]) => [t, v]))
  })}\n\n`);
}

async function appendBSMinuteSnapshot(prevKey, prevTs, date) {
  const tokens = [], buys = [], sells = [], tss = [];
  for (const st of STOCKS) {
    const tk = String(st.token);
    const dc = depthCache.get(tk);
    const fresh = dc && (Date.now() - dc.ts) < 5000;
    const bs = bsCache.get(tk);
    const bq = fresh ? dc.buyQty : bs?.buyQty;
    const sq = fresh ? dc.sellQty : bs?.sellQty;
    if (bq == null || sq == null) continue;
    tokens.push(tk);
    buys.push(bq);
    sells.push(sq);
    tss.push(prevTs);
  }
  if (!tokens.length) return;
  for (let i = 0; i < tokens.length; i++) {
    const ab = bsMinBuy.get(tokens[i]) || []; ab.push(buys[i]); bsMinBuy.set(tokens[i], ab);
    const as_ = bsMinSell.get(tokens[i]) || []; as_.push(sells[i]); bsMinSell.set(tokens[i], as_);
  }
  await db.query(
    `UPDATE strategy_bs_snapshot AS s
     SET bs_1min_buy  = COALESCE(s.bs_1min_buy,  ARRAY[]::numeric[]) || v.b,
         bs_1min_sell = COALESCE(s.bs_1min_sell, ARRAY[]::numeric[]) || v.s,
         bs_1min_ts   = COALESCE(s.bs_1min_ts,   ARRAY[]::timestamptz[]) || v.t
     FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::timestamptz[]) AS v(token, b, s, t)
     WHERE s.date = $5 AND s.token = v.token AND s.strategy_id = 'momentum'`,
    [tokens, buys, sells, tss, date]
  );
  computeBuyersGroups();
  broadcastBuyers();
  console.log(`⚖️ BS minute snapshot: ${tokens.length} tokens @ ${prevKey} | strong buyers: ${buyersInfo.size}`);
}

function startBSInterval() {
  if (bsIntervalTimer) return;
  const loop = () => {
    bsIntervalTimer = setTimeout(async () => {
      const ist = getIST();
      const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
      if (!isTradingDay(ist) || secs >= 15 * 3600 + 30 * 60) {
        bsIntervalTimer = null;
        console.log('💹 BS minute loop stopped (EOD)');
        return;
      }
      const d = new Date(ist);
      d.setUTCMinutes(d.getUTCMinutes() - 1);
      d.setUTCSeconds(0, 0);
      const prevKey = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
      const prevTs = d.toISOString().replace('Z', '+05:30');
      const date = ist.toISOString().split('T')[0];
      try { await autoFetchBS({ silent: true }); } catch (e) { console.error('BS minute error:', e.message); }
      try { await appendBSMinuteSnapshot(prevKey, prevTs, date); } catch (e) { console.error('BS snapshot failed:', e.message); }
      loop();
    }, msToNextMinute01());
  };
  loop();
  console.log('💹 BS 1-min loop started (:01 aligned, 30s interval band)');
}

function scheduleBSAutoFetch() {
  const ms = msUntil(9, 15);
  console.log(`⏰ Next auto-BS in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    await autoFetchBS();
    startBSInterval();
    scheduleBSAutoFetch();
  }, ms);
}

// ============================================================
// AI POST-MARKET ANALYSIS (4:30 PM)
// ============================================================
async function runAIPostMarket() {
  if (!process.env.DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY.trim() === '') {
    console.log('🛑 AI Engine: No API key found. Background run rejected.');
    return;
  }
  const queue = [...STOCKS]; 
  let processed = 0;

  for (const stock of queue) {
    const sym = stock.sym;
    const token = String(stock.token);

    try {
      await generateAIPlan(db, token, sym);
    } catch (e) {
      console.error(`❌ AI Engine error for ${sym}:`, e.message);
    }
    
    processed++;
    if (processed % 25 === 0) {
      console.log(`🧠 AI Engine Progress: ${processed}/${queue.length} stocks analyzed.`);
    }
    await new Promise(r => setTimeout(r, 500)); 
  }
  console.log('🧠 AI Engine: Post-Market analysis complete!');
}

function scheduleAIPostMarket() {
  const ms = msUntil(16, 30);
  console.log(`⏰ Next AI Post-Market analysis in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    await runAIPostMarket();
  }, ms);
}

// ============================================================
// AI PRE-MARKET TRIGGER CHECK (9:08 AM)
// ============================================================
async function runAIPreMarketCheck() {
  if (!isTradingDay(getIST())) return;
  console.log('🎯 9:08 AM: Checking AI Triggers against Pre-Open...');

  try {
    const { rows: plans } = await db.query(`SELECT * FROM ai_trade_plans WHERE date = CURRENT_DATE`);
    if (!plans.length) {
      console.log('⚠️ No AI plans found for today.');
      return;
    }

    const tokens = plans.map(p => p.token);
    const quotes = await fetchQuotesForTokens(tokens);
    
    const preOpenMap = {};
    for (const q of quotes) {
      preOpenMap[String(q.token)] = q.ltp;
    }

    for (const plan of plans) {
      const preOpen = preOpenMap[plan.token];
      if (!preOpen) continue;

      if (plan.buy_trigger && preOpen >= plan.buy_trigger) {
        console.log(`🚀 9:08 AM TRIGGER: ${plan.sym} BUY | Pre-Open: ${preOpen} >= Trigger: ${plan.buy_trigger}`);
      } else if (plan.sell_trigger && preOpen <= plan.sell_trigger) {
        console.log(`🚀 9:08 AM TRIGGER: ${plan.sym} SELL | Pre-Open: ${preOpen} <= Trigger: ${plan.sell_trigger}`);
      }
    }
  } catch (e) {
    console.error('Error in 9:08 AM Pre-Open check:', e.message);
  }
}

function scheduleAIPreMarketCheck() {
  const ms = msUntil(9, 8);
  console.log(`⏰ Next AI Pre-Open Check in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    await runAIPreMarketCheck();
    scheduleAIPreMarketCheck();
  }, ms);
}

function scheduleMorningPreload() {
  const ms = msUntil(9, 0);
  console.log(`⏰ Next morning preload in ${Math.round(ms / 60000)} min`);
  setTimeout(async () => {
    bsFreshDate = null;
    bsCache.clear();
    chipList.clear();
    chipDate = null;
    console.log('🧹 Morning purge: bsCache + chipList cleared, bsFreshDate reset');

    await loadPrevCloseFromDB();
    await loadTodayWSClosesFromDB();
    scheduleMorningPreload();
  }, ms);
}

// ─── v7: Kotak MTF margin cache reload (step 5) ──────────────────────
function startMarginRefreshLoop() {
  setInterval(() => {
    const ist = getIST();
    if (!isTradingDay(ist)) return;
    const secs = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
    if (secs < 9 * 3600 + 15 * 60 || secs > 15 * 3600 + 30 * 60) return;
    maybeRefreshMargins('angelone').catch(() => {});
  }, 5 * 60 * 1000);
}

registerAdminRoutes(app, {
  db, SECRET,
  auth, adminOnly, log,
  loadHolidaysFromDB
});

// NEW: Helper function for btstRoutes.js to map token to sector
app.getSectorByToken = () => {
  return SECTOR_BY_TOKEN;
};

// Pass a function to get live sector rankings
registerBtstRoutes(app, db, () => {
   
  const by = {};
  for (const s of STOCKS) {
    const t = String(s.token);
    const sec = s.sector || 'MISC';
    const ltp = getCachedLTP(t) ?? bsCache.get(t)?.ltp ?? null;
    const open = bsCache.get(t)?.dayOpen ?? null;
    
    // Only calculate sectors that actually have stocks with data
    const e = by[sec] || (by[sec] = { sector: sec, sumOpen: 0, nOpen: 0 });
    if (!ltp || !open || open <= 0) continue;
    
    const openPct = ((ltp - open) / open) * 100;
    e.sumOpen += openPct;
    e.nOpen++;
  }
  
  // Sort sectors by their average open gain %
  const sectors = Object.values(by)
    .map(e => ({ sector: e.sector, avg: e.nOpen ? e.sumOpen / e.nOpen : -999 }))
    .sort((a, b) => b.avg - a.avg);
    
  const rankMap = {};
  sectors.forEach((s, i) => { rankMap[s.sector] = i + 1; });
  return rankMap;
});

registerWatchlistRoutes(app, { db, auth });// <-- ADD THIS related to watclist

// 🕘 Intraday 15-min ORB setup screener — /api/intraday (scan + stock)
registerIntradayRoutes(app, db, auth);
// 🕘 q15 boundary-close admin routes: POST /api/admin/force-q15, GET /api/admin/q15-status
registerQ15Routes(app, Q15_DEPS);

// 🕛 1-hour backfill admin routes: POST /api/admin/fetch-hist60, GET /api/admin/fetch-hist60-progress
// (closures so hist15Running/historicalRunning are read fresh — never touches ws_15min_*, q15_* or first15_*)
registerHourly60Routes(app, {
  db,
  STOCKS,
  fetchAngelInterval,
  isSessionError,
  isRateError,
  getSessionStatusREST,
  loginREST,
  forceRelogin: forceReloginREST,
  getHistoricalRunning: () => historicalRunning,
  getHist15Running: () => hist15Running,
  auth,
  adminOnly
});

// v9: ONE trade-mode system for the whole platform (LIVE toggle).
ensureTradeModeColumn(db);
registerTradeModeRoutes(app, { auth });

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`✅ Server on port ${PORT} — v5.53 (Ultra Clean)`);
  
  initMarginService(db, getBrokerSession);

  /* STEP 4 — dynamic feed registry. Reuses the SAME WS connection that
     startWebSocketForReadyPhase() opens; opens no extra socket, changes no flow.
     restore runs only after WS is up (guarded inside DynFeed) and is non-blocking. */
  initDynFeed({
    db,
    addWsTokens: addTokens,
    coreCount: STOCKS.length,
    isDynToken,
    isWsReady: () => wsStarted,
    restoreSQL: 'SELECT DISTINCT token FROM manual_watchlist'
  });
  app.addDynamicTokens = addDynamicTokens;   // STEP 7 calls this from /api/watchlist/add
  app.getDynStats = getDynStats;
  app.noteDynSym = noteDynSym;
  restoreDynamicTokens();

  try { 
    await loginREST(); 
    console.log('✅ [REST] Logged in via Single Session'); 
  } catch (e) { 
    console.error('⚠️ [REST] login failed:', e.message); 
  }

  await loadHolidaysFromDB();
  await ensureFirst15Columns();
  await ensureFirst60Columns();
  await loadPrevCloseFromDB();
  await loadAvgVolumeFromDB(); 
  await loadLastEodVolumeFromDB();
  await loadBSCacheFromDB();
  await loadBSMinuteArrays(getIST().toISOString().split('T')[0]);
  await loadFirst15FromDB(getIST().toISOString().split('T')[0]);
  await loadFirst60FromDB(getIST().toISOString().split('T')[0]);
  await ensureQ15Columns(Q15_DEPS);
  await loadQ15FromDB(Q15_DEPS, getIST().toISOString().split('T')[0]);

  computeBuyersGroups();
  updateMarketBreadth();

  try {
    const quotes = await fetchQuotesForTokens(INDEX_TOKENS);
    if (quotes) {
      for (const q of quotes) {
        if (q.close && q.close > 0) prevCloseCache.set(String(q.token), +q.close);
        if (q.ltp && q.ltp > 0) setCachedLTP(String(q.token), +q.ltp);
      }
      console.log(`📊 Indices LTP & PrevClose fetched via Quote API`);
    }
  } catch(e) { console.log('Indices Quote fetch failed', e.message); }

  initAutoTrader({
    db,
    getJwt: getJwtREST,
    apiKey: process.env.ANGEL_API_KEY,
    clientCode: process.env.ANGEL_CLIENT_ID,
    symByToken: SYM_BY_TOKEN,
    getLtp: getCachedLTP,
    getLeverage: (broker, token) => getLeverage(broker, token),
    perTrade: Number(process.env.AUTO_PER_TRADE || 25000),
    getDayOpen: (t) => bsCache.get(String(t))?.dayOpen ?? null,
    getFirst15: (t) => first15Cache.get(String(t)) ?? null, // ORB: quote-accurate 09:15→09:30 candle
    getUsers: buildAutoUsers,
    getTradeMode: (uid) => getTradeMode(uid),   // v9: per-user LIVE toggle (replaces AUTO_TRADE env)
       getRvol: (t) => {
      const tk = String(t);
      const cum = lastWsVolume.get(tk) ?? bsCache.get(tk)?.volume ?? null;
      const avg = avgVolume5D.get(tk) || 0;
      return (cum != null && avg > 0) ? +(cum / avg).toFixed(2) : null;
    },
     
    getPrevClose: (t) => prevCloseCache.get(String(t)) ?? null   // ← ADDED: v5.1 requires this
  });
  await loadOpenPositions(getIST().toISOString().split('T')[0]);
  
  await loadTodayWSClosesFromDB();

  const todayStrForVwap = getIST().toISOString().split('T')[0];
  vwapDate = todayStrForVwap;
  for (const [tk, closes] of wsTodayCloses) {
    const vols = wsTodayVols.get(tk) || [];
    let pv = 0, vv = 0;
    for (let i = 0; i < closes.length; i++) {
      const v = vols[i] || 0;
      pv += closes[i] * v;
      vv += v;
    }
    if (vv > 0) {
      vwapPV.set(tk, pv);
      vwapV.set(tk, vv);
      lastWsAvg.set(tk, +(pv / vv).toFixed(2));
    }
  }
  console.log(`🧮 VWAP seeded from stored minutes: ${vwapPV.size} tokens`);

  await loadCachedMargins('angelone');

  const nowIST = getIST();
  const mins = nowIST.getUTCHours() * 60 + nowIST.getUTCMinutes();
  const secs = nowIST.getUTCHours() * 3600 + nowIST.getUTCMinutes() * 60 + nowIST.getUTCSeconds();
  const dow = nowIST.getUTCDay();

   if (isTradingDay(nowIST) && mins >= 916 && mins <= 940) {
    console.log('🔔 Late startup — fetching day H/L/C');
    fetchDayHLC();
  }
  const bsStart = 9 * 3600 + 15 * 60;
  const bsEnd   = 15 * 3600 + 30 * 60;
  if (isTradingDay(nowIST) && secs >= bsStart && secs < bsEnd) {
    const pB = getScreenerPhase();
    if (pB.date) {
      try {
        const { rows } = await db.query(
          'SELECT COUNT(*) AS cnt FROM strategy_bs_snapshot WHERE date=$1 AND strategy_id=$2',
          [pB.date, 'momentum']
        );
        if (+rows[0].cnt === 0) {
          console.log('🔔 Late startup — running auto-BS catch-up');
          await autoFetchBS();
        } else {
          bsFreshDate = pB.date;
          console.log('🔔 Late startup — bsFreshDate set from existing rows');
        }
      } catch (e) { console.error('BS catch-up failed:', e.message); }
    }
    console.log('🔔 Late startup — starting BS 30s interval');
    startBSInterval();
  }

  scheduleDailyHLC();
  scheduleFirst15Fetch();
  scheduleFirst60Fetch();
  startQ15Scheduler(Q15_DEPS);   // 🕘 q15: getQuote boundary closes @09:45…15:30 (shrinking pool)
  scheduleBSAutoFetch();
  scheduleMorningPreload();
  scheduleAIPostMarket();
  scheduleAIPreMarketCheck();
  startMarginRefreshLoop();

  maybeRefreshMargins('angelone', { force: true }).catch(() => {});

  setInterval(updateMarketBreadth, 5000);

  console.log('ℹ️  Schedule: WS@9:14:55 | BS@9:15 (every min) | First15Quote@9:30:01 | HLC@15:31 | AI@16:30 | Preload@9:00 | Margins@5min');
  console.log('⚠️  MANUAL-ONLY (button driven): 📥 Fetch Historical (5-min) | 📈 Fetch Volume History (ONE_DAY)');
});
