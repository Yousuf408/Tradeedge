/* ============================================================
   watchlistRoutes.js — Manual Watchlist & Execution Engine
   ============================================================ */

import express from 'express';
import { placeOrder as placeKotakOrder } from './brokers/kotak/Kotak_Orders.js';
import { calculateOrderMargin } from './brokers/kotak/Kotak_Portfolio.js';

const activeWatchlist = new Map(); // Map<userId, Array<order>>

export function registerWatchlistRoutes(app, deps) {
  const { db, auth } = deps;
  const router = express.Router();

  // ─── 1. FETCH WATCHLIST (SHOW ALL, NOT JUST PENDING) ──────
  router.get('/list', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { rows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE user_id = $1 ORDER BY created_at DESC`,
        [username]
      );
      
      // Update in-memory cache only for PENDING orders (for auto-execution)
      const pendingOrders = rows.filter(r => r.status === 'PENDING');
      activeWatchlist.set(username, pendingOrders);
      
      res.json({ success: true, data: rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 2. CHECK EXACT MARGIN FROM KOTAK ──────────────────────
  router.post('/margin', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { sym, qty, ltp, product } = req.body;
      
      const { rows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [username]);
      const broker = rows[0]?.active_broker || 'paper';
      
      if (broker === 'kotak') {
        // Ask Kotak API for exact margin
        const marginRes = await calculateOrderMargin(username, sym, qty, ltp, product);
        if (marginRes.success) {
          // Calculate leverage dynamically based on Kotak's response
          const totalValue = Number(ltp) * Number(qty);
          const lev = (totalValue / (marginRes.requiredMargin || 1)).toFixed(1);
          
          return res.json({ 
            success: true, 
            requiredMargin: marginRes.requiredMargin.toFixed(2),
            availableBalance: marginRes.availableBalance.toFixed(2),
            leverage: lev + 'x'
          });
        }
      }

      // Fallback for Paper trading (if broker is not Kotak)
      const leverage = product === 'MIS' ? 5 : 1; 
      res.json({ 
        success: true, 
        requiredMargin: ((Number(ltp) * Number(qty)) / leverage).toFixed(2),
        availableBalance: "0.00",
        leverage: leverage + 'x'
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 3. ADD TO WATCHLIST ──────────────────────────────────
  router.post('/add', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { sym, token, target_price, qty, side, product } = req.body;

      if (!sym || !token || !target_price || !qty) {
        return res.status(400).json({ success: false, error: 'Missing fields' });
      }

      const { rows } = await db.query(
        `INSERT INTO manual_watchlist (user_id, sym, token, target_price, qty, side, product)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [username, sym, token, target_price, qty, side || 'BUY', product || 'MTF']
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

  // ─── 4. REMOVE FROM WATCHLIST ─────────────────────────────
  router.post('/remove', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { id } = req.body;
      
      await db.query(`DELETE FROM manual_watchlist WHERE id = $1 AND user_id = $2`, [id, username]);
      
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

  // ─── 5. LIVE TICK PROCESSOR (AUTO-EXECUTION) ──────────────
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
            const { rows: userRows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [userId]);
            const broker = userRows[0]?.active_broker || 'paper';

            if (broker === 'kotak') {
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
