/* ============================================================================
   realSectors.js — REAL sector data for /api/sectors  (TradeEdge)
   ---------------------------------------------------------------------------
   v9 (03-Jan-2027): the 7-second TradingView scan is NO LONGER the primary
   source. Rows now come from strategy_bs_snapshot (Postgres) + your broker
   WebSocket; TradingView is used ONCE per day for market cap + industry and
   remains the automatic fallback whenever the DB is unavailable. The public
   JSON shape is unchanged, so frontend/sectors.html needs no edit. See
   scanDB() below and /api/sectors/meta -> { db, dailyRef }.
   ----------------------------------------------------------------------------
   Problem it solves:
     Old /api/sectors was built from YOUR curated Angel_nifty500.json subset
     (15-26 stocks per sector, disabled ones dropped) + broker WS cache, so
     sector membership & values were not the real market picture.

   New source of truth:
     PRIMARY   : TradingView India scanner (same realtime feed tradingview.com
                 shows), NSE only, sorted by market cap descending. One page of
                 2500 rows reaches down to ~₹137cr market cap, so it is a
                 guaranteed superset of the Nifty 500. Fields: LTP, open,
                 change% (vs prev close), change-from-open%, volume, RVOL(10d),
                 market cap. Stocks are bucketed into YOUR 16 sector names via
                 TradingView's industry classification (table below, editable).
     MEMBERSHIP (v8, 2027-01-02): THE ROSTER IS THE FILE, NOT THE SCAN.
                 brokers/angelone/Angel_nifty500.json (~524 symbols) is the
                 day's universe; every scanned row whose symbol is not in it is
                 dropped. Consequences, all intentional:
                   - Counts are flat 9:15 -> 15:30 by construction (the old
                     daily-freeze creep fix is no longer load-bearing; it is
                     kept only to carry rows through a transient TV gap).
                   - Every row now has a REAL Angel token, so overlayLive()
                     ticks ~100% of the table instead of the ~25% it ticked when
                     ~1,300 junk names were carried with fake "NSE:<SYM>" tokens
                     and served 15-min-delayed prices forever.
                   - Payload shrinks ~3.7x (1,944 -> ~522 rows per 7s poll).
                 Symbol matching is normalized (see normSym): TradingView sends
                 BAJAJ_AUTO / NAM_INDIA, the file says BAJAJ-AUTO / NAM-INDIA.
                 Un-normalized keys silently dropped 2 Nifty-500 names AND
                 produced tokens the broker does not know. Matched rows are
                 renamed to the FILE symbol so Yahoo's "<SYM>.NS" ORB fetch works
                 too (Yahoo has BAJAJ-AUTO.NS, never BAJAJ_AUTO.NS).
     NO SHARE GATE: the old filter average_volume_10d_calc > 50000 counted
                 SHARES, not rupees, so it deleted exactly the expensive blue
                 chips: MRF (3,241 sh/d but ₹44cr/day), BAJAJHLDNG, SHREECEM,
                 ABBOTINDIA, CRISIL, PFIZER, HONAUT, BLUEDART, TIMKEN — 25 of
                 the 524 roster names, ₹8.71 lakh crore of market cap, and it is
                 why MEDIA showed only 5 stocks. Membership comes from the
                 roster now, so the gate had no job left and was removed.
     PERF      : sector headline % = official NSE sector index (CNXMEDIA, CNXIT,
                 ...) from Yahoo, same number TradingView's index chart shows.
                 sectors[] is sorted by it, so sectors[0] = today's best sector.
     AGGREGATES: avgPrevPct/avgOpenPct  = EQUAL-weight mean of the sector's
                 Nifty-500 rows (breadth). capPrevPct/capOpenPct = same rows
                 MARKET-CAP weighted. On 01-Jan over the 15 indexed sectors the
                 mean absolute distance to the official index was 0.40pp for
                 equal-weight and 0.23pp for cap-weighted. NEITHER is the
                 headline and neither can be: the official index uses ~10-15
                 members with FREE-FLOAT weights, this uses ~20-70 members with
                 full market cap. All three are shown, separately labelled.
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
const REF_FILE  = join(__dir, '.realSectors_daily.json');  // market cap + industry, 1 TV scan / day
const DB_TTL_STATIC = 600_000;      // prev_close / open / first15 / 5-day avg  -> 10 min
const DB_TTL_DYN    = 15_000;       // intraday volume + last 1-min close       -> 15 s
const DB_MIN_ROWS   = Number(process.env.SECTORS_DB_MIN_ROWS || 300);
const MEMBER_FILE = join(__dir, '.realSectors_membership.json');
const TV_PAGE = 2500;            // TV accepts 5000; one mcap-desc page covers the whole roster
const TV_MAX_ROWS = 20000;       // hard stop only — scanTV breaks earlier once the roster is covered
/* Membership is the Angel_nifty500.json roster (~524), not a scan-derived set,
   so these floors are "the scan obviously failed" guards, not liquidity gates.
   522 of 524 matched on 2027-01-02; anything far below that means a partial/empty TV reply. */
