/* ============================================================
   tradeMode.js — ONE source of truth for PAPER vs LIVE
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
   ============================================================ */

let dbRef = null;
const cache = new Map();                 // username -> { mode, at }
const CACHE_MS = 3000;                   // tick-path reads hit cache, not DB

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
    console.warn('🎚️ [TradeMode] read failed, defaulting PAPER:', e.message);
  }
  cache.set(uid, { mode, at: Date.now() });
  return mode;
}

export async function setTradeMode(userId, mode) {
  const uid = String(userId || 'admin');
  const next = String(mode).toUpperCase() === 'LIVE' ? 'LIVE' : 'OFF';
  await dbRef.query(
    'UPDATE users SET trade_mode = $1 WHERE username = $2 OR id::text = $2',
    [next, uid]);
  cache.set(uid, { mode: next, at: Date.now() });
  try {
    await dbRef.query(
      'INSERT INTO audit_log (actor, action, details, level) VALUES ($1,$2,$3,$4)',
      [uid, `trade_mode_${next.toLowerCase()}`, `BTST trade mode switched to ${next}`,
       next === 'LIVE' ? 'warn' : 'info']);
  } catch (e) { /* audit_log may not exist in dev — non-fatal */ }
  console.log(`🎚️ [TradeMode] ${uid} → ${next === 'LIVE' ? '🔴 LIVE' : '⏸️ MONITOR (no trade)'}`);
  return next;
}

/* REST API — the ONLY way the UI flips modes.
   GET  /api/trading/mode          -> { mode }
   POST /api/trading/mode          -> { mode }   (LIVE needs confirm:'I_UNDERSTAND') */
export function registerTradeModeRoutes(app, { auth }) {
  app.get('/api/trading/mode', auth, async (req, res) => {
    const uid = req.user?.username || req.user?.name || 'admin';
    res.json({ success: true, mode: await getTradeMode(uid) });
  });

  app.post('/api/trading/mode', auth, async (req, res) => {
    try {
      const uid = req.user?.username || req.user?.name || 'admin';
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
      if (want === 'LIVE') {
        const { rows } = await dbRef.query(
          `SELECT count(*)::int AS n FROM broker_credentials
            WHERE username = $1 AND broker = 'kotak'`, [uid]);
        if (!rows[0]?.n) {
          return res.status(400).json({
            success: false, error: 'No Kotak credentials saved — connect the broker first (Settings)'
          });
        }
      }
      const mode = await setTradeMode(uid, want);
      res.json({ success: true, mode });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
  console.log('🎚️ [TradeMode] /api/trading/mode mounted (GET/POST)');
}
