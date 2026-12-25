/* ============================================================
   brokers/kotak/Kotak_MarginList.js  (step 5)
   ------------------------------------------------------------
   Kotak Neo has NO bulk margin-rate API (verified 2026-12-25 against the
   official docs — only per-stock /quick/user/check-margin, which RMS throttles
   with stCode 300015). But the SAME numbers are published on Kotak's public
   margin pages, 15 rows per page:
     MTF  : https://www.kotakneo.com/margin-requirement/margin-trading/<n>/
            payload: \"nse_symbol\":\"ASHIANA\",\"leverage_multiple\":1
            table  : ["AH Ashiana Housing Limited","ASHIANA","1","0.1"]  (chip + name, symbol)
     MIS  : https://www.kotakneo.com/margin-requirement/mis-cash/<n>/
            table  : ["KI Ksh International Limited","NSE","100%","5","20%","5"]  (NO symbol)
     CASH : https://www.kotakneo.com/margin-requirement/cash-segment/<n>/
            table  : ["2M 20 Microns Ltd","100%","0%","100%","20MICRONS","533022","0"]
                     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
                     THIS page DOES print the NSE symbol next to the scrip name.

   The MIS page has no NSE symbol, so it must be resolved by COMPANY NAME.
   Old code used only the MTF names → a MIS scrip could be found only if it also
   happened to be MTF-eligible (~21%). The Cash & Carry page is a much bigger
   Kotak scrip master (2,568 name+symbol pairs) and covers almost the whole MIS
   list, so the name→symbol map is now built from MTF + CASH (+ optional NSE
   equity master dump as a last resort) instead of MTF alone.

   Join rules (all deliberately conservative — a wrong symbol would put the
   WRONG margin in front of a scrip and oversize a position):
     1. names are normalised (upper, A-Z0-9 only, legal suffixes and common
        abbreviations folded, footnote text like "(Fresh MTF Buying is not
        allowed)" dropped);
     2. a key is used only if it maps to EXACTLY ONE symbol — anything that
        collides is skipped, never guessed;
     3. a token-prefix pass catches truncated cells ("… SRVCS LTD" vs
        "… SERVICES LIMITED") but only when it lands on one single symbol;
     4. the MIS row's own scrip name is written into scrip_name, so a scrip that
        is intraday-only (not in the MTF list) also gets its name seeded.

   What is written for MIS: intraday_leverage (the MIS Multiple column) +
   intraday_eligible + intraday_fetched_at + scrip_name. The MIS % is NOT a
   separate column — perShare() already derives margin as price / leverage,
   and MARGIN_BUFFER keeps it conservative.

   Two ways in, one code path:
     • the watchlist page button → POST /api/watchlist/margin/sync-web (server.js)
     • manual run                → node backend/brokers/kotak/Kotak_MarginList.js both
   Writes go through marginCache.bulkUpsert() → COALESCE(existing, new), so a
   leverage you entered by hand is never overwritten.
   ============================================================ */
import pg from 'pg';
import { config } from 'dotenv';
import { makeMarginCache } from '../../marginCache.js';

