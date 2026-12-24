/* ============================================================
   tradeMode.js — ONE source of truth for PAPER vs LIVE  (v9.2)
   ------------------------------------------------------------
   Replaces the old 3-mode mess:
     - frontend tradeMode dropdown  -> GONE (toggle switch now)
     - .env AUTO_TRADE flag         -> GONE (runtime toggle now)
     - config.tradeMode in /start   -> GONE (checked at order time)

   Scope: this toggle governs ONLY the BTST/Swing page (and the legacy Angel
   engine). The WATCHLIST page is fully INDEPENDENT — it always executes via
   the user's active broker, no dependency on this toggle.

   Rule for the BTST page:
     • users.trade_mode = 'OFF' (default) | 'LIVE'
     • OFF  = MONITOR ONLY — tracks breakouts, NO orders at all (no paper)
     • LIVE = every confirmed entry goes to Kotak as a real order
     • EXITS always follow the position (a real entry can always be
       squared off, even after flipping back to OFF).
     • legacy value 'PAPER' is treated as 'OFF'.

   ── v9.2 — "toggle ON but the log says LIVE toggle OFF" fixes ──────────────
     1. canonicalUserId(req): every path resolves the SAME identity — the JWT
        username. Before, the toggle was saved on req.user.username while the
        swing engine armed itself under whatever the browser put in the body
        (btst.js falls back to "admin" when localStorage has no ta_user), so
        the engine kept reading a DIFFERENT users row that was still PAPER.
     2. setTradeMode() no longer claims success when the UPDATE hit 0 rows.
        Before, a 0-row update still cached LIVE in memory → the UI showed
        💸 LIVE for the whole session while the DB never changed.
     3. Cache aliases (username + numeric id) are invalidated together.
     4. GET /api/trading/diag answers "why is nothing being sent to the broker"
        in one call: identity, DB value, every armed engine, broker creds.
   ============================================================ */

let dbRef = null;
const cache = new Map();                 // identity -> { mode, at }
const CACHE_MS = 3000;                   // tick-path reads hit cache, not DB
const lastSwitch = new Map();            // identity -> { mode, at, updated }
let swingDiagProvider = null;            // btstRoutes registers this

export async function ensureTradeModeColumn(db) {
  dbRef = db;
  try {
    await db.query(`ALTER TABLE users
      ADD COLUMN IF NOT EXISTS trade_mode TEXT NOT NULL DEFAULT 'PAPER'`);
    // positions remember whether they were placed with real money, so exits
    // survive a restart / a toggle flip ("exits follow the position").
    await db.query(`ALTER TABLE auto_positions
      ADD COLUMN IF NOT EXISTS is_real BOOLEAN DEFAULT FALSE`);
    console.log('🎚️ [TradeMode] users.trade_mode + auto_positions.is_real ready (default: PAPER)');
  } catch (e) {
    console.error('🎚️ [TradeMode] migration failed:', e.message);
  }
}

/* ── identity ───────────────────────────────────────────────────────────────
   Returns the username embedded in the verified JWT. '' when the request is
   not authenticated (routes that legitimately accept a body userId then fall
   back to it). NEVER silently returns 'admin' here — that fallback is what
   made the engine and the toggle disagree. */
export function canonicalUserId(req) {
  const u = req?.user;
  if (!u) return '';
  return String(u.username || u.name || u.id || '').trim();
}

// All keys that can point at the same users row.
async function aliasKeys(uid) {
  const keys = new Set([String(uid)]);
  try {
    const { rows } = await dbRef.query(
      'SELECT username, id::text AS id FROM users WHERE username = $1 OR id::text = $1', [uid]);
    if (rows[0]) { keys.add(String(rows[0].username)); keys.add(String(rows[0].id)); }
  } catch (e) { /* column/table issues are handled by the caller */ }
  return keys;
}

