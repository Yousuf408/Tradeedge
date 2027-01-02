/* ============================================================================
   realSectors.js — REAL sector data for /api/sectors  (TradeEdge)
   ----------------------------------------------------------------------------
   Problem it solves:
     Old /api/sectors was built from YOUR curated Angel_nifty500.json subset
     (15-26 stocks per sector, disabled ones dropped) + broker WS cache, so
     sector membership & values were not the real market picture.

   New source of truth:
     PRIMARY   : TradingView India scanner (same realtime feed tradingview.com
                 shows). One scan returns EVERY NSE stock (close > 5, NO
                 volume gate) with LTP, open, change% (vs prev close),
                 change-from-open%, volume and RVOL(10d). Stocks are bucketed
                 into YOUR 16 sector names via their industry classification
                 (table below, editable).
     MEMBERSHIP: frozen on the FIRST scan of every IST trading day and stored
                 in .realSectors_membership.json. All later scans of the same
                 day refresh PRICE/VOLUME ONLY for those symbols — nothing is
                 added or dropped mid-day, so sector stock-counts stay flat
                 from 9:15 to close (fixes IT 74 -> 125 creeping growth).
                 Liquidity gate = 10-day AVERAGE volume (static, intraday-stable),
                 not today's cumulative volume.
     PERF      : sector headline % = official NSE sector index (CNXMEDIA, CNXIT,
                 ...) from Yahoo, same number TradingView's index chart shows.
                 sectors[] is sorted by it, so sectors[0] = today's best sector.
     NO-FALLBACK: DATA POLICY — the API only ever returns values from the CURRENT
                 live build. If TV / the index feed fails, the request errors out
                 and the page shows "—". A previous poll's or a previous DAY's
                 number is never substituted for the current one. The on-disk
                 snapshot (.realSectors_snapshot.json) is kept purely to warm the
                 ORB cache after a restart; its sectors[] are never served.
     ENRICH    : "CANDLE SIZE <=9:30" (first 15-min candle) from Yahoo Finance
                 15m chart, background-cached for top movers of each sector.

   Zero npm dependencies (Node >= 18, uses global fetch).

   Integration (backend/server.js):
     import { registerRealSectors } from './realSectors.js';
     ...
     // DELETE the old  app.get('/api/sectors', auth, (req,res)=>{ ... })  block
     registerRealSectors(app, auth);

   Standalone test:
     node realSectors.js            -> http://localhost:8790/api/sectors
   ========================================================================== */

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const __dir = dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ config */
const PORT = Number(process.env.REAL_SECTORS_PORT || 8790);
const TV_URL = 'https://scanner.tradingview.com/india/scan';
const CACHE_TTL_LIVE = 7_000;      // market hours: refetch every 7s
const CACHE_TTL_OFF  = 60_000;    // closed market: 1 min is plenty
const SNAP_FILE = join(__dir, '.realSectors_snapshot.json');
const MEMBER_FILE = join(__dir, '.realSectors_membership.json');
const TV_PAGE = 2500;            // TV accepts 5000, 2500 keeps one request <1s
const TV_MAX_ROWS = 20000;       // unfiltered NSE+MCX-equity scan is ~8.2k rows
const MIN_FREEZE_ROWS = 1000;    // never freeze membership off a partial scan
                                 // (gated liquid universe is ~1.8k, so keep this well below it;
                                 //  real truncation is already caught by scanTV's completeness check)
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Content-Type': 'application/json' };

