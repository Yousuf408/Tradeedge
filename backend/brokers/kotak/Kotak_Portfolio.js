/* ============================================================
   Kotak_Portfolio.js — Margins/Limits, Positions & Holdings for Kotak
   ------------------------------------------------------------
   FIX (2026-12-14) — why MTF positions / holdings / balance were empty:

   1) getMargins() was calling  GET  <base>/quick/user/limits
      Official doc (portfolio-and-funds-apis/limits.md) says it is a
      POST with a form field  jData={"seg":"ALL","exch":"ALL","prod":"ALL"}
      and the payload is a FLAT object (Net, CollateralValue, MarginUsed,
      NotionalCash …) — NOT wrapped in `data:[]`.
      Wrong method => Kotak gateway answers "404 page not found"
      => "❌ [Kotak] Fetch Margins Failed: Invalid response format: 404 page not found"
      => /balance and /budget-summary could never refresh => budget frozen
         at the pre-buy value.

   2) getHoldings() was calling /quick/user/holdings, which no longer exists.
      Official endpoint is  GET <base>/portfolio/v1/holdings  and the field
      names changed completely (instrumentToken / quantity / averagePrice /
      displaySymbol / closingPrice / unrealisedGainLoss …).
      => "Invalid response format" (HTML 404 body, no JSON braces).

   3) getPositions() parsed fields that Kotak does not return
      (netQty, avgPrc, ltp, upl, tk) => everything came back as 0/undefined,
      so even a real position rendered as qty 0 with no token => no live LTP,
      and the MTF section looked empty. Also, the position row must carry the
      ORDER product (MTF/CNC/MIS) or an MTF filter never matches.
      Endpoint itself is correct: GET <base>/quick/user/positions
      (positions.md) — response fields: prod, exSeg, trdSym, sym, qty,
      buyAmt, sellAmt, flBuyQty, flSellQty, posFlg, sqrFlg, lotSz, hsUpTm.
      NOTE: Kotak sends NO token in the position book, so tokens are resolved
      from Kotak's own scrip master (needed for the live-LTP SSE feed).

   4) Session deaths used to surface as generic parse errors. Now a dead
      session throws KotakSessionExpiredError so the route layer can
      re-login once and retry instead of silently rendering "No positions".
   ============================================================ */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getKotakSession } from './Kotak_Auth.js';

/* ─── Errors ──────────────────────────────────────────────── */
export class KotakSessionExpiredError extends Error {
  constructor(msg = 'Kotak session expired') {
    super(msg);
    this.name = 'KotakSessionExpiredError';
    this.sessionExpired = true;
  }
}

const looksLikeSessionDeath = (body, status) => {
  if (status === 401 || status === 403) return true;
  const msg = String(body?.emsg || body?.message || '').toLowerCase();
  const code = Number(body?.stCode);
  return (
    code === 1003 || code === 1002 || code === 1103 ||
    /invalid session|session (is )?(expired|invalid|timeout)|not logged in|token expired|re-?login/.test(msg)
  );
};

/* ─── v12 (2026-12-26): RESILIENT FETCH — retries, but never blind ────────
   The Kotak gateway intermittently drops sockets (undici "fetch failed") and
   can answer 429/502/503/504 (per official docs) → retry. But a WAF/BLOCK
   page (HTTP 303/403, or an HTML body) must NOT be retried: 2 extra hits on a
   block page is exactly what keeps the block alive. On failure the real HTTP
   status + body head travel inside the error, so the log says
   "check-margin → HTTP 503 text/html" and not "Unexpected end of JSON input". */
async function fetchWithRetry(url, options = {}, { retries = 2, timeoutMs = 8000, label = '' } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      lastErr = e;
      const why = e?.cause?.code || e?.name || e?.message || 'fetch failed';
      console.warn(`⚠️  [Kotak] ${label} attempt ${attempt + 1}/${retries + 1} network failed (${why})${attempt < retries ? ' — retrying…' : ''}`);
      if (attempt < retries) await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
      continue;
    }
    // Transient: 429 / 5xx → back off a touch and retry (bounded).
    if (res.status === 429 || res.status >= 500) {
      const head = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 120);
      lastErr = new Error(`${label} → HTTP ${res.status}${head ? `: ${head}` : ' (empty body)'}`);
      lastErr.httpStatus = res.status;
      console.warn(`⚠️  [Kotak] ${label} attempt ${attempt + 1}/${retries + 1} got HTTP ${res.status}${attempt < retries ? ' — retrying…' : ''}`);
      if (attempt < retries) { await new Promise(r => setTimeout(r, 500 * (attempt + 1))); continue; }
      throw lastErr;
    }
    // 303/401/403 = WAF block or dead session: return it ONCE, the caller
    // decides (session death → single re-login; block → no re-login at all).
    return res;
  }
  throw lastErr || new Error(`${label}: Kotak unreachable after ${retries + 1} attempts`);
}