const MIN_FREEZE_ROWS = 400;     // never freeze a roster from a partial scan
const ROSTER_MIN_MATCH = 400;    // below this many roster hits -> treat the scan as broken
const ROSTER_REQUIRED = 300;     // fewer than this and Angel_nifty500.json is missing/stale:
                                 // roster filtering disables itself so /api/sectors still serves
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
  'Electronics Distributors': 'SERVICES',        // v8: was unmapped -> REDINGTON fell into MISC
  // v8 additions. These TV industries were unmapped, so their Nifty 500 names landed in
  // MISC, which has NO official index: TITAN ₹4.22L cr, THANGAMAYL ₹10,587cr, GROWW ₹1.56L cr.
  // TITAN under FMCG is a judgement call (NSE books it as Consumer Durables) — move it to
  // SERVICES if you prefer it beside the retail names.
  'Other Consumer Specialties': 'FMCG',
  'Investment Trusts/Mutual Funds': 'FINANCIAL',  // GROWW; SKIP_INDUSTRIES below still hides MF schemes
};
const SKIP_INDUSTRIES = new Set(['Investment Trusts/Mutual Funds']); // MF schemes, not stocks

/* -------------------------------- angel roster + token map (SSE/VC ticks)
   normSym is the single canonical symbol key for this whole module: TradingView
   writes BAJAJ_AUTO / NAM_INDIA, the broker file writes BAJAJ-AUTO / NAM-INDIA,
   and BSE legacy listings write J_KBANK for J&KBANK. Folding - _ / space . / to
   '&' makes all three agree. Every map below (tokens, roster, freeze keys) is
   keyed by normSym, so a name can never match its own row under one key and
   miss under another. */
const normSym = s => String(s == null ? '' : s).toUpperCase()
  .replace(/[\s_\-/.]+/g, '&').replace(/&+/g, '&').replace(/^&|&$/g, '');

let TOKEN_BY_SYM = {};
let ROSTER = new Map();          // normSym -> { sym (broker/NSE name), token, sector (file group) }
try {
  const raw = JSON.parse(readFileSync(join(__dir, 'brokers/angelone/Angel_nifty500.json'), 'utf8'));
  const groups = Array.isArray(raw) ? [['ALL', raw]] : Object.entries(raw);
  for (const [sector, arr] of groups) {
    for (const s of (Array.isArray(arr) ? arr : [])) {
      if (!s || !s.sym || !s.token) continue;
      const k = normSym(s.sym);
      if (!k) continue;
      if (!ROSTER.has(k)) ROSTER.set(k, { sym: String(s.sym), token: String(s.token), sector });
      TOKEN_BY_SYM[k] = String(s.token);
    }
  }
  console.log(`[realSectors] Nifty-500 roster: ${ROSTER.size} symbols, angel token map: ${Object.keys(TOKEN_BY_SYM).length}`);
} catch { console.log('[realSectors] Angel_nifty500.json not found — roster filter OFF, tokens fallback to NSE:<SYM>'); }
const USE_ROSTER = ROSTER.size >= ROSTER_REQUIRED;   // file missing -> behave like the old scan-wide universe
const tokenOf = sym => TOKEN_BY_SYM[normSym(sym)] || ('NSE:' + sym);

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
    columns: ['name', 'close', 'open', 'change', 'change_from_open', 'volume', 'relative_volume_10d_calc', 'industry', 'market_cap_basic'],
    filter: [
      { left: 'close', operation: 'greater', right: 5 },           // harmless: no Nifty 500 name is under ₹5
      // NSE ONLY. The 'india' market is NSE+BSE mixed: 152 of 1,944 rows were BSE last session
      // (e.g. ASMS, a top-5 mover on 01-Jan) and got a bogus 'NSE:ASMS' token that the broker
      // does not know, so they sat on delayed prices and polluted the NSE sector buckets.
      { left: 'exchange', operation: 'equal', right: 'NSE' },
      // NO volume/liquidity gate on purpose — see the MEMBERSHIP note in the header.
      // 'average_volume_10d_calc' is SHARES, and it deleted MRF / CRISIL / PFIZER / BAJAJHLDNG.
    ],
    // Market-cap descending: the roster is ~520 of the largest names, so page 1 of 2500 is a
    // guaranteed superset (its tail was ₹137cr on 2027-01-02) and scanTV stops after it instead
    // of walking all ~8,200 NSE rows every 7s. scanTV still dedupes, so a row that shifts
    // between pages can only ever be seen twice, never lost.
    sort: { sortBy: 'market_cap_basic', sortOrder: 'desc' },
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
  const covered = new Set();                 // roster symbols seen so far
  for (let start = 0; start < TV_MAX_ROWS; start += TV_PAGE) {
    const page = await tvPage(start);
    rows.push(...page);
    if (USE_ROSTER) for (const r of page) { const k = normSym(r.d && r.d[0]); if (ROSTER.has(k)) covered.add(k); }
    if (page.length < TV_PAGE) { complete = true; break; }        // short page = end of universe
    // The roster is the point of this scan; once it is in hand, stop paying for pages.
    // Tolerance 12 = names that legitimately have no TV row today (HEG, ICICIPRULI ...).
    if (USE_ROSTER && covered.size >= ROSTER.size - 12) { complete = true; break; }
  }
  // A truncated scan must NEVER become the day's roster: it would silently drop the tail.
  if (!complete) throw new Error('TV scan truncated at ' + TV_MAX_ROWS + ' rows');
  if (!rows.length) throw new Error('TV empty scan');
  if (USE_ROSTER && covered.size < ROSTER_MIN_MATCH) {
    throw new Error('TV scan matched only ' + covered.size + '/' + ROSTER.size + ' roster symbols (need ' + ROSTER_MIN_MATCH + ')');
  }
  const seen = new Map();                     // safety dedupe: keep highest-volume row per symbol
  for (const r of rows) {
    const sym = r.d && r.d[0];
    if (!sym) continue;
    const key = normSym(sym);
    const prev = seen.get(key);
    if (!prev || (r.d[5] || 0) > (prev.d[5] || 0)) seen.set(key, r);
  }
  STATUS.scanRows = rows.length; STATUS.scanUnique = seen.size; STATUS.rosterCovered = covered.size;
  return [...seen.values()];
}