const BASE = 'https://www.kotakneo.com/margin-requirement/';
const NSE_MASTER_URL = 'https://archives.nseindia.com/content/equities/EQUITY_L.csv';
const UA = { headers: { 'User-Agent': 'Mozilla/5.0' } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (td) => td.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
// NSE has many valid scrips that START with a digit (360ONE, 5PAISA, 20MICRONS,
// 3MINDIA, 63MOONS…) — the old /^[A-Z]/ dropped them silently. Spaces stay
// disallowed, so scrip NAME cells are still rejected.
const OK_SYM = /^[A-Z0-9][A-Z0-9&._-]{1,21}$/;
const cleanSym = (s) => String(s || '').toUpperCase().replace(/[-|](EQ|BZ|BE|SM|ST)$/, '').trim();
// a table cell is "CHIP Full Name" (chip = 2 initials, NOT a unique code) — drop it.
const nameOf = (cell) => String(cell || '').trim().replace(/^\S+\s+/, '').trim();

/* ── name normalisation (the whole trick lives here) ─────────────────────
   Legal/geo words are dropped as TOKENS (not as one trailing suffix), because
   Kotak writes "X India Ltd" on one page and "X Limited" on another. Folding
   a few common abbreviations catches the truncated/shortened cells.        */
const NAME_STOP = new Set(['LTD', 'LIMITED', 'PRIVATE', 'PVT', 'COMPANY', 'CORP', 'CORPORATION',
  'INC', 'THE', 'OF', 'AND', 'CO', 'IN', 'FOR', 'CLT', 'L', 'N']);
const NAME_ALIAS = {
  SOLN: 'SOLUTION', SOLNS: 'SOLUTION', INTL: 'INTERNATIONAL', INTERNATL: 'INTERNATIONAL',
  ENG: 'ENGINEERING', INDS: 'INDUSTRIES', CHEM: 'CHEMICALS', SRVCS: 'SERVICES', SERV: 'SERVICES',
  TECHNO: 'TECHNOLOGY', TECHNOLOGIES: 'TECHNOLOGY', HOLDINGS: 'HOLDING', ENTERPRISES: 'ENTERPRISE',
  CONSTRUCT: 'CONSTRUCTION', CONS: 'CONSUMER', HEALTHC: 'HEALTHCARE', FERT: 'FERTILISERS',
  RESOURCES: 'RESOURCE', SERVICE: 'SERVICES',
};
const nameToks = (s) => String(s || '')
  .replace(/\(.*?\)/g, ' ')                      // footnote text inside the cell
  .replace(/\\u[0-9a-fA-F]{4}/g, ' ').replace(/\\./g, ' ')
  .toUpperCase().replace(/&/g, ' ').replace(/[^A-Z0-9 ]/g, ' ')
  .split(' ').filter(Boolean)
  .map((t) => NAME_ALIAS[t] || t)
  .filter((t) => !NAME_STOP.has(t));
const nameKey = (s) => nameToks(s).join('');
const nameKeyNoGeo = (s) => nameToks(s).filter((t) => t !== 'INDIA').join('');
// old loose key, kept only so an already-seeded scrip_name still joins

async function fetchPage(slug, n) {
  const res = await fetch(`${BASE}${slug}/${n}/`, UA);
  if (!res.ok) return null;
  const html = (await res.text()).replace(/\\u0026/g, '&');
  const rows = [];
  for (const tr of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []) {
    if (!tr.includes('<td')) continue;
    const c = (tr.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(strip).filter(Boolean);
    if (c.length >= 3) rows.push(c);
  }
  return { html, rows };
}

// MTF: leverage from the structured payload (never shifts columns); the clean
// company NAME (for the MIS join) is taken from the table, keyed by symbol.
function parseMtf({ html, rows }) {
  const nameBySym = new Map();
  for (const c of rows) {
    const sym = cleanSym(c[1]);
    if (OK_SYM.test(sym)) nameBySym.set(sym, nameOf(c[0]));
  }
  const out = [];
  for (const m of html.matchAll(/\\"nse_symbol\\":\\"([A-Z0-9&._|+-]+)\\",\\"leverage_multiple\\":([0-9.]+)/g)) {
    const sym = cleanSym(m[1]);
    const lev = Number(m[2]);
    if (OK_SYM.test(sym) && lev >= 1) out.push({ sym, lev, eligible: true, name: nameBySym.get(sym) || '' });
  }
  if (out.length) return out;
  for (const c of rows) {                                  // table fallback: ["AH Ashiana Housing Limited","ASHIANA","1","0.1"]
    const sym = cleanSym(c[1]);
    const lev = Number(String(c[2] || '').replace(/[^\d.]/g, ''));
    if (OK_SYM.test(sym) && lev >= 1) out.push({ sym, lev, eligible: true, name: nameOf(c[0]) });
  }
  return out;
}

// MIS: the page prints scrip NAME + exchange + NRML/MIS % + multiples, but NO
// NSE symbol. We return { name, lev } from the TABLE (payload name has a leading
// \t that corrupts the first letter); the caller joins name→symbol via the map.
function parseMis({ html, rows }) {
  const out = [];
  for (const c of rows) {                                  // ["KI Ksh International Limited","NSE","100%","5","20%","5"]
    if (String(c[1] || '').toUpperCase() !== 'NSE') continue;
    const name = nameOf(c[0]);
    const lev = Number(String(c[c.length - 1] || '').replace(/[^\d.]/g, ''));   // last cell = MIS Multiple
    if (name && name.length >= 3 && lev >= 1) out.push({ name, lev, eligible: true });
  }
  return out;                                              // empty = honest "not available"
}

// CASH & CARRY: ["2M 20 Microns Ltd","100%","0%","100%","20MICRONS","533022","0"]
// → this is the name→symbol master the MIS join was missing.
function parseCash({ html, rows }) {
  const out = [];
  for (const c of rows) {
    const name = nameOf(c[0]);
    // NSE symbol = column 5, BUT fetchPage drops empty cells, so a blank cell would
    // shift the index. Take it by SHAPE: the only non-numeric token after the margins
    // (BSE codes are pure digits, so they never win).
    let sym = '';
    const g = cleanSym(c[4] || '');
    if (OK_SYM.test(g) && !/^\d+$/.test(g)) sym = g;
    if (!sym) for (const cell of c.slice(2)) {
      const s = cleanSym(cell);
      if (s && !/\d/.test(cell) && OK_SYM.test(s)) { sym = s; break; }
    }
    if (OK_SYM.test(sym) && name && name.length >= 3) out.push({ sym, name });
  }
  return out;
}

export const WEB_MARGIN_SOURCES = {
  MTF: { slug: 'margin-trading', parse: parseMtf },
  MIS: { slug: 'mis-cash', parse: parseMis },
  CASH: { slug: 'cash-segment', parse: parseCash },
};

/* ── name → symbol index ───────────────────────────────────────────────
   Values are Sets on purpose: a key that ends up holding 2+ symbols is a
   COLLISION and is refused at lookup time, so we never write a guess.     */
function buildNameIndex(pairs) {
  const full = new Map(), noGeo = new Map(), toks = [];
  const add = (mp, k, s) => { if (!k) return; if (!mp.has(k)) mp.set(k, new Set()); mp.get(k).add(s); };
  for (const { name, sym } of pairs) {
    const s = cleanSym(sym);
    if (!s || !OK_SYM.test(s)) continue;
    add(full, nameKey(name), s);
    add(noGeo, nameKeyNoGeo(name), s);
    const t = nameToks(name);
    if (t.length) toks.push({ t, s });
  }
  return { full, noGeo, toks };
}
const sharePrefix = (a, b) => {                        // a is a token-prefix of b
  if (!a.length || a.length > b.length || a.length / b.length < 0.5) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x.length >= 3 && y.startsWith(x)) continue;
    if (y.length >= 3 && x.startsWith(y)) continue;
    return false;
  }
  return true;
};
function resolveSym(name, idx) {
  const k = nameKey(name), k2 = nameKeyNoGeo(name);
  const a = idx.full.get(k), b = idx.noGeo.get(k2);
  if (a && a.size === 1) return [...a][0];
  if (b && b.size === 1) return [...b][0];
  const t = nameToks(name);                            // truncated / abbreviated cell
  if (t.length >= 2) {
    const hits = new Set();
    for (const e of idx.toks) if (sharePrefix(t, e.t) || sharePrefix(e.t, t)) hits.add(e.s);
    if (hits.size === 1) return [...hits][0];
  }
  return null;                                         // ambiguous or unknown → refuse
}