// Fail-safe: ANY error -> 'OFF'. The platform must never trade by accident.
export async function getTradeMode(userId) {
  const uid = String(userId || 'admin');
  const hit = cache.get(uid);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.mode;
  let mode = 'OFF';
  try {
    if (dbRef) {
      const { rows } = await dbRef.query(
        'SELECT trade_mode FROM users WHERE username = $1 OR id::text = $1', [uid]);
      mode = String(rows[0]?.trade_mode || 'OFF').toUpperCase() === 'LIVE' ? 'LIVE' : 'OFF';
    }
  } catch (e) {
    console.warn('🎚️ [TradeMode] read failed, defaulting OFF:', e.message);
  }
  cache.set(uid, { mode, at: Date.now() });
  return mode;
}

/* Everything the UI/engine actually sees for one identity — no cache lies. */
export async function peekTradeMode(userId) {
  const uid = String(userId || 'admin');
  let row = null, error = null;
  try {
    if (dbRef) {
      const { rows } = await dbRef.query(
        'SELECT username, id::text AS id, role, active_broker, trade_mode FROM users WHERE username = $1 OR id::text = $1',
        [uid]);
      row = rows[0] || null;
    } else error = 'tradeMode dbRef not initialised';
  } catch (e) { error = e.message; }
  return {
    requested: uid,
    resolved: row ? String(row.username) : null,
    dbValue: row ? row.trade_mode : null,                  // 'LIVE' | 'OFF' | 'PAPER'
    mode: String(row?.trade_mode || 'OFF').toUpperCase() === 'LIVE' ? 'LIVE' : 'OFF',
    cachedMode: cache.get(uid)?.mode ?? null,
    activeBroker: row?.active_broker || null,
    lastSwitch: lastSwitch.get(uid) || null,
    error
  };
}

/* Returns the mode. Throws if the row was not found / not updated — a silent
   success is exactly what made this bug invisible. */
export async function setTradeMode(userId, mode) {
  const uid = String(userId || 'admin');
  const next = String(mode).toUpperCase() === 'LIVE' ? 'LIVE' : 'OFF';

  const { rows } = await dbRef.query(
    'SELECT username, id::text AS id FROM users WHERE username = $1 OR id::text = $1', [uid]);
  const row = rows[0];
  if (!row) throw new Error(`no users row for "${uid}" — trade_mode was NOT saved`);

  const r = await dbRef.query(
    'UPDATE users SET trade_mode = $1 WHERE username = $2 OR id::text = $2',
    [next, row.username]);
  const updated = r.rowCount ?? 0;
  if (!updated) throw new Error(`UPDATE matched 0 rows for "${row.username}" — trade_mode NOT saved`);

  // Invalidate every alias so no cached "OFF" survives the flip.
  for (const k of await aliasKeys(row.username)) cache.delete(k);
  cache.set(uid, { mode: next, at: Date.now() });
  cache.set(String(row.username), { mode: next, at: Date.now() });
  lastSwitch.set(String(row.username), { mode: next, at: new Date().toISOString(), updated });

  try {
    await dbRef.query(
      'INSERT INTO audit_log (actor, action, details, level) VALUES ($1,$2,$3,$4)',
      [row.username, `trade_mode_${next.toLowerCase()}`, `BTST trade mode switched to ${next}`,
       next === 'LIVE' ? 'warn' : 'info']);
  } catch (e) { /* audit_log may not exist in dev — non-fatal */ }

  console.log(`🎚️ [TradeMode] users="${row.username}" → ${next === 'LIVE' ? '🔴 LIVE' : '⏸️ MONITOR (no trade)'} (${updated} row updated)`);
  return next;
}

// btstRoutes hands us a snapshot of its armed engines so /diag can compare
// identities against the toggle in one response.
export function setSwingDiagProvider(fn) { swingDiagProvider = typeof fn === 'function' ? fn : null; }

/* REST API — the ONLY way the UI flips modes.
   GET  /api/trading/mode          -> { mode, identity, db }
   POST /api/trading/mode          -> { mode, savedFor }
   GET  /api/trading/diag          -> full "why is nothing trading" report    */