/* ---------------------------- RESTRICT SCAN TO THE NIFTY-500 ROSTER (v8)
   Drops every non-roster stock, and renames rows to the broker/NSE symbol so
   the token, the on-screen label and Yahoo's "<SYM>.NS" ORB URL all agree.
   If Angel_nifty500.json cannot be read (USE_ROSTER false) this is a no-op and
   the endpoint keeps serving the old scan-wide universe — a missing file must
   never blank the page. */
function restrictToRoster(rows) {
  if (!USE_ROSTER) return rows;
  const out = [];
  const hit = new Set();
  for (const r of rows) {
    const k = normSym(r.d && r.d[0]);
    const e = ROSTER.get(k);
    if (!e) continue;
    hit.add(k);
    if (r.d[0] !== e.sym) r.d[0] = e.sym;    // BAJAJ_AUTO -> BAJAJ-AUTO
    out.push(r);
  }
  const missing = [...ROSTER.keys()].filter(k => !hit.has(k)).map(k => ROSTER.get(k).sym);
  STATUS.rosterSize = ROSTER.size; STATUS.rosterMatched = out.length;
  STATUS.rosterMissing = missing;
  if (missing.length && missing.length <= 25) console.log('[realSectors] roster names with no TV row today:', missing.join(', '));
  return out;
}

/* ==========================================================================
   PRIMARY ROW SOURCE (v9, 03-Jan-2027) — YOUR DB + BROKER WS, NOT THE SCAN
   --------------------------------------------------------------------------
   scanDB() returns EXACTLY the row shape scanTV() returns:
       { d: [name, close, open, change, change_from_open, volume,
             relative_volume_10d_calc, industry, market_cap_basic] }
   so restrictToRoster / freezeRoster / buildSectors / recomputeAgg / overlayLive
   / snapshot / index code below is untouched — only where the numbers come from
   changes. Old behaviour stays reachable: if the DB is down or today's rows are
   not written yet, scanTV() runs and the source string says 'tradingview-live'.

   Field map (verified against the live Neon DB on 03-Jan-2027):
     close (LTP)  broker-WS tick -> DB ws_1min array -> 15:31 snapshot ltp
     open         COALESCE(first15_open, day_open)          [owner decision 03-Jan]
     prev close   prev_close column — NOT last day's day_close (TCS 2515 vs the
                  real 2518.9 on 01-Jan: 0.15%-0.56% error would poison change%)
     volume       sum(ws_1min_volume) — median 0.995 of TV's total on 411 symbols
     RVOL         last 5 completed sessions (v8 used TV's 10d) -> label RVOL(5d)
     industry     ONE TV scan per IST day (also carries market_cap_basic),
                  cached in .realSectors_daily.json so a TV outage keeps sectors
                  identical instead of dumping everything into MISC.
   Calls: TV 1/day (was ~510/hr) · Yahoo ORB 0/cycle (was ~60) · Yahoo indices
   unchanged · Postgres 3 queries/day + 1 light query / 15 s.
   ========================================================================== */