/** Extract the JSON island from a possibly dirty gateway body. */
function extractJson(rawText, label, endpoint) {
  if (rawText.includes('404 page not found')) {
    throw new Error(`${label}: endpoint "${endpoint}" returned 404 page not found (wrong path/method)`);
  }
  const jsonStart = rawText.search(/[{[]/);
  const jsonEnd = Math.max(rawText.lastIndexOf('}'), rawText.lastIndexOf(']'));
  if (jsonStart === -1 || jsonEnd === -1 || jsonEnd < jsonStart) {
    throw new Error(`${label}: Invalid response format (${rawText.substring(0, 60).trim() || 'empty body'})`);
  }
  return JSON.parse(rawText.substring(jsonStart, jsonEnd + 1));
}

/**
 * Single place that talks to Kotak.
 * Handles: headers, GET/POST(form), 404 detection, stat check, No Data,
 * and typed session-expiry errors.
 */
async function kotakRequest(userId, { method = 'GET', endpoint, form = null, label = 'request', timeoutMs = 8000, retries = 2 }) {
  const session = getKotakSession(userId);
  if (!session) throw new KotakSessionExpiredError('Kotak session not found or expired. Please login again.');

  const cleanBaseUrl = String(session.baseUrl || '').replace(/\/+$/, '');
  const url = `${cleanBaseUrl}${endpoint}`;

  const options = {
    method,
    headers: {
      'accept': 'application/json',
      'Auth': session.token,
      'Sid': session.sid,
      'neo-fin-key': 'neotradeapi',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Connection': 'close' // v7: never reuse a possibly dead keep-alive socket (stale-socket "fetch failed")
    }
  };
  if (form) options.body = new URLSearchParams({ jData: JSON.stringify(form) });

  const res = await fetchWithRetry(url, options, { retries, timeoutMs, label: `${label} ${endpoint}` });
  const rawText = await res.text();
  // v12: keep the real HTTP status on every failure path (was silently lost).
  if (!res.ok) {
    const e = new Error(`${label} ${endpoint} → HTTP ${res.status} ${res.headers.get('content-type') || ''}: ${(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 140) || 'empty body'}`);
    e.httpStatus = res.status;
    if (looksLikeSessionDeath({}, res.status) && (res.status === 401 || res.status === 403)) e.sessionExpired = true;
    throw e;
  }
  if (!rawText || rawText.trim() === '') return { stat: 'Ok', data: [] };

  let data;
  try {
    data = extractJson(rawText, label, endpoint);
  } catch (e) {
    e.httpStatus = res.status;                       // v12: "empty body"/HTML now says HTTP 503
    throw e;
  }

  if (looksLikeSessionDeath(data, res.status)) {
    throw new KotakSessionExpiredError(data.emsg || `Kotak session invalid (stCode ${data.stCode})`);
  }

  // ✅ Tolerant success check: Kotak tenants return "Ok", "OK", "Success",
  // or sometimes no stat at all with stCode 200 — all mean data is valid.
  // Only treat as failure on an explicit non-OK stat, or a bad stCode.
  const rawStat = String(data.stat ?? data?.data?.stat ?? '').toLowerCase();
  const stCode = Number(data.stCode ?? data?.data?.stCode);
  const statBad = rawStat && rawStat !== 'ok' && rawStat !== 'success';
  const codeBad = !rawStat && isFinite(stCode) && stCode >= 400;
  if (statBad || codeBad) {
    const emsg = data.emsg || data.message || '';
    if (/no data/i.test(emsg) || stCode === 5203) return { stat: 'Ok', data: [] };
    throw new Error(`${label}: ${emsg || `Failed to fetch data (stCode ${data.stCode})`}`);
  }

  return data;
}

/** Kotak sometimes wraps rows in `data`, returns them flat, or returns an array. */
function asRows(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.data)) return data.data;
  if (data.data && typeof data.data === 'object') return Array.isArray(data.data) ? data.data : [data.data];
  return [data]; // flat payload (limits / check-margin style)
}

