/* ============================================================
   watchlistRoutes.js — Manual Watchlist & Execution Engine
   ============================================================ */

import express from 'express';
import { placeOrder } from './brokers/kotak/Kotak_Orders.js';

const activeWatchlist = new Map(); // Map<userId, Array<order>>

export function registerWatchlistRoutes(app, deps) {   const { db, auth } = deps;
  const router = express.Router();

  // ─── 1. FETCH WATCHLIST ───────────────────────────────────
  router.get('/list', auth, async (req, res) => {
    try {
            if (!req.user || (!req.user.username && !req.user.name)) {
        return res.status(401).json({ success: false, error: 'User not authenticated' });
      }
      const username = req.user.username || req.user.name;
       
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
  router.post('/add', async (req, res) => {
    try {
      if (!req.user || (!req.user.username && !req.user.name)) {
        return res.status(401).json({ success: false, error: 'User not authenticated' });
      }
      const username = req.user.username || req.user.name;
       
      const { sym, token, target_price, qty, side, product } = req.body;

      if (!sym || !token || !target_price || !qty) {
        return res.status(400).json({ success: false, error: 'Missing fields' });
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
  router.post('/remove', async (req, res) => {
    try {
      const { id } = req.body;
      await db.query(`DELETE FROM manual_watchlist WHERE id = $1`, [id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 4. LIVE TICK PROCESSOR (Called from server.js) ───────
  app.processWatchlistTick = async (token, price) => {
    const tk = String(token);
    let anyUpdated = false;

    for (const [userId, orders] of activeWatchlist.entries()) {
      for (let i = orders.length - 1; i >= 0; i--) {
        const order = orders[i];
        if (order.token !== tk || order.status !== 'PENDING') continue;

        const target = Number(order.target_price);
        const isBuy = order.side === 'BUY';

        // Check Trigger: Buy triggers if LTP <= Target, Sell triggers if LTP >= Target
        const triggered = isBuy ? (price <= target) : (price >= target);

        if (triggered) {
          order.status = 'EXECUTED';
          anyUpdated = true;
          console.log(`🎯 [Watchlist] TRIGGERED: ${order.sym} ${order.side} @ ₹${price} (Target: ₹${target})`);

          // Fire Real Order
          try {
            const result = await placeOrder(userId, {
              sym: order.sym,
              qty: order.qty,
              side: order.side,
              price: 0, // Market order execution
              type: 'MKT',
              product: order.product
            });

            if (result.success) {
              console.log(`✅ [Watchlist] Real Order Placed: ${result.orderId}`);
              // Update DB to executed
              await db.query(
                `UPDATE manual_watchlist SET status = 'EXECUTED', executed_at = NOW(), order_id = $1 WHERE id = $2`,
                [result.orderId, order.id]
              );
            } else {
              console.error(`❌ [Watchlist] Order Failed: ${result.error}`);
              // Reset to pending if failed (e.g. margin issue)
              order.status = 'PENDING'; 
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
  console.log('🎯 Watchlist routes mounted: /api/watchlist');
}