/* TV industry -> YOUR sector names (keys of Angel_nifty500.json). Edit freely. */
const INDUSTRY_TO_SECTOR = {
  'Major Banks': 'BANK', 'Regional Banks': 'BANK', 'Savings Banks': 'BANK',
  'Finance/Rental/Leasing': 'FINANCIAL', 'Financial Conglomerates': 'FINANCIAL',
  'Investment Banks/Brokers': 'FINANCIAL', 'Investment Managers': 'FINANCIAL',
  'Life/Health Insurance': 'FINANCIAL', 'Multi-Line Insurance': 'FINANCIAL',
  'Specialty Insurance': 'FINANCIAL', 'Insurance Brokers/Services': 'FINANCIAL',
  'Financial Publishing/Services': 'FINANCIAL',
  'Packaged Software': 'IT', 'Information Technology Services': 'IT',
  'Internet Software/Services': 'IT', 'Data Processing Services': 'IT',
  'Computer Communications': 'IT', 'Computer Peripherals': 'IT',
  'Semiconductors': 'IT',
  'Pharmaceuticals: Major': 'PHARMA', 'Pharmaceuticals: Other': 'PHARMA',
  'Pharmaceuticals: Generic': 'PHARMA', 'Biotechnology': 'PHARMA',
  'Medical Specialties': 'PHARMA', 'Medical Distributors': 'PHARMA',
  'Hospital/Nursing Management': 'PHARMA', 'Medical/Nursing Services': 'PHARMA',
  'Motor Vehicles': 'AUTO', 'Auto Parts: OEM': 'AUTO', 'Automotive Aftermarket': 'AUTO',
  'Trucks/Construction/Farm Machinery': 'AUTO',
  'Food: Major Diversified': 'FMCG', 'Food: Specialty/Candy': 'FMCG',
  'Food: Meat/Fish/Dairy': 'FMCG', 'Food Distributors': 'FMCG', 'Food Retail': 'FMCG',
  'Beverages: Alcoholic': 'FMCG', 'Beverages: Non-Alcoholic': 'FMCG',
  'Household/Personal Care': 'FMCG', 'Tobacco': 'FMCG', 'Consumer Sundries': 'FMCG',
  'Agricultural Commodities/Milling': 'FMCG', 'Apparel/Footwear': 'FMCG',
  'Textiles': 'FMCG', 'Home Furnishings': 'FMCG',
  'Steel': 'METAL', 'Aluminum': 'METAL', 'Other Metals/Minerals': 'METAL',
  'Precious Metals': 'METAL', 'Metal Fabrication': 'METAL', 'Coal': 'METAL',
  'Integrated Oil': 'ENERGY', 'Oil & Gas Production': 'ENERGY',
  'Oil Refining/Marketing': 'ENERGY', 'Oil & Gas Pipelines': 'ENERGY',
  'Oilfield Services/Equipment': 'ENERGY', 'Gas Distributors': 'ENERGY',
  'Contract Drilling': 'ENERGY',
  'Electric Utilities': 'POWER', 'Alternative Power Generation': 'POWER',
  'Real Estate Development': 'REALTY', 'Real Estate Investment Trusts': 'REALTY',
  'Homebuilding': 'REALTY',
  'Engineering & Construction': 'INFRA', 'Construction Materials': 'INFRA',
  'Marine Shipping': 'INFRA', 'Environmental Services': 'INFRA',
  'Building Products': 'INFRA',
  'Industrial Machinery': 'CAPITAL_GOODS', 'Electrical Products': 'CAPITAL_GOODS',
  'Aerospace & Defense': 'CAPITAL_GOODS', 'Electronic Production Equipment': 'CAPITAL_GOODS',
  'Electronic Components': 'CAPITAL_GOODS', 'Electronic Equipment/Instruments': 'CAPITAL_GOODS',
  'Tools & Hardware': 'CAPITAL_GOODS', 'Industrial Specialties': 'CAPITAL_GOODS',
  'Miscellaneous Manufacturing': 'CAPITAL_GOODS', 'Containers/Packaging': 'CAPITAL_GOODS',
  'Industrial Conglomerates': 'CAPITAL_GOODS', 'Office Equipment/Supplies': 'CAPITAL_GOODS',
  'Telecommunications Equipment': 'CAPITAL_GOODS', 'Electronics/Appliances': 'CAPITAL_GOODS',
  'Chemicals: Specialty': 'CHEMICAL', 'Chemicals: Major Diversified': 'CHEMICAL',
  'Chemicals: Agricultural': 'CHEMICAL', 'Pulp & Paper': 'CHEMICAL',
  'Forest Products': 'CHEMICAL',
  'Broadcasting': 'MEDIA', 'Cable/Satellite TV': 'MEDIA', 'Movies/Entertainment': 'MEDIA',
  'Publishing: Newspapers': 'MEDIA', 'Publishing: Books/Magazines': 'MEDIA',
  'Advertising/Marketing Services': 'MEDIA', 'Commercial Printing/Forms': 'MEDIA',
  'Airlines': 'SERVICES', 'Hotels/Resorts/Cruise lines': 'SERVICES', 'Restaurants': 'SERVICES',
  'Air Freight/Couriers': 'SERVICES', 'Trucking': 'SERVICES', 'Railroads': 'SERVICES',
  'Other Transportation': 'SERVICES', 'Miscellaneous Commercial Services': 'SERVICES',
  'Other Consumer Services': 'SERVICES', 'Personnel Services': 'SERVICES',
  'Wholesale Distributors': 'SERVICES', 'Specialty Stores': 'SERVICES',
  'Apparel/Footwear Retail': 'SERVICES', 'Electronics/Appliance Stores': 'SERVICES',
  'Internet Retail': 'SERVICES', 'Discount Stores': 'SERVICES',
  'Major Telecommunications': 'SERVICES', 'Wireless Telecommunications': 'SERVICES',
  'Specialty Telecommunications': 'SERVICES',
};
const SKIP_INDUSTRIES = new Set(['Investment Trusts/Mutual Funds']); // MF schemes, not stocks