/* ============================================================
   LIMITS / MARGINS  —  POST /quick/user/limits
   ============================================================ */
export async function getMargins(userId) {
  try {
    // Official: POST with jData (seg/exch/prod = ALL). GET on this path 404s.
    // Kotak RMS is often 8-12s slow in market hours — 8s timeout caused
    // "TimeoutError ×3 → Fetch Margins Failed". Give these calls room.
    let rows = asRows(await kotakRequest(userId, {
      method: 'POST',
      endpoint: '/quick/user/limits',
      form: { seg: 'ALL', exch: 'ALL', prod: 'ALL' },
      label: 'limits',
      timeoutMs: 15000
    }));

    // Older tenants answer to GET /quick/user/limits?exSeg=nse_cm — keep as fallback.
    if (!rows.length || rows[0]?.Net === undefined) {
      try {
        const alt = asRows(await kotakRequest(userId, {
          method: 'GET', endpoint: '/quick/user/limits?exSeg=nse_cm', label: 'limits(GET)'
        }));
        if (alt.length && alt[0]?.Net !== undefined) rows = alt;
      } catch { /* keep primary result */ }
    }

    const limits = rows[0] || {};
    const num = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };

    return {
      success: true,
      availableCash: num(limits.Net),                 // net live margin/cash
      totalCash: num(limits.NotionalCash),            // funded cash
      collateral: num(limits.CollateralValue),
      marginUsed: num(limits.MarginUsed),             // already blocked by open orders/positions
      adhoc: num(limits.AdhocMargin),
      boardLotLimit: num(limits.BoardLotLimit),
      category: limits.Category || '',
      raw: limits
    };
  } catch (error) {
    console.error(`❌ [Kotak] Fetch Margins Failed for ${userId}:`, error.message);
    return { success: false, error: error.message, sessionExpired: !!error.sessionExpired };
  }
}

/* ============================================================
   POSITIONS  —  GET /quick/user/positions
   ============================================================ */
export async function getPositions(userId) {
  try {
    let data;
    try {
      data = await kotakRequest(userId, { method: 'GET', endpoint: '/quick/user/positions', label: 'positions', timeoutMs: 15000 });
    } catch (e) {
      if (e.sessionExpired) throw e;
      // Some tenants want an explicit segment filter.
      data = await kotakRequest(userId, { method: 'GET', endpoint: '/quick/user/positions?seg=nse_cm', label: 'positions(seg)', timeoutMs: 15000 });
    }

    const list = asRows(data).filter(r => r && typeof r === 'object');

    const positions = [];
    for (const p of list) {
      const flBuy = parseInt(p.flBuyQty ?? 0) || 0;
      const flSell = parseInt(p.flSellQty ?? 0) || 0;
      const qty = parseInt(p.netQty ?? p.qty ?? (flBuy - flSell)) || 0;
      if (!qty) continue; // fully squared off intraday row — not an open position

      const buyAmt = parseFloat(p.buyAmt ?? 0) || 0;
      let avgPrice = parseFloat(p.avgPrc ?? p.buyPrc ?? 0) || 0;
      if (!avgPrice) {
        // Kotak gives traded value + filled qty, not avg price. Derive it.
        const basis = flBuy > 0 ? flBuy : Math.abs(qty);
        if (buyAmt > 0 && basis > 0) avgPrice = buyAmt / basis;
      }

      const es = (p.exSeg || 'nse_cm').toLowerCase();
      const sym = p.trdSym || p.sym || '—';

      let token = p.tk || p.token || p.instrumentToken || null;
      if (!token && es === 'nse_cm') {
        // Position book has NO token; live LTP (SSE) is keyed on token, so resolve it.
        try { token = await resolveKotakToken(sym, es); } catch { token = null; }
      }

      positions.push({
        sym,
        bareSym: String(sym).toUpperCase().replace(/-(EQ|BZ|BE|SM|ST)$/, ''),
        qty,
        avgPrice,
        ltp: parseFloat(p.ltp ?? p.lastPrc ?? p.stkPrc ?? 0) || 0,
        pnl: parseFloat(p.upl ?? p.pnl ?? 0) || 0,
        buyAmt,
        sellAmt: parseFloat(p.sellAmt ?? 0) || 0,
        product: (p.prod || 'MIS').toUpperCase(),
        es,
        token,
        orderId: p.ordNo || p.genNum || undefined,
        updatedAt: p.hsUpTm || null
      });
    }
    return { success: true, positions };
  } catch (error) {
    console.error(`❌ [Kotak] Fetch Positions Failed for ${userId}:`, error.message);
    return { success: false, error: error.message, sessionExpired: !!error.sessionExpired };
  }
}

