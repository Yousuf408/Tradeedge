/* ============================================================
   brokers/kotak/Kotak_MarginList.js  (step 5)
   ------------------------------------------------------------
   Kotak Neo has NO bulk margin-rate API (verified 2026-12-25 against the
   official docs — only per-stock /quick/user/check-margin, which RMS throttles
   with stCode 300015). But the SAME numbers are published on Kotak's public
   margin pages, 15 rows per page:
     MTF : https://www.kotakneo.com/margin-requirement/margin-trading/<n>/
           payload: \"nse_symbol\":\"ABB\",\"leverage_multiple\":4.39,\"max_allowed_exposure_in_cr\":50
     MIS : https://www.kotakneo.com/margin-requirement/mis-cash/<n>/
           table:  scrip | exchange | NRML% | NRML lev | MIS% | MIS lev
           (this page does NOT print the NSE symbol as a column → best-effort)

   Two ways in, one code path:
     • the watchlist page button → POST /api/watchlist/margin/sync-web (server.js)
     • manual run                → node backend/brokers/kotak/Kotak_MarginList.js mtf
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

// MTF: prefer the structured payload (never shifts columns), fall back to the table
function parseMtf({ html, rows }) {
  const out = [];
  for (const m of html.matchAll(/\\"nse_symbol\\":\\"([A-Z0-9&._|+-]+)\\",\\"leverage_multiple\\":([0-9.]+)/g)) {
    const sym = cleanSym(m[1]);
    if (OK_SYM.test(sym) && Number(m[2]) >= 1) out.push({ sym, lev: Number(m[2]), eligible: true });
  }
  if (out.length) return out;
  for (const c of rows) {
    const sym = cleanSym(c[1]);
    const lev = Number(String(c[2] || '').replace(/[^\d.]/g, ''));
    if (OK_SYM.test(sym) && lev >= 1) out.push({ sym, lev, eligible: true });
  }
  return out;
}

// MIS: this page prints scrip name + exchange, NOT the NSE symbol, so a reliable
// sync is impossible from it. We only accept it if a future page build exposes
// nse_symbol in the payload; otherwise we return nothing (no garbage rows).
function parseMis({ html, rows }) {
  const out = [];
  for (const m of html.matchAll(/\"nse_symbol\":\"([A-Z0-9&._|+-]+)\",[\s\S]{0,120}?\"margin_reqd_in_mis\":([0-9.]+)/g)) {
    const sym = cleanSym(m[1]);
    const pct = Number(m[2]);
    if (OK_SYM.test(sym) && pct > 0) out.push({ sym, lev: +(100 / pct).toFixed(4), eligible: true });
  }
  if (out.length) return out;
  for (const c of rows) {                                  // table form: … | MIS margin % | MIS leverage
    if (String(c[1] || '').toUpperCase() !== 'NSE') continue;
    const sym = cleanSym(c[c.length - 3] || '');
    const lev = Number(String(c[c.length - 1] || '').replace(/[^\d.]/g, ''));
    if (OK_SYM.test(sym) && sym.length >= 3 && lev >= 1) out.push({ sym, lev, eligible: true });
  }
  return out;                                              // empty = honest "not available"
}

export const WEB_MARGIN_SOURCES = {
  MTF: { slug: 'margin-trading', parse: parseMtf },
  MIS: { slug: 'mis-cash', parse: parseMis },
};

/** Walk every page of a Kotak margin list and bulk-write it into kotak_margin_cache.
 *  @param {object} o { mcache, product:'MTF'|'MIS', maxPages:number, log:fn }
 *  @returns {Promise<{product, pages, parsed, inserted, skipped}>} */
export async function syncWebMargins({ mcache = null, product = 'MTF', maxPages = 200, log = console.log } = {}) {
  const src = WEB_MARGIN_SOURCES[String(product).toUpperCase()];
  if (!src) throw new Error(`unknown product ${product}`);
  let all = [], pages = 0;
  for (let n = 1; n <= maxPages; n++) {
    let p = null;
    try { p = await fetchPage(src.slug, n); } catch (e) { log(`  ${src.slug} page ${n} retry: ${e.message}`); }
    if (!p) { log(`⚠️ ${src.slug}: page ${n} unreachable — stopping`); break; }
    const rows = src.parse(p);
    if (!rows.length) { log(`ℹ️ ${src.slug}: page ${n} empty → done after ${pages} pages`); break; }
    pages++;
    all = all.concat(rows);
    if (n % 20 === 0) log(`  … ${src.slug} page ${n} (${all.length} rows)`);
    await sleep(120);                        // polite to their CDN
  }
  log(`📦 ${product}: ${all.length} scrips from ${pages} pages`);
  const res = (all.length && mcache) ? await mcache.bulkUpsert(all, product) : { inserted: 0, skipped: 0 };
  log(`🧾 ${product}: ${res.inserted} rows touched, ${res.skipped} skipped (manual leverage preserved)`);
  return { product, pages, parsed: all.length, rows: all, inserted: res.inserted, skipped: res.skipped };
}

/* ── CLI entry: node backend/brokers/kotak/Kotak_MarginList.js [mtf|mis|all] [maxPages] ──
   Only runs when THIS file is executed directly (never on import), so the
   watchlist route can safely use the functions above without opening a pool. */
const isMain = process.argv[1] && process.argv[1].endsWith('Kotak_MarginList.js');
if (isMain) {
  config({ path: new URL('../../.env', import.meta.url).pathname });
  if (!process.env.DATABASE_URL) { console.error('❌ DATABASE_URL missing (.env not found / not readable)'); process.exit(1); }
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const mcache = makeMarginCache(db);
  const mode = String(process.argv[2] || 'mtf').toLowerCase();
  const maxPages = Number(process.argv[3] || 200);
  for (const prod of mode === 'all' ? ['MTF', 'MIS'] : [mode.toUpperCase()]) {
    const r = await syncWebMargins({ mcache, product: prod, maxPages });
    if (prod === 'MIS' && !r.inserted) console.log('   ℹ️ MIS page exposes no NSE symbol column → nothing written. MTF leverage is the value the app needs for Qty.');
  }
  await db.end();
  console.log('✅ done');
}