export function registerTradeModeRoutes(app, { auth }) {
  app.get('/api/trading/mode', auth, async (req, res) => {
    const uid = canonicalUserId(req) || req.user?.name || 'admin';
    const db = await peekTradeMode(uid);
    res.json({ success: true, mode: db.mode, identity: uid, savedFor: db.resolved, db: db.dbValue });
  });

  app.post('/api/trading/mode', auth, async (req, res) => {
    try {
      const uid = canonicalUserId(req) || req.user?.name || 'admin';
      const want = String(req.body?.mode || '').toUpperCase();
      if (!['LIVE', 'OFF', 'PAPER'].includes(want)) {
        return res.status(400).json({ success: false, error: 'mode must be LIVE or OFF' });
      }
      if (want === 'LIVE' && req.body?.confirm !== 'I_UNDERSTAND') {
        return res.status(400).json({
          success: false,
          error: 'LIVE trading requires confirm:"I_UNDERSTAND" — real money will be used'
        });
      }
      const peek = await peekTradeMode(uid);
      if (!peek.resolved) {
        return res.status(400).json({ success: false, error: `logged-in user "${uid}" has no users row — fix the session, mode NOT saved` });
      }
      if (want === 'LIVE') {
        const { rows } = await dbRef.query(
          `SELECT count(*)::int AS n FROM broker_credentials WHERE username = $1 AND broker = 'kotak'`,
          [peek.resolved]);
        if (!rows[0]?.n) {
          return res.status(400).json({
            success: false, error: `No Kotak credentials saved for "${peek.resolved}" — connect the broker first (Settings)`
          });
        }
      }
      const mode = await setTradeMode(peek.resolved, want);
      res.json({ success: true, mode, savedFor: peek.resolved });
    } catch (e) {
      console.error('🎚️ [TradeMode] POST failed:', e.message);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  /* One-call explanation of "toggle ON, no order at the broker". */
  app.get('/api/trading/diag', auth, async (req, res) => {
    try {
      const uid = canonicalUserId(req) || 'admin';
      const toggle = await peekTradeMode(uid);
      const engines = swingDiagProvider ? await swingDiagProvider() : [];

      const armed = [];
      for (const e of engines) {
        const t = await peekTradeMode(e.userId);
        const { rows } = await dbRef.query(
          `SELECT count(*)::int AS n FROM broker_credentials WHERE username = $1 AND broker = 'kotak'`,
          [t.resolved || e.userId]).catch(() => [{ n: 0 }]);
        armed.push({
          ...e,
          usersRow: t.resolved,
          dbTradeMode: t.dbValue,
          modeSeenByEngine: t.mode,
          kotakCreds: !!rows[0]?.n,
          blocksOrder: t.mode !== 'LIVE' ? 'trade_mode is not LIVE for THIS identity'
                       : (!rows[0]?.n ? 'no Kotak credentials for this identity'
                       : (e.budget <= 0 && e.qty_missing === e.setups ? 'no qty/budget — every setup would be skipped' : null))
        });
      }

      const reasons = [];
      if (toggle.mode !== 'LIVE') reasons.push(`your own trade_mode = ${toggle.dbValue ?? 'no users row'} → engine places NO order`);
      const mismatch = armed.filter(a => a.modeSeenByEngine === 'LIVE' !== (toggle.mode === 'LIVE'));
      if (mismatch.length) reasons.push('the engine is armed under a DIFFERENT identity than your toggle — see armed[].userId vs identity');
      if (!armed.length) reasons.push('no setups armed at all (POST /api/btst/start never landed, or the BTST page was not open after the last scan)');

      res.json({
        success: true,
        identity: uid,
        toggle,
        armedEngines: armed,
        positionsInMemory: engines.length,
        reasons,
        hint: 'psql: SELECT username, trade_mode FROM users ORDER BY username;'
      });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  console.log('🎚️ [TradeMode] /api/trading/mode + /api/trading/diag mounted');
}