let DBQ = null;                    // hooks.db  ->  async (sql, params) => rows
let DB_ON = false;                 // set after the first successful DB build
let STATIC_DB = new Map();         // normSym -> { prev, open, oh, ol, a5, last_close }
let STATIC_BASE = null, STATIC_AT = 0;
let DYN_DB = new Map(), DYN_AT = 0;
let REF_MCAP = new Map(), REF_IND = new Map(), REF_DAY = null;

const dbNum = v => (v != null && Number.isFinite(+v)) ? +v : null;

const SQL_DB_BASE = `SELECT max(date)::text AS d FROM strategy_bs_snapshot WHERE date <= $1`;
const SQL_DB_STATIC = `
  SELECT sym, prev_close,
         COALESCE(first15_open, day_open) AS open_px,
         first15_high, first15_low, day_close
  FROM strategy_bs_snapshot WHERE date = $1`;
/* RVOL baseline = the LAST 5 SESSIONS only, not the symbol's whole history.
   (Whole-history averaging badly inflates RVOL for names that had one quiet
   week: JBMA on 01-Jan -> 14.0x instead of 3.6x.) */
const SQL_DB_AVG5 = `
  WITH d AS (SELECT date FROM strategy_bs_snapshot
             WHERE date < $1 GROUP BY date ORDER BY date DESC LIMIT 5)
  SELECT sym, AVG(volume)::numeric(18,0) AS a5, COUNT(*) AS nd
  FROM strategy_bs_snapshot
  WHERE date IN (SELECT date FROM d) AND volume IS NOT NULL AND volume > 0
  GROUP BY sym HAVING COUNT(*) >= 3`;
const SQL_DB_DYN = `
  SELECT sym, ltp AS snap_ltp, volume,
         (SELECT coalesce(sum(v), 0) FROM unnest(ws_1min_volume) v) AS ws_vol,
         ws_1min_close[array_length(ws_1min_close, 1)]              AS last_1m
  FROM strategy_bs_snapshot WHERE date = $1`;

async function loadStaticsDb(base) {
  const [a, b] = await Promise.all([DBQ(SQL_DB_STATIC, [base]), DBQ(SQL_DB_AVG5, [base])]);
  const avg5 = new Map(b.map(r => [normSym(r.sym), dbNum(r.a5)]));
  const m = new Map();
  for (const r of a) {
    const k = normSym(r.sym);
    if (!k || !ROSTER.has(k)) continue;                     // the roster IS the universe
    m.set(k, { prev: dbNum(r.prev_close), open: dbNum(r.open_px),
               oh: dbNum(r.first15_high), ol: dbNum(r.first15_low),
               last_close: dbNum(r.day_close), a5: avg5.get(k) ?? null });
  }
  STATIC_DB = m; STATIC_BASE = base; STATIC_AT = Date.now(); DYN_AT = 0;
  STATUS.dbBase = base; STATUS.dbStaticRows = m.size;
}

async function scanDB() {
  const day = istDay();
  const br = await DBQ(SQL_DB_BASE, [day]);
  const base = br[0] && br[0].d;
  if (!base) throw new Error('strategy_bs_snapshot empty');
  /* Today's rows are created by the 09:30:01 job. Before that the DB can only
     describe the PREVIOUS session — pairing those statics with live ticks would
     print a fake gap, so during market hours that window still uses scanTV(). */
  if (base < day && marketOpen()) throw new Error('today rows not written yet (base ' + base + ')');
  if (base !== STATIC_BASE || Date.now() - STATIC_AT > DB_TTL_STATIC) await loadStaticsDb(base);
  if (Date.now() - DYN_AT > DB_TTL_DYN) {
    const rows = await DBQ(SQL_DB_DYN, [STATIC_BASE]);
    const m = new Map();
    for (const r of rows) { const k = normSym(r.sym); if (ROSTER.has(k)) m.set(k, { c1: dbNum(r.last_1m), snap: dbNum(r.snap_ltp), vol: dbNum(r.ws_vol) || dbNum(r.volume) }); }
    DYN_DB = m; DYN_AT = Date.now(); STATUS.dbDynRows = m.size;
  }
  await refreshDailyRef();

  const out = [];
  for (const [k, st] of STATIC_DB) {
    const r = ROSTER.get(k);
    const dq = DYN_DB.get(k);
    const live = HOOKS && HOOKS.ltp ? +HOOKS.ltp(r.token) : NaN;
    const ltp = (Number.isFinite(live) && live > 0) ? live : (dq?.c1 ?? dq?.snap ?? st.last_close);
    if (!(ltp > 0) || ltp <= 5) continue;                   // same penny gate the TV scan applies
    const vol = dq?.vol ?? null;
    const chg = st.prev > 0 ? (ltp / st.prev - 1) * 100 : null;        // full precision: buildSectors reconstructs prev from this
    const chgOpen = st.open > 0 ? (ltp / st.open - 1) * 100 : null;
    const rvol = (vol && st.a5 > 0) ? +(vol / st.a5).toFixed(2) : null;
    if (st.oh && st.ol && st.open > 0) {                     // CANDLE SIZE <=9:30 from your own 9:15 candle
      ORB_CACHE[r.sym] = +(((st.oh - st.ol) / st.open) * 100).toFixed(2);
      ORB_TS[r.sym] = Date.now();
    }
    out.push({ d: [r.sym, +ltp, st.open, chg, chgOpen, vol, rvol,
                   REF_IND.get(k) || r.sector, REF_MCAP.get(k) ?? null] });
  }
  if (out.length < DB_MIN_ROWS) throw new Error('db rows too small: ' + out.length);
  DB_ON = true; STATUS.dbErr = null; STATUS.dbRows = out.length; STATUS.dbOk = new Date().toISOString();
  return out;
}

