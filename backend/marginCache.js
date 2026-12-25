/* ============================================================
   marginCache.js — Kotak MTF / Intraday margin cache
   ------------------------------------------------------------
   Table: public.kotak_margin_cache  (aap manually Kotak website se
   leverage / margin-per-share bharte ho; server Qty usse banata hai)

   WHY: BTST/Swing page har stock ke liye Kotak /check-margin call karta
   tha (~100-300 calls per scan, har restart pe dobara). Ab:
     1. READ  -> table se per-share margin, 0 API call, instant Qty
     2. WRITE -> jab bhi koi REAL margin call hoti hai, uska result row me
                 UPSERT ho jata hai  (ek baar fetch = next time DB se)
     3. PRICE -> value hamesha LIVE price / mother_high ke liye rescale
                 hoti hai (ref_price ke band me hi, isliye accurate)

   No broker imports here — pure DB + math, so watchlistRoutes,
   btstRoutes aur koi bhi engine same helper use kar sakta hai.
   Mount: import { makeMarginCache } from './marginCache.js';
          const marginCache = makeMarginCache(db);
   ============================================================ */

// 5% conservative buffer: cached margin se HAMESHA thoda zyada margin maano,
// kam nahi — warna Qty over-size ho jayegi. 1.0 = buffer off.
const MARGIN_BUFFER = 1.05;
// Isse zyada purani leverage row -> serve karo, background me refresh karo.
const CACHE_MAX_AGE_DAYS = 30;

const bareSym = (s) => String(s || '')
  .toUpperCase().replace(/(\.NS|\.BO)$/, '').replace(/-(EQ|BZ|BE|SM|ST)$/, '').trim();

// KOTAK KEY = trading symbol, e.g. CMPDI -> 'CMPDI-EQ'  (aapke toKotakSym ka exact
// same rule). Numeric `kotak_token` KEY NAHI hai — wo aapki table me NULL bhi hai;
// Kotak API use scrip-master se resolve kar leta hai.
const kotakSym = (s) => { const b = bareSym(s); return b ? b + '-EQ' : ''; };

const productOf = (p) => String(p || 'MTF').toUpperCase();

// Product ke hisaab se table ke columns
const COLS = {
  MTF: { lev: 'mtf_leverage',      mps: 'mtf_margin_per_share',      el: 'mtf_eligible',      ts: 'mtf_fetched_at' },
  MIS: { lev: 'intraday_leverage', mps: 'intraday_margin_per_share', el: 'intraday_eligible', ts: 'intraday_fetched_at' },
  // CNC/NRML = full price, no leverage -> cache ki zaroorat hi nahi
};

const SELECT_COLS = `sym, kotak_sym, mtf_leverage, intraday_leverage,
                     mtf_margin_per_share, intraday_margin_per_share,
                     mtf_eligible, intraday_eligible, ref_price, ref_date,
                     mtf_fetched_at, intraday_fetched_at, kotak_token`;

// ── schema self-heal (step 5) ──────────────────────────────────────────
// `angel_token` is NOT NULL on this table, but kotak_margin_cache is a KOTAK-ONLY
// table — a Kotak website-sync row carries no Angel token, so until the column is
// nullable the whole multi-row bulkUpsert chunk gets rejected ("null value in
// column angel_token violates not-null constraint"). Relax it once per process,
// guarded + idempotent (re-running DROP NOT NULL is a no-op). UNIQUE index
// uq_kotak_margin_token still allows multiple NULLs (PG treats NULLs as distinct),
// and existing manual/Angel rows keep their token untouched.
let _angelTokenNullableChecked = false;
async function ensureBulkSchema(db) {
  if (_angelTokenNullableChecked) return;
  _angelTokenNullableChecked = true;
  try {
    await db.query(`ALTER TABLE kotak_margin_cache ALTER COLUMN angel_token DROP NOT NULL`);
  } catch (e) {
    console.warn('[margin-cache] angel_token DROP NOT NULL skipped:', e.message);
  }
}