/* ============================================================
   HOLDINGS  —  GET /portfolio/v1/holdings (legacy fallback kept)
   ============================================================ */
export async function getHoldings(userId) {
  const candidates = ['/portfolio/v1/holdings', '/quick/user/holdings'];
  let lastErr;

  for (const endpoint of candidates) {
    try {
      const data = await kotakRequest(userId, { method: 'GET', endpoint, label: 'holdings', timeoutMs: 15000 });
      const list = asRows(data).filter(r => r && typeof r === 'object' && (r.instrumentToken || r.tk || r.symbol || r.trdSym));

      const holdings = [];
      for (const h of list) {
        const qty = parseInt(h.quantity ?? h.qty ?? 0) || 0;
        if (!qty) continue;

        const es = (h.exchangeSegment || h.exSeg || 'nse_cm').toLowerCase();
        const sym = h.displaySymbol || h.symbol || h.trdSym || h.sym || '—';
        const avgPrice = parseFloat(h.averagePrice ?? h.avgPrc ?? 0) || 0;
        const ltp = parseFloat(h.closingPrice ?? h.ltp ?? 0) || 0;
        const pnl = parseFloat(h.unrealisedGainLoss ?? h.upl ?? (ltp && avgPrice ? (ltp - avgPrice) * qty : 0)) || 0;

        let token = h.instrumentToken || h.tk || h.token || null;
        if (!token && es === 'nse_cm') {
          try { token = await resolveKotakToken(sym, es); } catch { token = null; }
        }

        holdings.push({
          sym,
          bareSym: String(sym).toUpperCase().replace(/-(EQ|BZ|BE|SM|ST)$/, ''),
          name: h.instrumentName || undefined,
          qty,
          sellableQty: parseInt(h.sellableQuantity ?? qty) || qty,
          avgPrice,
          ltp,
          mktValue: parseFloat(h.mktValue ?? (ltp * qty)) || 0,
          pnl,
          token,
          es,
          // Kotak flags MTF holdings in category/securitySubType on some tenants
          product: /MTF/i.test(`${h.category || ''} ${h.securitySubType || ''} ${h.prod || ''}`) ? 'MTF' : 'CNC'
        });
      }
      return { success: true, holdings };
    } catch (error) {
      if (error.sessionExpired) {
        console.error(`❌ [Kotak] Fetch Holdings Failed for ${userId}:`, error.message);
        return { success: false, error: error.message, sessionExpired: true };
      }
      lastErr = error;
    }
  }

  console.error(`❌ [Kotak] Fetch Holdings Failed for ${userId}:`, lastErr?.message);
  return { success: false, error: lastErr?.message || 'Failed to fetch holdings' };
}

/* ============================================================
   Kotak Scrip Master — symbol → token resolver
   check-margin needs `tok` (pSymbol), NOT the trading symbol, and the
   position/holdings books do not carry a token at all — needed for live LTP.
   Downloads the official NSE_CM master once per day (~3 MB), caches in
   memory + on disk next to this file.
   https://lapi.kotaksecurities.com/wso2-scripmaster/v1/prod/YYYY-MM-DD/transformed-v1/nse_cm-v1.csv
   ============================================================ */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIP_CACHE_FILE = path.join(__dirname, 'kotak_scrip_cache_nse_cm.json');
const scripUrl = (date) =>
  `https://lapi.kotaksecurities.com/wso2-scripmaster/v1/prod/${date}/transformed-v1/nse_cm-v1.csv`;

let scripCache = { loadedFor: null, byTrdSymbol: new Map(), byBareSymbol: new Map() };
let scripLoading = null;

// YYYY-MM-DD in IST (offsetDays negative = past days, for weekends/holidays)
function istDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
}

// CSV line splitter that respects quoted fields
function splitCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function parseScripCsv(text) {
  const lines = text.split(/\r?\n/);
  const header = splitCsvLine(lines[0]).map(h => h.trim());
  const iTok = header.indexOf('pSymbol');
  const iTrd = header.indexOf('pTrdSymbol');
  const iSeg = header.indexOf('pExchSeg');
  if (iTok === -1 || iTrd === -1) throw new Error('Unexpected scrip master CSV format');

  const byTrdSymbol = new Map();
  const byBareSymbol = new Map();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const cols = splitCsvLine(lines[i]);
    if (iSeg !== -1 && (cols[iSeg] || '').trim() !== 'nse_cm') continue;
    const tok = (cols[iTok] || '').trim();
    const trd = (cols[iTrd] || '').trim().toUpperCase();
    if (!tok || !trd) continue;
    byTrdSymbol.set(trd, tok);
    // bare symbol map only from -EQ series (avoids BE/SM/ST ambiguity)
    if (trd.endsWith('-EQ')) byBareSymbol.set(trd.slice(0, -3), tok);
  }
  return { byTrdSymbol, byBareSymbol };
}