/* ---------------- daily reference: market cap + industry (ONE TV call/day) -- */
async function refreshDailyRef() {
  const day = istDay();
  if (REF_DAY === day) return;
  try {
    const r = await fetch(TV_URL, {
      method: 'POST', headers: UA, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        columns: ['name', 'market_cap_basic', 'industry'],
        filter: [{ left: 'close', operation: 'greater', right: 5 }],
        sort: { sortBy: 'market_cap_basic', sortOrder: 'desc' },
        range: [0, 5000], markets: ['india'],
      }),
    });
    if (!r.ok) throw new Error('TV http ' + r.status);
    const data = (await r.json()).data || [];
    const mc = new Map(), ind = new Map();
    for (const x of data) {
      const k = normSym(x.d && x.d[0]); if (!k) continue;
      const v = dbNum(x.d[1]); if (v > 0) mc.set(k, v);
      if (x.d[2]) ind.set(k, String(x.d[2]));
    }
    if (!mc.size) throw new Error('TV ref scan empty');
    REF_MCAP = mc; REF_IND = ind; REF_DAY = day;
    STATUS.refAt = new Date().toISOString(); STATUS.refMcap = mc.size; STATUS.refInd = ind.size; STATUS.refErr = null;
    try { writeFileSync(REF_FILE + '.tmp', JSON.stringify({ day, mcap: [...mc], industry: [...ind] })); renameSync(REF_FILE + '.tmp', REF_FILE); } catch {}
    console.log(`[realSectors] daily ref: ${mc.size} mcap / ${ind.size} industry`);
  } catch (e) {
    STATUS.refErr = e.message;
    if (REF_MCAP.size) return;                                  // keep the in-memory day-earlier maps
    try {                                                        // or the disk copy (survives restarts)
      const d = JSON.parse(readFileSync(REF_FILE, 'utf8'));
      REF_MCAP = new Map(d.mcap || []); REF_IND = new Map(d.industry || []);
      console.log(`[realSectors] daily ref from disk (${d.day}): ${REF_MCAP.size} mcap / ${REF_IND.size} industry`);
    } catch { console.error('[realSectors] daily ref unavailable:', e.message); }
  }
}

/* ------------------------------------------------ DAILY MEMBERSHIP FREEZE
   Option B (2026-12-31). TV's "volume" column is the day's cumulative running
   total, so membership derived from a live scan used to creep up through the
   session (IT 74 -> 125, ENERGY 18 -> 25). The roster is now captured ONCE on
   the first scan of an IST trading day and persisted; every later scan only
   refreshes the numbers for those same symbols. New listings, re-classified
   industries and transient TV gaps take effect the NEXT trading day, so the
   sector counts stay flat 9:15 -> 15:30 and survive a mid-day restart.
   Delete .realSectors_membership.json to force a re-freeze today.
   v8 (2027-01-02): membership itself now comes from the Nifty-500 roster file
   (restrictToRoster runs first), so this freeze is no longer what DECIDES the
   universe — it only carries a symbol through a transient TV gap inside the
   session. Counts are flat 9:15 -> 15:30 by construction now, and re-classified
   industries / new listings land when the roster file is updated (NSE
   reconstitutes the index end of March and end of September). */
let FROZEN = null;                       // { date, at, rows: Map<key, row> }
let FROZEN_STAT = { added: 0, carried: 0 };

const istDay = () => getIST().toISOString().slice(0, 10);
const symKey = sym => normSym(sym);          // same canonical key everywhere (was '_'-only, missed BAJAJ-AUTO)
/* SKIP_INDUSTRIES hides mutual-fund SCHEMES that used to be mixed in with stocks. But a
   symbol that IS in the Nifty 500 roster is a genuine listed equity by definition, so the
   roster overrides the skip — that is how GROWW (TV industry 'Investment Trusts/Mutual
   Funds', ₹1.56L cr) stopped being silently deleted. */
