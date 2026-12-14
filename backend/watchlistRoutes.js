/* ============================================================
   watchlistRoutes.js — Manual Watchlist & Execution Engine
   ------------------------------------------------------------
   v3 (2026-12-10):
   - Real-time Kotak margin (/quick/user/check-margin)
   - Budget bifurcation: user_margin / broker_margin / total_value
   - /modify  : edit PENDING orders (margin re-check) + broker modify
   - /sync-status   : live FILLED/REJECTED/OPEN from Kotak order book
   - /budget-summary: pending user margin vs available cash
   - Pre-fire margin check + auto-fit qty at trigger
   - Duplicate pending-order guard
   - ⏱️ timing logs
   ============================================================ */

import express from 'express';
import { placeOrder as placeKotakOrder, modifyOrder as modifyKotakOrder, getOrderBook as getKotakOrderBook } from './brokers/kotak/Kotak_Orders.js';
import { calculateOrderMargin, getMargins, getHoldings, getPositions } from './brokers/kotak/Kotak_Portfolio.js';
import { loginKotak, getKotakSession } from './brokers/kotak/Kotak_Auth.js';

const activeWatchlist = new Map(); // Map<userId, Array<order>>
const marginCheckCooldown = new Map(); // Map<rowId, lastKotakAttemptMs> — never hammer Kotak

// Helper to auto-login if server restarted
async function ensureKotakSession(userId, db) {
  if (getKotakSession(userId)) return true; // Session is alive
  
  try {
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
    return loginRes.success;
  } catch (e) {
    console.error('Auto-login failed:', e.message);
    return false;
  }
}

