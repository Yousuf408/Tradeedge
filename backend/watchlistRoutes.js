/* ============================================================
   watchlistRoutes.js — Manual Watchlist & Execution Engine
   ------------------------------------------------------------
   FIX (2026-12-10): /margin now returns REAL Kotak RMS margin.
   Response carries `source`:
     'kotak'       -> real-time broker margin (MIS / MTF / CNC)
     'estimated'   -> paper / non-Kotak broker, fixed leverage
     'kotak_error' -> Kotak failed; success=false + estimate{}
   ============================================================ */

import express from 'express';
import { placeOrder as placeKotakOrder } from './brokers/kotak/Kotak_Orders.js';
import { calculateOrderMargin } from './brokers/kotak/Kotak_Portfolio.js';
import { loginKotak, getKotakSession } from './brokers/kotak/Kotak_Auth.js'; // <-- Added import

const activeWatchlist = new Map(); // Map<userId, Array<order>>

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

  // ─── 1. FETCH WATCHLIST ──────────────────────────────────
  router.get('/list', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { rows } = await db.query(
        `SELECT * FROM manual_watchlist WHERE user_id = $1 ORDER BY created_at DESC`,
        [username]
      );
      
      const pendingOrders = rows.filter(r => r.status === 'PENDING');
      activeWatchlist.set(username, pendingOrders);
      
      res.json({ success: true, data: rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── 2. CHECK EXACT MARGIN (Real-time Kotak RMS) ─────────
  router.post('/margin', auth, async (req, res) => {
    try {
      const username = req.user?.username || req.user?.name || 'admin';
      const { sym, qty, ltp, product, side, token } = req.body;
      
      const { rows } = await db.query('SELECT active_broker FROM users WHERE username = $1', [username]);
      const broker = rows[0]?.active_broker || 'paper';
      
      if (broker === 'kotak') {
        await ensureKotakSession(username, db);

        // `token` is optional. If the frontend doesn't send it,
        // Kotak_Portfolio resolves it from Kotak's OWN scrip master
        // (symbol -> pSymbol). Do NOT reuse watchlist/feed tokens here —
        // they may belong to another broker (e.g. AngelOne tokens differ).
        const marginRes = await calculateOrderMargin(
          username, sym, qty, ltp, product, side || 'B', token || null
        );
        
        if (marginRes.success) {
          const totalValue = Number(ltp) * Number(qty);
          const lev = (totalValue / (marginRes.requiredMargin || 1)).toFixed(1);
          
          return res.json({
            success: true,
            source: 'kotak',                 // ✅ REAL-TIME broker margin
            requiredMargin: marginRes.requiredMargin.toFixed(2),
            availableBalance: marginRes.availableBalance.toFixed(2),
            leverage: lev + 'x',
            rmsValidated: marginRes.rmsValidated,          // false = funds short
            insufficientFunds: marginRes.insufficientFunds.toFixed(2),
            token: marginRes.token
          });
        }

        // Kotak failed → do NOT silently pass fixed margin off as real.
        console.error(`❌ [Watchlist] Real margin failed for ${sym}: ${marginRes.error}`);
        let lev = 1;
        if (product === 'MIS') lev = 5;
        if (product === 'MTF') lev = 3.3;

        return res.json({
          success: false,
          source: 'kotak_error',
          error: marginRes.error,
          estimate: {                        // clearly-labelled approximation
            requiredMargin: ((Number(ltp) * Number(qty)) / lev).toFixed(2),
            availableBalance: '0.00',
            leverage: lev + 'x'
          }
        });
      }

      // Paper trading / non-Kotak broker → approximate, clearly flagged
      let lev = 1;
      if (product === 'MIS') lev = 5;
      if (product === 'MTF') lev = 3.3; // Approx standard MTF leverage
      
      res.json({
        success: true,
        source: 'estimated',                 // ⚠️ NOT real-time
        requiredMargin: ((Number(ltp) * Number(qty)) / lev).toFixed(2),
        availableBalance: "0.00",
        leverage: lev + 'x'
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
              await ensureKotakSession(userId, db); // <-- Auto-login before firing
              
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
              console.log(`📝 [Watchlist] PAPER TRADE: Bought ${order.qty} x ${order.sym} @ ₹${price}`);
              await db.query(
                `UPDATE manual_watchlist SET status = 'EXECUTED', executed_at = NOW(), order_id = 'PAPER' WHERE id = $1`,
                [order.id]
              );
            }
          } catch (e) {
            console.error(`❌ [Watchlist] Error:`, e.message);
            order.status = 'PENDING';
          }

          orders.splice(i, 1);
        }
      }
    }
  };

  app.use('/api/watchlist', router);
  console.log('🎯 Watchlist routes mounted: /api/watchlist (Auto-Login Enabled)');
}