const rostered = sym => USE_ROSTER && ROSTER.has(normSym(sym));
const admissible = r => !!(r && r.d && r.d[0] && r.d[1] != null && r.d[7]
  && (!SKIP_INDUSTRIES.has(r.d[7]) || rostered(r.d[0])));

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
    for (const r of s.rows) {
      const k = symKey(r.d && r.d[0]);
      // v8 DEPLOY GUARD: a membership file written by the OLD code holds ~1,940 scan-wide
      // symbols. Without this filter they would all be carried straight back into the table
      // for the rest of the trading day, silently undoing the Nifty-500 restriction.
      if (k && (!USE_ROSTER || ROSTER.has(k))) rows.set(k, r);
    }
    if (rows.size < MIN_FREEZE_ROWS) return null;      // filtered away -> re-freeze from the live scan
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
    if (!FROZEN.rows.has(k)) {
      /* v8 self-heal: a Nifty-500 symbol must never be locked out by an earlier freeze taken
         before a fix or restart (GROWW was inadmissible in the very first freeze of the day and
         would have stayed missing until 15:30). Roster names are re-admitted; non-roster
         newcomers are still ignored, which is what keeps counts flat through the session. */
      if (admissible(r) && rostered(r.d[0])) { FROZEN.rows.set(k, r); seen++; continue; }
      if (admissible(r)) added++;
      continue;
    }
    if (admissible(r)) { FROZEN.rows.set(k, r); seen++; }   // bad row -> keep today's earlier snapshot
  }
  FROZEN_STAT = { added, carried: FROZEN.rows.size - seen };
  STATUS.membershipDate = FROZEN.date; STATUS.membershipAt = FROZEN.at; STATUS.membershipSize = FROZEN.rows.size;
  STATUS.membershipNew = added; STATUS.membershipCarried = FROZEN_STAT.carried;
  return [...FROZEN.rows.values()];
}

function buildSectors(rows) {
  const by = {};
  for (const r of rows) {
    const [sym, ltp, open, chg, chgOpen, vol, rvol, industry, mcapRaw] = r.d;
    if (!sym || ltp == null || !industry) continue;
    if (SKIP_INDUSTRIES.has(industry) && !rostered(sym)) continue;   // roster overrides the scheme skip (GROWW)
    // ROSTER_GROUP fallback only bites for DB rows whose TV industry is not cached yet.
    const sector = INDUSTRY_TO_SECTOR[industry]
      || (ROSTER.get(normSym(sym))?.sector === 'NEW_Missing_STOCKS' ? 'MISC' : ROSTER.get(normSym(sym))?.sector)
      || 'MISC';
    const fin = v => (v != null && Number.isFinite(+v)) ? +(+v).toFixed(2) : null;   // NaN-proof: a missing 'change' must not poison a sector sum
    const prevPct = fin(chg);
    const openPct = fin(chgOpen);
    const mcap = (mcapRaw != null && +mcapRaw > 0) ? +mcapRaw : null;   // full market cap in ₹
    const prev = chg != null && +chg !== -100 ? +(ltp / (1 + (+chg) / 100)).toFixed(2) : null;
    (by[sector] ||= { sector, up: 0, down: 0, flat: 0, noData: 0, so: 0, no: 0, sp: 0, np: 0,
                      cwo: 0, cwoW: 0, cwp: 0, cwpW: 0, stocks: [] });
    const e = by[sector];
    if (openPct != null) {
      if (ltp > open) e.up++; else if (ltp < open) e.down++; else e.flat++;
      e.so += openPct; e.no++;
      if (mcap) { e.cwo += openPct * mcap; e.cwoW += mcap; }
    } else e.noData++;
    if (prevPct != null) { e.sp += prevPct; e.np++; if (mcap) { e.cwp += prevPct * mcap; e.cwpW += mcap; } }
    e.stocks.push({
      sym, token: tokenOf(sym), ltp, open: open ?? null, prev,
      openPct, prevPct,
      mcap: mcap ? Math.round(mcap / 1e7) : null,          // ₹ crore, for the frontend tooltip/weighting
      volume: vol > 0 ? vol : null,
      rvol: rvol != null ? +(+rvol).toFixed(1) : null,
      orbSize: orbOf(sym),
    });
  }
  const sectors = Object.values(by).map(e => ({
    sector: e.sector, up: e.up, down: e.down, flat: e.flat, noData: e.noData,
    avgOpenPct: e.no ? +(e.so / e.no).toFixed(2) : null,
    avgPrevPct: e.np ? +(e.sp / e.np).toFixed(2) : null,
    // Market-cap weighted mean of the SAME rows. Closer to the official index than
    // equal-weight (0.23pp vs 0.40pp mean error on 2027-01-02) but deliberately NOT
    // the headline: index weights are free-float and the member list is NSE's, not ours.
    capOpenPct: e.cwoW ? +(e.cwo / e.cwoW).toFixed(2) : null,
    capPrevPct: e.cwpW ? +(e.cwp / e.cwpW).toFixed(2) : null,
    stocks: e.stocks.sort((a, b) => (b.openPct ?? -999) - (a.openPct ?? -999)),
  })).sort((a, b) => (b.avgOpenPct ?? -999) - (a.avgOpenPct ?? -999));
  if (!sectors.length) throw new Error('no sectors built');
  return sectors;
}