export function makeMarginCache(db) {
  // ── READ one row by symbol ────────────────────────────────────────
  async function read(sym) {
    const key = bareSym(sym);
    if (!key) return null;
    try {
      const { rows } = await db.query(
        `SELECT ${SELECT_COLS} FROM kotak_margin_cache
          WHERE UPPER(kotak_sym) = $1 OR UPPER(sym) = $2
          ORDER BY updated_at DESC NULLS LAST LIMIT 1`,
        [kotakSym(key), key]
      );
      return rows[0] || null;
    } catch (e) {
      console.error(`[margin-cache] read ${sym}:`, e.message);
      return null;
    }
  }

  // ── READ many rows in ONE query (BTST page ka batch path) ────────
  async function readBatch(syms) {
    const keys = [...new Set((syms || []).map(bareSym).filter(Boolean))];
    if (!keys.length) return {};
    try {
      const { rows } = await db.query(
        `SELECT ${SELECT_COLS} FROM kotak_margin_cache
          WHERE UPPER(kotak_sym) = ANY($1::text[]) OR UPPER(sym) = ANY($2::text[])`,
        [keys.map(k => kotakSym(k)), keys]
      );
      // dono key se map: 'CMPDI' (bare, frontend/BTST sym) aur 'CMPDI-EQ' (kotak)
      const map = {};
      for (const r of rows) {
        const b = bareSym(r.kotak_sym) || bareSym(r.sym);
        const k = kotakSym(r.kotak_sym || r.sym);
        if (b && !map[b]) map[b] = r;
        if (k && !map[k]) map[k] = r;
      }
      return map;
    } catch (e) {
      console.error('[margin-cache] readBatch:', e.message);
      return {};
    }
  }

  // ── per-share margin for a GIVEN price (cache row se) ─────────────
  //   null        -> is product ke liye koi usable cached data nahi
  //   { blocked } -> mtf/intraday eligible = FALSE (size mat banao)
  function perShare(row, price, product) {
    const p = productOf(product);
    const px = Number(price);
    if (!(px > 0)) return null;
    if (p === 'CNC' || p === 'NRML') {
      return { perShare: +px.toFixed(2), lev: '1.0x', how: 'full_price', fresh: true, ageDays: 0 };
    }
    if (!row) return null;
    const c = COLS[p];
    if (!c) return null;
    if (row[c.el] === false) return { blocked: true, product: p };

    const lev = Number(row[c.lev]);
    const mps = Number(row[c.mps]);
    const rp = Number(row.ref_price);
    const when = row[c.ts];

    let per = null, how = '';
    if (mps > 0 && rp > 0) {                 // T1: best — margin@ref rescaled
      per = mps * (px / rp); how = 'margin@ref';
    } else if (lev >= 1) {                    // T2: leverage se
      per = px / lev; how = 'leverage';
    }
    if (per == null || !(per > 0)) return null;

    const ageDays = when ? Math.floor((Date.now() - new Date(when).getTime()) / 86400000) : 999;
    return {
      perShare: +(per * MARGIN_BUFFER).toFixed(2),
      lev: (lev >= 1 ? lev.toFixed(2) + 'x' : '—'),
      how, ageDays, fresh: ageDays <= CACHE_MAX_AGE_DAYS
    };
  }

  // ── WRITE-BACK: ek real Kotak margin result ko table me daal do ───
  // UPDATE-then-INSERT (unique index ki dependency nahi). Manual leverage
  // value ko dabata nahi — COALESCE se NULL hi rehne deta hai.
  async function upsert({ sym, product, price, perShare: ps, token = null }) {
    const p = productOf(product);
    const c = COLS[p];
    const key = bareSym(sym);
    const px = Number(price), m = Number(ps);
    if (!c || !key || !(px > 0) || !(m > 0)) return false;
    const derivedLev = +((px / m) * MARGIN_BUFFER).toFixed(4);   // buffer undo karke
    try {
      const upd = await db.query(
        `UPDATE kotak_margin_cache
            SET ${c.mps} = $2,
                ref_price = $3,
                ref_date = CURRENT_DATE,
                ${c.lev} = COALESCE(${c.lev}, $4),
                ${c.el} = TRUE,
                ${c.ts} = NOW(),
                updated_at = NOW(),
                last_error = NULL,
                kotak_token = COALESCE(kotak_token, $5)
          WHERE UPPER(kotak_sym) = $6 OR UPPER(sym) = $1`,
        [key, m.toFixed(4), px.toFixed(2), derivedLev, token ? String(token) : null, kotakSym(key)]
      );
      if (upd.rowCount > 0) {
        console.log(`🧾 [margin-cache] SAVED ${kotakSym(key)} ${p}: ₹${m}/share @ ₹${px} (row updated)`);
        return true;
      }
      await db.query(
        `INSERT INTO kotak_margin_cache
           (sym, kotak_sym, ${c.mps}, ${c.lev}, ref_price, ref_date, ${c.el}, ${c.ts},
            updated_at, kotak_token)
         VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, TRUE, NOW(), NOW(), $6)`,
        [key, `${key}-EQ`, m.toFixed(4), derivedLev, px.toFixed(2), token ? String(token) : null]
      );
      console.log(`🧾 [margin-cache] SAVED ${key} ${p}: ₹${m}/share @ ₹${px} (new row inserted)`);
      return true;
    } catch (e) {
      console.error(`[margin-cache] upsert ${sym} ${p}:`, e.message);
      return false;
    }
  }

  // ── BULK WRITE (step 5) ─────────────────────────────────────────────
  // One multi-row INSERT ... ON CONFLICT for rows coming from an external
  // source (e.g. the Kotak MTF-eligible CSV you download from the website).
  // MANUAL SAFETY: every leverage/eligibility column uses COALESCE(existing, new)
  // -> an already-entered value is NEVER overwritten by the bulk file.
  // margin_per_share / ref_price stay optional (per-share is derived as
  // (price / leverage) * MARGIN_BUFFER in perShare()).
  async function bulkUpsert(rows, product = 'MTF') {
    const p = productOf(product);
    const c = COLS[p];
    if (!c) return { inserted: 0, skipped: 0 };
    const clean = [];
    for (const r of rows || []) {
      const key = bareSym(r && r.sym);
      if (!key) continue;
      const lev = r.lev == null || r.lev === '' ? null : Number(r.lev);
      const mps = r.marginPerShare == null || r.marginPerShare === '' ? null : Number(r.marginPerShare);
      const rp  = r.refPrice == null || r.refPrice === '' ? null : Number(r.refPrice);
      const el  = r.eligible === undefined ? true : !!r.eligible;
      const nm  = r.name == null || r.name === '' ? null : String(r.name).replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!(lev === null || lev > 0) || !(mps === null || mps > 0)) continue;
      if (lev === null && mps === null) continue;              // nothing usable
      clean.push({ key, lev: lev ?? null, mps: mps !== null && mps > 0 ? mps.toFixed(4) : null, rp: rp !== null && rp > 0 ? rp.toFixed(2) : null, el, name: nm });
    }
    if (!clean.length) return { inserted: 0, skipped: (rows || []).length };
    await ensureBulkSchema(db);   // angel_token nullable hona chahiye warna naya Kotak row INSERT fail
    let inserted = 0, skipped = 0;
    const CHUNK = 500;
    for (let i = 0; i < clean.length; i += CHUNK) {
      const part = clean.slice(i, i + CHUNK);
      const vals = [], params = [];
      part.forEach((r, j) => {
        const a = j * 6;
        vals.push(`($${a + 1}, $${a + 2}, $${a + 3}, $${a + 4}, $${a + 5}, $${a + 6})`);
        params.push(r.key, `${r.key}-EQ`, r.lev, r.mps, r.el, r.name);
      });
      try {
        const res = await db.query(`
          INSERT INTO kotak_margin_cache (sym, kotak_sym, ${c.lev}, ${c.mps}, ${c.el}, scrip_name)
          VALUES ${vals.join(', ')}
          ON CONFLICT (sym) DO UPDATE SET
            ${c.lev} = COALESCE(kotak_margin_cache.${c.lev}, EXCLUDED.${c.lev}),
            ${c.mps} = COALESCE(kotak_margin_cache.${c.mps}, EXCLUDED.${c.mps}),
            ${c.el}  = COALESCE(kotak_margin_cache.${c.el},  EXCLUDED.${c.el}),
            scrip_name = COALESCE(kotak_margin_cache.scrip_name, EXCLUDED.scrip_name),
            ${c.ts}  = CASE WHEN EXCLUDED.${c.lev} IS NOT NULL OR EXCLUDED.${c.mps} IS NOT NULL
                            THEN NOW() ELSE kotak_margin_cache.${c.ts} END,
            updated_at = NOW()`,
          params);
        inserted += res.rowCount || part.length;
      } catch (e) {
        skipped += part.length;
        console.error(`[margin-cache] bulkUpsert chunk ${i}:`, e.message);
      }
    }
    console.log(`🧾 [margin-cache] BULK ${p}: ${inserted} rows written, ${skipped} skipped (manual values preserved)`);
    return { inserted, skipped };
  }

  // Last error / ineligible reason bhi note kar sakte ho (debug ke liye)
  async function markError(sym, product, msg) {
    const p = productOf(product), c = COLS[p], key = bareSym(sym);
    if (!c || !key) return;
    await db.query(
      `UPDATE kotak_margin_cache SET last_error = $2, updated_at = NOW()
        WHERE UPPER(kotak_sym) = $3 OR UPPER(sym) = $1`,
      [key, String(msg || '').slice(0, 300), kotakSym(key)]
    ).catch(() => {});
  }

  return { read, readBatch, perShare, upsert, bulkUpsert, markError, bareSym, kotakSym, CACHE_MAX_AGE_DAYS, MARGIN_BUFFER };
}