export function registerWatchlistRoutes(app, deps) {
  const { db, auth } = deps;
  const router = express.Router();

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
          ADD COLUMN IF NOT EXISTS note          TEXT

      `);
      console.log('🧱 [Watchlist] Budget columns ready (user_margin, broker_margin, total_value, ...)');
    } catch (e) {
      console.error('🧱 [Watchlist] Migration failed:', e.message);
    }
  })();

  // ─── HELPERS ─────────────────────────────────────────────
  const getUser = (req) => req.user?.username || req.user?.name || 'admin';
  const fmt2 = v => (v == null || !isFinite(Number(v)) ? null : Number(v).toFixed(2));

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

  // Budget bifurcation: User = own funds (REAL Kotak RMS ordMrgn), Broker = extra funding.
  // NO estimates anywhere: when real margin is unavailable we store NULL and
  // the /list backfill auto-heals the row as soon as Kotak responds again.
  async function computeBudgets(username, broker, sym, qty, price, product, side) {
    const totalValue = Number(price) * Number(qty);

    if (broker === 'kotak') {
      await ensureKotakSession(username, db);
      const m = await calculateOrderMargin(username, sym, qty, price, product, side || 'B');
      if (m.success && m.marginAvailable && Number(m.requiredMargin) > 0) {
        const userMargin = Number(m.requiredMargin);
        return { userMargin, brokerMargin: Math.max(0, totalValue - userMargin), totalValue, marginSource: 'kotak' };
      }
      console.error(`❌ [Watchlist] Real margin unavailable for ${sym}: ${m.error || 'Kotak sent no usable margin'} — storing NULL, auto-heals on next load`);
      return { userMargin: null, brokerMargin: null, totalValue, marginSource: 'unavailable' };
    }
    // Non-Kotak broker: no real margin feed exists — never fabricate numbers
    return { userMargin: null, brokerMargin: null, totalValue, marginSource: 'unavailable' };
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

      res.json({ success: true, data: rows }); // ← respond FIRST, never block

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
              if (b.marginSource !== 'kotak') return; // leave NULL — retried on a later load
              await db.query(
                `UPDATE manual_watchlist SET user_margin = $1, broker_margin = $2, total_value = $3 WHERE id = $4`,
                [b.userMargin.toFixed(2), b.brokerMargin.toFixed(2), b.totalValue.toFixed(2), r.id]
              );
              console.log(`🧾 [Watchlist] Margin cached in DB for #${r.id} ${r.sym}: User ₹${b.userMargin.toFixed(0)} | Broker ₹${b.brokerMargin.toFixed(0)}`);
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

  // ─── 2. CHECK EXACT MARGIN (Real-time Kotak RMS) ─────────
  router.post('/margin', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { sym, qty, ltp, product, side, token } = req.body;
      const broker = await getBroker(username);
      const totalValue = Number(ltp) * Number(qty);

      if (broker === 'kotak') {
        const t0 = Date.now();
        await ensureKotakSession(username, db);
        const t1 = Date.now();

        // `token` optional — Kotak_Portfolio resolves from Kotak's own
        // scrip master when missing (feed tokens may be AngelOne's).
        const marginRes = await calculateOrderMargin(
          username, sym, qty, ltp, product, side || 'B', token || null
        );
        console.log(`⏱️ [Margin] ${sym} ${product}: total=${Date.now() - t0}ms (session=${t1 - t0}ms, token+api=${Date.now() - t1}ms)`);

        if (marginRes.success && marginRes.marginAvailable && Number(marginRes.requiredMargin) > 0) {
          const userMargin = Number(marginRes.requiredMargin);   // real RMS ordMrgn
          const lev = (totalValue / userMargin).toFixed(1);
          const brokerMargin = Math.max(0, totalValue - userMargin);

          return res.json({
            success: true,
            source: 'kotak',                 // ✅ REAL-TIME broker margin
            requiredMargin: userMargin.toFixed(2),
            availableBalance: Number(marginRes.availableBalance).toFixed(2),
            leverage: lev + 'x',
            userMargin: userMargin.toFixed(2),
            brokerMargin: brokerMargin.toFixed(2),
            totalValue: totalValue.toFixed(2),
            rmsValidated: marginRes.rmsValidated,
            insufficientFunds: Number(marginRes.insufficientFunds).toFixed(2),
            token: marginRes.token
          });
        }

        // No real margin → honest error, frontend auto-retries. NEVER estimates.
        console.error(`❌ [Watchlist] Real margin failed for ${sym}: ${marginRes.error || 'Kotak sent no usable margin'}`);
        return res.json({
          success: false,
          source: 'kotak_error',
          retry: true,
          error: marginRes.error || 'Kotak returned no usable margin data',
          totalValue: totalValue.toFixed(2)
        });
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
      console.log(`💰 [Watchlist] Added ${sym}: User ${b.userMargin == null ? '—' : '₹' + b.userMargin.toFixed(0)} | Broker ${b.brokerMargin == null ? '—' : '₹' + b.brokerMargin.toFixed(0)} | Total ₹${b.totalValue.toFixed(0)} (${b.marginSource})`);

      res.json({ success: true, data: rows[0] });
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
        console.log(`✏️ [Watchlist] Modified #${id}: User ${b.userMargin == null ? '—' : '₹' + b.userMargin.toFixed(0)} | Broker ${b.brokerMargin == null ? '—' : '₹' + b.brokerMargin.toFixed(0)} | Total ₹${b.totalValue.toFixed(0)}`);
        return res.json({ success: true, data: upd[0], marginSource: b.marginSource });
      }

      // Executed REAL Kotak order → broker-side modify (only OPEN orders succeed;
      // filled MKT orders will be rejected by the exchange — error is surfaced)
      if (row.order_id && row.order_id !== 'PAPER' && broker === 'kotak') {
        await ensureKotakSession(username, db);
        const result = await modifyKotakOrder(username, {
          orderId: row.order_id,
          sym: row.sym,
          qty: newQty,
          price: 0,
          type: 'MKT',
          triggerPrice: 0,
          side: newSide,
          product: newProduct
        });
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
  router.get('/budget-summary', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const { rows } = await db.query(
        `SELECT COALESCE(SUM(user_margin), 0)   AS pending_user,
                COALESCE(SUM(broker_margin), 0) AS pending_broker,
                COALESCE(SUM(total_value), 0)   AS pending_total,
                COUNT(*)::int                   AS pending_count
         FROM manual_watchlist WHERE user_id = $1 AND status = 'PENDING'`,
        [username]
      );
      const broker = await getBroker(username);
      let availableCash = 0, source = 'none';
      if (broker === 'kotak') {
        await ensureKotakSession(username, db);
        const m = await getMargins(username);
        if (m.success) { availableCash = m.availableCash; source = 'kotak'; }
      }
      const pendingUser = Number(rows[0].pending_user);
      res.json({
        success: true,
        pendingUserMargin: pendingUser,
        pendingBrokerMargin: Number(rows[0].pending_broker),
        pendingTotalValue: Number(rows[0].pending_total),
        pendingCount: rows[0].pending_count,
        availableCash,
        source,
        overBudget: availableCash > 0 && pendingUser > availableCash
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 4c. LIVE STATUS SYNC (Kotak order book) ──────────────
  router.get('/sync-status', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const broker = await getBroker(username);
      if (broker !== 'kotak') return res.json({ success: true, updated: 0, source: 'none' });

      await ensureKotakSession(username, db);
      const book = await getKotakOrderBook(username);
      if (!book.success) return res.json({ success: false, error: book.error });

      const byId = new Map(book.orders.map(o => [o.orderId, o]));
      const { rows } = await db.query(
        `SELECT * FROM manual_watchlist
         WHERE user_id = $1 AND order_id IS NOT NULL AND order_id <> 'PAPER'
           AND status NOT IN ('FILLED', 'REJECTED', 'CANCELLED')`,
        [username]
      );

      let updated = 0;
      for (const row of rows) {
        const o = byId.get(String(row.order_id));
        if (!o) continue;
        const s = o.status;
        let newStatus = 'EXECUTED';
        if (s.includes('reject')) newStatus = 'REJECTED';
        else if (s.includes('cancel')) newStatus = 'CANCELLED';
        else if (s.includes('complete') || s.includes('traded') || s.includes('filled')) newStatus = 'FILLED';
        else newStatus = 'OPEN';

        await db.query(
          `UPDATE manual_watchlist
           SET status = $1, broker_status = $2, fill_price = $3, rej_reason = $4
           WHERE id = $5`,
          [newStatus, s, o.avgPrice > 0 ? o.avgPrice : null, o.rejReason, row.id]
        );
        updated++;
      }
      if (updated) console.log(`🔄 [Watchlist] Status sync: ${updated} order(s) updated from Kotak`);
      res.json({ success: true, updated });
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
        if (order.token !== tk || order.status !== 'PENDING') continue;

        const target = Number(order.target_price);
        const isBuy = order.side === 'BUY';
        const triggered = isBuy ? (price >= target) : (price <= target);
        if (!triggered) continue;

        console.log(`🎯 [Watchlist] TRIGGERED: ${order.sym} ${order.side} @ ₹${price} (Target: ₹${target}) for ${userId}`);

        try {
          const broker = await getBroker(userId);

          if (broker === 'kotak') {
            await ensureKotakSession(userId, db);
            let fireQty = Number(order.qty);

            // ✅ LOCK THE ORDER SO IT DOESN'T FIRE TWICE
            order.status = 'EXECUTING'; 

            console.log(`💸 [Watchlist] Firing REAL Kotak LIMIT order for ${order.sym} qty=${fireQty} @ ₹${target}...`);
            const result = await placeKotakOrder(userId, {
              sym: order.sym,
              qty: fireQty,
              side: order.side,
              price: target, 
              type: 'LMT',   
              product: order.product
            });

            if (result.success) {
              order.status = 'EXECUTED';
              const totalVal = fireQty * price;

              // Prefer a FRESH real margin at the trigger price; fall back to
              // proportional scaling of the stored snapshot only if Kotak is down.
              let userMargin = null;
              try {
                const b = await computeBudgets(userId, broker, order.sym, fireQty, price, order.product, order.side);
                if (b.marginSource === 'kotak') userMargin = b.userMargin;
              } catch (e) { /* keep fallback below */ }
              if (userMargin == null) {
                userMargin = Number(order.user_margin || 0) * (fireQty / Math.max(1, Number(order.qty)));
              }

              console.log(`✅ [Watchlist] Kotak Order Placed: ${result.orderId}`);
              await db.query(
                `UPDATE manual_watchlist
                 SET status = 'EXECUTED', executed_at = NOW(), order_id = $1,
                     qty = $2, user_margin = $3, broker_margin = $4, total_value = $5
                 WHERE id = $6`,
                [result.orderId, fireQty, userMargin.toFixed(2),
                 Math.max(0, totalVal - userMargin).toFixed(2), totalVal.toFixed(2), order.id]
              );
                       } else {
              console.error(`❌ [Watchlist] Kotak Order Failed, skipping: ${result.error}`);
              order.status = 'SKIPPED'; 
              // ✅ Update DB with SKIPPED status and broker_status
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
              `UPDATE manual_watchlist SET status = 'EXECUTED', executed_at = NOW(), order_id = 'PAPER' WHERE id = $1`,
              [order.id]
            );
          }
                    } catch (e) {
          console.error(`❌ [Watchlist] Error:`, e.message);
          order.status = 'SKIPPED';
          // ✅ Update DB with SKIPPED status and broker_status
          await db.query(
            `UPDATE manual_watchlist SET status = 'SKIPPED', broker_status = 'skipped', rej_reason = $1 WHERE id = $2`, 
            [e.message, order.id]
          );
        }
        orders.splice(i, 1);
      }
    }
  };

    // ─── 6. PORTFOLIO DATA (Multi-Broker Support) ─────────────
  router.get('/portfolio/data', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const broker = await getBroker(username);
      
      if (broker !== 'kotak') {
        return res.json({ success: true, broker, positions: [], holdings: [], balance: 0 });
      }

      await ensureKotakSession(username, db);
      
      const [marginData, posData, holdData] = await Promise.all([
        getMargins(username),
        getPositions(username),
        getHoldings(username)
      ]);

      res.json({
        success: true,
        broker: 'Kotak',
        balance: marginData.success ? marginData.availableCash : 0,
        positions: posData.success ? posData.positions : [],
        holdings: holdData.success ? holdData.holdings : []
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

    // ─── 7. UNIVERSAL BROKER BALANCE (For Header & Sidebar) ───
  router.get('/balance', auth, async (req, res) => {
    try {
      const username = getUser(req);
      const broker = await getBroker(username);
      
      if (broker !== 'kotak') {
        return res.json({ success: true, broker: broker.toUpperCase(), balance: 0 });
      }

      await ensureKotakSession(username, db);
      
      // ✅ USE THE EXACT SAME MARGIN API AS THE WATCHLIST
      // We use a dummy stock (BHEL) to get the live available balance
      const m = await calculateOrderMargin(username, 'BHEL-EQ', 1, 200, 'MIS', 'B');

      if (m.success) {
        return res.json({ success: true, broker: 'KOTAK', balance: m.availableBalance });
      }

      // Fallback: /quick/user/limits (same available cash, no order context)
      const lim = await getMargins(username);
      if (lim.success) {
        return res.json({ success: true, broker: 'KOTAK', balance: lim.availableCash });
      }
      return res.json({ success: false, error: m.error });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.use('/api/watchlist', router);
  console.log('🎯 Watchlist routes mounted: /api/watchlist (Budgets + Modify + Status Sync + Pre-fire Check + Portfolio + Universal Balance)');
}