/* --------------------------------------------------- cache + snapshot I/O */
let CACHE = { ts: 0, sectors: null, source: null };
let STATUS = { tvOk: null, tvErr: null, snapDate: null, orbSyms: 0, lastBuild: null,
               membershipDate: null, membershipAt: null, membershipSize: 0, membershipNew: 0, membershipCarried: 0,
               idxOk: 0, idxErr: 0,
               dbOk: null, dbErr: null, dbBase: null, dbStaticRows: 0, dbDynRows: 0, dbRows: 0,
  refAt: null, refMcap: 0, refInd: 0, refErr: null,
  scanRows: 0, scanUnique: 0, rosterOn: false, rosterSize: 0, rosterMatched: 0,
               rosterCovered: 0, rosterMissing: [] };

function saveSnap(sectors) {
  try {
    writeFileSync(SNAP_FILE + '.tmp', JSON.stringify({ ts: Date.now(), sectors, orb: ORB_CACHE, orbTs: ORB_TS }));
    renameSync(SNAP_FILE + '.tmp', SNAP_FILE);
  } catch (e) { console.error('[realSectors] snap save fail:', e.message); }
}

/* Recompute a sector's breadth/average fields from its own rows. Used by the disk
   fallback, where the stored aggregates belong to a wider (pre-Nifty-500) universe. */
function recomputeAgg(s) {
  let up = 0, down = 0, flat = 0, noData = 0, so = 0, no = 0, sp = 0, np = 0, cwo = 0, cwoW = 0, cwp = 0, cwpW = 0;
  for (const st of (s.stocks || [])) {
    if (st.openPct != null) {
      if (st.ltp > st.open) up++; else if (st.ltp < st.open) down++; else flat++;
      so += st.openPct; no++;
      if (st.mcap) { cwo += st.openPct * st.mcap; cwoW += st.mcap; }
    } else noData++;
    if (st.prevPct != null) { sp += st.prevPct; np++; if (st.mcap) { cwp += st.prevPct * st.mcap; cwpW += st.mcap; } }
  }
  s.up = up; s.down = down; s.flat = flat; s.noData = noData;
  s.avgOpenPct = no ? +(so / no).toFixed(2) : null;
  s.avgPrevPct = np ? +(sp / np).toFixed(2) : null;
  s.capOpenPct = cwoW ? +(cwo / cwoW).toFixed(2) : null;
  s.capPrevPct = cwpW ? +(cwp / cwpW).toFixed(2) : null;
}

function loadSnap() {
  try {
    if (!existsSync(SNAP_FILE)) return null;
    const s = JSON.parse(readFileSync(SNAP_FILE, 'utf8'));
    STATUS.snapDate = new Date(s.ts).toISOString();
    if (s.orb) Object.assign(ORB_CACHE, s.orb);
    if (s.orbTs) Object.assign(ORB_TS, s.orbTs);
    STATUS.orbSyms = Object.keys(ORB_TS).length;
    /* DEPLOY GUARD: the snapshot on disk was written by whichever version ran last. An old
       one carries the full ~1,940-symbol scan-wide universe; if TV fails right after deploy
       that is exactly what would be served. Filter to the roster and redo the aggregates. */
    if (!USE_ROSTER || !Array.isArray(s.sectors)) return s.sectors;
    return s.sectors
      .map(x => ({ ...x, stocks: (x.stocks || []).filter(st => ROSTER.has(normSym(st.sym))) }))
      .filter(x => x.stocks.length)
      .map(x => { recomputeAgg(x); return x; });
  } catch { return null; }
}

