/* ============================================================
   brokers/kotak/Kotak_MarginList.js  (step 5)
   ------------------------------------------------------------
   Kotak Neo has NO bulk margin-rate API (verified 2026-12-25 against the
   official docs — only per-stock /quick/user/check-margin, which RMS throttles
   with stCode 300015). But the SAME numbers are published on Kotak's public
   margin pages, 15 rows per page:
     MTF : https://www.kotakneo.com/margin-requirement/margin-trading/<n>/
           payload: \"scrip_name\":\" Ashiana Housing Limited\",\"nse_symbol\":\"ASHIANA\",\"leverage_multiple\":1
     MIS : https://www.kotakneo.com/margin-requirement/mis-cash/<n>/
           payload: \"scrip_name\":\"\tKsh International Limited\",\"exchange\":\"NSE\",...,\"multiple\":5
           (this page has the scrip NAME but NO NSE symbol column)

   Because the MTF page exposes BOTH scrip_name and nse_symbol, we build a
   name→symbol map from it and use that to resolve the MIS page's rows, so the
   intraday leverage lands in the correct intraday_leverage column.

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
const UA = { headers: { 'User-Agent': 'Mozilla/5.0' } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (td) => td.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
// NSE has many valid scrips that START with a digit (360ONE, 5PAISA, 20MICRONS,
// 3MINDIA, 63MOONS…) — the old /^[A-Z]/ dropped them silently. Spaces stay
// disallowed, so scrip NAME cells are still rejected.
const OK_SYM = /^[A-Z0-9][A-Z0-9&._-]{1,21}$/;
const cleanSym = (s) => String(s || '').toUpperCase().replace(/[-|](EQ|BZ|BE|SM|ST)$/, '').trim();
// Normalise a Kotak company name so the MTF and MIS spellings join reliably:
// drop JSON escapes (\t, \", \\, \uXXXX), collapse whitespace, upper-case.
const normName = (s) => String(s || '')
  .replace(/\\u[0-9a-fA-F]{4}/g, ' ')
  .replace(/\\./g, ' ')
  .replace(/\s+/g, ' ').trim().toUpperCase();
// a table cell is "CODE Full Name" — drop the leading code token to get the name
const nameFromCell = (cell) => normName(String(cell || '').replace(/^\S+\s+/, ''));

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

// MTF: payload carries scrip_name + nse_symbol + leverage_multiple together
// (never shifts columns); fall back to the table if a page build drops the payload.
function parseMtf({ html, rows }) {
  const out = [];
  for (const m of html.matchAll(/\\"scrip_name\\":\\"((?:\\.|[^\\])*?)\\",\\"nse_symbol\\":\\"([A-Z0-9&._|+-]+)\\",\\"leverage_multiple\\":([0-9.]+)/g)) {
    const sym = cleanSym(m[2]);
    const lev = Number(m[3]);
    if (OK_SYM.test(sym) && lev >= 1) out.push({ sym, lev, eligible: true, name: normName(m[1]) });
  }
  if (out.length) return out;
  for (const c of rows) {                                  // table: ["AH Ashiana Housing Limited","ASHIANA","1","0.1"]
    const sym = cleanSym(c[1]);
    const lev = Number(String(c[2] || '').replace(/[^\d.]/g, ''));
    const name = nameFromCell(c[0]);
    if (OK_SYM.test(sym) && lev >= 1) out.push({ sym, lev, eligible: true, name });
  }
  return out;
}

// MIS: payload carries scrip_name + multiple (MIS leverage) but NO nse_symbol.
// We return { name, lev } here; the caller joins name→symbol via the MTF map.
function parseMis({ html, rows }) {
  const out = [];
  for (const m of html.matchAll(/\\"scrip_name\\":\\"((?:\\.|[^\\])*?)\\",[^\{]*?\\"multiple\\":([0-9.]+)/g)) {
    const lev = Number(m[2]);
    const name = normName(m[1]);
    if (name && name.length >= 3 && lev >= 1) out.push({ name, lev, eligible: true });
  }
  if (out.length) return out;
  for (const c of rows) {                                  // table: ["KI Ksh International Limited","NSE","100%","5","20%","5"]
    if (String(c[1] || '').toUpperCase() !== 'NSE') continue;
    const name = nameFromCell(c[0]);
    const lev = Number(String(c[c.length - 1] || '').replace(/[^\d.]/g, ''));
    if (name && name.length >= 3 && lev >= 1) out.push({ name, lev, eligible: true });
  }
  return out;                                              // empty = honest "not available"
}

export const WEB_MARGIN_SOURCES = {
  MTF: { slug: 'margin-trading', parse: parseMtf },
  MIS: { slug: 'mis-cash', parse: parseMis },
};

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
 *  symbol, so rows are name-only and bulkUpsert will skip them — use syncWebBoth. */