function setCacheFromRows(rows, loadedFor) {
  const byTrdSymbol = new Map(rows);
  const byBareSymbol = new Map();
  for (const [trd, tok] of byTrdSymbol) {
    if (trd.endsWith('-EQ')) byBareSymbol.set(trd.slice(0, -3), tok);
  }
  scripCache = { loadedFor, byTrdSymbol, byBareSymbol };
}

async function loadKotakScripMaster() {
  const today = istDateStr();
  if (scripCache.loadedFor === today && scripCache.byTrdSymbol.size) return scripCache;
  if (scripLoading) return scripLoading; // dedupe concurrent downloads

  scripLoading = (async () => {
    // 1) Fresh disk cache (survives server restarts within the same day)
    try {
      const disk = JSON.parse(fs.readFileSync(SCRIP_CACHE_FILE, 'utf8'));
      if (disk.loadedFor === today && Array.isArray(disk.rows) && disk.rows.length) {
        setCacheFromRows(disk.rows, today);
        return scripCache;
      }
    } catch { /* no cache yet */ }

    // 2) Download official master — today, then up to 6 previous days
    for (let off = 0; off <= 6; off++) {
      const fileDate = istDateStr(-off);
      try {
        const res = await fetch(scripUrl(fileDate), { signal: AbortSignal.timeout(30000) });
        if (!res.ok) continue;
        const text = await res.text();
        if (!text.slice(0, 300).includes('pSymbol')) continue; // HTML error page guard
        const { byTrdSymbol, byBareSymbol } = parseScripCsv(text);
        if (!byTrdSymbol.size) continue;
        scripCache = { loadedFor: today, byTrdSymbol, byBareSymbol };
        try {
          fs.writeFileSync(SCRIP_CACHE_FILE, JSON.stringify({
            loadedFor: today, fileDate, rows: [...byTrdSymbol.entries()]
          }));
        } catch { /* disk write is best-effort */ }
        console.log(`📇 [Kotak] Scrip master loaded: ${byTrdSymbol.size} symbols (file ${fileDate})`);
        return scripCache;
      } catch { /* try previous day */ }
    }

    // 3) Last resort: stale cache (tokens rarely change day to day)
    if (scripCache.byTrdSymbol.size) {
      console.warn('⚠️ [Kotak] Scrip master download failed — using stale in-memory cache');
      return scripCache;
    }
    try {
      const disk = JSON.parse(fs.readFileSync(SCRIP_CACHE_FILE, 'utf8'));
      if (Array.isArray(disk.rows) && disk.rows.length) {
        setCacheFromRows(disk.rows, disk.loadedFor || 'stale');
        console.warn('⚠️ [Kotak] Scrip master download failed — using stale disk cache');
        return scripCache;
      }
    } catch { /* nothing */ }

    throw new Error('Kotak scrip master unavailable — cannot resolve symbol to token');
  })();

  try { return await scripLoading; } finally { scripLoading = null; }
}

/**
 * Resolve a Kotak instrument token (pSymbol) from a symbol.
 * Accepts "PIDILITIND", "PIDILITIND-EQ" (case-insensitive).
 * Exported so other modules (swing engine etc.) can reuse it.
 */
export async function resolveKotakToken(sym, es = 'nse_cm') {
  if (es !== 'nse_cm') {
    throw new Error(`Token auto-resolve currently supports nse_cm only (got "${es}")`);
  }
  const s = String(sym || '').trim().toUpperCase();
  if (!s) throw new Error('Empty symbol — cannot resolve Kotak token');

  const cache = await loadKotakScripMaster();
  const tok =
    cache.byTrdSymbol.get(s) ||
    cache.byTrdSymbol.get(`${s}-EQ`) ||
    cache.byBareSymbol.get(s.replace(/-EQ$/, ''));

  if (!tok) throw new Error(`Kotak token not found for "${sym}" in scrip master (nse_cm)`);
  return tok;
}

