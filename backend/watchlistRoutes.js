/* ============================================================
   watchlistRoutes.js — Manual Watchlist & Execution Engine
   ------------------------------------------------------------
   v5 (2026-12-18) — EXIT LIFECYCLE (the "ghost position" fix)
   - POST /exit now PERSISTS the exit as its own SELL row in
     manual_watchlist (side='SELL', parent_id → the BUY row). Before v5
     the exit order id was thrown away, so nothing ever marked the trade
     closed and /portfolio/data resurrected it from the stale FILLED BUY.
   - syncOrderStatuses picks SELL rows up with ZERO new matching logic
     (they have their own order_id). On a confirmed sell fill it writes
     realized_pnl and flips the parent BUY to 'EXITED' once the full qty
     is sold (partial exits reduce qty, parent stays live).
   - /portfolio/data nets confirmed SELL qty against BUY qty before
     creating a provisional row → fully-exited symbols vanish from the
     book; margin sums ignore exit children (parent_id IS NULL).
   - /list adds status_label: FILLED shows as BUY / SELL (per your ask),
     fully closed trades show EXITED.
   - Boot migration adds: parent_id, realized_pnl.
   v4 (2026-12-14) — MTF/holdings + global budget fixes
   - /portfolio/data: real errors surfaced (was silently rendering
     "No open positions" whenever Kotak calls failed), positions now
     carry the ORDER product (MTF/CNC/MIS) from the watchlist row so the
     MTF filter matches, and filled orders that the broker feed hasn't
     published yet are merged in (provisional) so a fill always shows.
   - /budget-summary & /balance: use the fixed POST /quick/user/limits
     feed, return asOf + stale so the UI never silently freezes on the
     pre-buy number.
   - Status sync: case-insensitive broker status matching (Kotak sends
     UPPERCASE "COMPLETED"/"TRADED" — the old lowercase .includes() never
     matched, so orders stayed OPEN forever), persists fill_price, and now
     runs automatically ~3s after every real fill.
   - Every real execution broadcasts {type:'portfolio_updated'} on the SSE
     stream and the frontend reloads portfolio + budget (no manual refresh).
   - Session death (stCode 1003 / 401) auto re-logins ONCE and retries.
   v3 (2026-12-10): real-time Kotak margin, budget bifurcation, /modify,
   /sync-status, pre-fire margin check, duplicate guard.
   ============================================================ */

import express from 'express';
import { placeOrder as placeKotakOrder, modifyOrder as modifyKotakOrder, getOrderBook as getKotakOrderBook } from './brokers/kotak/Kotak_Orders.js';
import { calculateOrderMargin, getMargins, getHoldings, getPositions, KotakSessionExpiredError } from './brokers/kotak/Kotak_Portfolio.js';
import { loginKotak, getKotakSession, logoutKotak, getKotakLoginBlock, resetKotakLoginBackoff } from './brokers/kotak/Kotak_Auth.js';   // v12: + login backoff gate
import { makeMarginCache } from './marginCache.js';   // kotak_margin_cache read/write
import { syncWebBoth } from './brokers/kotak/Kotak_MarginList.js';   // v7 step 5: Kotak public margin list
import { getTradeMode } from './tradeMode.js';        // ONLY for the BTST page gate — watchlist never uses it
import fs from 'node:fs';                              // v12.1: last known cash survives pm2 restart + weekend
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const activeWatchlist = new Map(); // Map<userId, Array<order>>

// ── v7 (step 4) BOOT GATE ─────────────────────────────────────────────
// Kotak-dependent refreshes must not fire before the first login has run —
// that storm is what produced the startup ETIMEDOUTs on /quick/user/*.
const BOOT_TS = Date.now();
export const markKotakLoginAttempt = () => { if (!kotakLoginStartedAt) kotakLoginStartedAt = Date.now(); };
let kotakLoginStartedAt = 0;
const marginCheckCooldown = new Map(); // Map<rowId, lastKotakAttemptMs> — never hammer Kotak
const balanceCache = new Map(); // Map<username, { at, value, used, source, stale }>
// v12.1: balanceCache was memory-only → har restart + weekend 503 pe Available Cash
// blank/₹0. Ab last known value disk pe persist hoti hai (purana "frozen" behaviour).
const BAL_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '.balance-cache.json');
try { for (const [u, v] of Object.entries(JSON.parse(fs.readFileSync(BAL_FILE, 'utf8')))) balanceCache.set(u, v); } catch {}
const rememberBalance = (u, v) => { balanceCache.set(u, v); try { const all = { ...(() => { try { return JSON.parse(fs.readFileSync(BAL_FILE, 'utf8')); } catch { return {}; } })(), [u]: v }; fs.writeFileSync(BAL_FILE, JSON.stringify(all)); } catch {} };

// Helper to auto-login if server restarted.
// `force` = ignore the live in-memory session and re-login (used after Kotak
// reports a dead session, e.g. stCode 1003 / 401).
async function ensureKotakSession(userId, db, force = false) {
  if (!force && getKotakSession(userId)) return true; // Session is alive

  /* v12 (2026-12-26) — THE STORM KILLER.
     Before this line, EVERY failed margin/LTP call dropped into loginKotak
     below. Kotak's WAF answers 503/303 + HTML while your UCC/IP is blocked →
     the failed login itself refreshed the block → next failed call hit login
     again → hundreds of logins a day, forever.
     Now a failed login mutes this user (default 5 → 10 → 20 → 40 → 60 min,
     env KOTAK_BACKOFF_MINUTES) and we return false. Everything downstream
     already knows how to answer from the DB cache, so the page keeps working.
     `force` (a genuine "Kotak says session is dead" re-login) still goes
     through — once, because Kotak_Auth keeps it single-flight. */
  if (!force) {
    const blocked = getKotakLoginBlock(userId);
    if (blocked) {
      console.warn(`⏸️  [Kotak] session request for ${userId} refused — login backoff ${Math.ceil(blocked.retryInMs / 60000)}min left (last: HTTP ${blocked.lastStatus ?? '?'})`);
      return false;
    }
  }
  if (force) logoutKotak(userId);

  try {
    markKotakLoginAttempt();   // v7: a login attempt has genuinely started
    const { rows } = await db.query(
      `SELECT client_id, user_api_key, totp_secret, mpin FROM broker_credentials WHERE username = $1 AND broker = 'kotak'`,
      [userId]
    );
    if (rows.length === 0) return false;

    const creds = rows[0];
    const loginRes = await loginKotak(userId, {
      apiKey: creds.user_api_key,
      mobile: '+919241112146', // Fallback mobile (since it's not in DB)
      ucc: creds.client_id,
      totpSecret: creds.totp_secret,
      mpin: creds.mpin
    });
    if (loginRes.success) balanceCache.delete(userId); // fresh session → fresh cash
    return loginRes.success;
  } catch (e) {
    console.error('Auto-login failed:', e.message);
    return false;
  }
}

