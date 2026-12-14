/* ============================================================
   Kotak_Portfolio.js — Margins, Positions & Holdings for Kotak
   ------------------------------------------------------------
   FIX (2026-12-10): Real-time margin via official endpoint
     POST <baseUrl>/quick/user/check-margin
   (old /quick/order/margin does not exist -> 404 -> fixed fallback)
   Docs: github.com/Kotak-Neo/Kotak-Neo -> docs/portfolio-and-funds-apis/margins.md
   ============================================================ */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getKotakSession } from './Kotak_Auth.js';

// ─── Resilient fetch: timeout + auto-retry on transient network errors ───
// The Kotak gateway intermittently drops sockets (undici "fetch failed") and
// can answer 429/502/503/504 (per official docs). Retry before giving up.
async function fetchWithRetry(url, options = {}, { retries = 2, timeoutMs = 8000, label = '' } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 429 || res.status >= 500) throw new Error(`Kotak HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastErr = e;
      const why = e?.cause?.code || e?.name || e?.message || 'fetch failed';
      console.warn(`⚠️ [Kotak] ${label} attempt ${attempt + 1}/${retries + 1} failed (${why})${attempt < retries ? ' — retrying…' : ''}`);
      if (attempt < retries) await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
}

// Helper for GET requests (With JSON cleaning)
async function kotakGet(userId, endpoint) {
  const session = getKotakSession(userId);
  if (!session) {
    throw new Error('Kotak session not found or expired. Please login again.');
  }

  const cleanBaseUrl = session.baseUrl.replace(/\/$/, '');
  const url = `${cleanBaseUrl}${endpoint}`;
  const headers = {
    'Auth': session.token,
    'Sid': session.sid,
    'neo-fin-key': 'neotradeapi'
  };

  const res = await fetch(url, { method: 'GET', headers });
  const rawText = await res.text();
  
  if (!rawText || rawText.trim() === '') return { stat: 'Ok', data: [] };

  // ✅ Clean dirty JSON from Kotak
  const jsonStart = rawText.search(/[\[{]/);
  const jsonEnd = Math.max(rawText.lastIndexOf('}'), rawText.lastIndexOf(']'));
  if (jsonStart === -1 || jsonEnd === -1) throw new Error('Invalid response format');

  const cleanJson = rawText.substring(jsonStart, jsonEnd + 1);
  const data = JSON.parse(cleanJson);

  if (data.stat && data.stat !== 'Ok') {
    if (data.emsg === 'No Data' || data.stCode === 5203) return { stat: 'Ok', data: [] };
    throw new Error(data.emsg || data.message || 'Failed to fetch data');
  }

  return data;
}

export async function getMargins(userId) {
  try {
    const session = getKotakSession(userId);
    if (!session) throw new Error('Kotak session not found. Please login again.');

    const cleanBaseUrl = session.baseUrl.replace(/\/$/, '');
    const res = await fetchWithRetry(`${cleanBaseUrl}/quick/user/limits`, {
      method: 'GET',
      headers: {
        'Auth': session.token, 'Sid': session.sid, 'neo-fin-key': 'neotradeapi'
      }
    }, { retries: 2, timeoutMs: 8000, label: 'limits' });
    
    const rawText = await res.text();
    if (!rawText || rawText.trim() === '') return { success: false, error: 'Empty response' };

    // Find the start of a JSON object { or array [
    const jsonStart = rawText.search(/[\[{]/);
    const jsonEnd = Math.max(rawText.lastIndexOf('}'), rawText.lastIndexOf(']'));
    
    if (jsonStart === -1 || jsonEnd === -1) {
      throw new Error(`Invalid response format: ${rawText.substring(0, 30)}`);
    }

    const cleanJson = rawText.substring(jsonStart, jsonEnd + 1);
    const data = JSON.parse(cleanJson);

    if (data.stat && data.stat !== 'Ok') {
      throw new Error(data.emsg || data.message || 'Kotak API error');
    }

    // Handle if Kotak just returns an empty array []
    if (Array.isArray(data.data) && data.data.length === 0) {
      return { success: true, availableCash: 0, collateral: 0 };
    }

    const limits = Array.isArray(data.data) ? data.data[0] : (data.data || {});
    
    return {
      success: true,
      availableCash: parseFloat(limits.Net || 0),
      collateral: parseFloat(limits.CollateralValue || 0),
      raw: limits
    };
  } catch (error) {
    console.error(`❌ [Kotak] Fetch Margins Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

export async function getPositions(userId) {
  try {
    const data = await kotakGet(userId, '/quick/user/positions');
    const list = Array.isArray(data.data) ? data.data : [];
    
    // ✅ Properly map Kotak's fields & add token for live LTP
    const positions = list.map(p => ({
      sym: p.trdSym || p.sym || '—',
      qty: parseInt(p.netQty || p.qty || 0),
      avgPrice: parseFloat(p.avgPrc || 0),
      ltp: parseFloat(p.ltp || 0),
      pnl: parseFloat(p.upl || 0),
      product: p.prod || 'MIS',
      token: p.tk || p.token // ✅ Added token
    }));
    return { success: true, positions };
  } catch (error) {
    console.error(`❌ [Kotak] Fetch Positions Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

export async function getHoldings(userId) {
  try {
    const data = await kotakGet(userId, '/quick/user/holdings');
    const list = Array.isArray(data.data) ? data.data : [];
    
    const holdings = list.map(h => ({
      sym: h.trdSym || h.sym || '—',
      qty: parseInt(h.qty || 0),
      avgPrice: parseFloat(h.avgPrc || 0),
      ltp: parseFloat(h.ltp || 0),
      pnl: parseFloat(h.upl || 0),
      token: h.tk || h.token // ✅ Added token
    }));
    return { success: true, holdings };
  } catch (error) {
    console.error(`❌ [Kotak] Fetch Holdings Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

/* ============================================================
   Kotak Scrip Master — symbol → token resolver
   check-margin needs `tok` (pSymbol), NOT the trading symbol.
   Downloads the official NSE_CM master once per day (~3 MB),
   caches in memory + on disk next to this file.
   URL pattern (public, no auth needed):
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
   Payload  : jData = { brkName, brnchId, exSeg, prc, prcTp,
                        prod, qty, tok, trnsTp }
   Response : { data: { avlCash, avlMrgn, insufFund, ordMrgn, reqdMrgn,
                        mrgnUsd, totMrgnUsd, rmsVldtd, stat, stCode } }
   Field semantics (official Kotak Neo docs + observed RMS behaviour):
     ordMrgn              = margin blocked for THIS order  ← the real "user margin"
     totMrgnUsd-mrgnUsd   = cross-check for this order's margin slice
     reqdMrgn             = ADDITIONAL funds still required (shortfall).
                            It is 0 whenever available cash already covers the
                            order — it is NOT the order margin. (The old code
                            read this field first, hence "User Margin ₹0".)
   Works for MIS (intraday), MTF, CNC, NRML — real RMS margin,
   not fixed 5x / 3.3x leverage.
   ============================================================ */
export async function calculateOrderMargin(userId, sym, qty, price, product, side = 'B', token = null, es = 'nse_cm') {
  try {
    const session = getKotakSession(userId);
    if (!session) throw new Error('Kotak session not found. Please login again.');

    // check-margin requires the instrument TOKEN, not the trading symbol.
    // If caller has no token, resolve from Kotak's own scrip master.
    const tTok0 = Date.now();
    const tok = token ? String(token) : await resolveKotakToken(sym, es);
    const tTok1 = Date.now();

    const px = Number(price) > 0 ? String(price) : '0';
    const payload = {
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

    const cleanBaseUrl = session.baseUrl.replace(/\/$/, '');
    const url = `${cleanBaseUrl}/quick/user/check-margin`;

    const res = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'Auth': session.token,
        'Sid': session.sid,
        'neo-fin-key': 'neotradeapi',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ jData: JSON.stringify(payload) })
    }, { retries: 2, timeoutMs: 8000, label: `check-margin ${sym}` });

    const rawText = await res.text();
    console.log(`⏱️ [Kotak] check-margin ${sym}: token=${tTok1 - tTok0}ms api=${Date.now() - tTok1}ms`);

    // Guard: Kotak gateway sometimes returns an HTML 404 page
    if (rawText.includes('404 page not found')) {
      throw new Error('Kotak API 404: Endpoint not found');
    }

    const jsonStart = rawText.indexOf('{');
    const jsonEnd = rawText.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd === -1) {
      throw new Error(`Invalid response: ${rawText.substring(0, 80)}`);
    }

    const data = JSON.parse(rawText.substring(jsonStart, jsonEnd + 1));

    if (data.stat !== 'Ok') {
      throw new Error(data.emsg || `Margin calc failed from Kotak (stCode ${data.stCode})`);
    }

    // Official response wraps the fields in `data` (tolerate flat/array too)
    let m = data;
    if (Array.isArray(data.data) && data.data[0]) m = { ...data, ...data.data[0] };
    else if (data.data && typeof data.data === 'object') m = { ...data, ...data.data };

    const num = v => { const n = parseFloat(v); return isFinite(n) ? n : NaN; };
    const orderMargin = num(m.ordMrgn);                                  // THIS order's blocked margin
    const marginSlice = (isFinite(num(m.totMrgnUsd)) && isFinite(num(m.mrgnUsd)))
      ? Math.max(0, num(m.totMrgnUsd) - num(m.mrgnUsd))                  // cross-check
      : NaN;
    const shortfall = num(m.reqdMrgn);                                   // additional funds needed ONLY
    const availableBalance = isFinite(num(m.avlCash)) ? num(m.avlCash)
                       : (isFinite(num(m.avlMrgn)) ? num(m.avlMrgn) : 0);

    // Real margin for this order = ordMrgn, fallback totMrgnUsd-mrgnUsd.
    let requiredMargin = (isFinite(orderMargin) && orderMargin > 0) ? orderMargin
                       : ((isFinite(marginSlice) && marginSlice > 0) ? marginSlice : NaN);

    // Sanity: a BUY MIS/MTF/NRML order can never legitimately block ₹0.
    // If Kotak replies Ok without usable margin fields, flag it (and log the
    // raw body once) instead of silently treating 0 as a real margin.
    const needsMargin = ['MIS', 'MTF', 'NRML'].includes(String(product).toUpperCase())
                        && Number(qty) > 0 && Number(price) > 0;
    if (!isFinite(requiredMargin) && !needsMargin) {
      requiredMargin = isFinite(orderMargin) ? orderMargin : 0;          // e.g. CNC sell vs holdings
    }
    const marginAvailable = !(needsMargin && !isFinite(requiredMargin));
    if (!marginAvailable) {
      console.warn(`⚠️ [Kotak] check-margin ${sym}: stat=Ok but no usable order-margin (ordMrgn=${m.ordMrgn}, totMrgnUsd=${m.totMrgnUsd}, mrgnUsd=${m.mrgnUsd}, reqdMrgn=${m.reqdMrgn}). Raw: ${rawText.substring(0, 400)}`);
    }

    return {
      success: true,
      marginAvailable,                      // false = Kotak sent no usable margin
      requiredMargin: marginAvailable ? requiredMargin : null,  // real RMS order margin
      availableBalance,                     // total cash available
      additionalRequired: isFinite(shortfall) ? shortfall : 0,  // reqdMrgn = shortfall only
      availableMargin: isFinite(num(m.avlMrgn)) ? num(m.avlMrgn) : 0,
      orderMargin: isFinite(orderMargin) ? orderMargin : 0,
      insufficientFunds: isFinite(num(m.insufFund)) ? num(m.insufFund) : 0,
      rmsValidated: m.rmsVldtd === 'OK',    // false = not enough funds
      token: tok,
      raw: m
    };
  } catch (error) {
    console.error(`❌ [Kotak] Margin Calc Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}