/* ============================================================
   Calculate EXACT real-time margin from Kotak RMS
   Endpoint : POST <baseUrl>/quick/user/check-margin
   Docs     : portfolio-and-funds-apis/margins.md
   Field semantics:
     ordMrgn              = margin blocked for THIS order ← the real "user margin"
     totMrgnUsd-mrgnUsd   = cross-check for this order's margin slice
     reqdMrgn             = ADDITIONAL funds still required (shortfall), NOT the order margin
   Works for MIS (intraday), MTF, CNC, NRML — real RMS margin.
   ============================================================ */
export async function calculateOrderMargin(userId, sym, qty, price, product, side = 'B', token = null, es = 'nse_cm') {
  try {
    const tTok0 = Date.now();
    const tok = token ? String(token) : await resolveKotakToken(sym, es);
    const tTok1 = Date.now();

    const px = Number(price) > 0 ? String(price) : '0';
    const form = {
      brkName: 'KOTAK',
      brnchId: 'ONLINE',
      exSeg: es,
      prc: px,
      prcTp: px === '0' ? 'MKT' : 'L',
      prod: product || 'CNC',
      qty: String(qty),
      tok,
      trnsTp: String(side || 'B').toUpperCase().startsWith('S') ? 'S' : 'B'
    };

    const data = await kotakRequest(userId, {
      method: 'POST',
      endpoint: '/quick/user/check-margin',
      form,
      label: `check-margin ${sym}`,
      timeoutMs: 15000
    });
    console.log(`⏱️ [Kotak] check-margin ${sym}: token=${tTok1 - tTok0}ms api=${Date.now() - tTok1}ms`);

    // Official response wraps the fields in `data` (tolerate flat/array too)
    let m = data;
    if (Array.isArray(data.data) && data.data[0]) m = { ...data, ...data.data[0] };
    else if (data.data && typeof data.data === 'object') m = { ...data, ...data.data };

    const num = v => { const n = parseFloat(v); return isFinite(n) ? n : NaN; };
    const orderMargin = num(m.ordMrgn);
    const marginSlice = (isFinite(num(m.totMrgnUsd)) && isFinite(num(m.mrgnUsd)))
      ? Math.max(0, num(m.totMrgnUsd) - num(m.mrgnUsd))
      : NaN;
    const shortfall = num(m.reqdMrgn);
    const availableBalance = isFinite(num(m.avlCash)) ? num(m.avlCash)
      : (isFinite(num(m.avlMrgn)) ? num(m.avlMrgn) : 0);

    let requiredMargin = (isFinite(orderMargin) && orderMargin > 0) ? orderMargin
      : ((isFinite(marginSlice) && marginSlice > 0) ? marginSlice : NaN);

    // Sanity: a BUY MIS/MTF/NRML order can never legitimately block ₹0.
    // A SELL (exit of holdings) CAN — v6: treat ₹0 as the real answer for
    // sells instead of "margin unavailable" (old check made every SELL row
    // loop through retries/backfill forever showing ERR / NULL margins).
    const isBuy = !String(side || 'B').toUpperCase().startsWith('S');
    const needsMargin = isBuy && ['MIS', 'MTF', 'NRML'].includes(String(product).toUpperCase())
      && Number(qty) > 0 && Number(price) > 0;
    if (!isFinite(requiredMargin) && !needsMargin) requiredMargin = isFinite(orderMargin) ? orderMargin : 0;
    const marginAvailable = !(needsMargin && !isFinite(requiredMargin));
    if (!marginAvailable) {
      console.warn(`⚠️ [Kotak] check-margin ${sym}: stat=Ok but no usable order-margin. Raw: ${JSON.stringify(m).substring(0, 400)}`);
    }

    return {
      success: true,
      marginAvailable,
      requiredMargin: marginAvailable ? requiredMargin : null,
      availableBalance,
      additionalRequired: isFinite(shortfall) ? shortfall : 0,
      availableMargin: isFinite(num(m.avlMrgn)) ? num(m.avlMrgn) : 0,
      orderMargin: isFinite(orderMargin) ? orderMargin : 0,
      insufficientFunds: isFinite(num(m.insufFund)) ? num(m.insufFund) : 0,
      rmsValidated: m.rmsVldtd === 'OK',
      token: tok,
      raw: m
    };
  } catch (error) {
    console.error(`❌ [Kotak] Margin Calc Failed for ${userId}:`, error.message);
    return { success: false, error: error.message, sessionExpired: !!error.sessionExpired };
  }
}
