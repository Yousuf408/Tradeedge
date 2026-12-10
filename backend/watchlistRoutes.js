/* ============================================================
   watchlistRoutes.js — Manual Watchlist & Execution Engine
   ============================================================ */

import express from 'express';
import { placeOrder as placeKotakOrder } from './brokers/kotak/Kotak_Orders.js';

const activeWatchlist = new Map(); // Map<userId, Array<order>>

export function registerWatchlistRoutes(app, deps) {
  const { db, auth } = deps;
  const router = express.Router();

  // ─── 1. FETCH WATCHLIST ───────────────────────────────────
  router.get('/list', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { rows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE user_id = $1 AND status = 'PENDING' ORDER BY created_at DESC`,
        [username]
      );
      
      // Update in-memory cache for the WebSocket engine
      activeWatchlist.set(username, rows);
      
      res.json({ success: true, data: rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 2. ADD TO WATCHLIST ──────────────────────────────────
  router.post('/add', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { sym, token, target_price, qty, side, product } = req.body;

      if (!sym || !token || !target_price || !qty) {
        return res.status(400).json({ success: false, error: 'Missing fields' });
      }

      // Check if user has an active broker connected
      const { rows: userRows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [username]);
      if (!userRows.length || !userRows[0].active_broker) {
         return res.status(400).json({ success: false, error: 'Please connect your broker in Settings first.' });
      }

      const { rows } = await db.query(
        `INSERT INTO manual_watchlist (user_id, sym, token, target_price, qty, side, product)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [username, sym, token, target_price, qty, side || 'BUY', product || 'CNC']
      );

      // Refresh memory cache
      const { rows: allRows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE user_id = $1 AND status = 'PENDING'`,
        [username]
      );
      activeWatchlist.set(username, allRows);

      res.json({ success: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 3. REMOVE FROM WATCHLIST ─────────────────────────────
  router.post('/remove', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { id } = req.body;
      
      await db.query(`DELETE FROM manual_watchlist WHERE id = $1 AND user_id = $2`, [id, username]);
      
      // Refresh memory cache
      const { rows: allRows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE user_id = $1 AND status = 'PENDING'`,
        [username]
      );
      activeWatchlist.set(username, allRows);

      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 4. LIVE TICK PROCESSOR (Multi-Broker) ────────────────
  app.processWatchlistTick = async (token, price) => {
    const tk = String(token);
    
    for (const [userId, orders] of activeWatchlist.entries()) {
      for (let i = orders.length - 1; i >= 0; i--) {
        const order = orders[i];
        if (order.token !== tk || order.status !== 'PENDING') continue;

        const target = Number(order.target_price);
        const isBuy = order.side === 'BUY';
        const triggered = isBuy ? (price <= target) : (price >= target);

        if (triggered) {
          order.status = 'EXECUTED';
          console.log(`🎯 [Watchlist] TRIGGERED: ${order.sym} ${order.side} @ ₹${price} (Target: ₹${target}) for ${userId}`);

          try {
            // 1. Fetch the user's active broker
            const { rows: userRows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [userId]);
            const broker = userRows[0]?.active_broker || 'paper';

            if (broker === 'kotak') {
              // Fire Kotak Order
              console.log(`💸 [Watchlist] Firing REAL Kotak order for ${order.sym}...`);
              const result = await placeKotakOrder(userId, {
                sym: order.sym,
                qty: order.qty,
                side: order.side,
                price: 0, // Market execution
                type: 'MKT',
                product: order.product
              });

              if (result.success) {
                console.log(`✅ [Watchlist] Kotak Order Placed: ${result.orderId}`);
                await db.query(
                  `UPDATE manual_watchlist SET status = 'EXECUTED', executed_at = NOW(), order_id = $1 WHERE id = $2`,
                  [result.orderId, order.id]
                );
              } else {
                console.error(`❌ [Watchlist] Kotak Order Failed: ${result.error}`);
                order.status = 'PENDING'; // Revert on failure
              }
            } 
            else {
              // Placeholder for Paper Trade / Other Brokers
              console.log(`📝 [Watchlist] PAPER TRADE (No Broker): Bought ${order.qty} x ${order.sym} @ ₹${price}`);
              await db.query(
                `UPDATE manual_watchlist SET status = 'EXECUTED', executed_at = NOW(), order_id = 'PAPER' WHERE id = $1`,
                [order.id]
              );
            }
          } catch (e) {
            console.error(`❌ [Watchlist] Error:`, e.message);
            order.status = 'PENDING';
          }

          // Remove from active memory
          orders.splice(i, 1);
        }
      }
    }
  };

  app.use('/api/watchlist', router);
  console.log('🎯 Watchlist routes mounted: /api/watchlist (Multi-Broker Enabled)');
}