export function registerWatchlistRoutes(app, deps) {
  const { db, auth } = deps;
  const router = express.Router();
  const mcache = makeMarginCache(db);   // kotak_margin_cache (early: computeBudgets bhi use karta hai)

  // v7 SESSION GATE: use a Kotak session only when one already exists (or a
  // login attempt has actually started). false -> caller renders a stale/retry
  // state instead of firing doomed /quick/user/* calls.
  async function kotakSessionReady(username) {
    if (getKotakSession(username)) return true;
    if (!kotakLoginStartedAt && Date.now() - BOOT_TS < 60000) return false;   // boot login pending
    return await ensureKotakSession(username, db);
  }

  // ─── 0. DB MIGRATION (safe, runs once at boot) ───────────
  (async () => {
    try {
      await db.query(`
        ALTER TABLE manual_watchlist
          ADD COLUMN IF NOT EXISTS user_margin   NUMERIC DEFAULT 0,
          ADD COLUMN IF NOT EXISTS broker_margin NUMERIC DEFAULT 0,
          ADD COLUMN IF NOT EXISTS total_value   NUMERIC DEFAULT 0,
          ADD COLUMN IF NOT EXISTS modified_at   TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS fill_price    NUMERIC,
          ADD COLUMN IF NOT EXISTS broker_status TEXT,
          ADD COLUMN IF NOT EXISTS rej_reason    TEXT,
          ADD COLUMN IF NOT EXISTS note          TEXT,
          ADD COLUMN IF NOT EXISTS parent_id     INTEGER,
          ADD COLUMN IF NOT EXISTS realized_pnl  NUMERIC(12,2)
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_mw_parent ON manual_watchlist (parent_id)
      `);
      // v7: bulk margin write (mcache.bulkUpsert) needs a conflict target.
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_kmc_sym ON kotak_margin_cache (sym)`)
        .catch(e => console.warn('[margin-cache] uq_kmc_sym index not created:', e.message));
      // v7: Kotak website-sync seeds scrip_name (from the MTF list) so MIS rows can be matched by name.
      await db.query(`ALTER TABLE kotak_margin_cache ADD COLUMN IF NOT EXISTS scrip_name TEXT`)
        .catch(e => console.warn('[margin-cache] scrip_name column:', e.message));
      // First-seen price of the day per symbol → DAY P&L reference ("vs open").
      // Written once per symbol per day by /portfolio/data; survives restarts.
      await db.query(`
        CREATE TABLE IF NOT EXISTS daily_pc (
          sym      TEXT NOT NULL,
          d        DATE NOT NULL DEFAULT CURRENT_DATE,
          first_px NUMERIC NOT NULL,
          PRIMARY KEY (sym, d)
        );
      `);
      console.log('🧱 [Watchlist] Budget columns ready (user_margin, broker_margin, total_value, ...)');
    } catch (e) {
      console.error('🧱 [Watchlist] Migration failed:', e.message);
    }
  })();

  // ─── HELPERS ─────────────────────────────────────────────
  const getUser = (req) => req.user?.username || req.user?.name || 'admin';
  const fmt2 = v => (v == null || !isFinite(Number(v)) ? null : Number(v).toFixed(2));
  const normSym = s => String(s || '').toUpperCase().replace(/[-. ](EQ|BZ|BE|SM|ST)$/g, '').trim();

  async function getBroker(username) {
    const { rows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [username]);
    return rows[0]?.active_broker || 'paper';
  }

  async function refreshPending(username) {
    const { rows } = await db.query(
      `SELECT * FROM manual_watchlist WHERE user_id = $1 AND status = 'PENDING'`,
      [username]
    );
    activeWatchlist.set(username, rows);
    return rows;
  }

  // ─── SSE broadcast (portfolio/budget invalidation) ──────
  // Wire once from the screener/SSE file:
  //   app.on('watchlist:push', (userId, payload) => sendToThatUsersStream(payload))
  // If nothing listens, this is a harmless no-op (frontend falls back to polling).
  function pushToUser(username, payload) {
    try {
      if (payload && /portfolio_updated/.test(payload.type || '')) balanceCache.delete(username); // ← budget must re-read live cash
      if (typeof app.__watchlistPush === 'function') app.__watchlistPush(username, payload);
      app.emit('watchlist:push', username, payload);
      app.emit('sse:send', username, payload);
    } catch (e) { /* never let a broadcast break a trade */ }
  }
  app.registerWatchlistPush = (fn) => { app.__watchlistPush = fn; };
  app.invalidateBalance = (username) => balanceCache.delete(username);

  // Re-login ONCE when Kotak says the session is dead, then retry the call.
  async function withKotakSession(username, fn) {
    await ensureKotakSession(username, db);
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof KotakSessionExpiredError) && !e.sessionExpired) throw e;
      console.warn(`🔁 [Kotak] Session dead for ${username} — re-login and retry once`);
      logoutKotak(username);
      await ensureKotakSession(username, db, true);
      return fn();
    }
  }

  // Budget bifurcation: User = own funds (REAL Kotak RMS ordMrgn), Broker = extra funding.
  // NO estimates anywhere: when real margin is unavailable we store NULL and
  // the /list backfill auto-heals the row as soon as Kotak responds again.
  /* v12 helper — pure DB read, ZERO network. Returns the same shape the
     engine/BTST page already uses (marginCache.perShare), or null. */
  async function cachedBudget(username, sym, qty, price, product, side) {
    try {
      const totalValue = Number(price) * Number(qty);
      if (!(Number(qty) > 0) || !(Number(price) > 0)) return null;
      const c = mcache.perShare(await mcache.read(sym), price, product);
      if (!c || c.blocked || !(Number(c.perShare) > 0)) return null;
      const userMargin = +(c.perShare * Math.max(1, Number(qty))).toFixed(2);
      return {
        userMargin,
        brokerMargin: Math.max(0, totalValue - userMargin),
        totalValue,
        marginSource: 'cache',
        cacheHow: c.how, cacheAgeDays: c.ageDays, cacheFresh: c.fresh, leverage: c.lev
      };
    } catch (e) {
      console.error('[budget-cache] read:', e.message);
      return null;
    }
  }

  /* v12 helper — is a live Kotak RMS call allowed right now?
     false when the login is in backoff, when the per-sym throttle says the
     last call failed (cacheRefreshRetryAt, 15 min), and — for the routine
     paths (throttle=true) — when this sym|product already produced a number
     inside LIVE_REFRESH_MS (12h). The engine's pre-fire check passes
     throttle=false so a REAL order still gets an exact, fresh RMS answer. */
  const LIVE_REFRESH_MS = Number(process.env.KOTAK_MARGIN_LIVE_REFRESH_MIN || 720) * 60000; // 12h
  const liveRefreshAt = new Map();       // sym|product -> last SUCCESSFUL live RMS
  function kotakLiveAllowed(username, sym, product, throttle = false) {
    const blocked = getKotakLoginBlock(username);
    if (blocked) return { ok: false, reason: `login backoff ${Math.ceil(blocked.retryInMs / 60000)}min`, retryInMs: blocked.retryInMs };
    const key = `${mcache.bareSym(sym)}|${String(product || 'MTF').toUpperCase()}`;
    const failAt = cacheRefreshRetryAt.get(key) || 0;
    if (Date.now() < failAt) return { ok: false, reason: `sym backoff ${Math.ceil((failAt - Date.now()) / 60000)}min`, retryInMs: failAt - Date.now() };
    if (throttle) {
      const last = liveRefreshAt.get(key) || 0;
      if (Date.now() - last < LIVE_REFRESH_MS) return { ok: false, reason: `fresh RMS ${Math.round((Date.now() - last) / 60000)}min ago` };
    }
    return { ok: true };
  }

  async function computeBudgets(username, broker, sym, qty, price, product, side, { refreshLive = false } = {}) {
    const totalValue = Number(price) * Number(qty);

    /* v12 (2026-12-26) — PRIORITY FLIPPED.
       Margin/qty is arithmetic on leverage, and leverage already lives in
       kotak_margin_cache (your manual values + every real RMS write-back).
       So a DB row answers FIRST: instant, free, works while Kotak is down.
       The live RMS call is now only a REFRESH (exact ordMrgn + cash), and it
       is gated by the login backoff. Old behaviour — "NULL unless Kotak
       answered" — was the reason the watchlist table showed "—" and the
       reason every page load re-launched a login. */
    const isSellSide = String(side || 'B').toUpperCase().startsWith('S');

    if (broker === 'kotak') {
      /* v12 GUARD: an exit/SELL of holdings legitimately blocks ₹0 — that is a
         REAL Kotak answer, never a leverage-division number. So SELL rows keep
         the ORIGINAL path (live RMS → ₹0, NULL when Kotak is down) and only BUY
         rows may take the cache shortcut. Portfolio/budget sums unchanged. */
      const fromCache = isSellSide ? null : await cachedBudget(username, sym, qty, price, product, side);
      if (fromCache) {
        const gate = kotakLiveAllowed(username, sym, product, !refreshLive);
        if (!gate.ok) {
          console.log(`📦 [Budget] ${sym} ${product}: cache(${fromCache.cacheHow}) ₹${fromCache.userMargin} — no Kotak call (${gate.reason})`);
          return fromCache;                            // blocked / throttled: still a full table
        }
        fromCache.needsLiveRefresh = true;             // exact RMS refresh allowed → upgrade below
      }
      const cachedResult = fromCache;
      try {
        const m = await withKotakSession(username, () =>
          calculateOrderMargin(username, sym, qty, price, product, side || 'B'));
        // v6: SELL of holdings legitimately blocks ₹0 — that is a REAL answer,
        // not a failure. Only BUY must have margin > 0 (old check flagged every
        // sell row as "margin unavailable" → NULL rows, 2-min backfill loop).
        if (m.success && m.marginAvailable && m.requiredMargin != null &&
            (Number(m.requiredMargin) > 0 || isSellSide)) {
          const userMargin = Number(m.requiredMargin);
          // ✅ FETCH = STORE. Kotak se real margin milte hi kotak_margin_cache me
          //    chala jata hai (watchlist add / modify / /list auto-heal yahi se
          //    hoke aata hai) — agli baar Kotak call nahi, BTST Qty DB se.
          mcache.upsert({ sym, product, price,
            perShare: +(userMargin / Math.max(1, Number(qty) || 1)).toFixed(2) });
          liveRefreshAt.set(`${mcache.bareSym(sym)}|${String(product || 'MTF').toUpperCase()}`, Date.now());  // v12: 12h window restarts
          return { userMargin, brokerMargin: Math.max(0, totalValue - userMargin), totalValue, marginSource: 'kotak' };
        }
        mcache.markError(sym, product, m.error || 'no usable margin');
        // v12: never throw away a cached BUY number because Kotak is unhappy.
        if (cachedResult) {
          console.warn(`⚠️  [Watchlist] ${sym}: live RMS unavailable (${m.error || 'no usable margin'}) — serving cache ₹${cachedResult.userMargin} (${cachedResult.cacheHow})`);
          return { ...cachedResult, liveError: m.error || 'no usable margin' };
        }
        console.error(`❌ [Watchlist] Real margin unavailable for ${sym}: ${m.error || 'Kotak sent no usable margin'} — storing NULL, auto-heals on next load`);
      } catch (e) {
        if (cachedResult) {
          console.warn(`⚠️  [Watchlist] ${sym}: live RMS threw (${e.message}) — serving cache ₹${cachedResult.userMargin}`);
          return { ...cachedResult, liveError: e.message };
        }
        console.error(`❌ [Watchlist] Real margin call failed for ${sym}: ${e.message}`);
      }
      return { userMargin: null, brokerMargin: null, totalValue, marginSource: 'unavailable' };
    }
    // Non-Kotak broker: no real margin feed exists — never fabricate numbers
    return { userMargin: null, brokerMargin: null, totalValue, marginSource: 'unavailable' };
  }

  /* ─── v5: EXIT BOOKKEEPING ─────────────────────────────────────
     Called from syncOrderStatuses when a SELL exit row (created by
     POST /exit, linked via parent_id) confirms as FILLED at Kotak.
     1. realized = (sellFill − buyFill) × fillQty × dir  → stamped on the
        SELL row (dir=+1 for long exits; parent-side decides).
     2. Once Σ(filled sibling sells) ≥ parent qty → parent flips to
        'EXITED'. That single status change is what removes the ghost row
        from /portfolio/data and from /budget-summary live margin.
     Partial exits: parent stays FILLED, portfolio nets the qty instead. */
  async function applyExitFill(username, sellRow, sellPx, sellQty) {
    try {
      const { rows: parents } = await db.query(
        `SELECT * FROM manual_watchlist WHERE id = $1 AND user_id = $2`,
        [sellRow.parent_id, username]
      );
      if (!parents.length) return null;
      const parent = parents[0];

      // realized on THIS fill (needs both prices)
      const buyPx = Number(parent.fill_price) > 0 ? Number(parent.fill_price)
                  : Number(parent.target_price) || 0;
      const dir = String(parent.side).toUpperCase() === 'BUY' ? 1 : -1;
      let realized = null;
      if (buyPx > 0 && Number(sellPx) > 0 && Number(sellQty) > 0) {
        realized = (Number(sellPx) - buyPx) * Number(sellQty) * dir;
        await db.query(
          `UPDATE manual_watchlist SET realized_pnl = $1, modified_at = NOW() WHERE id = $2`,
          [realized.toFixed(2), sellRow.id]
        );
      }

      // has the parent been FULLY squared off by confirmed sells?
      const { rows: sums } = await db.query(
        `SELECT COALESCE(SUM(qty),0) AS sold, COALESCE(SUM(realized_pnl),0) AS pnl
         FROM manual_watchlist
         WHERE parent_id = $1 AND user_id = $2 AND side = 'SELL' AND status = 'FILLED'`,
        [parent.id, username]
      );
      const sold = Number(sums[0].sold);
      const pnl = Number(sums[0].pnl);
      const full = sold >= Number(parent.qty || 0) && Number(parent.qty || 0) > 0;

      if (full && String(parent.status).toUpperCase() !== 'EXITED') {
        await db.query(
          `UPDATE manual_watchlist
           SET status = 'EXITED', broker_status = 'exited',
               realized_pnl = $1, modified_at = NOW()
           WHERE id = $2 AND status <> 'EXITED'`,
          [pnl.toFixed(2), parent.id]
        );
        balanceCache.delete(username);
        console.log(`🚪 [Exit] ${username}: ${parent.sym} FULLY EXITED — realized ₹${pnl.toFixed(2)} (sold ${sold}/${parent.qty})`);
      } else {
        console.log(`🧾 [Exit] ${username}: ${parent.sym} partial exit booked — ${sold}/${parent.qty} sold, realized ₹${pnl.toFixed(2)}`);
      }
      return { soldQty: sold, realized: pnl, fullyExited: full };
    } catch (e) {
      console.error(`❌ [Exit] applyExitFill failed for sell #${sellRow.id}:`, e.message);
      return null;
    }
  }

  /* ✅ Extracted from /sync-status so it can also run right after a fill.
     FIXED: broker statuses come back UPPERCASE ("COMPLETED", "TRADED",
     "REJECTED BY EXCHANGE") — the old `s.includes('complete')` never matched,
     so filled orders stayed "OPEN" and the budget never released / updated. */
  async function syncOrderStatuses(username) {
    const broker = await getBroker(username);
    if (broker !== 'kotak') return { success: true, updated: 0, source: 'none' };

    const book = await withKotakSession(username, async () => {
      const b = await getKotakOrderBook(username);
      if (b.sessionExpired) { logoutKotak(username); await ensureKotakSession(username, db, true); return getKotakOrderBook(username); }
      return b;
    });
    if (!book.success) return { success: false, error: book.error };

    const byId = new Map(book.orders.map(o => [String(o.orderId), o]));
    const { rows } = await db.query(
      `SELECT * FROM manual_watchlist
       WHERE user_id = $1 AND order_id IS NOT NULL AND order_id <> 'PAPER'
         AND status NOT IN ('FILLED', 'REJECTED', 'CANCELLED', 'SKIPPED', 'EXITED')
         -- v5: 'EXITED' MUST be excluded — the parent's old BUY id is still
         -- COMPLETED in the order book and would flip the row back to FILLED`,
      [username]
    );

    let updated = 0;
    const filledRows = [];
    for (const row of rows) {
      const o = byId.get(String(row.order_id));
      if (!o) continue;
      const s = String(o.status || '').toLowerCase();           // ← case-insensitive
      let newStatus = 'EXECUTED';
      if (s.includes('reject')) newStatus = 'REJECTED';
      else if (s.includes('cancel')) newStatus = 'CANCELLED';
      else if (s.includes('complete') || s.includes('traded') || s.includes('filled') ||
               (Number(o.tradedQty || 0) >= Number(row.qty || 0) && Number(o.tradedQty || 0) > 0)) newStatus = 'FILLED';
      else newStatus = 'OPEN';

           await db.query(
        `UPDATE manual_watchlist
         SET status = $1, broker_status = $2, fill_price = COALESCE($3, fill_price), rej_reason = $4
         WHERE id = $5`,
        [newStatus, o.status, Number(o.avgPrice) > 0 ? o.avgPrice : null, o.rejReason || null, row.id]
      );
      updated++;
      if (newStatus === 'FILLED') filledRows.push({ ...row, fill_price: Number(o.avgPrice) || row.fill_price });

      // ── v5: exit bookkeeping — a confirmed SELL fill closes its parent BUY ──
      if (newStatus === 'FILLED' && String(row.side || '').toUpperCase() === 'SELL' && row.parent_id) {
        const fillPx = Number(o.avgPrice) > 0 ? Number(o.avgPrice) : (Number(row.fill_price) || 0);
        const fillQty = Number(o.tradedQty) > 0 ? Number(o.tradedQty) : Number(row.qty || 0);
        await applyExitFill(username, row, fillPx, fillQty);
      }

      // ✅ Once terminal, purge from activeWatchlist so it can never re-fire.
      if (['FILLED', 'REJECTED', 'CANCELLED'].includes(newStatus)) {
        const list = activeWatchlist.get(username);
        if (list) {
          const idx = list.findIndex(x => x.id === row.id);
          if (idx >= 0) list.splice(idx, 1);
        }
      }
    }
     
    if (updated) {
      console.log(`🔄 [Watchlist] Status sync: ${updated} order(s) updated from Kotak`);
      pushToUser(username, { type: 'portfolio_updated', reason: 'status_sync', updated, filled: filledRows.length, ts: Date.now() });
      // v13: status change (fill/exit/reject-cancel) = balance surely badla
      // → 1 live fetch + SSE 'balance' push. Browser band ho to koi baat nahi —
      // disk value already fresh hai, next load pe wahi dikhega.
      refreshBalanceNow(username, `status-sync:${filledRows.length}fill/${updated}upd`).catch(() => {});
    }
    return { success: true, updated, filled: filledRows.length };
  }

  // ─── 1. FETCH WATCHLIST ──────────────────────────────────
  router.get('/list', auth, async (req, res) => {
    try {
      const username = getUser(req);

      const { rows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE user_id = $1 ORDER BY created_at DESC`,
        [username]
      );

      const pendingOrders = rows.filter(r => r.status === 'PENDING');
      activeWatchlist.set(username, pendingOrders);

      // ✅ Serve INSTANTLY from DB. Rows that already have saved margins are
      // NOT re-asked from Kotak ever (that was the re-login slowness). Only
      // rows with missing margins are refreshed in the BACKGROUND — parallel,
      // throttled — and the response is sent first, so the table renders fast.
      const hasSavedMargins = r =>
        r.user_margin != null && r.broker_margin != null && Number(r.user_margin) > 0;
      const missingRows = pendingOrders.filter(r => !hasSavedMargins(r));

      // v5: status_label for the UI chip — FILLED now shows BUY / SELL
      // (your ask), fully closed trades show EXITED, rest pass through.
      const statusLabel = r => {
        const s = String(r.status || '').toUpperCase();
        if (s === 'FILLED') return String(r.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        return s;
      };

      res.json({ success: true, data: rows.map(r => ({ ...r, status_label: statusLabel(r) })) }); // ← respond FIRST, never block

      if (missingRows.length) {
        (async () => {
          const broker = await getBroker(username);
          if (broker !== 'kotak') return;
          const CONCURRENCY = 4;
          const run = async (r) => {
            const last = marginCheckCooldown.get(r.id) || 0;
            if (Date.now() - last < 120000) return; // 1 Kotak try / 2 min per row
            marginCheckCooldown.set(r.id, Date.now());
            try {
              const b = await computeBudgets(username, broker, r.sym, r.qty, r.target_price, r.product, r.side);
              /* v12: 'cache' is an acceptable answer. Before, only Kotak-RMS rows
                 were written, so every Kotak-blocked reload left the table at "—"
                 and re-queued the row for another login (the storm). */
              if (b.marginSource !== 'kotak' && b.marginSource !== 'cache') return; // leave NULL — retried on a later load
              await db.query(
                `UPDATE manual_watchlist SET user_margin = $1, broker_margin = $2, total_value = $3 WHERE id = $4`,
                [b.userMargin.toFixed(2), b.brokerMargin.toFixed(2), b.totalValue.toFixed(2), r.id]
              );
              console.log(`🧾 [Watchlist] Margin ${b.marginSource === 'kotak' ? 'cached in DB' : 'filled from leverage cache'} for #${r.id} ${r.sym}: User ₹${b.userMargin.toFixed(0)} | Broker ₹${b.brokerMargin.toFixed(0)}${b.marginSource === 'cache' ? ` (${b.cacheHow}, ${b.cacheAgeDays}d — exact RMS auto-heals later)` : ''}`);
            } catch (e) { /* stays NULL, retried later */ }
          };
          const queue = [...missingRows];
          await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
            while (queue.length) await run(queue.shift());
          }));
        })().catch(e => console.error('Background margin backfill failed:', e.message));
      }
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ═══ 1b. MARGIN CACHE (kotak_margin_cache) ════════════════
  // Qty column ke liye Kotak call nahi chahiye — aapne table me MTF/Intraday
  // leverage/margin manually bhara hai. Read = instant, aur har REAL margin
  // call ka result wapas table me save (ek baar fetch = next time DB se).
  const cacheRefreshInflight = new Set();     // sym|product -> call in-flight
  const cacheRefreshRetryAt = new Map();      // sym|product -> next allowed attempt
  const marginLiveInflight = new Map();       // v6: sym|product|qty|price|side -> shared Promise (burst coalescing)
  const CACHE_RETRY_MS = 15 * 60 * 1000;      // fail hone pe 15 min chup (stCode 300015 loop)

  // ONE real Kotak RMS call for ONE stock + write-back to the cache.
  // v7 INDEX GUARD (step 3): Nifty/BankNifty/FinNifty/India VIX are WS-only
  // symbols — Kotak RMS always rejects them (stCode 1007 / ETIMEDOUT).
  const INDEX_SYM_RE = /^(NIFTY\s?50|BANKNIFTY|FINNIFTY|MIDCPNIFTY|SENSEX|INDIA\s?VIX)(-EQ)?$/i;
  const isIndexSym = (x) => INDEX_SYM_RE.test(String(x || '').toUpperCase().replace(/\.NS$/, '').trim());

  async function liveMarginCheck(username, sym, price, product, token, qty = 1) {
    if (isIndexSym(sym)) return null;
    // v12: engine path. A login in backoff must NOT be re-launched by the
    // entry engine — return null and let btstRoutes fall back to the
    // leverage cache (which is exactly what it already does today).
    if (getKotakLoginBlock(username)) {
      console.warn(`⏸️  [Margin] ${sym}: live RMS skipped — Kotak login in backoff, using cache`);
      return null;
    }
    if (!(await kotakSessionReady(username))) return null;
    const m = await calculateOrderMargin(username, sym, qty, price, product, 'B', token || null);
    if (!(m && m.success && m.marginAvailable && Number(m.requiredMargin) > 0)) {
      mcache.markError(sym, product, m?.error || 'no usable margin');
      return null;
    }
    const perShare = +(Number(m.requiredMargin) / Math.max(1, Number(qty))).toFixed(2);
    await mcache.upsert({ sym, product, price, perShare, token });
    return {
      perShare, userMargin: +(perShare * Math.max(1, Number(qty))).toFixed(2),
      lev: Number(price) > 0 ? (Number(price) / perShare).toFixed(2) + 'x' : '—',
      availableBalance: Number(m.availableBalance) || 0,
      insufficientFunds: Number(m.insufficientFunds) || 0
    };
  }

  // Stale/unknown row -> background me ek call, UI ka wait nahi leta.
  function refreshCacheInBackground(username, sym, price, product, token) {    const key = `${mcache.bareSym(sym)}|${String(product || 'MTF').toUpperCase()}`;
    if (!mcache.bareSym(sym) || !(price > 0) || cacheRefreshInflight.has(key)) return;
    if (Date.now() < (cacheRefreshRetryAt.get(key) || 0)) return;   // recent fail -> backoff
    if (getKotakLoginBlock(username)) return;                       // v12: login muted → no doomed call
    cacheRefreshInflight.add(key);
    (async () => {
      try {
        const r = await liveMarginCheck(username, sym, price, product, token, 1);
        if (r) { cacheRefreshRetryAt.delete(key); console.log(`🧾 [margin-cache] ${sym} ${product}: ₹${r.perShare}/share → table me save (ab se DB se)`); }
        else cacheRefreshRetryAt.set(key, Date.now() + CACHE_RETRY_MS);
      } catch (e) {
        cacheRefreshRetryAt.set(key, Date.now() + CACHE_RETRY_MS);
        console.error(`[margin-cache] refresh ${sym}:`, e.message);
      } finally { cacheRefreshInflight.delete(key); }
    })();
  }

  // ─── 1c. SYNC FROM KOTAK WEBSITE (MTF + Intraday, the real bulk path) ──
  // Kotak publishes MTF (scrip_name + nse_symbol + leverage) and MIS/Cash
  // (scrip_name + multiple, NO symbol) on its public margin pages. We fetch
  // BOTH in one press: the MTF pass also seeds the scrip_name column, and the
  // MIS pass joins scrip_name → NSE symbol (same Kotak scrip master) so the
  // intraday leverage lands in the right row's intraday_leverage column.
  // Admin-only. bulkUpsert uses COALESCE(existing,new) → manual values survive.
  const webSync = { running: false, pages: 0, mtfParsed: 0, mtfWritten: 0, misParsed: 0, misMatched: 0, misWritten: 0, startedAt: 0, finishedAt: 0, error: '' };
  router.post('/margin/sync-web', auth, async (req, res) => {
    try {
      if (getUser(req) !== 'admin') return res.status(403).json({ success: false, error: 'admin only' });
      if (webSync.running) return res.json({ success: true, started: false, ...webSync });
      const maxPages = Math.max(1, Math.min(Number(req.body?.maxPages) || 200, 400));
      Object.assign(webSync, { running: true, pages: 0, mtfParsed: 0, mtfWritten: 0, misParsed: 0, misMatched: 0, misWritten: 0, startedAt: Date.now(), finishedAt: 0, error: '' });
      res.json({ success: true, started: true });
      (async () => {
        try {
          const r = await syncWebBoth({ mcache, maxPages, log: (m) => console.log(String(m)) });
          Object.assign(webSync, { pages: r.pages, mtfParsed: r.mtfParsed, mtfWritten: r.mtfWritten, misParsed: r.misParsed, misMatched: r.misMatched, misWritten: r.misWritten });
          if (!r.mtfWritten) webSync.error = 'MTF list wrote 0 rows';
          console.log(`🌐 [margin-sync-web] MTF ${r.mtfWritten}/${r.mtfParsed} · MIS ${r.misWritten}/${r.misMatched} matched of ${r.misParsed} (${r.pages} pages)`);
        } catch (e) { webSync.error = e.message; console.error('[margin-sync-web]', e.message); }
        finally { webSync.running = false; webSync.finishedAt = Date.now(); }
      })();
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  router.get('/margin/sync-web/status', auth, (req, res) => {
    res.json({ success: true, ...webSync, secs: webSync.startedAt ? Math.round(((webSync.finishedAt || Date.now()) - webSync.startedAt) / 1000) : 0 });
  });

  /* ── v12: ONE place to answer "kya Kotak gate khula hai?" ───────────
     GET /api/watchlist/margin/kotak-gate  (admin)
     Shows the real reason per user: HTTP status of the last failed login,
     how many minutes are left, plus how many RMS calls are throttled —
     i.e. exactly the "503 = Kotak ki galti / 200 = hamari" answer. */
  router.get('/margin/kotak-gate', auth, async (req, res) => {
    try {
      if (getUser(req) !== 'admin') return res.status(403).json({ success: false, error: 'admin only' });
      const users = Array.from(new Set([getUser(req), ...balanceCache.keys()]));
      const gates = {};
      for (const u of users) {
        const b = getKotakLoginBlock(u);
        gates[u] = {
          loginAllowed: !b,
          sessionAlive: !!getKotakSession(u),
          backoffLeftMin: b ? +(b.retryInMs / 60000).toFixed(1) : 0,
          fails: b?.fails || 0,
          lastLoginHttpStatus: b?.lastStatus ?? null,
          lastLoginError: b?.lastError ?? null
        };
      }
      res.json({
        success: true,
        users: gates,
        symThrottled: cacheRefreshRetryAt.size,
        symRefreshedIn12h: liveRefreshAt.size,
        liveRefreshMinutes: Math.round(LIVE_REFRESH_MS / 60000),
        backoffStepsMin: (process.env.KOTAK_BACKOFF_MINUTES || '5,10,20,40,60')
      });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Admin: user ne creds theek kar diye / Kotak ne unblock kar diya → mute hata do.
  router.post('/margin/kotak-gate/reset', auth, async (req, res) => {
    try {
      if (getUser(req) !== 'admin') return res.status(403).json({ success: false, error: 'admin only' });
      const target = String(req.body?.username || getUser(req));
      resetKotakLoginBackoff(target);
      cacheRefreshRetryAt.clear();
      res.json({ success: true, reset: target });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // BTST/Swing engine ke liye: entry time pe SIRF us ek stock ka fresh margin.
  app.checkMarginFresh = async (username, { sym, token, price, product, qty } = {}) => {
    try { return await liveMarginCheck(username, sym, price, product, token, qty || 1); }
    catch (e) { console.error(`[margin-cache] fresh check ${sym}:`, e.message); return null; }
  };

  // ─── 2. CHECK EXACT MARGIN (cache-first, real-time Kotak RMS) ─────────
  router.post('/margin', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { sym, qty, ltp, product, side, token } = req.body;
      const broker = await getBroker(username);
      const totalValue = Number(ltp) * Number(qty);

      // v6: basic input guard — never send ₹0/nonsense prices to Kotak RMS
      // (those calls always fail and produced ERR + pointless retry logs).
      if (!(Number(qty) > 0) || !(Number(ltp) > 0)) {
        return res.json({ success: false, source: 'input', retry: false,
          error: 'Valid quantity and price required',
          totalValue: (Number(ltp) * Number(qty) || 0).toFixed(2) });
      }


      // ── CACHE-FIRST ── frontend `useCache:true` bhejta hai (BTST Qty column
      // aur Entry popup). Table se per-share mil gaya -> 0 Kotak call, instant.
      // Nahi mila / ineligible -> neeche wale real path pe ek call + write-back.
      if (req.body.useCache === true) {
        const c = mcache.perShare(await mcache.read(sym), ltp, product);
        if (c && c.blocked) {
          return res.json({ success: false, source: 'cache', blocked: true, retry: false,
            error: `${sym} is not ${String(product || 'MTF').toUpperCase()}-eligible (kotak_margin_cache)`,
            totalValue: totalValue.toFixed(2) });
        }
        if (c && Number(c.perShare) > 0) {
          const userMargin = +(c.perShare * Math.max(1, Number(qty) || 1)).toFixed(2);
          console.log(`📦 [Margin] ${sym} ${product}: cache(${c.how}) ₹${c.perShare}/share, age ${c.ageDays}d${c.fresh ? '' : ' STALE'} — no Kotak call`);
          if (!c.fresh && broker === 'kotak') refreshCacheInBackground(username, sym, ltp, product, token);
          return res.json({
            success: true, source: 'cache', cached: true, stale: !c.fresh,
            cacheHow: c.how, cacheAgeDays: c.ageDays, leverage: c.lev,
            perShare: c.perShare.toFixed(2), userMargin: userMargin.toFixed(2),
            brokerMargin: Math.max(0, totalValue - userMargin).toFixed(2),
            totalValue: totalValue.toFixed(2)
          });
        }
      }

      // ── v6 SOFT CACHE-FIRST (watchlist panel) ─────────────────
      // Earlier EVERY /margin from the panel hit the live Kotak RMS (15s
      // timeout × 3 retries) — that is the "huge time to check" + 5-10
      // identical log lines per stock, and the ERR flicker while RMS was
      // slow. Now: a fresh cache row answers instantly (per-share rescaled
      // to the current price, ±25% band), the live RMS keeps the row honest
      // via the throttled background refresh, and `live:true` (badge click)
      // forces the real call immediately.
      if (broker === 'kotak' && req.body.live !== true) {
        const cRow = await mcache.read(sym);
        const c = mcache.perShare(cRow, ltp, product);
        const refPx = Number(cRow?.ref_price) || 0;
        const pxClose = !(refPx > 0) || Math.abs(Number(ltp) / refPx - 1) <= 0.25;
        if (c && !c.blocked && Number(c.perShare) > 0 && c.fresh && pxClose) {
          const userMargin = +(c.perShare * Math.max(1, Number(qty) || 1)).toFixed(2);
          const pKey = String(product || 'MTF').toUpperCase();
          const ts = cRow && (pKey === 'MTF' ? cRow.mtf_fetched_at : cRow.intraday_fetched_at);
          if (!ts || Date.now() - new Date(ts).getTime() > 30 * 60 * 1000) {
            refreshCacheInBackground(username, sym, ltp, product, token); // throttled, never blocks UI
          }
          const bc = balanceCache.get(username);
          const bcAge = bc && bc.at ? Date.now() - new Date(bc.at).getTime() : Infinity;
          console.log(`📦 [Margin] ${sym} ${product}: soft-cache ₹${c.perShare}/share (${c.how}, ${c.ageDays}d) — instant, no Kotak call`);
          return res.json({
            success: true, source: 'cache', cached: true, stale: false,
            cacheHow: c.how, cacheAgeDays: c.ageDays, leverage: c.lev,
            perShare: c.perShare.toFixed(2),
            userMargin: userMargin.toFixed(2),
            brokerMargin: Math.max(0, totalValue - userMargin).toFixed(2),
            totalValue: totalValue.toFixed(2),
            availableBalance: (bc && bc.value != null) ? Number(bc.value).toFixed(2) : null
          });
        }
      }

      /* ── v7.2/v12 COOL-OFF FALLBACK (watchlist panel) ──────────────
         Login muted, or this sym's last RMS call failed → serve the leverage
         cache instantly instead of ERR + auto-retry. This is what keeps the
         margin/budget/qty table full while Kotak is blocking us. */
      const askIsSell = String(side || 'B').toUpperCase().startsWith('S');
      if (broker === 'kotak' && req.body.live !== true && !askIsSell) {
        const gate = kotakLiveAllowed(username, sym, product, true);
        if (!gate.ok) {
          const c = await cachedBudget(username, sym, qty, ltp, product, side);
          if (c) {
            const bc = balanceCache.get(username);
            console.log(`📦 [Margin] ${sym} ${product}: cooloff-cache ₹${c.userMargin} (${c.cacheHow}, ${c.cacheAgeDays}d) — RMS skipped: ${gate.reason}`);
            return res.json({
              success: true, source: 'cache', cached: true, stale: !c.cacheFresh,
              cacheHow: c.cacheHow, cacheAgeDays: c.cacheAgeDays, leverage: c.leverage,
              userMargin: c.userMargin.toFixed(2),
              brokerMargin: c.brokerMargin.toFixed(2),
              totalValue: c.totalValue.toFixed(2),
              availableBalance: (bc && bc.value != null) ? Number(bc.value).toFixed(2) : null,
              rmsSkipped: gate.reason, retryInMs: gate.retryInMs || null
            });
          }
          // nothing cached at all → honest WAIT (no retry storm)
          return res.json({
            success: false, source: 'cooloff', retry: false,
            error: `Kotak RMS paused (${gate.reason}) and ${sym} has no row in kotak_margin_cache — add its leverage once and the table fills instantly`,
            retryInMs: gate.retryInMs || null, totalValue: totalValue.toFixed(2)
          });
        }
      }

      if (broker === 'kotak') {
        // v6 burst coalescing: concurrent identical asks share ONE Kotak RMS
        // call (debounce fixes serial keystrokes; this fixes double 'change'
        // events and retry races hitting the route at the same moment).
        const liveKey = `${mcache.bareSym(sym)}|${String(product || 'MTF').toUpperCase()}|${qty}|${ltp}|`
          + `${String(side || 'B').toUpperCase().startsWith('S') ? 'S' : 'B'}${req.body.live === true ? '!' : ''}`;
        if (marginLiveInflight.has(liveKey)) return res.json(await marginLiveInflight.get(liveKey));

        const work = (async () => {
          const t0 = Date.now();
          await ensureKotakSession(username, db);
          const t1 = Date.now();

          // `token` optional — Kotak_Portfolio resolves from Kotak's own
          // scrip master when missing (feed tokens may be AngelOne's).
          const marginRes = await calculateOrderMargin(
            username, sym, qty, ltp, product, side || 'B', token || null
          );
          console.log(`⏱️ [Margin] ${sym} ${product}: total=${Date.now() - t0}ms (session=${t1 - t0}ms, token+api=${Date.now() - t1}ms)`);

          // v6: side-aware — a SELL legitimately blocks ₹0 (that IS the real
          // answer); only BUY requires margin > 0. Old check ERR'd all sells.
          const isSell = String(side || 'B').toUpperCase().startsWith('S');
          const okMargin = marginRes.success && marginRes.marginAvailable &&
            marginRes.requiredMargin != null && Number(marginRes.requiredMargin) >= 0 &&
            (isSell || Number(marginRes.requiredMargin) > 0);

          if (okMargin) {
            const userMargin = Number(marginRes.requiredMargin);   // real RMS ordMrgn
            const lev = userMargin > 0 ? (totalValue / userMargin).toFixed(1) + 'x' : '—';
            const brokerMargin = Math.max(0, totalValue - userMargin);

            // ✅ WRITE-BACK: real value table me chali gayi -> next scan/restart pe
            //    Kotak dobara call nahi hoti, Qty seedha cache se aati hai.
            mcache.upsert({ sym, product, price: ltp,
              perShare: +(userMargin / Math.max(1, Number(qty) || 1)).toFixed(2), token });

            return {
              success: true,
              source: 'kotak',                 // ✅ REAL-TIME broker margin
              requiredMargin: userMargin.toFixed(2),
              availableBalance: Number(marginRes.availableBalance).toFixed(2),
              leverage: lev,
              userMargin: userMargin.toFixed(2),
              brokerMargin: brokerMargin.toFixed(2),
              totalValue: totalValue.toFixed(2),
              rmsValidated: marginRes.rmsValidated,
              insufficientFunds: Number(marginRes.insufficientFunds).toFixed(2),
              token: marginRes.token
            };
          }

          // v12: an RMS failure now mutes the sym (15 min) so the next panel
          // draw goes to cache instead of re-login, and the frontend stops
          // hammering (retry:false during a mute, otherwise the old 3-retry).
          const key = `${mcache.bareSym(sym)}|${String(product || 'MTF').toUpperCase()}`;
          cacheRefreshRetryAt.set(key, Date.now() + CACHE_RETRY_MS);
          const fromCache = askIsSell ? null : await cachedBudget(username, sym, qty, ltp, product, side);
          if (fromCache) {
            console.warn(`⚠️  [Watchlist] ${sym}: RMS failed (${marginRes.error}) — serving cache ₹${fromCache.userMargin}`);
            return {
              success: true, source: 'cache', cached: true, stale: !fromCache.cacheFresh,
              cacheHow: fromCache.cacheHow, cacheAgeDays: fromCache.cacheAgeDays, leverage: fromCache.leverage,
              userMargin: fromCache.userMargin.toFixed(2),
              brokerMargin: fromCache.brokerMargin.toFixed(2),
              totalValue: fromCache.totalValue.toFixed(2),
              rmsError: marginRes.error || 'Kotak returned no usable margin data'
            };
          }
          const blockedNow = getKotakLoginBlock(username);
          console.error(`❌ [Watchlist] Real margin failed for ${sym}: ${marginRes.error || 'Kotak sent no usable margin'}`);
          return {
            success: false,
            source: 'kotak_error',
            retry: !blockedNow,           // never retry into a login mute
            retryInMs: blockedNow ? blockedNow.retryInMs : CACHE_RETRY_MS,
            error: marginRes.error || 'Kotak returned no usable margin data',
            totalValue: totalValue.toFixed(2)
          };
        })().finally(() => marginLiveInflight.delete(liveKey));

        marginLiveInflight.set(liveKey, work);
        return res.json(await work);
      }

      // Paper / non-Kotak broker → no real margin feed exists
      res.json({
        success: false,
        source: 'no_real_margin',
        retry: false,
        error: 'Real margin is available only with the Kotak broker',
        totalValue: totalValue.toFixed(2)
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 2b. MARGIN BATCH — BTST page ka poora Qty column EK call me ──
  // Kotak pe 0 call: sirf kotak_margin_cache padhta hai. Jiska data nahi, wo
  // { ok:false } -> frontend '—' dikhata hai (25% estimate NAHI banata), aur
  // max `warm` stock background me warm ho jaate hain (table bharne tak).
  router.post('/margin/batch', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const broker = await getBroker(username);
      const list = Array.isArray(req.body?.items) ? req.body.items.slice(0, 600) : [];
      const defProduct = String(req.body?.product || 'MTF').toUpperCase();
      if (!list.length) return res.json({ success: true, data: {}, hits: 0, misses: 0 });

      const rows = await mcache.readBatch(list.map(i => i.sym));
      const data = {}; let hits = 0, misses = 0, stale = 0, warmed = 0;
      const warm = Number(req.body?.warm) > 0 ? Number(req.body.warm) : 10;

      for (const it of list) {
        const price = Number(it.price) > 0 ? Number(it.price) : Number(it.ltp);
        const product = String(it.product || defProduct).toUpperCase();
        const c = mcache.perShare(rows[mcache.bareSym(it.sym)], price, product);
        const key = String(it.token ?? mcache.bareSym(it.sym));

        if (c && !c.blocked && Number(c.perShare) > 0) {
          data[key] = { ok: true, perShare: c.perShare, lev: c.lev, stale: !c.fresh, how: c.how, product, price };
          hits++;
          if (!c.fresh && broker === 'kotak') { stale++; refreshCacheInBackground(username, it.sym, price, product, it.token); }
        } else {
          data[key] = { ok: false, blocked: !!(c && c.blocked), product, price };
          misses++;
          if (broker === 'kotak' && !(c && c.blocked) && price > 0 && warmed < warm) {
            warmed++; refreshCacheInBackground(username, it.sym, price, product, it.token);
          }
        }
      }
      console.log(`📦 [Margin batch] ${hits} cache-hit · ${misses} miss · ${stale} stale-refreshed · ${warmed} warmed-up`);
      res.json({ success: true, data, hits, misses, stale, warmed });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 3. ADD TO WATCHLIST (with budget snapshot + dup guard) ──
  router.post('/add', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { sym, token, target_price, qty, side, product, note } = req.body;

      if (!sym || !token || !target_price || !qty) {
        return res.status(400).json({ success: false, error: 'Missing fields' });
      }

      const finalSide = side || 'BUY';
      const finalProduct = product || 'MTF';

      // Duplicate guard: same sym + side + trigger already pending
      const { rows: dup } = await db.query(
        `SELECT id FROM manual_watchlist
         WHERE user_id = $1 AND UPPER(sym) = UPPER($2) AND side = $3
           AND target_price = $4 AND status = 'PENDING'`,
        [username, sym, finalSide, target_price]
      );
      if (dup.length > 0) {
        return res.status(409).json({ success: false, error: 'Duplicate pending order already exists for this symbol / side / trigger price.' });
      }

      /* ── STEP 7 (2026-12-16) — DYNAMIC UNIVERSE SUBSCRIBE ──────────────
         Non-Nifty500 symbol from Angel_all_stocks.json: subscribe its Angel
         token on the EXISTING WS socket so live LTP starts flowing.
         - one-time, idempotent, and intentionally NEVER unsubscribed
         - DynFeed owns the quota guard (core + dynamic <= 900)
         - failure here must not block the order → wrapped, non-fatal
         Core Nifty 500 tokens are skipped (already subscribed at boot). */
      let dynFeed = null;
      try {
        if (typeof app.isDynToken === 'function' && app.isDynToken(token) && typeof app.addDynamicTokens === 'function') {
          dynFeed = app.addDynamicTokens([String(token)]);
          if (dynFeed && dynFeed.ok) app.noteDynSym?.(String(token), sym);
          console.log(dynFeed && dynFeed.ok
            ? `🧿 [Watchlist] dynamic feed ${dynFeed.added ? 'SUBSCRIBED' : 'already live'}: ${sym} (token ${token}) | dyn=${dynFeed.total}`
            : `⚠️  [Watchlist] dynamic feed NOT subscribed for ${sym}: ${dynFeed && dynFeed.reason || 'DynFeed unavailable'}`);
        }
      } catch (e) {
        console.error('⚠️  [Watchlist] dynamic subscribe error (order still saved):', e.message);
      }

      const broker = await getBroker(username);
      const b = await computeBudgets(username, broker, sym, qty, target_price, finalProduct, finalSide);

      const { rows } = await db.query(
        `INSERT INTO manual_watchlist
           (user_id, sym, token, target_price, qty, side, product, user_margin, broker_margin, total_value, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [username, sym, token, target_price, qty, finalSide, finalProduct,
         fmt2(b.userMargin), fmt2(b.brokerMargin), b.totalValue.toFixed(2), note || null]
      );

      await refreshPending(username);
      console.log(`💰 [Watchlist] Added ${sym}: User ${b.userMargin == null ? '—' : '₹' + b.userMargin.toFixed(0)} | Broker ${b.userMargin == null ? '—' : '₹' + b.brokerMargin.toFixed(0)} | Total ₹${b.totalValue.toFixed(0)} (${b.marginSource})`);

      res.json({ success: true, data: rows[0], dynFeed: dynFeed ? { ok: !!dynFeed.ok, added: dynFeed.added || 0, total: dynFeed.total || 0, reason: dynFeed.reason || null } : null });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 3b. MODIFY ORDER (pending edit + broker-side modify) ──
  router.post('/modify', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { id, target_price, qty, side, product, note } = req.body;
      if (!id) return res.status(400).json({ success: false, error: 'Missing order id' });

      const { rows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE id = $1 AND user_id = $2`,
        [id, username]
      );
      const row = rows[0];
      if (!row) return res.status(404).json({ success: false, error: 'Order not found' });

      const newPrice = target_price ?? row.target_price;
      const newQty = qty ?? row.qty;
      const newSide = side ?? row.side;
      const newProduct = product ?? row.product;
      const newNote = note !== undefined ? note : row.note;
      const broker = await getBroker(username);

      // Re-check margin against the NEW price/qty BEFORE saving
      const b = await computeBudgets(username, broker, row.sym, newQty, newPrice, newProduct, newSide);

      if (row.status === 'PENDING') {
        const { rows: upd } = await db.query(
          `UPDATE manual_watchlist
           SET target_price = $1, qty = $2, side = $3, product = $4,
               user_margin = $5, broker_margin = $6, total_value = $7, note = $8, modified_at = NOW()
           WHERE id = $9 AND user_id = $10 RETURNING *`,
          [newPrice, newQty, newSide, newProduct,
           fmt2(b.userMargin), fmt2(b.brokerMargin), b.totalValue.toFixed(2), newNote, id, username]
        );
        await refreshPending(username);
        console.log(`✏️ [Watchlist] Modified #${id}: User ${b.userMargin == null ? '—' : '₹' + b.userMargin.toFixed(0)} | Total ₹${b.totalValue.toFixed(0)}`);
        return res.json({ success: true, data: upd[0], marginSource: b.marginSource });
      }

      // Executed REAL Kotak order → broker-side modify (only OPEN orders succeed;
      // filled MKT orders will be rejected by the exchange — error is surfaced)
      if (row.order_id && row.order_id !== 'PAPER' && broker === 'kotak') {
        const result = await withKotakSession(username, () => modifyKotakOrder(username, {
          orderId: row.order_id,
          sym: row.sym,
          qty: newQty,
          price: 0,
          type: 'MKT',
          triggerPrice: 0,
          side: newSide,
          product: newProduct
        }));
        if (!result.success) {
          return res.json({ success: false, error: `Broker modify failed: ${result.error}` });
        }
        const { rows: upd } = await db.query(
          `UPDATE manual_watchlist
           SET target_price = $1, qty = $2, side = $3, product = $4,
               user_margin = $5, broker_margin = $6, total_value = $7, note = $8, modified_at = NOW()
           WHERE id = $9 AND user_id = $10 RETURNING *`,
          [newPrice, newQty, newSide, newProduct,
           fmt2(b.userMargin), fmt2(b.brokerMargin), b.totalValue.toFixed(2), newNote, id, username]
        );
        return res.json({ success: true, data: upd[0], marginSource: b.marginSource });
      }

      res.json({ success: false, error: 'Only PENDING or live Kotak orders can be modified (paper executed orders are final).' });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 4. REMOVE FROM WATCHLIST ─────────────────────────────
  router.post('/remove', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { id } = req.body;

      await db.query(`DELETE FROM manual_watchlist WHERE id = $1 AND user_id = $2`, [id, username]);
      await refreshPending(username);

      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 4b. BUDGET SUMMARY (pending user margin vs cash) ─────
  // ─── EOD CLOSE (Angel "get quote" OHLC saved by your EOD job) ──────────
  // Portfolio page uses this AFTER market close: the Angel WS cache only holds
  // the last intraday tick (a few paisa/rupree above/below the official close).
  // Latest available date per symbol → weekend/holiday safe. Missing row = {}
  // and the frontend simply falls back to the feed tick. No strategy filter:
  // day_close is identical across strategies.
  router.get('/eod-closes', auth, async (req, res) => {
    try {
      const syms = String(req.query.syms || '')
        .split(',').map(normSym).filter(Boolean);
      if (!syms.length) return res.json({ success: true, closes: {} });
      const { rows } = await db.query(
        `SELECT DISTINCT ON (sym) sym, day_close, date
         FROM strategy_bs_snapshot
         WHERE sym = ANY($1::text[]) AND day_close IS NOT NULL
         ORDER BY sym, date DESC`,
        [syms]
      );
      const closes = {};
      for (const r of rows) closes[normSym(r.sym)] = Number(r.day_close);
      res.json({ success: true, closes });
    } catch (e) {
      console.error('⚠️ [Watchlist] eod-closes failed:', e.message);
      res.json({ success: true, closes: {} });   // frontend falls back gracefully
    }
  });

  router.get('/budget-summary', auth, async (req, res) => {
    try {
      const username = getUser(req);

      // PENDING = not fired yet. EXECUTED/OPEN = fired at the broker and the
      // money is already blocked there (limits.Net reflects it) — keep them out
      // of "pending" but report them so the UI can show both halves.
      const { rows } = await db.query(
        `SELECT COALESCE(SUM(user_margin), 0)   AS pending_user,
                COALESCE(SUM(broker_margin), 0) AS pending_broker,
                COALESCE(SUM(total_value), 0)   AS pending_total,
                COUNT(*)::int                   AS pending_count
         FROM manual_watchlist WHERE user_id = $1 AND status = 'PENDING'`,
        [username]
      );
      const { rows: liveRows } = await db.query(
        `SELECT COALESCE(SUM(user_margin), 0) AS live_user,
                COALESCE(SUM(total_value), 0) AS live_total,
                COUNT(*)::int                 AS live_count
         FROM manual_watchlist
         WHERE user_id = $1 AND status IN ('EXECUTED','OPEN','FILLED') AND order_id <> 'PAPER'
           AND parent_id IS NULL   -- v5: exit rows never "use" margin; the BUY row does`,
        [username]
      );

      const broker = await getBroker(username);
      let availableCash = 0, marginUsed = 0, collateral = 0, source = 'none', fetchError = null;
      if (broker === 'kotak') {
        const m = await withKotakSession(username, () => getMargins(username));
        if (m.success) {
          availableCash = m.availableCash; marginUsed = m.marginUsed || 0;
          collateral = m.collateral || 0; source = 'kotak_limits';
        } else {
          // ✅ Do NOT return a bogus 0 — the UI must know the number is stale.
          fetchError = m.error;
        }
      }

      const pendingUser = Number(rows[0].pending_user);
      res.json({
        success: true,
        pendingUserMargin: pendingUser,
        pendingBrokerMargin: Number(rows[0].pending_broker),
        pendingTotalValue: Number(rows[0].pending_total),
        pendingCount: rows[0].pending_count,
        liveUserMargin: Number(liveRows[0].live_user),
        liveTotalValue: Number(liveRows[0].live_total),
        liveCount: liveRows[0].live_count,
        availableCash,
        marginUsed,
        collateral,
        source,
        stale: source === 'none',            // ← frontend: show "last known" badge
        error: fetchError,
        asOf: Date.now()
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 4c. LIVE STATUS SYNC (Kotak order book) ──────────────
  router.get('/sync-status', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const out = await syncOrderStatuses(username);
      res.json(out.success ? { success: true, updated: out.updated || 0, filled: out.filled || 0, source: out.source || 'kotak' }
        : { success: false, error: out.error });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 5. LIVE TICK PROCESSOR (AUTO-EXECUTION) ──────────────
  app.processWatchlistTick = async (token, price) => {
    const tk = String(token);

    for (const [userId, orders] of activeWatchlist.entries()) {
      for (let i = orders.length - 1; i >= 0; i--) {
        const order = orders[i];
        if (String(order.token) !== tk || order.status !== 'PENDING') continue;

        const target = Number(order.target_price);
        const isBuy = order.side === 'BUY';
        const triggered = isBuy ? (price >= target) : (price <= target);
        if (!triggered) continue;

        console.log(`🎯 [Watchlist] TRIGGERED: ${order.sym} ${order.side} @ ₹${price} (Target: ₹${target}) for ${userId}`);

        // ✅ 1) INSTANT RAM LOCK: remove from activeWatchlist right away so the
        //       very next WS tick cannot see this order again.
        orders.splice(i, 1);

        // ✅ 2) DB ATOMIC LOCK: only proceed if this row is still PENDING.
        //       Concurrent ticks / server restarts can never double-fire.
        let claimed = false;
        try {
          const lockRes = await db.query(
            `UPDATE manual_watchlist
             SET status = 'EXECUTING'
             WHERE id = $1 AND status = 'PENDING'
             RETURNING id`,
            [order.id]
          );
          claimed = lockRes.rowCount > 0;
        } catch (e) {
          console.error(`❌ [Watchlist] DB lock failed for #${order.id}:`, e.message);
        }
        if (!claimed) {
          console.log(`⏭️ [Watchlist] #${order.id} ${order.sym} already claimed by another tick — skipping`);
          continue;
        }

        try {
          // v9.1: WATCHLIST IS INDEPENDENT — it always executes via the user's
          // ACTIVE BROKER. No BTST-tab toggle, no paper overlay, no dependency.
          const broker = await getBroker(userId);

          if (broker === 'kotak') {
            await ensureKotakSession(userId, db);
            const fireQty = Number(order.qty);

            // ── v5d: EXECUTE-ON-TOUCH ──────────────────────────────────
            // Requirement: price target ko touch kare = order fill ho.
            // Old bug: limit was placed AT the target — if the tick jumped
            // past it (390 → 391), a 390 buy limit sits below the market and
            // never fills (PARAGMILK: 0/100 while LTP ran to 398). Now the
            // limit goes slightly BEYOND the live trigger price (±0.2%, tick
            // rounded), so it crosses the spread and fills instantly while
            // still capping slippage.
            const roundTick = p => Math.round(p / 0.05) * 0.05;
            const isBuyOrder = String(order.side).toUpperCase() !== 'SELL';
            const livePx = Number(price) > 0 ? Number(price) : target;
            const firePx = +(roundTick(isBuyOrder ? livePx * 1.003 : livePx * 0.997)).toFixed(2);

            console.log(`💸 [Watchlist] Firing REAL Kotak LIMIT order for ${order.sym} qty=${fireQty} @ ₹${firePx} (triggered ₹${livePx}, target ₹${target})...`);
            const result = await placeKotakOrder(userId, {
              sym: order.sym,
              qty: fireQty,
              side: order.side,
              price: firePx,
              type: 'LMT',
              product: order.product
            });
             

            if (result.success) {
              order.status = 'EXECUTED';
              const totalVal = fireQty * firePx;

              // Prefer a FRESH real margin at the firing price; fall back to
              // proportional scaling of the stored snapshot only if Kotak is down.
              let userMargin = null;
              try {
                /* v12: engine = real money path → refreshLive:true bypasses the
                   12h throttle but STILL respects the login mute (no doomed call,
                   no block refresh). Cache is the fallback, never a NULL qty. */
                const b = await computeBudgets(userId, broker, order.sym, fireQty, firePx, order.product, order.side, { refreshLive: true });
                if (b.marginSource === 'kotak') userMargin = b.userMargin;
                else if (b.marginSource === 'cache') {
                  userMargin = b.userMargin;   // exact RMS unavailable — leverage math, same source BTST Qty uses
                  console.warn(`⚠️  [Watchlist] pre-fire ${order.sym}: exact RMS skipped (${b.liveError || 'throttled/muted'}) — sizing from cache ₹${userMargin}`);
                }
              } catch (e) { /* keep fallback below */ }
              if (userMargin == null) {
                userMargin = Number(order.user_margin || 0) * (fireQty / Math.max(1, Number(order.qty)));
              }
              const brokerMargin = Math.max(0, totalVal - Number(userMargin || 0));

              console.log(`✅ [Watchlist] Kotak Order Placed: ${result.orderId}`);
              await db.query(
                `UPDATE manual_watchlist
                 SET status = 'EXECUTED', executed_at = NOW(), order_id = $1,
                     qty = $2, user_margin = $3, broker_margin = $4, total_value = $5,
                     fill_price = COALESCE($6, fill_price), broker_status = 'put order sent'
                 WHERE id = $7`,
                [result.orderId, fireQty, Number(userMargin || 0).toFixed(2),
                 brokerMargin.toFixed(2), totalVal.toFixed(2),
                 Number(result.avgPrice) > 0 ? result.avgPrice : null, order.id]
              );

              // ✅ Budget/positions changed the moment the order went out:
              // tell the UI now, then confirm the exchange fill shortly after.
              pushToUser(userId, { type: 'portfolio_updated', reason: 'order_placed', sym: order.sym, orderId: result.orderId, ts: Date.now() });
              setTimeout(() => { syncOrderStatuses(userId).catch(e => console.error('Post-fill sync failed:', e.message)); }, 3000);
              setTimeout(() => { syncOrderStatuses(userId).catch(() => {}); }, 15000);
            } else {
              console.error(`❌ [Watchlist] Kotak Order Failed, skipping: ${result.error}`);
              order.status = 'SKIPPED';
              await db.query(
                `UPDATE manual_watchlist SET status = 'SKIPPED', broker_status = 'rejected', rej_reason = $1 WHERE id = $2`,
                [result.error, order.id]
              );
            }
          }
          else {
            order.status = 'EXECUTED';
            console.log(`📝 [Watchlist] PAPER TRADE: Bought ${order.qty} x ${order.sym} @ ₹${price}`);
            await db.query(
              `UPDATE manual_watchlist SET status = 'EXECUTED', executed_at = NOW(), order_id = 'PAPER', fill_price = $2 WHERE id = $1`,
              [order.id, price]
            );
            pushToUser(userId, { type: 'portfolio_updated', reason: 'paper_fill', sym: order.sym, ts: Date.now() });
          }
               } catch (e) {
          console.error(`❌ [Watchlist] Error:`, e.message);
          order.status = 'SKIPPED';
          await db.query(
            `UPDATE manual_watchlist SET status = 'SKIPPED', broker_status = 'skipped', rej_reason = $1 WHERE id = $2`,
            [e.message, order.id]
          );
        }
        // ✅ splice already done at the top before placing the order
      }
    }
  };

  // ─── 5b. BTST MANUAL ENTRY (used by /api/btst/entry) ────────
  // Places an entry for a BTST setup through the SAME Kotak plumbing the
  // watchlist engine uses: getBroker + ensureKotakSession + execute-on-touch
  // LIMIT (±0.3% beyond LTP, 0.05 tick) + computeBudgets + manual_watchlist
  // row + syncOrderStatuses. That means the position shows up in the watchlist
  // page, /exit square-off, budget and portfolio with ZERO extra code.
  // Exposed on `app` (same style as app.processWatchlistTick) so btstRoutes.js
  // can call it without importing this file's internals.
  const toKotakSym = s => (String(s || '').includes('-') ? String(s).toUpperCase() : `${String(s).toUpperCase()}-EQ`);
  const btstNote = e => `BTST|${e.scanDate}|${e.week || ''}|${e.motherDate || ''}`;

  // ── NSE session gate (IST) ───────────────────────────────────────────
  // Kotak's exchange adapter only serves orders during the live cash
  // session. Anything sent outside it gets an order id back but the
  // exchange rejects it with "Adapter is Not Ready" (seen on the Sunday
  // 20-12-2026 21:39 IST test). So don't send at all outside the window:
  // queue PENDING and let processWatchlistTick fire it next session.
  const nseIsLive = () => {
    const d = new Date(Date.now() + 5.5 * 3600 * 1000);   // UTC fields = IST wall clock
    const day = d.getUTCDay();                            // 0=Sun … 6=Sat
    if (day === 0 || day === 6) return false;
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;   // 09:15–15:30 IST
  };

  app.placeBtstEntry = async (username, { sym, token, ltp, entryPrice, qty, product, scanDate, week, motherDate } = {}) => {
    if (!username) return { ok: false, error: 'Missing user' };
    if (!sym) return { ok: false, error: 'Missing sym' };
    // The BTST Entry popup can pin an exact LIMIT for this one order.
    // Without it we work off the live LTP exactly as before (Auto-Trade path).
    const manual = Number(entryPrice) > 0 ? Number(entryPrice) : 0;
    const px = manual > 0 ? manual : (Number(ltp) > 0 ? Number(ltp) : Number(0));
    if (!(px > 0)) return { ok: false, error: 'No live LTP yet — open the market feed / use a limit price' };

    const q = Math.floor(Number(qty) || 1);
    if (!(q > 0)) return { ok: false, error: 'Qty must be >= 1' };

    // BTST = overnight swing -> MTF is the correct product (MIS gets
    // auto-square-off by the broker at ~3:25 pm). Missing/unknown -> MTF.
    const validProducts = ['CNC', 'MIS', 'MTF'];
    const prod = validProducts.includes(String(product || '').toUpperCase()) ? String(product).toUpperCase() : 'MTF';
    const kotakSym = toKotakSym(sym);
    const note = btstNote({ scanDate, week, motherDate });

    // ── dedup: block only when a BUY is actually LIVE for this sym+product.
    //    Dead rows (SKIPPED / REJECTED / CANCELLED / EXITED) must NOT block a
    //    retry — a broker-side rejection is exactly when you want to re-click.
    const LIVE = ['PENDING', 'EXECUTING', 'EXECUTED', 'OPEN', 'FILLED'];
    const { rows: dup } = await db.query(
      `SELECT id, status, order_id, note, target_price, qty, product FROM manual_watchlist
       WHERE user_id = $1 AND (sym = $2 OR UPPER(sym) = UPPER($3))
         AND UPPER(side) = 'BUY' AND product = $4
         AND status IN ('PENDING','EXECUTING','EXECUTED','OPEN','FILLED')
       ORDER BY CASE WHEN created_at::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
                     THEN 0 ELSE 1 END, created_at DESC LIMIT 1`,
      [username, kotakSym, String(sym).toUpperCase(), prod]
    );

    /* ── v8 (2026-12-22): a queued BTST stop is NOT a locked order ──────────
       It has no broker order id yet, so clicking Entry again with a new price /
       qty / product must MODIFY the same row (your LICI #34 case) instead of
       either erroring "Already placed" or leaving you with no edit UI at all.
       Margins are recomputed for the new size so the Budget page stays honest. */
    if (dup[0] && dup[0].status === 'PENDING' && !dup[0].order_id) {
      const round0 = p => +(Math.round(p / 0.05) * 0.05).toFixed(2);
      const newPx = manual > 0 ? round0(px) : round0(((Number(ltp) > 0 ? Number(ltp) : px) * 1.003));
      const bk = await getBroker(username);
      let um = 0, bm = 0, tv = +(newPx * q).toFixed(2);
      try {
        const b = await computeBudgets(username, bk === 'paper' ? 'paper' : 'kotak', kotakSym, q, newPx, prod, 'BUY');
        um = Number(b.userMargin || 0); bm = Number(b.brokerMargin || 0);
        tv = Number(b.totalValue || (newPx * q));
      } catch (e) { console.warn(`⚠️ [BTST Entry] margin recompute failed for ${kotakSym}:`, e.message); }

      const { rows: upd } = await db.query(
        `UPDATE manual_watchlist
            SET target_price = $1, qty = $2, product = $3, user_margin = $4,
                broker_margin = $5, total_value = $6, modified_at = NOW()
          WHERE id = $7 AND user_id = $8 AND status = 'PENDING' AND order_id IS NULL
          RETURNING id`,
        [newPx.toFixed(2), q, prod, um.toFixed(2), bm.toFixed(2), tv.toFixed(2), dup[0].id, username]
      );
      if (upd.length) {
        await refreshPending(username);
        pushToUser(username, { type: 'portfolio_updated', reason: 'btst_stop_modified', sym: kotakSym, ts: Date.now() });
        console.log(`✏️ [BTST Entry] queued stop #${dup[0].id} ${kotakSym} MODIFIED → ₹${newPx} × ${q} (${prod}) · own capital ₹${um.toFixed(0)}`);
        return {
          ok: true, queued: true, modified: true, stopEntry: /\|STOP$/.test(String(dup[0].note || '')),
          orderId: null, status: 'PENDING', sym: kotakSym, qty: q, price: newPx, product: prod,
          rowId: dup[0].id, userMargin: um, totalValue: tv,
          error: `Queued entry UPDATED → now fires at ₹${newPx} × ${q} (${prod}). Still no order at Kotak.`,
          warning: 'modified the queued row'
        };
      }
    }

    if (dup[0]) {
      return { ok: false, error: `Already placed for ${sym} as ${prod} — status ${dup[0].status}${dup[0].order_id && dup[0].order_id !== 'PAPER' ? ', order #' + dup[0].order_id : ''}. Exit it first if you want a fresh entry.`, orderId: dup[0].order_id, blockedBy: dup[0].id };
    }
    // warn (non-blocking) if this sym is live under a DIFFERENT product
    const { rows: other } = await db.query(
      `SELECT product, order_id FROM manual_watchlist
       WHERE user_id = $1 AND (sym = $2 OR UPPER(sym) = UPPER($3))
         AND UPPER(side) = 'BUY' AND product <> $4 AND status IN ('EXECUTED','OPEN','FILLED')
         AND created_at::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
       ORDER BY created_at DESC LIMIT 1`,
      [username, kotakSym, String(sym).toUpperCase(), prod]
    );
    const alsoHeld = other[0] ? `${other[0].product} (order #${other[0].order_id})` : null;

    /* v9.1 — BTST PAGE RULE: toggle ON = REAL trade, toggle OFF = NO trade.
       No paper row is ever logged from here. The LIVE toggle is the ONLY gate
       for this button; the watchlist page remains independent (active broker). */
    const mode = await getTradeMode(username);
    if (mode !== 'LIVE') {
      return { ok: false, error: '⏸️ BTST trading is OFF (monitor mode). Turn the LIVE toggle ON to place this order.' };
    }

    const broker = await getBroker(username);
    if (broker !== 'kotak') {
      return { ok: false, error: `Active broker is "${broker}" — LIVE BTST entry needs Kotak connected (Settings)` };
    }

    const roundTick = p => Math.round(p / 0.05) * 0.05;
    // explicit entry price -> send that LIMIT as-is; LTP-based -> a hair above
    // so the order fills on first touch (unchanged behaviour for auto entries)
    const lmtPx = manual > 0 ? (+roundTick(px).toFixed(2)) : +(roundTick(px * 1.003)).toFixed(2);
    const errText = r => String((r && (r.error || r.message || r.msg || r.errorMessage)) || '');

    /* ── v7 (2026-12-22): BTST ENTRY PRICE MUST BE HONOURED ──────────────────
       ABREL: manual ₹1298 while LTP ~₹1267 → went out as AMO and executed near
       the OPEN (~₹1267). Two separate reasons, both wrong for a breakout:
         1) Kotak executes AMO orders at the opening price — the LIMIT you send
            with am='YES' is not enforced by the exchange at all.
         2) Even as a normal LIMIT, a buy at ₹1298 when the market is ₹1267 means
            "pay at most 1298" → it fills instantly at 1267. That is a dip buy,
            NOT a breakout buy.
       A breakout needs a STOP: fire only when price RISES to the level. The app
       already has exactly that mechanism — PENDING rows in processWatchlistTick
       (BUY fires on live price >= target_price, then sends a live+0.3% LIMIT).
       So an explicit entry price above the LTP is queued as PENDING instead of
       being shot at the broker as AMO / plain LMT. ─────────────────────────── */
    /* v8: a queued row has to carry its own budget numbers — the Watchlist and
       Budget pages read user_margin / broker_margin / total_value straight from
       this table, so leaving them 0 made the pending stop look "unsaved". */
    const marginFor = async (price, quantity) => {
      try {
        const b = await computeBudgets(username, broker === 'paper' ? 'paper' : 'kotak', kotakSym, quantity, price, prod, 'BUY');
        return { um: Number(b.userMargin || 0), bm: Number(b.brokerMargin || 0),
                 tv: Number(b.totalValue || (price * quantity)), src: b.marginSource };
      } catch (e) {
        console.warn(`⚠️ [BTST Entry] margin check failed for ${kotakSym} (queued anyway):`, e.message);
        return { um: 0, bm: 0, tv: +(price * quantity).toFixed(2), src: 'unavailable' };
      }
    };

    const liveLtp = Number(ltp) > 0 ? Number(ltp) : 0;
    const stopEntry = manual > 0 && liveLtp > 0 && lmtPx > liveLtp * 1.0005;
    if (stopEntry) {
      const m1 = await marginFor(lmtPx, q);
      const ins = await db.query(
        `INSERT INTO manual_watchlist
           (user_id, sym, token, target_price, qty, side, product, status, note,
            user_margin, broker_margin, total_value)
         VALUES ($1,$2,$3,$4,$5,'BUY',$6,'PENDING',$7,$8,$9,$10) RETURNING id`,
        [username, kotakSym, token || null, lmtPx.toFixed(2), q, prod, `${note}|STOP`,
         m1.um.toFixed(2), m1.bm.toFixed(2), m1.tv.toFixed(2)]
      );
      await refreshPending(username);
      console.log(`🛑 [BTST Entry] ${username} ${kotakSym}: ₹${lmtPx} > LTP ₹${liveLtp} → STOP queued as PENDING #${ins.rows[0]?.id} (fires on touch of ₹${lmtPx}, NO AMO sent)`);
      return {
        ok: true, queued: true, stopEntry: true, orderId: null, status: 'PENDING',
        sym: kotakSym, qty: q, product: prod, price: lmtPx, rowId: ins.rows[0]?.id,
        error: `Breakout STOP queued at ₹${lmtPx} (LTP ₹${liveLtp}) — fires only when the price touches ₹${lmtPx}, never as an AMO/market-open fill.`,
        warning: 'stop-queued, not sent as AMO'
      };
    }

    // Manual price + market shut: queue it, don't AMO it (Kotak ignores AMO prices).
    if (manual > 0 && !nseIsLive()) {
      const m2 = await marginFor(lmtPx, q);
      const ins = await db.query(
        `INSERT INTO manual_watchlist
           (user_id, sym, token, target_price, qty, side, product, status, note,
            user_margin, broker_margin, total_value)
         VALUES ($1,$2,$3,$4,$5,'BUY',$6,'PENDING',$7,$8,$9,$10) RETURNING id`,
        [username, kotakSym, token || null, lmtPx.toFixed(2), q, prod, `${note}|LIMIT`,
         m2.um.toFixed(2), m2.bm.toFixed(2), m2.tv.toFixed(2)]
      );
      await refreshPending(username);
      console.log(`🌙 [BTST Entry] ${username} ${kotakSym}: market closed with an explicit ₹${lmtPx} limit → PENDING #${ins.rows[0]?.id} instead of AMO`);
      return {
        ok: true, queued: true, orderId: null, status: 'PENDING', sym: kotakSym,
        qty: q, product: prod, price: lmtPx, rowId: ins.rows[0]?.id,
        error: `Market closed — your ₹${lmtPx} limit was queued (PENDING) instead of AMO, because Kotak executes AMO at the opening price and ignores the limit.`,
        warning: 'queued, not AMO'
      };
    }

    // ── After-hours path (market closed): place as AMO straight away —
    //    Kotak Neo's AMO window (~16:00–08:55 IST) accepts it, you get a REAL
    //    order id now, and it sits in Kotak's book until the exchange opens.
    //    A plain (non-AM) order here is what got rejected with
    //    "Adapter is Not Ready". If Kotak refuses the AMO (window/product
    //    restriction), fall back to the PENDING queue — setup never lost.
    let result = null;
    let amoPlaced = false;
    if (!nseIsLive()) {
      const amoSession = await ensureKotakSession(username, db);
      if (amoSession) {
        result = await placeKotakOrder(username, {
          sym: kotakSym, qty: q, side: 'BUY', price: lmtPx, type: 'LMT', product: prod, am: 'YES'
        });
        if (result.success) {
          amoPlaced = true;
          console.log(`🌙 [BTST Entry] ${kotakSym} after-hours -> AMO placed, order ${result.orderId}`);
        } else {
          console.warn(`🌙 [BTST Entry] AMO refused for ${kotakSym} ("${errText(result)}") -> PENDING queue`);
        }
      }
      if (!amoPlaced) {
        const ins = await db.query(
          `INSERT INTO manual_watchlist
             (user_id, sym, token, target_price, qty, side, product, status, note)
           VALUES ($1,$2,$3,$4,$5,'BUY',$6,'PENDING',$7) RETURNING id`,
          [username, kotakSym, token || null, px.toFixed(2), q, prod, note]
        );
        await refreshPending(username);
        return { ok: true, queued: true, orderId: null, status: 'PENDING', sym: kotakSym, product: prod, rowId: ins.rows[0]?.id,
                 error: `Market closed — Kotak did not accept AMO (${errText(result) || 'session down'}), queued as PENDING, fires on first touch of the next session` };
      }
    }

    const alive = amoPlaced ? true : await ensureKotakSession(username, db);
    if (!alive) {
      // Session dead -> queue as PENDING so the normal watchlist trigger
      // (processWatchlistTick) fires it on the next tick after re-login.
      const ins = await db.query(
        `INSERT INTO manual_watchlist
           (user_id, sym, token, target_price, qty, side, product, status, note)
         VALUES ($1,$2,$3,$4,$5,'BUY',$6,'PENDING',$7) RETURNING id`,
        [username, kotakSym, token || null, px.toFixed(2), q, prod, note]
      );
      await refreshPending(username);
      return { ok: true, queued: true, orderId: null, status: 'PENDING', sym: kotakSym, rowId: ins.rows[0]?.id,
               error: 'Kotak session down — queued as PENDING, the watchlist engine will fire it on the next tick' };
    }

    // stCode 1003 / 401 / token errors = the cached access token is
    // ALIVE IN MEMORY but the Kotak trading adapter is not serving it any more
    // (app re-login, token expiry). Our order never reached
    // the exchange, so a forced re-login + single retry is safe (no double fill).
    // NOTE: "Adapter is Not Ready" is NOT a token error — it means the
    // EXCHANGE adapter is down (market closed / holiday), so it lives in
    // MARKET_CLOSED below, not here (re-logging in cannot fix a closed market).
    const DEAD_SESSION = /session.{0,12}(expired|invalid|not.{0,10}active)|token.{0,12}(expired|invalid)|incorrect access token|\b1003\b|\b401\b|not logged in|stcode.{0,4}(1003|401)/i;
    // Market-closed family (exchange adapter down: weekend / after-hours /
    // holiday): retry once as AMO, then queue PENDING — never SKIPPED.
    const MARKET_CLOSED = /market|closed|am o|amo|session timing|outside|adapter.{0,14}not.{0,14}ready/i;

    if (!result) result = await placeKotakOrder(username, {
      sym: kotakSym, qty: q, side: 'BUY', price: lmtPx, type: 'LMT', product: prod
    });

    if (!result.success && DEAD_SESSION.test(String(result.error || ''))) {
      console.warn(`🔁 [BTST Entry] "${errText(result)}" -> forcing Kotak re-login and retrying once for ${kotakSym}`);
      logoutKotak(username);
      const reLogged = await ensureKotakSession(username, db, true);
      if (reLogged) {
        result = await placeKotakOrder(username, {
          sym: kotakSym, qty: q, side: 'BUY', price: lmtPx, type: 'LMT', product: prod
        });
      } else {
        // credentials missing / login failed -> queue instead of losing the setup
        const ins = await db.query(
          `INSERT INTO manual_watchlist
             (user_id, sym, token, target_price, qty, side, product, status, note)
           VALUES ($1,$2,$3,$4,$5,'BUY',$6,'PENDING',$7) RETURNING id`,
          [username, kotakSym, token || null, px.toFixed(2), q, prod, note]
        );
        await refreshPending(username);
        return { ok: true, queued: true, orderId: null, status: 'PENDING', sym: kotakSym, rowId: ins.rows[0]?.id,
                 error: `Kotak re-login failed ("${errText(result)}") — queued as PENDING, the watchlist engine will fire it once the session is back` };
      }
    }

    // After-hours / rejection fallback → retry once as AMO (same idea as /exit)
    if (!result.success && MARKET_CLOSED.test(errText(result))) {
      result = await placeKotakOrder(username, {
        sym: kotakSym, qty: q, side: 'BUY', price: lmtPx, type: 'LMT', product: prod, am: 'YES'
      });
    }

    // Market-closed rejection (holiday / adapter down, even after the AMO
    // retry): do NOT kill the setup — re-queue as PENDING for next session.
    if (!result.success && MARKET_CLOSED.test(errText(result))) {
      const ins = await db.query(
        `INSERT INTO manual_watchlist
           (user_id, sym, token, target_price, qty, side, product, status, note)
         VALUES ($1,$2,$3,$4,$5,'BUY',$6,'PENDING',$7) RETURNING id`,
        [username, kotakSym, token || null, px.toFixed(2), q, prod, note]
      );
      await refreshPending(username);
      console.warn(`⏳ [BTST Entry] ${kotakSym}: broker says market closed ("${errText(result)}") -> queued as PENDING for the next session`);
      return { ok: true, queued: true, orderId: null, status: 'PENDING', sym: kotakSym, product: prod, rowId: ins.rows[0]?.id,
               error: `Broker says market closed ("${errText(result)}") — queued as PENDING, fires on first touch of the next session` };
    }

    if (!result.success) {
      const ins = await db.query(
        `INSERT INTO manual_watchlist
           (user_id, sym, token, target_price, qty, side, product, status,
            executed_at, user_margin, broker_margin, total_value, broker_status, note)
         VALUES ($1,$2,$3,$4,$5,'BUY',$6,'SKIPPED',NOW(),0,0,$7,'rejected',$8) RETURNING id`,
        [username, kotakSym, token || null, px.toFixed(2), q, prod, (q * px).toFixed(2), note]
      );
      console.error(`❌ [BTST Entry] ${username} ${kotakSym} rejected:`, result.error);
      return { ok: false, error: errText(result) || 'Order rejected by broker', sym: kotakSym, rowId: ins.rows[0]?.id };
    }

    const orderId = String(result.orderId || '');
    const fill = Number(result.avgPrice) > 0 ? result.avgPrice : null;
    const totalValue = (q * (fill || lmtPx));
    let userMargin = 0, brokerMargin = 0;
    try {
      const b = await computeBudgets(username, 'kotak', kotakSym, q, fill || lmtPx, prod, 'BUY');
      userMargin = Number(b.userMargin || 0); brokerMargin = Number(b.brokerMargin || 0);
    } catch (e) { /* margin is cosmetic here — engine recomputes on fill */ }

    const ins = await db.query(
      `INSERT INTO manual_watchlist
         (user_id, sym, token, target_price, qty, side, product, status,
          order_id, executed_at, user_margin, broker_margin, total_value,
          fill_price, broker_status, note)
       VALUES ($1,$2,$3,$4,$5,'BUY',$6,'EXECUTED',$7,NOW(),$8,$9,$10,$11,'put order sent',$12) RETURNING id`,
      [username, kotakSym, token || null, lmtPx, q, prod, orderId,
       userMargin.toFixed(2), brokerMargin.toFixed(2), totalValue.toFixed(2), fill, note]
    );
    console.log(`🧾 [BTST Entry] ${username} BUY ${q} x ${kotakSym} (${prod}) @ LMT ₹${lmtPx} → order ${orderId} row #${ins.rows[0]?.id}`);

    pushToUser(username, { type: 'portfolio_updated', reason: 'btst_manual_entry', sym: kotakSym, orderId, ts: Date.now() });
    setTimeout(() => { syncOrderStatuses(username).catch(e => console.error('[BTST Entry] post-fill sync failed:', e.message)); }, 3000);
    setTimeout(() => { syncOrderStatuses(username).catch(() => {}); }, 15000);

    const amoNote = amoPlaced ? 'AMO (after-hours) — exchange will receive it at next market open' : null;
    return { ok: true, orderId, status: 'EXECUTED', sym: kotakSym, qty: q, price: lmtPx,
             fillPrice: fill, product: prod, rowId: ins.rows[0]?.id, amo: amoPlaced,
             warning: [amoNote, alsoHeld ? `Heads up: ${sym} is already BUY-held today under ${alsoHeld}` : null].filter(Boolean).join(' | ') || null };
  };

  // ─── 6. PORTFOLIO DATA (Multi-Broker Support) ──────────────
  router.get('/portfolio/data', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const broker = await getBroker(username);

      if (broker !== 'kotak') {
        return res.json({ success: true, broker, positions: [], holdings: [], balance: 0, source: 'paper', errors: [] });
      }

      if (!(await kotakSessionReady(username))) {
        // v7: no session yet -> say so instead of firing 3 doomed /quick/user/* calls
        return res.json({ success: false, broker: 'kotak', retry: true, positions: [], holdings: [], balance: 0, errors: ['kotak_session_not_ready'] });
      }

      const [marginData, posData, holdData] = await Promise.all([
        getMargins(username),
        getPositions(username),
        getHoldings(username)
      ]);

      // ✅ Report failures instead of rendering them as "no positions".
      const errors = [];
      if (!marginData.success) errors.push(`balance: ${marginData.error}`);
      if (!posData.success) errors.push(`positions: ${posData.error}`);
      if (!holdData.success) errors.push(`holdings: ${holdData.error}`);
      if (errors.length) console.error(`⚠️ [Portfolio] ${username}:`, errors.join(' | '));

      // ── Order log: gives the right PRODUCT (MTF/CNC/MIS) per symbol and lets a
      //    fresh fill appear instantly even before Kotak's books publish it. ──
      const { rows: recent } = await db.query(
        `SELECT sym, token, qty, side, product, fill_price, target_price, total_value,
                user_margin, broker_margin, status, executed_at, parent_id
         FROM manual_watchlist
         WHERE user_id = $1 AND status IN ('EXECUTED','FILLED','OPEN') AND order_id <> 'PAPER'
           AND executed_at > NOW() - INTERVAL '30 days'
         ORDER BY executed_at DESC`,
        [username]
      );

      const orderBySym = new Map();
      for (const r of recent) {
        const k = normSym(r.sym);
        if (!orderBySym.has(k)) orderBySym.set(k, []);
        orderBySym.get(k).push(r);
      }

      const posRows = posData.success ? posData.positions : [];
      const seen = new Set();
      // v5: SELL rows are exits created by /exit — never entry metadata.
      const isEntryRow = m => String(m.side || 'BUY').toUpperCase() !== 'SELL';

      /* ── v6 (2026-12-22): EXIT OFFSET ──────────────────────────────────
         Kotak's HOLDINGS feed is settlement driven (T+1) and MTF / PAY-LATER
         lots mirror into BOTH books, so a 100% squared-off stock keeps coming
         back live for a day even though the order book says COMPLETED.
         Neither broker book knows about our square-off, so every exit leg —
         FILLED *or* still sitting at the broker (EXECUTED / OPEN) — is
         subtracted from the book here: position rows first, then holdings.
         Rejected / cancelled exit legs never enter `recent`, so the position
         comes straight back on the next reload.  */
      const exitRem = new Map();          // normSym → { filled, pending }
      for (const m of recent) {
        if (isEntryRow(m)) continue;
        const k = normSym(m.sym);
        const e = exitRem.get(k) || { filled: 0, pending: 0 };
        const q = Math.abs(Number(m.qty || 0));
        const st = String(m.status).toUpperCase();
        if (st === 'FILLED') e.filled += q;
        // EXECUTED / OPEN = the square-off order sits at the broker. Anything
        // terminal-bad (REJECTED / CANCELLED) is NOT subtracted, so the position
        // reappears on the next reload instead of being silently hidden.
        else if (st === 'EXECUTED' || st === 'OPEN') e.pending += q;
        exitRem.set(k, e);
      }

      // Consume exit legs against the rows the broker actually returned.
      function netExitRows(list, tag) {
        if (!exitRem.size) return list;
        const out = [];
        for (const p of list) {
          if (p.preNetted) { out.push(p); continue; }   // provisional rows net themselves
          const k = normSym(p.sym);
          const rem = exitRem.get(k);
          const q = Math.abs(Number(p.qty) || 0);
          if (!rem || rem.filled + rem.pending <= 0) { out.push(p); continue; }
          const cut = Math.min(rem.filled + rem.pending, q);
          if (cut <= 0) { out.push(p); continue; }
          const fromFilled = Math.min(rem.filled, cut);
          const fromPending = cut - fromFilled;
          rem.filled -= fromFilled;
          rem.pending -= fromPending;
          const net = q - cut;
          if (net <= 0) {
            console.log(`🚪 [Portfolio] ${p.sym} squared off (${cut}/${q} sold) — dropped from ${tag} book`);
            continue;
          }
          const scale = net / (q || 1);
          out.push({
            ...p,
            qty: p.qty < 0 ? -net : net,
            userMargin: p.userMargin != null ? Number(p.userMargin) * scale : null,
            brokerMargin: p.brokerMargin != null ? Number(p.brokerMargin) * scale : null,
            exitPending: fromPending > 0,
            exitSoldQty: cut
          });
          console.log(`✂️ [Portfolio] ${p.sym} partial exit netted ${cut}/${q} — ${net} left in ${tag} book`);
        }
        return out;
      }
      let positions = posRows.map(p => {
        const k = normSym(p.sym);
        seen.add(k);
        const mine = (orderBySym.get(k) || []).filter(isEntryRow);
        // Broker sends prod=MIS/CNC/NRML; our own order row knows it was an MTF buy.
        const product = mine.find(m => /MTF/i.test(m.product))?.product || p.product;
        return { ...p, product, fromOrder: mine.length > 0 };
      });

      // Filled BUY orders with no row in the broker book yet → provisional entry.
      // v5: subtract confirmed SELL exits first — a fully squared-off symbol is
      // NOT resurrected as a ghost row (that was the "exit shows live" bug); a
      // partial exit shows the REMAINING qty at the unchanged buy average.
      const holdRows = holdData.success ? holdData.holdings : [];
      const heldKeys = new Set(holdRows.map(h => normSym(h.sym)));
      for (const [k, mine] of orderBySym.entries()) {
        if (seen.has(k) || heldKeys.has(k)) continue;
        // v5d: FAKE P&L fix — provisional row ONLY from broker-confirmed
        // FILLED buys. EXECUTED/OPEN = order placed but NOT filled yet
        // (unfilled limit sitting in the market) — showing it as a position
        // invents P&L that doesn't exist (the PARAGMILK ₹680 ghost).
        const buys = mine.filter(isEntryRow).filter(m => m.status === 'FILLED');
        if (!buys.length) continue;
        const boughtQty = buys.reduce((s, m) => s + Number(m.qty || 0), 0);
        const cost = buys.reduce((s, m) => s + Number(m.fill_price || m.target_price || 0) * Number(m.qty || 0), 0);
        const avgPrice = boughtQty > 0 ? cost / boughtQty : 0;
        const soldQty = mine
          .filter(m => !isEntryRow(m) && ['FILLED', 'EXECUTED', 'OPEN'].includes(String(m.status).toUpperCase()))
          .reduce((s, m) => s + Number(m.qty || 0), 0);
        const netQty = boughtQty - soldQty;
        if (netQty <= 0) {
          console.log(`🚪 [Portfolio] ${buys[0].sym} fully exited (${soldQty}/${boughtQty}) — skipped from book`);
          continue;
        }
        const qty = netQty;
        positions.push({
          sym: buys[0].sym, bareSym: k, qty, avgPrice, ltp: avgPrice, pnl: 0,
          product: /MTF/i.test(buys[0].product) ? 'MTF' : buys[0].product,
          es: 'nse_cm', token: buys[0].token || null,
          provisional: true,           // broker book not synced yet
          preNetted: true,             // v6: soldQty already applied above
          updatedAt: buys[0].executed_at
        });
        console.log(`🧩 [Portfolio] ${buys[0].sym} filled in-app but missing from Kotak books — showing provisional (${qty} qty @ ₹${avgPrice.toFixed(2)})`);
      }

      // ── Enrich every row with: MTF money split (from our order rows), hold age,
      //    and today's first-seen price (DAY P&L reference, "vs open"). ──
      const nowMs = Date.now();
      const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      const istDateOf = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(d));
      positions = positions.map(p => {
        const k = normSym(p.sym);
        const mine = (orderBySym.get(k) || []).filter(isEntryRow); // v5: buys only
        const userMargin = mine.reduce((s, m) => s + Number(m.user_margin || 0), 0) || null;
        const totalVal = mine.reduce((s, m) => s + Number(m.total_value || 0), 0);
        // ✅ broker_margin now actually SELECTed; if a legacy row has it 0/NULL,
        //    derive it: funded = total_value − user_margin (never negative).
        let brokerMargin = mine.reduce((s, m) => s + Number(m.broker_margin || 0), 0);
        if (!(brokerMargin > 0) && userMargin && totalVal > 0) brokerMargin = Math.max(0, totalVal - userMargin);
        brokerMargin = brokerMargin || null;

        const qtySum = mine.reduce((s, m) => s + Number(m.qty || 0), 0);
        const fillPrice = qtySum > 0
          ? mine.reduce((s, m) => s + Number(m.fill_price || m.target_price || 0) * Number(m.qty || 0), 0) / qtySum
          : null;
        const executedAt = mine.map(m => m.executed_at).filter(Boolean).sort()[0] || null;
        const ageDays = executedAt
          ? Math.max(0, Math.floor((nowMs - new Date(executedAt).getTime()) / 86400000))
          : null;
        // Confirmed = broker order book says FILLED (our own status), so a
        // provisional row that is already FILLED renders WITHOUT the ⏳ badge.
        const confirmed = mine.length > 0 && mine.every(m => m.status === 'FILLED');
        // Same-day fills: "day" starts at the fill price (there is no pre-fill
        // exposure). Older fills use today's first-seen price (daily_pc).
        const executedToday = executedAt
          ? istDateOf(executedAt) === istToday() : false;

        return {
          ...p, userMargin, brokerMargin, executedAt, ageDays, fillPrice,
          confirmed, executedToday,
          dayOpen: (executedToday && fillPrice > 0) ? fillPrice : null
        };
      });

      // ── Holdings get the SAME enrichment as positions, so the combined table
      //    can fill every column for delivery rows too: order-log money split,
      //    hold age, and today's first-seen price for DAY P&L.
      //    NOTE: we use ALL buy-side order rows for the symbol (no product
      //    filter) — an MTF-funded position that the broker books under
      //    holdings must still show its real User Margin / Broker Funded /
      //    leverage, exactly like the positions tab does. ──
      const symBuys = sym => (orderBySym.get(normSym(sym)) || [])
        .filter(m => String(m.side).toUpperCase() !== 'SELL');

      let holdings = holdRows.map(h => {
        const mine = symBuys(h.sym);
        const qtySum = mine.reduce((s, m) => s + Number(m.qty || 0), 0);
        // Prorate the order-log money split to the shares THIS holding row
        // represents (the same symbol can carry extra lots as open positions).
        const scale = qtySum > 0 ? Math.min(1, (Number(h.qty) || 0) / qtySum) : 0;
        const umRaw = mine.reduce((s, m) => s + Number(m.user_margin || 0), 0);
        const userMargin = umRaw ? umRaw * scale : null;
        const totalVal = mine.reduce((s, m) => s + Number(m.total_value || 0), 0);
        let bmRaw = mine.reduce((s, m) => s + Number(m.broker_margin || 0), 0);
        if (!(bmRaw > 0) && umRaw && totalVal > 0) bmRaw = Math.max(0, totalVal - umRaw);
        const brokerMargin = bmRaw ? bmRaw * scale : null;
        const fillPrice = qtySum > 0
          ? mine.reduce((s, m) => s + Number(m.fill_price || m.target_price || 0) * Number(m.qty || 0), 0) / qtySum
          : null;
        const executedAt = mine.map(m => m.executed_at).filter(Boolean).sort()[0]
          // Holdings older than the 30-day order window (or transferred in) have
          // no order row at all, so fall back to the buy date Kotak itself
          // reports on the holdings feed — otherwise Age would stay blank.
          || h.executedAt || h.entryDt || h.buyDate || h.lastBuyDate || h.buyDt
          || h.entryDate || h.transactionDate || null;
        const ageDays = executedAt
          ? Math.max(0, Math.floor((nowMs - new Date(executedAt).getTime()) / 86400000))
          : null;
        const executedToday = executedAt ? istDateOf(executedAt) === istToday() : false;

                // ✅ Determine product from DB order log first, then Kotak's own field
        const prodFromOrder = mine.find(m => /MTF/i.test(m.product))?.product;
        const isMtf = !!prodFromOrder || /mtf|pay\s*late/i.test(String(h.prod || h.product || h.type || ''));
        const product = isMtf ? 'MTF' : (h.product || 'CNC');

        return {
          ...h, token: h.token ?? (mine[0] ? mine[0].token : null),
          product,
          userMargin, brokerMargin, executedAt, ageDays, fillPrice,
          dayOpen: (executedToday && fillPrice > 0) ? fillPrice : null,
          isHolding: true
        };
      });

      /* ── v6: apply the EXIT OFFSET to both broker books, then collapse the
         position / holding duplicate. Both run BEFORE the DAY P&L enrichment so
         every downstream total (and the frontend) sees one clean book. ── */
      // v6b: DEDUP FIRST, then net. If both books returned the same lot, the
      // exit legs must be consumed once (by the surviving row) — netting first
      // would let the position row eat the offset and leave the duplicate
      // holding row sitting there looking like the exit never happened.

      // MTF / CNC delivery lots show up in BOTH Kotak books (CGCL: 200 under
      // Investments AND 200 under Positions). That is one position, not two
      // rows — keep the position row, trim the holding by the same qty, drop it
      // when nothing is left. Pure intraday rows (MIS) never mirror into
      // holdings, so the merge is limited to delivery products.
      const dupQty = new Map();
      for (const p of positions) {
        if (!/MTF|CNC|NRML/i.test(String(p.product || ''))) continue;
        const k = normSym(p.sym);
        dupQty.set(k, (dupQty.get(k) || 0) + Math.abs(Number(p.qty) || 0));
      }
      if (dupQty.size) {
        holdings = holdings.filter(h => {
          const k = normSym(h.sym);
          let overlap = dupQty.get(k) || 0;
          if (overlap <= 0) return true;
          const q = Math.abs(Number(h.qty) || 0);
          if (q > overlap) {                       // extra delivery lot stays visible
            const extra = q - overlap, scale = extra / (q || 1);
            dupQty.set(k, 0);
            h.qty = h.qty < 0 ? -extra : extra;
            if (h.userMargin != null) h.userMargin = Number(h.userMargin) * scale;
            if (h.brokerMargin != null) h.brokerMargin = Number(h.brokerMargin) * scale;
            h.mktValue = (Number(h.ltp) || 0) * extra;
            if (Number(h.ltp) && Number(h.avgPrice)) h.pnl = (h.ltp - h.avgPrice) * extra;
            console.log(`🧹 [Portfolio] ${h.sym} in both books — holding trimmed to ${extra}`);
            return true;
          }
          dupQty.set(k, overlap - q);
          console.log(`🧹 [Portfolio] ${h.sym} duplicated in positions+holdings — holding row dropped`);
          return false;
        });
      }

      // ── now that each symbol owns exactly one row, subtract the exit legs ──
      positions = netExitRows(positions, 'position');
      holdings = netExitRows(holdings, 'holding');

      let pcMap = new Map();
      try {
        // DAY P&L reference for BOTH books — yesterday's CLOSE (same source the
        // Screener uses) so DAY P&L matches Kotak / Dhan. daily_pc stays only
        // as a last-resort fallback if the snapshot has nothing.
        const book = [...positions, ...holdings];
        const syms = [...new Set(book.map(p => normSym(p.sym)))];
        if (syms.length) {
          // ✅ 1) Yesterday's close per symbol from our own snapshot history
          const prevCloseBySym = new Map();
          try {
            const { rows: pcRows } = await db.query(
              `SELECT DISTINCT ON (norm) norm, day_close FROM (
                 SELECT REGEXP_REPLACE(UPPER(TRIM(sym)), '[-. ](EQ|BZ|BE|SM|ST)$', '') AS norm,
                        date, day_close
                 FROM strategy_bs_snapshot
                 WHERE date < CURRENT_DATE AND date >= CURRENT_DATE - 10
                   AND day_close IS NOT NULL AND day_close > 0
               ) t ORDER BY norm, date DESC`);
            for (const r of pcRows) prevCloseBySym.set(r.norm, Number(r.day_close));
          } catch (e) { console.warn('prevClose lookup failed:', e.message); }

          // ✅ 2) Fallback table (first-seen price)
          const { rows: pc } = await db.query(
            `SELECT sym, first_px FROM daily_pc WHERE d = CURRENT_DATE AND sym = ANY($1)`, [syms]);
          pcMap = new Map(pc.map(r => [r.sym, Number(r.first_px)]));

          for (const p of book) {
            const k = normSym(p.sym);
            if (p.dayOpen) { pcMap.set(k, p.dayOpen); continue; }   // same-day fill wins

            const prev = prevCloseBySym.get(k);
            if (prev > 0) { p.dayOpen = prev; pcMap.set(k, prev); continue; }  // ✅ yesterday close

            if (pcMap.has(k)) { p.dayOpen = pcMap.get(k); continue; }
            const px = Number(p.ltp) > 0 ? Number(p.ltp) : Number(p.avgPrice) || 0;
            if (px > 0) {
              try {
                const { rows: ins } = await db.query(
                  `INSERT INTO daily_pc (sym, d, first_px) VALUES ($1, CURRENT_DATE, $2)
                   ON CONFLICT (sym, d) DO UPDATE SET sym = EXCLUDED.sym
                   RETURNING first_px`, [k, px]);
                const stored = Number(ins[0]?.first_px) || px;
                pcMap.set(k, stored);
                p.dayOpen = stored;
              } catch { /* DAY P&L stays "—" */ }
            }
          }
        }
      } catch (e) { console.warn('daily_pc lookup failed:', e.message); }

      // ── v5b: CLOSED TRADES (exit history) ──────────────────────────
      // Every /exit lives in the DB now: SELL legs + parent BUY that flips
      // to EXITED. Group the legs by parent → one row per completed trade.
      // Partial exits appear too (flagged) so the realized-so-far is visible.
      let closedTrades = [];
      try {
        const { rows: closedRows } = await db.query(
          `SELECT id, sym, token, qty, side, product, status, fill_price, target_price,
                  total_value, user_margin, realized_pnl, executed_at, parent_id, note
           FROM manual_watchlist
           WHERE user_id = $1
             AND ( status = 'EXITED'
                   -- v6: a square-off is HISTORY the moment it is placed, not only
                   -- once it fills. FILLED = booked, EXECUTED/OPEN = exit pending.
                   OR (UPPER(side) = 'SELL' AND status IN ('FILLED','EXECUTED','OPEN') AND parent_id IS NOT NULL)
                   -- parents of exit legs (partial exits: parent still FILLED)
                   OR id IN (SELECT parent_id FROM manual_watchlist
                             WHERE user_id = $1 AND UPPER(side) = 'SELL'
                               AND status IN ('FILLED','EXECUTED','OPEN') AND parent_id IS NOT NULL) )`,
          [username]
        );
        const buyParents = new Map();
        for (const r of closedRows) {
          if (String(r.side || 'BUY').toUpperCase() !== 'SELL') buyParents.set(r.id, r);
        }
        // v6: legacy exit rows saved with parent_id = NULL (the old exact-sym
        // lookup in /exit). Relink them by bare symbol, otherwise the trade is
        // invisible in Exit Trades forever — the ghost row and the empty history
        // were the same bug seen from two sides.
        const orphans = closedRows.filter(x => String(x.side).toUpperCase() === 'SELL' && !buyParents.has(x.parent_id));
        if (orphans.length) {
          try {
            const { rows: buyPool } = await db.query(
              `SELECT id, sym, token, qty, side, product, status, fill_price, target_price,
                      total_value, user_margin, realized_pnl, executed_at, parent_id, note
               FROM manual_watchlist
               WHERE user_id = $1 AND UPPER(side) = 'BUY'
                 AND status IN ('FILLED','EXECUTED','OPEN','EXITED')
                 AND executed_at > NOW() - INTERVAL '60 days'`,
              [username]
            );
            const byBare = new Map();
            for (const b of buyPool) {
              const k = normSym(b.sym);
              if (!byBare.has(k)) byBare.set(k, []);
              byBare.get(k).push(b);
            }
            for (const x of orphans) {
              const cand = (byBare.get(normSym(x.sym)) || []).find(b => !buyParents.has(b.id));
              if (!cand) continue;
              buyParents.set(cand.id, cand);
              x.parent_id = cand.id;
              console.log(`🔗 [Exit] sell #${x.id} ${x.sym} had no parent — relinked to BUY #${cand.id}`);
            }
          } catch (e) { console.warn('orphan exit relink failed:', e.message); }
        }

        const byParent = new Map();
        for (const s of closedRows) {
          if (String(s.side).toUpperCase() !== 'SELL') continue;
          if (!buyParents.has(s.parent_id)) continue;   // still orphan after relink — no buy info
          if (!byParent.has(s.parent_id)) byParent.set(s.parent_id, []);
          byParent.get(s.parent_id).push(s);
        }

        closedTrades = [...byParent.entries()].map(([pid, sells]) => {
          const buy = buyParents.get(pid);
          const buyQty = Number(buy.qty) || 0;
          const sellQty = sells.reduce((x, s) => x + Number(s.qty || 0), 0);
          const proceeds = sells.reduce((x, s) =>
            x + (Number(s.fill_price) || Number(s.target_price) || 0) * Number(s.qty || 0), 0);
          const sellAvg = sellQty > 0 ? proceeds / sellQty : 0;
          const buyPx = Number(buy.fill_price) > 0 ? Number(buy.fill_price)
                      : Number(buy.target_price) || 0;
          const invested = Number(buy.total_value) > 0 ? Number(buy.total_value) : buyPx * buyQty;
          // v6: only FILLED legs are real money. A pending square-off is listed
          // with an *estimate* (limit price vs buy price) so the panel is never
          // empty, but it is kept out of TOTAL REALIZED until the fill confirms.
          const filledLegs = sells.filter(s => String(s.status).toUpperCase() === 'FILLED');
          const pending = filledLegs.length === 0;
          let realized = buy.realized_pnl != null ? Number(buy.realized_pnl)
                       : filledLegs.reduce((x, s) => x + (Number(s.realized_pnl) || 0), 0);
          if (!realized && !pending && sellAvg > 0 && buyPx > 0) realized = (sellAvg - buyPx) * sellQty;
          const estRealized = (!pending && realized) ? null
                            : (buyPx > 0 && sellAvg > 0 ? (sellAvg - buyPx) * sellQty : null);
          const sellAt = sells.map(s => s.executed_at).filter(Boolean).sort().pop() || null;
          const daysHeld = (buy.executed_at && sellAt)
            ? Math.max(0, Math.round((new Date(sellAt) - new Date(buy.executed_at)) / 86400000))
            : null;
          return {
            sym: buy.sym, product: buy.product, token: buy.token,
            buyQty, buyPx, buyAt: buy.executed_at, buyNote: buy.note,
            sellQty, sellAvg, sellAt, sellCount: sells.length,
            proceeds, invested,
            // v5c: own budget used + return on that budget (leverage-adjusted truth)
            ownCapital: Number(buy.user_margin) || null,
            roiOnCapital: (Number(buy.user_margin) > 0 && realized != null && isFinite(realized))
              ? Number(((realized / Number(buy.user_margin)) * 100).toFixed(1)) : null,
            realized: isFinite(realized) && realized ? Number(realized.toFixed(2)) : null,
            estRealized: estRealized != null && isFinite(estRealized) ? Number(estRealized.toFixed(2)) : null,
            pending,                                 // v6: exit order sitting at broker
            sellPendingQty: sells.filter(s => String(s.status).toUpperCase() !== 'FILLED')
                                 .reduce((x, s) => x + Number(s.qty || 0), 0),
            daysHeld,
            partial: sellQty < buyQty,               // remaining lot still open
            buyStatus: buy.status
          };
        }).sort((a, b) => new Date(b.sellAt || 0) - new Date(a.sellAt || 0))
          .slice(0, 50);
      } catch (e) { console.warn('closedTrades build failed:', e.message); }

      res.json({
        success: true,
        broker: 'Kotak',
        balance: marginData.success ? marginData.availableCash : null, // null = unknown, UI keeps + badges old value
        marginUsed: marginData.success ? (marginData.marginUsed || 0) : null,
        collateral: marginData.success ? (marginData.collateral || 0) : null,
        positions,
        holdings,          // ← enriched (was the raw holdRows)
        closedTrades,      // v5b: exit history for the Closed Trades panel
        errors,
        stale: errors.length > 0,
        asOf: Date.now()
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

   // ─── 6b. EXIT POSITION / HOLDING (Limit at LTP square-off) ──────
  router.post('/exit', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { sym, qty, product, side, ltp } = req.body || {};
      if (!sym || !qty) {
        return res.status(400).json({ success: false, error: 'sym and qty required' });
      }

      const broker = await getBroker(username);

      /* v9: EXITS FOLLOW THE POSITION, not the toggle.
         If every open BUY row for this sym is a PAPER fill, close it in the DB
         (book realized P&L) — the broker is never touched. If a REAL row exists,
         the real SELL goes out below even when the LIVE toggle is OFF, so an
         open live position can always be squared off. */
      const { rows: openBuys } = await db.query(
        `SELECT id, order_id, qty, fill_price, target_price, sym, token, product FROM manual_watchlist
          WHERE user_id = $1 AND UPPER(side) = 'BUY'
            AND REGEXP_REPLACE(UPPER(TRIM(sym)), '[-. ](EQ|BZ|BE|SM|ST)$', '')
                = REGEXP_REPLACE(UPPER(TRIM($2)), '[-. ](EQ|BZ|BE|SM|ST)$', '')
            AND status IN ('EXECUTED','OPEN','FILLED')`,
        [username, String(sym).toUpperCase()]
      );
      if (openBuys.length && openBuys.every(r => r.order_id === 'PAPER')) {
        const px = Number(ltp) > 0 ? Number(ltp) : Number(openBuys[0].fill_price) || Number(openBuys[0].target_price) || 0;
        let closed = 0;
        for (const r of openBuys) {
          const buyPx = Number(r.fill_price) > 0 ? Number(r.fill_price) : Number(r.target_price) || 0;
          const realized = buyPx > 0 ? (px - buyPx) * Math.abs(Number(r.qty)) : null;
          await db.query(
            `UPDATE manual_watchlist
                SET status = 'EXITED', broker_status = 'exited',
                    realized_pnl = $1, modified_at = NOW()
              WHERE id = $2 AND status <> 'EXITED'`,
            [realized != null ? realized.toFixed(2) : null, r.id]
          );
          await db.query(
            `INSERT INTO manual_watchlist
               (user_id, sym, token, target_price, qty, side, product, status,
                order_id, executed_at, user_margin, broker_margin, total_value,
                fill_price, broker_status, note, parent_id, realized_pnl)
             VALUES ($1,$2,$3,$4,$5,'SELL',$6,'EXECUTED','PAPER',NOW(),0,0,$7,$4,'paper',$8,$9,$10)`,
            [username, r.sym, r.token || null, px.toFixed(2), Math.abs(Number(r.qty)),
             r.product || 'MTF', (Math.abs(Number(r.qty)) * px).toFixed(2),
             `Paper exit @ ₹${px.toFixed(2)}`, r.id,
             realized != null ? realized.toFixed(2) : null]
          );
          closed++;
        }
        pushToUser(username, { type: 'portfolio_updated', reason: 'paper_exit', sym, ts: Date.now() });
        console.log(`📝 [Exit] PAPER positions closed in DB: ${sym} × ${closed} row(s) @ ₹${px.toFixed(2)}`);
        return res.json({ success: true, paper: true, closed });
      }

      if (broker !== 'kotak') {
        return res.status(400).json({ success: false, error: 'Exit is supported only for Kotak right now' });
      }

      const basePx = Number(ltp) > 0 ? Number(ltp) : 0;
      if (!basePx) {
        return res.status(400).json({ success: false, error: 'ltp required to place exit order' });
      }

      await ensureKotakSession(username, db);

      const cleanSym = String(sym).toUpperCase().trim();
      const kotakSym = cleanSym.includes('-') ? cleanSym : `${cleanSym}-EQ`;

      const absQty = Math.abs(Number(qty));
      const exitSide = side ? String(side).toUpperCase() : (Number(qty) < 0 ? 'BUY' : 'SELL');

      const validProducts = ['CNC', 'MIS', 'MTF'];
      const finalProduct = validProducts.includes(String(product || '').toUpperCase())
        ? String(product).toUpperCase()
        : 'CNC';

      // Market-like Limit + round to NSE tick size (0.05) to avoid error 16283
      const roundTick = p => Math.round(p / 0.05) * 0.05;
      const exitPrice = +(roundTick(exitSide === 'SELL' ? basePx * 0.999 : basePx * 1.001)).toFixed(2);
       

      // ✅ Auto AMO when market is closed (outside 09:15–15:30 IST, Mon–Fri)
      const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
      const day = ist.getUTCDay();
      const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
      const marketOpen = day !== 0 && day !== 6 && mins >= 555 && mins < 930;
      const am = marketOpen ? 'NO' : 'YES';

      console.log(`🚪 [Exit] ${username} squaring off ${kotakSym} qty=${absQty} side=${exitSide} product=${finalProduct} LMT @ ₹${exitPrice} (LTP ₹${basePx}) AMO=${am}`);

      let result = await placeKotakOrder(username, {
        sym: kotakSym,
        qty: absQty,
        side: exitSide,
        price: exitPrice,
        type: 'LMT',
        product: finalProduct,
        am: am
      });
       
      // ✅ Fallback: if CNC rejected because holding is actually MTF, retry once as MTF
      let placedProduct = finalProduct;
      if (!result.success && finalProduct === 'CNC' &&
          /insufficient quantity|mtf|pay\s*late|product type/i.test(result.error || '')) {
        console.log(`🔁 [Exit] ${sym} is MTF holding — retrying exit as MTF...`);
        placedProduct = 'MTF';
        result = await placeKotakOrder(username, {
          sym: kotakSym,
          qty: absQty,
          side: exitSide,
          price: exitPrice,
          type: 'LMT',
          product: 'MTF',
          am: am
        });
      }

      if (!result.success) {
        console.error(`❌ [Exit] Kotak order failed for ${sym}: ${result.error}`);
        return res.json({ success: false, error: result.error || 'Kotak exit order failed' });
      }
       

      console.log(`✅ [Exit] Order placed: ${result.orderId} (${kotakSym} ${exitSide} ${absQty})`);

      // ── v5: PERSIST THE EXIT AS ITS OWN SELL ROW ─────────────────────
      // This is what the old code never did: the exit order id was returned
      // to the UI and then dropped, so manual_watchlist kept the BUY row
      // FILLED forever and /portfolio/data resurrected the dead position as
      // a "provisional" ghost. Now the SELL row flows through the SAME
      // syncOrderStatuses pipeline (it matches any row by order_id), and on
      // confirmation applyExitFill() books realized P&L + flips the parent.
      let exitRowId = null;
      try {
        // v6: match on the BARE symbol. BUY rows were saved with whatever the
        // caller passed ('CGCL') while /exit looks up 'CGCL-EQ' — the exact
        // comparison missed, parent_id stayed NULL, applyExitFill() never ran
        // and the trade never reached EXITED nor the Exit Trades list.
        const { rows: parents } = await db.query(
          `SELECT id, qty, token FROM manual_watchlist
           WHERE user_id = $1 AND UPPER(side) = 'BUY'
             AND REGEXP_REPLACE(UPPER(TRIM(sym)), '[-. ](EQ|BZ|BE|SM|ST)$', '')
                 = REGEXP_REPLACE(UPPER(TRIM($2)), '[-. ](EQ|BZ|BE|SM|ST)$', '')
             AND status IN ('EXECUTED','OPEN','FILLED')
           ORDER BY CASE WHEN UPPER(product) = UPPER($3) THEN 0 ELSE 1 END,
                    executed_at DESC NULLS LAST`,
          [username, kotakSym, placedProduct]
        );
        const parentId = parents[0] ? parents[0].id : null;

        const { rows: ins } = await db.query(
          `INSERT INTO manual_watchlist
             (user_id, sym, token, target_price, qty, side, product, status,
              order_id, executed_at, user_margin, broker_margin, total_value,
              fill_price, broker_status, note, parent_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'EXECUTED',$8,NOW(),0,0,$9,$10,'put order sent',$11,$12)
           RETURNING id`,
          [username, kotakSym, parents[0]?.token || null,
           exitPrice, absQty, exitSide, placedProduct,
           String(result.orderId || null),
           (absQty * exitPrice).toFixed(2),
           Number(result.avgPrice) > 0 ? result.avgPrice : null,
           `Exit from portfolio tab (${exitSide} ${absQty} @ ₹${exitPrice})`,
           parentId]
        );
        exitRowId = ins[0]?.id || null;
        console.log(`🧾 [Exit] SELL row #${exitRowId} saved${parentId ? ` (parent BUY #${parentId})` : ' (no open BUY row — orphan exit, netting still applies)'} → order ${result.orderId}`);
      } catch (e) {
        // Never fail a live broker exit because bookkeeping hiccuped — the
        // order is already at Kotak; log loudly and continue.
        console.error(`⚠️ [Exit] Could not persist SELL row for ${kotakSym}:`, e.message);
      }

      pushToUser(username, {
        type: 'portfolio_updated',
        reason: 'exit_order_placed',
        sym: kotakSym,
        orderId: result.orderId,
        ts: Date.now()
      });

      setTimeout(() => { syncOrderStatuses(username).catch(() => {}); }, 3000);
      setTimeout(() => { syncOrderStatuses(username).catch(() => {}); }, 15000);

      return res.json({ success: true, orderId: result.orderId, exitRowId, raw: result.raw || null });
    } catch (err) {
      console.error('❌ [Exit] Error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 7. UNIVERSAL BROKER BALANCE (For Header & Sidebar) ───
  // v13 (Option D): balance EVENT-DRIVEN hai. Live Kotak call sirf —
  //   (1) fill/exit detect hone pe (syncOrderStatuses → refreshBalanceNow)
  //   (2) max 1 baar / 60 min, IST Mon–Fri 09:00–16:00 window me
  //   (3) manual ?force=1 (admin/testing)
  // Baaki sab requests balanceCache se answer hoti hain — restart-safe, kyun ki
  // value + fetch-time .balance-cache.json (v12.1) me DISK pe store hain.
  // IST window epoch-math se nikalta hai → server/dev ki local timezone se无关.
  const BALANCE_FRESH_MS = 60 * 60 * 1000;
  const inIstMarketWindow = () => {
    const ist = new Date(Date.now() + 5.5 * 3600 * 1000);           // IST = UTC+5:30, explicit
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    return ist.getUTCDay() >= 1 && ist.getUTCDay() <= 5 && mins >= 9 * 60 && mins <= 16 * 60;
  };
  let balInFlight = null;                                           // single-flight: 2 tabs = still 1 Kotak call
  async function refreshBalanceNow(username, reason) {
    if (balInFlight) return balInFlight;
    balInFlight = (async () => {
      const lim = await withKotakSession(username, () => getMargins(username)); // POST /quick/user/limits (Net)
      if (!lim.success) return null;
      const payload = {
        success: true, broker: 'KOTAK', balance: lim.availableCash,
        marginUsed: lim.marginUsed, collateral: lim.collateral,
        totalCash: lim.totalCash, source: 'kotak_limits', stale: false, asOf: Date.now()
      };
      rememberBalance(username, { at: payload.asOf, value: payload.balance, used: payload.marginUsed, source: payload.source, stale: false });
      console.log(`💰 [Balance] ${username}: ₹${payload.balance} — 1 live call (${reason}); next auto ≤60min, IST 9-4 window me hi`);
      pushToUser(username, { type: 'balance', value: payload.balance, reason, ts: payload.asOf }); // header SSE ko instant update
      return payload;
    })().finally(() => { balInFlight = null; });
    return balInFlight;
  }
   
  router.get('/balance', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const broker = await getBroker(username);

      if (broker !== 'kotak') {
        return res.json({ success: true, broker: String(broker).toUpperCase(), balance: 0, source: 'paper', stale: false });
      }

      const cached = balanceCache.get(username);
      const force = req.query.force === '1';
      if (cached && Date.now() - cached.at < BALANCE_FRESH_MS && !force) {
        return res.json({ success: true, broker: 'KOTAK', balance: cached.value, marginUsed: cached.used, source: cached.source, cached: true, stale: cached.stale, asOf: cached.at });
      }
      // v13: weekend/raat/before-market + bina force → Kotak ko ZERO call, last known value do
      if (!force && !inIstMarketWindow()) {
        return res.json({ success: true, broker: 'KOTAK', balance: cached?.value ?? null, source: 'file_cache', stale: true, asOf: cached?.at ?? null });
      }

      if (!(await kotakSessionReady(username))) {
        return res.json({ success: true, broker: 'KOTAK', balance: cached?.value ?? null, source: 'none', stale: true, asOf: cached?.at ?? null });
      }

      // v13: ek helper live karta hai + disk-cache + SSE push (fill-pe bhi yahi use hota hai)
      const payload = await refreshBalanceNow(username, force ? 'manual' : 'hourly');
      if (payload) return res.json(payload);

      // Nothing fresh: keep the last known number, flagged stale (UI shows "stale").
      return res.json({
        success: !!cached, broker: 'KOTAK',
        balance: cached?.value ?? null,
        source: 'unavailable', stale: true,
        error: 'Kotak limits unavailable',
        asOf: cached?.at ?? null
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.use('/api/watchlist', router);
  console.log('🎯 Watchlist routes mounted: /api/watchlist (Budgets + Modify + Status Sync + Pre-fire Check + Portfolio + Universal Balance)');
}