async function getSectors() {
  const ttl = marketOpen() ? CACHE_TTL_LIVE : CACHE_TTL_OFF;
  if (CACHE.sectors && Date.now() - CACHE.ts < ttl) return CACHE;
  try {
    // v9: DB + broker-WS first, TradingView scan only as the fallback.
    let rows = null, src = null;
    if (DBQ) { try { rows = await scanDB(); src = 'db+ws-live'; } catch (e) { STATUS.dbErr = e.message; } }
    if (!rows) { rows = await scanTV(); src = 'tradingview-live'; DB_ON = false; }
    const idx = await fetchSectorIndices();
    // restrictToRoster runs BEFORE the freeze, so the day's frozen map can only ever
    // contain Nifty-500 symbols; the freeze then carries rows across transient TV gaps.
    const sectors = applyIndices(buildSectors(freezeRoster(restrictToRoster(rows))), idx);
    STATUS.rosterOn = USE_ROSTER;
    CACHE = { ts: Date.now(), sectors, source: src };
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
  if (DB_ON) return;   // CANDLE SIZE comes from first15_high/low in the DB -> no Yahoo calls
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
    let up = 0, down = 0, flat = 0, noData = 0, so = 0, no = 0, sp = 0, np = 0, cwo = 0, cwoW = 0, cwp = 0, cwpW = 0;
    for (const st of s.stocks) {
      if (st.token && !String(st.token).startsWith('NSE:')) {
        const live = hooks.ltp(st.token);
        if (live && live > 0) { st.ltp = +live; hit++; }
      }
      st.openPct = (st.ltp != null && st.open > 0) ? +(((st.ltp - st.open) / st.open) * 100).toFixed(2) : st.openPct;
      st.prevPct = (st.ltp != null && st.prev > 0) ? +(((st.ltp - st.prev) / st.prev) * 100).toFixed(2) : st.prevPct;
      if (st.openPct != null) { if (st.ltp > st.open) up++; else if (st.ltp < st.open) down++; else flat++; so += st.openPct; no++;
        if (st.mcap) { cwo += st.openPct * st.mcap; cwoW += st.mcap; } }
      else noData++;
      if (st.prevPct != null) { sp += st.prevPct; np++; if (st.mcap) { cwp += st.prevPct * st.mcap; cwpW += st.mcap; } }
    }
    s.up = up; s.down = down; s.flat = flat; s.noData = noData;
    s.avgOpenPct = no ? +(so / no).toFixed(2) : null;
    s.avgPrevPct = np ? +(sp / np).toFixed(2) : null;
    s.capOpenPct = cwoW ? +(cwo / cwoW).toFixed(2) : null;   // mirror of buildSectors, recomputed on live ticks
    s.capPrevPct = cwpW ? +(cwp / cwpW).toFixed(2) : null;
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
        rows: c.source, db: { ok: DB_ON, base: STATUS.dbBase, staticRows: STATUS.dbStaticRows,
                              dynRows: STATUS.dbDynRows, built: STATUS.dbRows, err: STATUS.dbErr },
        dailyRef: { at: STATUS.refAt, mcap: STATUS.refMcap, industry: STATUS.refInd, err: STATUS.refErr },
        cacheAgeMs: c.ts ? Date.now() - c.ts : null,
        roster: { on: USE_ROSTER, size: ROSTER.size, matched: STATUS.rosterMatched,
                  missingToday: STATUS.rosterMissing, scanUnique: STATUS.scanUnique },
        sectors: (c.sectors || []).map(s => ({ sector: s.sector, stocks: s.stocks.length, avgOpenPct: s.avgOpenPct, avgPrevPct: s.avgPrevPct, capOpenPct: s.capOpenPct, capPrevPct: s.capPrevPct, indexPct: s.indexPct, indexName: s.indexName })),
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
  /* hooks.db = the existing pg.Pool from server.js. Without it this file behaves
     exactly like v8 (TradingView scan), so mounting it wrongly can never break
     the page. */
  if (hooks?.db && typeof hooks.db.query === 'function') {
    DBQ = (sql, params) => hooks.db.query(sql, params).then(r => r.rows);
    console.log('[realSectors] DB source ON (strategy_bs_snapshot + broker WS; TV as fallback)');
  } else console.log('[realSectors] DB source OFF — hooks.db missing, using the TradingView scan');
  const h = (req, res) => realSectorsHandler(req, res);
  app.get('/api/sectors', ...(auth ? [auth, h] : [h]));
  app.get('/api/sectors/meta', h);
  console.log(`[realSectors] mounted /api/sectors (${DBQ ? 'DB + broker-WS source, TV fallback' : 'real-time TV source'})`);
}
export { realSectorsHandler };

/* standalone: node realSectors.js */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  // standalone: same DB source when DATABASE_URL is set, TV scan when it is not
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    registerRealSectors({ get: () => {} }, null, { db: pool });
  }
  http.createServer((req, res) => realSectorsHandler(req, res)).listen(PORT, '0.0.0.0', () =>
    console.log(`[realSectors] standalone on http://0.0.0.0:${PORT}/api/sectors`));
  // warm once at boot
  getSectors().then(c => console.log(`[realSectors] boot: ${c.source}, ${c.sectors.length} sectors, ${c.sectors.reduce((n, s) => n + s.stocks.length, 0)} stocks`))
    .catch(e => console.error('[realSectors] boot fail:', e.message));
}