export async function syncWebMargins({ mcache = null, product = 'MTF', maxPages = 200, log = console.log } = {}) {
  const src = WEB_MARGIN_SOURCES[String(product).toUpperCase()];
  if (!src) throw new Error(`unknown product ${product}`);
  const { rows, pages } = await collectPages(src.slug, src.parse, maxPages, log);
  log(`📦 ${product}: ${rows.length} scrips from ${pages} pages`);
  const res = (rows.length && mcache) ? await mcache.bulkUpsert(rows, product) : { inserted: 0, skipped: 0 };
  log(`🧾 ${product}: ${res.inserted} rows touched, ${res.skipped} skipped (manual leverage preserved)`);
  return { product, pages, parsed: rows.length, rows, inserted: res.inserted, skipped: res.skipped };
}

/** Fetch MTF + MIS in one pass and write BOTH into their own columns.
 *  MTF → mtf_leverage (+ seeds scrip_name); MIS → intraday_leverage (name→symbol join).
 *  @param {object} o { mcache, maxPages, log } */
export async function syncWebBoth({ mcache = null, maxPages = 200, log = console.log } = {}) {
  // 1) MTF — writes mtf_leverage AND seeds the scrip_name column.
  const mtf = await collectPages('margin-trading', parseMtf, maxPages, log);
  log(`📦 MTF: ${mtf.rows.length} scrips from ${mtf.pages} pages`);
  const mtfRes = (mtf.rows.length && mcache) ? await mcache.bulkUpsert(mtf.rows, 'MTF') : { inserted: 0, skipped: 0 };
  log(`🧾 MTF: ${mtfRes.inserted} rows touched, ${mtfRes.skipped} skipped (manual leverage preserved)`);

  // 2) name→symbol map from the MTF list (same Kotak scrip master → names match).
  const nameToSym = new Map();
  for (const r of mtf.rows) if (r.name && !nameToSym.has(r.name)) nameToSym.set(r.name, r.sym);

  // 3) MIS — page has scrip_name + multiple but NO symbol; resolve via the map.
  const mis = await collectPages('mis-cash', parseMis, maxPages, log);
  const misRows = [];
  for (const r of mis.rows) {
    const sym = nameToSym.get(r.name);
    if (sym) misRows.push({ sym, lev: r.lev, eligible: true });
  }
  log(`📦 MIS: ${mis.rows.length} scrips from ${mis.pages} pages → ${misRows.length} matched to an NSE symbol (${mis.rows.length - misRows.length} unmatched)`);
  const misRes = (misRows.length && mcache) ? await mcache.bulkUpsert(misRows, 'MIS') : { inserted: 0, skipped: 0 };
  log(`🧾 MIS: ${misRes.inserted} rows touched, ${misRes.skipped} skipped (manual leverage preserved)`);

  return {
    pages: mtf.pages + mis.pages,
    mtfParsed: mtf.rows.length, mtfWritten: mtfRes.inserted, mtfSkipped: mtfRes.skipped,
    misParsed: mis.rows.length, misMatched: misRows.length, misWritten: misRes.inserted, misSkipped: misRes.skipped,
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
      if (prod === 'MIS' && !r.inserted) console.log('   ℹ️ MIS has no symbol column on its own — run "both" to join names to symbols.');
    }
  }
  await db.end();
  console.log('✅ done');
}