/* ----------------------------------------- angel token map (SSE/VC ticks) */
let TOKEN_BY_SYM = {};
try {
  const raw = JSON.parse(readFileSync(join(__dir, 'brokers/angelone/Angel_nifty500.json'), 'utf8'));
  const flat = Array.isArray(raw) ? raw : Object.values(raw).flat();
  for (const s of flat) if (s && s.sym && s.token) TOKEN_BY_SYM[String(s.sym).toUpperCase()] = String(s.token);
  console.log(`[realSectors] angel token map: ${Object.keys(TOKEN_BY_SYM).length} symbols`);
} catch { console.log('[realSectors] Angel_nifty500.json not found — tokens fallback to NSE:<SYM>'); }
const tokenOf = sym => TOKEN_BY_SYM[sym] || ('NSE:' + sym);

/* ------------------------------------------------------------ market clock */
const getIST = () => new Date(Date.now() + 5.5 * 3600 * 1000);
function marketOpen() {
  const t = getIST(), d = t.getUTCDay();
  if (d === 0 || d === 6) return false;
  const mins = t.getUTCHours() * 60 + t.getUTCMinutes();
  return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
}

/* ------------------------------------------------------- TradingView scan */
async function tvPage(start) {
  const body = {
    columns: ['name', 'close', 'open', 'change', 'change_from_open', 'volume', 'relative_volume_10d_calc', 'industry'],
    filter: [
      { left: 'close', operation: 'greater', right: 5 },          // penny junk out
      // STATIC liquidity gate: 10-day AVERAGE volume, not today's cumulative.
      // Cumulative 'volume' grows all session (IT 74 -> 125 bug); the 10d avg
      // is identical at 9:16 and 15:29, so membership never drifts intraday.
      { left: 'average_volume_10d_calc', operation: 'greater', right: 50000 },
    ],
    sort: { sortBy: 'name', sortOrder: 'asc' },   // stable across pages (volume sort shifts mid-scan -> dupes)
    range: [start, start + TV_PAGE],
    markets: ['india'],
  };
  const r = await fetch(TV_URL, { method: 'POST', headers: UA, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('TV http ' + r.status);
  return (await r.json()).data || [];
}

async function scanTV() {
  const rows = [];
  let complete = false;
  for (let start = 0; start < TV_MAX_ROWS; start += TV_PAGE) {
    const page = await tvPage(start);
    rows.push(...page);
    if (page.length < TV_PAGE) { complete = true; break; }   // short page = end of universe
  }
  // A truncated scan must NEVER become the day's frozen roster: it would silently
  // drop the tail of the universe (TV sorts by name -> whole letter ranges lost).
  if (!complete) throw new Error('TV scan truncated at ' + TV_MAX_ROWS + ' rows');
  if (!rows.length) throw new Error('TV empty scan');
  const seen = new Map();                     // safety dedupe: keep highest-volume row per symbol
  for (const r of rows) {
    const sym = r.d && r.d[0];
    if (!sym) continue;
    const key = sym.replace(/_/g, '&');       // BSE listing names use _ for & (J_KBANK = J&KBANK)
    const prev = seen.get(key);
    if (!prev || (r.d[5] || 0) > (prev.d[5] || 0)) seen.set(key, r);
  }
  return [...seen.values()];
}

/* ------------------------------------------------ DAILY MEMBERSHIP FREEZE
   Option B (2026-12-31). TV's "volume" column is the day's cumulative running
   total, so membership derived from a live scan used to creep up through the
   session (IT 74 -> 125, ENERGY 18 -> 25). The roster is now captured ONCE on
   the first scan of an IST trading day and persisted; every later scan only
   refreshes the numbers for those same symbols. New listings, re-classified
   industries and transient TV gaps take effect the NEXT trading day, so the
   sector counts stay flat 9:15 -> 15:30 and survive a mid-day restart.
   Delete .realSectors_membership.json to force a re-freeze today. */
let FROZEN = null;                       // { date, at, rows: Map<key, row> }
let FROZEN_STAT = { added: 0, carried: 0 };

const istDay = () => getIST().toISOString().slice(0, 10);
const symKey = sym => String(sym).replace(/_/g, '&');
const admissible = r => !!(r && r.d && r.d[0] && r.d[1] != null && r.d[7] && !SKIP_INDUSTRIES.has(r.d[7]));

function saveFreeze() {
  try {
    writeFileSync(MEMBER_FILE + '.tmp', JSON.stringify({ date: FROZEN.date, at: FROZEN.at, rows: [...FROZEN.rows.values()] }));
    renameSync(MEMBER_FILE + '.tmp', MEMBER_FILE);
  } catch (e) { console.error('[realSectors] membership save fail:', e.message); }
}

function loadFreeze(day) {
  try {
    if (!existsSync(MEMBER_FILE)) return null;
    const s = JSON.parse(readFileSync(MEMBER_FILE, 'utf8'));
    if (s.date !== day || !Array.isArray(s.rows) || s.rows.length < MIN_FREEZE_ROWS) return null;
    const rows = new Map();
    for (const r of s.rows) { const k = symKey(r.d && r.d[0]); if (k) rows.set(k, r); }
    return { date: s.date, at: s.at || null, rows };
  } catch { return null; }
}

function freezeRoster(liveRows) {
  const day = istDay();
  if (!FROZEN || FROZEN.date !== day) {
    FROZEN = loadFreeze(day);
    if (!FROZEN) {
      const rows = new Map();
      for (const r of liveRows) { const k = symKey(r.d && r.d[0]); if (k && admissible(r)) rows.set(k, r); }
      if (rows.size < MIN_FREEZE_ROWS) throw new Error('TV scan too small to freeze (' + rows.size + ' rows)');
      FROZEN = { date: day, at: new Date().toISOString(), rows };
      FROZEN_STAT = { added: 0, carried: 0 };
      saveFreeze();
      STATUS.membershipDate = day; STATUS.membershipAt = FROZEN.at; STATUS.membershipSize = rows.size;
      console.log(`[realSectors] membership FROZEN for ${day}: ${rows.size} symbols`);
      return [...rows.values()];
    }
  }
  // Roster is locked: update the known symbols, ignore newcomers, carry absent ones.
  let seen = 0, added = 0;
  for (const r of liveRows) {
    const k = symKey(r.d && r.d[0]);
    if (!FROZEN.rows.has(k)) { if (admissible(r)) added++; continue; }
    if (admissible(r)) { FROZEN.rows.set(k, r); seen++; }   // bad row -> keep yesterday's snapshot
  }
  FROZEN_STAT = { added, carried: FROZEN.rows.size - seen };
  STATUS.membershipDate = FROZEN.date; STATUS.membershipAt = FROZEN.at; STATUS.membershipSize = FROZEN.rows.size;
  STATUS.membershipNew = added; STATUS.membershipCarried = FROZEN_STAT.carried;
  return [...FROZEN.rows.values()];
}

function buildSectors(rows) {
  const by = {};
  for (const r of rows) {
    const [sym, ltp, open, chg, chgOpen, vol, rvol, industry] = r.d;
    if (!sym || ltp == null || !industry || SKIP_INDUSTRIES.has(industry)) continue;
    const sector = INDUSTRY_TO_SECTOR[industry] || 'MISC';
    const prevPct = +(+chg).toFixed(2);
    const openPct = chgOpen == null ? null : +(+chgOpen).toFixed(2);
    const prev = chg != null && +chg !== -100 ? +(ltp / (1 + (+chg) / 100)).toFixed(2) : null;
    (by[sector] ||= { sector, up: 0, down: 0, flat: 0, noData: 0, so: 0, no: 0, sp: 0, np: 0, stocks: [] });
    const e = by[sector];
    if (openPct != null) {
      if (ltp > open) e.up++; else if (ltp < open) e.down++; else e.flat++;
      e.so += openPct; e.no++;
    } else e.noData++;
    if (prevPct != null) { e.sp += prevPct; e.np++; }
    e.stocks.push({
      sym, token: tokenOf(sym), ltp, open: open ?? null, prev,
      openPct, prevPct,
      volume: vol > 0 ? vol : null,
      rvol: rvol != null ? +(+rvol).toFixed(1) : null,
      orbSize: orbOf(sym),
    });
  }
  const sectors = Object.values(by).map(e => ({
    sector: e.sector, up: e.up, down: e.down, flat: e.flat, noData: e.noData,
    avgOpenPct: e.no ? +(e.so / e.no).toFixed(2) : null,
    avgPrevPct: e.np ? +(e.sp / e.np).toFixed(2) : null,
    stocks: e.stocks.sort((a, b) => (b.openPct ?? -999) - (a.openPct ?? -999)),
  })).sort((a, b) => (b.avgOpenPct ?? -999) - (a.avgOpenPct ?? -999));
  if (!sectors.length) throw new Error('no sectors built');
  return sectors;
}

/* --------------------------------------------------- cache + snapshot I/O */
let CACHE = { ts: 0, sectors: null, source: null };
let STATUS = { tvOk: null, tvErr: null, snapDate: null, orbSyms: 0, lastBuild: null,
               membershipDate: null, membershipAt: null, membershipSize: 0, membershipNew: 0, membershipCarried: 0,
               idxOk: 0, idxErr: 0 };

function saveSnap(sectors) {
  try {
    writeFileSync(SNAP_FILE + '.tmp', JSON.stringify({ ts: Date.now(), sectors, orb: ORB_CACHE, orbTs: ORB_TS }));
    renameSync(SNAP_FILE + '.tmp', SNAP_FILE);
  } catch (e) { console.error('[realSectors] snap save fail:', e.message); }
}

function loadSnap() {
  try {
    if (!existsSync(SNAP_FILE)) return null;
    const s = JSON.parse(readFileSync(SNAP_FILE, 'utf8'));
    STATUS.snapDate = new Date(s.ts).toISOString();
    if (s.orb) Object.assign(ORB_CACHE, s.orb);
    if (s.orbTs) Object.assign(ORB_TS, s.orbTs);
    STATUS.orbSyms = Object.keys(ORB_TS).length;
    return s.sectors;
  } catch { return null; }
}

async function getSectors() {
  const ttl = marketOpen() ? CACHE_TTL_LIVE : CACHE_TTL_OFF;
  if (CACHE.sectors && Date.now() - CACHE.ts < ttl) return CACHE;
  try {
    const [rows, idx] = await Promise.all([scanTV(), fetchSectorIndices()]);
    const sectors = applyIndices(buildSectors(freezeRoster(rows)), idx);
    CACHE = { ts: Date.now(), sectors, source: 'tradingview-live' };
    STATUS.tvOk = new Date().toISOString(); STATUS.tvErr = null; STATUS.lastBuild = STATUS.tvOk;
    saveSnap(sectors);
    queueOrbWarm(sectors);
  } catch (e) {
    STATUS.tvErr = e.message;
    // No snapshot fallback: an older build must never be returned as if it were live.
    CACHE = { ts: 0, sectors: null, source: null };
    throw e;
  }
  return CACHE;
}

/* ------------------------------------ ORB (<=9:30 candle) via Yahoo 15-min */
const ORB_CACHE = {};
let orbBusy = false;
async function fetchOrb(sym) {
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}.NS?interval=15m&range=1d`;
  const r = await fetch(u, { headers: { 'User-Agent': UA['User-Agent'] }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('yahoo ' + r.status);
  const res = (await r.json()).chart?.result?.[0];
  const q = res?.indicators?.quote?.[0];
  if (!q) throw new Error('yahoo empty');
  const o = q.open?.[0], h = q.high?.[0], l = q.low?.[0];
  if (!o || h == null || l == null) return null;
  return +(((h - l) / o) * 100).toFixed(2);
}
function queueOrbWarm(sectors) {
  if (orbBusy) return;
  orbBusy = true;
  const ttl = marketOpen() ? 15 * 60000 : 12 * 3600000;
  const need = [];
  for (const s of sectors) for (const st of s.stocks.slice(0, 10)) {   // top movers per sector
    const sym = st.sym;
    if (orbOf(sym) == null || Date.now() - (ORB_TS[sym] || 0) > ttl) need.push(sym);
  }
  const batch = need.slice(0, 60);   // rate-limit friendly: 60 per cycle, rest next cycle
  (async () => {
    for (const sym of batch) {
      try { ORB_CACHE[sym] = await fetchOrb(sym); ORB_TS[sym] = Date.now(); STATUS.orbSyms = Object.keys(ORB_TS).length; }
      catch { /* leave null */ }
      await new Promise(r => setTimeout(r, 350));   // be polite to Yahoo
    }
    orbBusy = false;
  })();
}
const ORB_TS = {};
const istDayOf = ms => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
/* CANDLE SIZE <=9:30 is a TODAY-only number. The snapshot on disk carries the previous
   session's ORB values to warm the cache after a restart — showing those as today's candle
   would be exactly the wrong-day leak this file forbids, so an entry is only usable when it
   was captured in the current IST session. */
const orbOf = sym => {
  const t = ORB_TS[sym];
  return (t && istDayOf(t) === istDay()) ? (ORB_CACHE[sym] ?? null) : null;
};

/* ------------------------- official NSE sector indices (Yahoo Finance) ----
   Sector ka headline performance NSE ke OFFICIAL sector index se aata hai
   (CNXMEDIA, CNXIT, ...) — bilkul wahi number jo TradingView ka index chart
   dikhata hai. Constituents ka equal-weight average headline NAHI ban sakta:
   wo illiquid small-caps se distort hota hai (31-Dec: MEDIA avg +1.22% vs
   official +0.23%; PHARMA me sign tak ulta, avg +1.14% vs official -1.05%).
   Sirf MISC ka koi official index nahi — uska indexPct = null aur ranking
   computed avgPrevPct se hoti hai. */
const SECTOR_INDEX = {
  BANK: '^NSEBANK', FINANCIAL: 'NIFTY_FIN_SERVICE.NS', IT: '^CNXIT', PHARMA: '^CNXPHARMA',
  AUTO: '^CNXAUTO', FMCG: '^CNXFMCG', METAL: '^CNXMETAL', ENERGY: '^CNXENERGY',
  REALTY: '^CNXREALTY', INFRA: '^CNXINFRA', MEDIA: '^CNXMEDIA', SERVICES: '^CNXSERVICE',
  // NSE ke naye indices Yahoo pe naye .NS ticker me hain; CAPITAL_GOODS/POWER ke
  // liye NSE ticker Yahoo pe nahi milta, isliye wahan BSE ka official index use
  // hota hai (S&P BSE Capital Goods / S&P BSE Power). Sirf MISC index-less hai.
  // FINANCIAL = Nifty Financial Services (TV: CNXFINANCE). ^CNXFIN MAT use karna —
  // wo FINSRV 25/50 variant hai (2-Jan: -0.24% vs asli index ka -0.17%).
  CHEMICAL: 'NIFTY_CHEMICALS.NS', CAPITAL_GOODS: 'BSE-CG.BO', POWER: 'BSE-POWER.BO',
};
const IDX_TTL = 30_000;
let IDX_CACHE = { ts: 0, map: {} };
const rankKey = s => (s.indexPct ?? s.avgPrevPct ?? -999);   // official index first, else computed

async function fetchIndex(sym) {
  // Daily change is computed from the candle bars, which reproduces TradingView's index
  // header to the last bp (Yahoo's own regularMarketChangePercent can round 1bp off,
  // e.g. NIFTY ENERGY -0.52 vs TV -0.51). The bar walk is null-tail safe: Yahoo keeps a
  // bar with a NULL close for the session that regularMarketPrice belongs to (pre-open,
  // holidays, weekends), so "last non-null bar" is the true previous close whenever its
  // date is older than the quote date; when the series already contains today's bar
  // (intraday), the previous bar is the prior session. Single-bar feeds (some .NS/.BO
  // indices) have no prior bar at all, so chartPreviousClose is their fallback — it is
  // never used otherwise because it is range-dependent.
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1mo`;
  const r = await fetch(u, { headers: { 'User-Agent': UA['User-Agent'] }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('yahoo ' + r.status);
  const res = (await r.json()).chart?.result?.[0];
  const m = res?.meta;
  if (!m) throw new Error('yahoo meta');
  const ts = res?.timestamp || [];
  const raw = res?.indicators?.quote?.[0]?.close || [];
  const bars = [];                          // only sessions that actually produced a close
  for (let i = 0; i < ts.length; i++) if (raw[i] != null) bars.push([new Date(ts[i] * 1000).toISOString().slice(0, 10), raw[i]]);
  const ltp = m.regularMarketPrice ?? (bars.length ? bars[bars.length - 1][1] : null);
  if (ltp == null) throw new Error('yahoo ltp');
  const qDay = m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString().slice(0, 10) : null;
  let prev = null;
  if (bars.length && qDay && bars[bars.length - 1][0] < qDay) prev = bars[bars.length - 1][1];   // quote session's bar not closed in series yet
  else if (bars.length > 1) prev = bars[bars.length - 2][1];                                     // series includes the quote session
  else prev = m.chartPreviousClose;                                                              // single-bar feed
  let pct = prev ? ((ltp / prev) - 1) * 100 : null;
  if (pct == null) pct = Number.isFinite(+m.regularMarketChangePercent) ? +m.regularMarketChangePercent : null;
  if (pct == null) throw new Error('yahoo pct');
  return { name: m.shortName || m.longName || sym, ltp: +ltp, pct: +pct.toFixed(2),
           prev: prev != null ? +(+prev).toFixed(2) : null,
           qDay,                                // session the quote belongs to
           day: istDay(), fetchedAt: Date.now() };
}
async function fetchSectorIndices() {
  if (Object.keys(IDX_CACHE.map).length && Date.now() - IDX_CACHE.ts < IDX_TTL) return IDX_CACHE.map;
  const entries = Object.entries(SECTOR_INDEX);
  const out = {};
  for (let i = 0; i < entries.length; i += 4) {      // 4 ke batches: Yahoo 15-request burst ko throttle karta hai
    await Promise.all(entries.slice(i, i + 4).map(async ([sector, sym]) => {
      for (let a = 0; a < 3; a++) {
        try { out[sector] = await fetchIndex(sym); break; }
        catch (e) {
          if (a === 2) console.error(`[realSectors] idx ${sector} (${sym}) fail: ${e.message}`);
          else await new Promise(r => setTimeout(r, 350 * (a + 1)));
        }
      }
    }));
  }
  // FRESH-ONLY, no last-good merge: a sector whose index fetch failed this poll
  // returns nothing, so its headline is "—". Carrying an older value forward (the
  // old 4-day buffer) is what made a failed POWER fetch print Friday's +0.91 as if
  // it were today's. Cache lifetime is now a single poll (IDX_TTL), never a day.
  IDX_CACHE = { ts: Date.now(), map: out };
  STATUS.idxOk = Object.keys(out).filter(k => SECTOR_INDEX[k]).length;
  STATUS.idxErr = entries.length - Object.keys(out).length;
  return IDX_CACHE.map;
}
/* A cached entry is only usable if it belongs to the current session: fetched today,
   and (while the market is open) actually ticking today. Anything else is "no data". */
function liveIndex(i) {
  if (!i) return null;
  if (i.day !== istDay()) return null;
  if (marketOpen() && i.qDay && i.qDay !== istDay()) return null;
  return i;
}
function applyIndices(sectors, idx) {
  for (const s of sectors) {
    const i = liveIndex(idx[s.sector]);
    s.indexName = i ? i.name : null;
    s.indexLtp  = i ? i.ltp  : null;
    s.indexPct  = i ? i.pct  : null;
    s.indexPrev = i ? i.prev : null;   // official prior close — frontend can show "1,542.00 / 1,538.40"
  }
  sectors.sort((a, b) => rankKey(b) - rankKey(a));   // sectors[0] = aaj ka best performer
  return sectors;
}

/* --------------------------------------------------------------------------
   LIVE LTP OVERLAY — TradingView ka NSE cash feed 15-min delayed hota hai,
   isliye price (LTP) aapke apne broker WebSocket (Angel) ke tick se overlay
   karte hain: getCachedLTP() = true realtime. Membership/open/prev/volume/
   RVOL TV se (ye tick-level pe nahi badalte). Broker WS off ho to TV price
   use hota hai (meta me priceSource dikhta hai).
   -------------------------------------------------------------------------- */
let HOOKS = null;   // { ltp: token => number|null }

function overlayLive(sectors, hooks) {
  if (!hooks || typeof hooks.ltp !== 'function') return { sectors, priceSource: 'tradingview (15-min delayed)' };
  let hit = 0;
  for (const s of sectors) {
    let up = 0, down = 0, flat = 0, noData = 0, so = 0, no = 0, sp = 0, np = 0;
    for (const st of s.stocks) {
      if (st.token && !String(st.token).startsWith('NSE:')) {
        const live = hooks.ltp(st.token);
        if (live && live > 0) { st.ltp = +live; hit++; }
      }
      st.openPct = (st.ltp != null && st.open > 0) ? +(((st.ltp - st.open) / st.open) * 100).toFixed(2) : st.openPct;
      st.prevPct = (st.ltp != null && st.prev > 0) ? +(((st.ltp - st.prev) / st.prev) * 100).toFixed(2) : st.prevPct;
      if (st.openPct != null) { if (st.ltp > st.open) up++; else if (st.ltp < st.open) down++; else flat++; so += st.openPct; no++; }
      else noData++;
      if (st.prevPct != null) { sp += st.prevPct; np++; }
    }
    s.up = up; s.down = down; s.flat = flat; s.noData = noData;
    s.avgOpenPct = no ? +(so / no).toFixed(2) : null;
    s.avgPrevPct = np ? +(sp / np).toFixed(2) : null;
    s.stocks.sort((a, b) => (b.openPct ?? -999) - (a.openPct ?? -999));
  }
  sectors.sort((a, b) => rankKey(b) - rankKey(a));
  return { sectors, priceSource: hit ? 'broker-ws realtime (' + hit + ' live ticks)' : 'tradingview (15-min delayed, broker WS off)' };
}

loadSnap();   // seed ORB cache from disk at boot (sectors themselves still come from live scan)

/* ------------------------------------------------------------- HTTP layer */
async function realSectorsHandler(req, res) {
  const url = req.url || '/';
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  const send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
  try {
    if (url === '/' || url === '/sectors.html' || url === '/sectors.demo.html') {
      const p = join(__dir, '..', 'frontend', 'sectors.demo.html');
      if (existsSync(p)) { res.statusCode = 200; res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(readFileSync(p)); }
    }
    if (url.includes('/api/sectors/meta')) {
      const c = await getSectors().catch(() => CACHE);
      return send(200, {
        ok: true, live: !!(c && c.sectors), source: c.source, marketOpen: marketOpen(),
        lastError: STATUS.tvErr,
        priceSource: HOOKS ? 'broker-ws overlay active' : 'tradingview only (15-min delayed)',
        cacheAgeMs: c.ts ? Date.now() - c.ts : null,
        sectors: (c.sectors || []).map(s => ({ sector: s.sector, stocks: s.stocks.length, avgOpenPct: s.avgOpenPct, avgPrevPct: s.avgPrevPct, indexPct: s.indexPct, indexName: s.indexName })),
        status: STATUS,
      });
    }
    if (url.includes('/api/screener/stream')) {           // demo keep-alive SSE
      res.statusCode = 200; res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Connection', 'keep-alive');
      res.write(': ok\n\n'); const iv = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => clearInterval(iv)); return;
    }
    if (url.includes('/api/screener/vc')) return send(200, { ok: false });
    if (url.includes('/api/sectors')) {
      const c = await getSectors();
      const o = overlayLive(structuredClone(c.sectors), HOOKS);
      return send(200, { ok: true, time: new Date().toISOString(), source: c.source, priceSource: o.priceSource, sectors: o.sectors });
    }
    return send(404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(502, { ok: false, dataUnavailable: true, error: e.message, status: STATUS });
  }
}

/* express mount: registerRealSectors(app, authMiddleware?, hooks?)
   hooks = { ltp: angelToken => number|null }  -> broker-WS realtime price overlay */
export function registerRealSectors(app, auth, hooks) {
  if (hooks && typeof hooks.ltp === 'function') HOOKS = hooks;
  const h = (req, res) => realSectorsHandler(req, res);
  app.get('/api/sectors', ...(auth ? [auth, h] : [h]));
  app.get('/api/sectors/meta', h);
  console.log('[realSectors] mounted /api/sectors (real-time TV source)');
}
export { realSectorsHandler };

/* standalone: node realSectors.js */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  http.createServer((req, res) => realSectorsHandler(req, res)).listen(PORT, '0.0.0.0', () =>
    console.log(`[realSectors] standalone on http://0.0.0.0:${PORT}/api/sectors`));
  // warm once at boot
  getSectors().then(c => console.log(`[realSectors] boot: ${c.source}, ${c.sectors.length} sectors, ${c.sectors.reduce((n, s) => n + s.stocks.length, 0)} stocks`))
    .catch(e => console.error('[realSectors] boot fail:', e.message));
}