// Last-resort free name→symbol dump (same names Kotak copies from the exchange).
// Any failure is fine — the map is only an extra source.
async function fetchNseMaster(log) {
  try {
    const res = await fetch(NSE_MASTER_URL, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.nseindia.com/' }, signal: AbortSignal.timeout(25000) });
    if (!res.ok) return [];
    const txt = await res.text();
    if (!/SYMBOL,NAME OF COMPANY/i.test(txt.split('\n')[0])) return [];
    const out = [];
    for (const line of txt.split('\n').slice(1)) {
      const m = line.match(/^([^,]+),([^,]+),/);
      if (m && OK_SYM.test(m[1].trim().toUpperCase())) out.push({ sym: m[1].trim().toUpperCase(), name: m[2].trim() });
    }
    log(`  ℹ️ NSE equity master: ${out.length} names added to the map`);
    return out;
  } catch (e) { log(`  ℹ️ NSE equity master skipped (${e.message}) — not needed for most scrips`); return []; }
}

async function collectPages(slug, parse, maxPages, log) {
  let all = [], pages = 0;
  for (let n = 1; n <= maxPages; n++) {
    let p = null;
    try { p = await fetchPage(slug, n); } catch (e) { log(`  ${slug} page ${n} retry: ${e.message}`); }
    if (!p) { log(`⚠️ ${slug}: page ${n} unreachable — stopping`); break; }
    const rows = parse(p);
    if (!rows.length) { log(`ℹ️ ${slug}: page ${n} empty → done after ${pages} pages`); break; }
    pages++;
    all = all.concat(rows);
    if (n % 20 === 0) log(`  … ${slug} page ${n} (${all.length} rows)`);
    await sleep(120);                        // polite to their CDN
  }
  return { rows: all, pages };
}

/** Single-product walk (kept for the CLI / back-compat). For MIS the page has no
 *  symbol, so rows are joined through the Cash & Carry name map first. */
export async function syncWebMargins({ mcache = null, product = 'MTF', maxPages = 200, log = console.log, useNseMaster = true } = {}) {
  const src = WEB_MARGIN_SOURCES[String(product).toUpperCase()];
  if (!src) throw new Error(`unknown product ${product}`);
  const { rows, pages } = await collectPages(src.slug, src.parse, maxPages, log);
  log(`📦 ${product}: ${rows.length} scrips from ${pages} pages`);
  let toWrite = rows;
  if (String(product).toUpperCase() === 'MIS') {          // the MIS page has no symbol column
    const cash = await collectPages('cash-segment', parseCash, maxPages, log);
    const nse = useNseMaster ? await fetchNseMaster(log) : [];
    const idx = buildNameIndex([...cash.rows, ...nse]);
    const seen = new Set();
    toWrite = [];
    for (const r of rows) {
      if (seen.has(r.name)) continue;                     // Kotak's page sort is unstable → dupes
      seen.add(r.name);
      const sym = resolveSym(r.name, idx);
      if (sym) toWrite.push({ sym, lev: r.lev, eligible: true, name: r.name });
    }
    log(`🔗 MIS: ${toWrite.length}/${seen.size} names resolved to a symbol`);
  }
  const res = (toWrite.length && mcache) ? await mcache.bulkUpsert(toWrite, product) : { inserted: 0, skipped: 0 };
  log(`🧾 ${product}: ${res.inserted} rows touched, ${res.skipped} skipped (manual leverage preserved)`);
  return { product, pages, parsed: rows.length, rows: toWrite, inserted: res.inserted, skipped: res.skipped };
}

/** Fetch MTF + Cash&Carry + MIS in one pass and write BOTH leverage columns.
 *  MTF  → mtf_leverage (+ seeds scrip_name)
 *  MIS  → intraday_leverage + scrip_name, symbol joined by company name through
 *         the MTF + Cash & Carry scrip master.
 *  @param {object} o { mcache, maxPages, log, useNseMaster } */
export async function syncWebBoth({ mcache = null, maxPages = 200, log = console.log, useNseMaster = true } = {}) {
  const t0 = Date.now();
  // 1) MTF — writes mtf_leverage AND seeds the scrip_name column. UNCHANGED path.
  const mtf = await collectPages('margin-trading', parseMtf, maxPages, log);
  log(`📦 MTF: ${mtf.rows.length} scrips from ${mtf.pages} pages`);
  const mtfRes = (mtf.rows.length && mcache) ? await mcache.bulkUpsert(mtf.rows, 'MTF') : { inserted: 0, skipped: 0 };
  log(`🧾 MTF: ${mtfRes.inserted} rows touched, ${mtfRes.skipped} skipped (manual leverage preserved)`);

  // 2) Cash & Carry — the scrip master that carries NAME + NSE SYMBOL together.
  const cash = await collectPages('cash-segment', parseCash, maxPages, log);
  log(`📦 CASH: ${cash.rows.length} name+symbol pairs from ${cash.pages} pages`);
  const nse = useNseMaster ? await fetchNseMaster(log) : [];

  // 3) one name→symbol map from all three sources (cash first: it is the biggest
  //    and uses the same spellings as the MIS page).
  const idx = buildNameIndex([...cash.rows, ...mtf.rows.map((r) => ({ name: r.name, sym: r.sym })), ...nse]);

  // 4) MIS — table gives scrip_name + MIS multiple but NO symbol.
  const mis = await collectPages('mis-cash', parseMis, maxPages, log);
  const seen = new Set(), misRows = [], unresolved = [];
  for (const r of mis.rows) {
    if (seen.has(r.name)) continue;                       // unstable page sort → dupes
    seen.add(r.name);
    const sym = resolveSym(r.name, idx);
    if (sym) misRows.push({ sym, lev: r.lev, eligible: true, name: r.name });
    else unresolved.push(r.name);
  }
  log(`📦 MIS: ${mis.rows.length} scrips from ${mis.pages} pages → ${misRows.length} matched to an NSE symbol (${unresolved.length} left unmatched — collisions or names absent from every source)`);
  if (unresolved.length) log(`   ↳ still unknown (first 10): ${unresolved.slice(0, 10).join(' | ')}`);
  const misRes = (misRows.length && mcache) ? await mcache.bulkUpsert(misRows, 'MIS') : { inserted: 0, skipped: 0 };
  log(`🧾 MIS: ${misRes.inserted} rows touched, ${misRes.skipped} skipped (manual leverage preserved)`);

  return {
    seconds: Math.round((Date.now() - t0) / 1000),
    pages: mtf.pages + cash.pages + mis.pages,
    mtfParsed: mtf.rows.length, mtfWritten: mtfRes.inserted, mtfSkipped: mtfRes.skipped,
    cashPairs: cash.rows.length,
    misParsed: mis.rows.length, misMatched: misRows.length, misUnmatched: unresolved.length,
    misWritten: misRes.inserted, misSkipped: misRes.skipped,
    unresolved,
    inserted: mtfRes.inserted + misRes.inserted, skipped: mtfRes.skipped + misRes.skipped,
  };
}

/* ── CLI entry: node backend/brokers/kotak/Kotak_MarginList.js [both|mtf|mis|all] [maxPages] ──
   Only runs when THIS file is executed directly (never on import), so the
   watchlist route can safely use the functions above without opening a pool. */
const isMain = process.argv[1] && process.argv[1].endsWith('Kotak_MarginList.js');
if (isMain) {
  config({ path: new URL('../../.env', import.meta.url).pathname });
  if (!process.env.DATABASE_URL) { console.error('❌ DATABASE_URL missing (.env not found / not readable)'); process.exit(1); }
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const mcache = makeMarginCache(db);
  const mode = String(process.argv[2] || 'both').toLowerCase();
  const maxPages = Number(process.argv[3] || 200);
  if (mode === 'both') {
    const r = await syncWebBoth({ mcache, maxPages });
    console.log('✅ done', r);
  } else {
    for (const prod of mode === 'all' ? ['MTF', 'MIS'] : [mode.toUpperCase()]) {
      const r = await syncWebMargins({ mcache, product: prod, maxPages });
      if (prod === 'MIS' && !r.inserted) console.log('   ℹ️ MIS rows had no resolvable symbol — try "both".');
    }
  }
  await db.end();
  console.log('✅ done');
}
