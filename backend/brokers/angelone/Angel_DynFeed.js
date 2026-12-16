/* ============================================================
   Angel_DynFeed.js — v1.0 (STEP 4)   |  NEW FILE, additive only
   ------------------------------------------------------------
   Single owner of DYNAMIC watchlist subscriptions on the EXISTING
   Angel WS connection. No new socket, no flow change.

   Rules (agreed design):
   - dynamic symbol = LTP only. Never written to DB, never enters
     the minute/15-min flush, margin, depth or BTST loops.
   - subscribe once, keep subscribed forever. NO unsubscribe.
   - quota is hard-guarded at DYN_TOTAL_LIMIT (Angel = 1000/socket,
     we stop at 900 so order-update/depth packets never get starved).

   Wiring (server.js, 2 lines):
     import { initDynFeed } from './brokers/angelone/Angel_DynFeed.js';
     initDynFeed({ db, addWsTokens: addTokens, coreCount: STOCKS.length,
                   isDynToken, restoreSQL: "SELECT DISTINCT token FROM manual_watchlist" });
   ============================================================ */

const DYN_TOTAL_LIMIT = Number(process.env.DYN_TOTAL_LIMIT || 900);

let db = null;
let addWsTokens = null;
let isDynToken = () => false;
let coreCount = 0;
let restoreSQL = 'SELECT DISTINCT token FROM manual_watchlist';

const dynTokens = new Set();      // tokens we have subscribed dynamically
const tokenMeta = new Map();      // token -> { sym, at }   (log/debug only)
let restoreDone = false;
let isWsReady = () => true;      // must wait for startWS() — it resets subscribedTokens

export function initDynFeed({ db: _db, addWsTokens: _add, coreCount: _core,
                              isDynToken: _isDyn, restoreSQL: _sql, isWsReady: _ready } = {}) {
  if (_ready) isWsReady = _ready;
  if (_db) db = _db;
  if (_add) addWsTokens = _add;
  if (typeof _core === 'number') coreCount = _core;
  if (_isDyn) isDynToken = _isDyn;
  if (_sql) restoreSQL = _sql;
  console.log(`🧬 DynFeed ready | core=${coreCount} | dynamic limit=${DYN_TOTAL_LIMIT}`);
}

/** Subscribe one-or-more dynamic tokens on the existing socket. Idempotent. */
export function addDynamicTokens(list) {
  const incoming = Array.from(new Set((list || []).map(String).filter(Boolean)));
  if (!incoming.length) return { ok: false, added: 0, reason: 'no tokens' };
  if (!addWsTokens) return { ok: false, added: 0, reason: 'DynFeed not initialised' };

  const fresh = [];
  for (const t of incoming) {
    if (dynTokens.has(t)) continue;          // already ours
    if (!isDynToken(t)) continue;            // core token → socket already has it
    fresh.push(t);
  }
  if (!fresh.length) return { ok: true, added: 0, reason: 'already subscribed', total: dynTokens.size };

  const projected = coreCount + dynTokens.size + fresh.length;
  if (projected > DYN_TOTAL_LIMIT) {
    const msg = `⛔ DYN QUOTA: core ${coreCount} + dynamic ${dynTokens.size} + ${fresh.length} = ${projected} > ${DYN_TOTAL_LIMIT} — rejected`;
    console.error(msg);
    return { ok: false, added: 0, reason: msg, total: dynTokens.size };
  }

  const res = addWsTokens(fresh) || {};
  for (const t of fresh) {
    dynTokens.add(t);
    tokenMeta.set(t, { sym: null, at: Date.now() });
  }
  console.log(`🧬 Dynamic subs: ${dynTokens.size} (+${res.added ?? fresh.length}) | socket total ${res.total ?? 'n/a'}`);
  return { ok: true, added: res.added ?? fresh.length, total: dynTokens.size, socketTotal: res.total };
}

/** Re-subscribe everything the watchlist table already knows about (boot safety net).
    Waits until the existing WS flow has finished startWS() — startWS overwrites the
    token array, so restoring earlier would be silently lost. Non-blocking. */
export function restoreDynamicTokens(attempt = 0) {
  if (restoreDone) return Promise.resolve({ ok: true, skipped: true });
  if (!db) { console.warn('🧬 DynFeed restore skipped: no db handle'); return Promise.resolve({ ok: false }); }
  if (!isWsReady()) {
    if (attempt > 200) { console.warn('🧬 DynFeed restore abandoned — WS never started (market closed?)'); return Promise.resolve({ ok: false }); }
    setTimeout(() => restoreDynamicTokens(attempt + 1), 3000);
    return Promise.resolve({ ok: true, pending: true });
  }
  restoreDone = true;
  return db.query(restoreSQL)
    .then(rows => {
      const tokens = rows.rows.map(r => String(r.token)).filter(t => t && isDynToken(t));
      if (!tokens.length) { console.log('🧬 DynFeed restore: nothing to recover'); return { ok: true, restored: 0 }; }
      const out = addDynamicTokens(tokens);
      console.log(`🧬 DynFeed restored ${out.added} dynamic tokens from watchlist table`);
      return { ok: true, ...out };
    })
    .catch(e => { console.error('🧬 DynFeed restore failed (non-fatal):', e.message); return { ok: false, reason: e.message }; });
}

/** Optional: tag a token with its symbol for cleaner logs. */
export function noteDynSym(token, sym) {
  const m = tokenMeta.get(String(token));
  if (m) m.sym = sym;
}

export function getDynStats() {
  return {
    core: coreCount,
    dynamic: dynTokens.size,
    socketTotal: coreCount + dynTokens.size,
    limit: DYN_TOTAL_LIMIT,
    headroom: Math.max(0, DYN_TOTAL_LIMIT - (coreCount + dynTokens.size))
  };
}
