/* ============================================================
   brokers/kotak/Kotak_MarginList.js  (step 5)
   ------------------------------------------------------------
   Kotak Neo has NO bulk margin-rate API (verified 2026-12-25 against the
   official docs — only per-stock /quick/user/check-margin, which RMS throttles
   with stCode 300015). But the SAME numbers are published on Kotak's public
   margin pages, 15 rows per page:
     MTF : https://www.kotakneo.com/margin-requirement/margin-trading/<n>/
           payload: \"nse_symbol\":\"ASHIANA\",\"leverage_multiple\":1
           table  : ["AH Ashiana Housing Limited","ASHIANA","1","0.1"]  (chip + name, symbol)
     MIS : https://www.kotakneo.com/margin-requirement/mis-cash/<n>/
           table  : ["KI Ksh International Limited","NSE","100%","5","20%","5"]  (NO symbol)

   The MIS page has no NSE symbol, so we resolve it by COMPANY NAME: the MTF
   page gives name→symbol, and the MIS page gives name→leverage. Both names are
   read from the rendered TABLE (the MIS JSON payload prefixes the name with a
   literal \t, which corrupted the first letter — e.g. "Ksh"→"TKsh"). The join
   uses a loose key (upper, alnum-only, trailing LTD/LIMITED/… stripped) so
   "A-ONE STEELS INDIA LTD" matches "A-ONE STEELS INDIA LIMITED".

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
// a table cell is "CHIP Full Name" (chip = 2 initials, NOT a unique code) — drop it.
const nameOf = (cell) => String(cell || '').trim().replace(/^\S+\s+/, '').trim();
// loose company-name key so MTF ("… LTD") and MIS ("… LIMITED") spellings join:
// upper, keep only A–Z0–9, then strip one trailing legal/geo suffix.
const nameKey = (s) => String(s || '')
  .replace(/\\u[0-9a-fA-F]{4}/g, ' ').replace(/\\./g, ' ')
  .toUpperCase().replace(/[^A-Z0-9]/g, '')
  .replace(/(PRIVATELIMITED|LIMITED|LTD|LTDA|CORPORATION|CORPN|CORP|COMPANY|COOP|INTERNATIONAL|INDIA)$/, '');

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
// \t that corrupts the first letter); the caller joins name→symbol via the MTF map.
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

  // 2) loose name→symbol map from the MTF list (same Kotak scrip master → names match).
  const nameToSym = new Map();
  for (const r of mtf.rows) { const k = nameKey(r.name); if (k && !nameToSym.has(k)) nameToSym.set(k, r.sym); }

  // 3) MIS — table gives scrip_name + multiple but NO symbol; resolve via the map.
  const mis = await collectPages('mis-cash', parseMis, maxPages, log);
  const misRows = [];
  for (const r of mis.rows) {
    const sym = nameToSym.get(nameKey(r.name));
    if (sym) misRows.push({ sym, lev: r.lev, eligible: true });
  }
  log(`📦 MIS: ${mis.rows.length} scrips from ${mis.pages} pages → ${misRows.length} matched to an NSE symbol (${mis.rows.length - misRows.length} unmatched = not in the MTF list)`);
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
