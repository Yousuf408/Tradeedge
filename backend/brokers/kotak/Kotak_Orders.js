/* ============================================================
   Kotak_Orders.js — Order Execution for Kotak Neo
   ------------------------------------------------------------
   FIX (2026-12-10):
   - modify : /quick/order/vr/modify  (was wrong rule/ms/modify)
   - cancel : /quick/order/cancel     (was wrong rule/ms/cancel)
   - NEW    : getOrderBook() for live status sync
   Docs: github.com/Kotak-Neo/Kotak-Neo -> docs/trading-apis.md
   ============================================================ */

import { getKotakSession } from './Kotak_Auth.js';
import { resolveKotakToken } from './Kotak_Portfolio.js';

// Helper to make Kotak API requests
async function kotakRequest(userId, endpoint, method, payloadJson) {
  const session = getKotakSession(userId);
  if (!session) {
    throw new Error('Kotak session not found or expired. Please login again.');
  }

  const url = `${session.baseUrl}${endpoint}`;
  const headers = {
    'Auth': session.token,
    'Sid': session.sid,
    'neo-fin-key': 'neotradeapi',
    'Content-Type': 'application/x-www-form-urlencoded'
  };

  const options = { method, headers };

  if (method === 'POST' || method === 'PUT') {
    options.body = new URLSearchParams({ jData: JSON.stringify(payloadJson) });
  }

   const res = await fetch(url, options);
  const data = await res.json();

  // Print the exact Kotak error to understand why it failed
  if (data.stat !== 'Ok' && !data.nOrdNo) {
    
    // ✅ FIX: If Kotak says "No Data" (5203), it means the order book is empty.
    if (data.stCode === 5203 || data.errMsg === 'No Data') {
      console.log(`ℹ️ [Kotak] Empty order book (No active orders today).`);
      return { stat: 'Ok', data: [] }; // Return empty array to prevent crashes
    }

    console.error('🔴 Kotak API Rejection:', JSON.stringify(data));
    throw new Error(data.emsg || data.message || data.errMsg || JSON.stringify(data));
  }

  return data;
}

export async function placeOrder(userId, order) {
  try {
    const isBuy = order.side.toUpperCase() === 'BUY';
    
    const validProducts = ['CNC', 'MIS', 'MTF'];
    const product = validProducts.includes(order.product?.toUpperCase()) 
                    ? order.product.toUpperCase() 
                    : 'MIS';

       // ✅ Map our internal LMT/MKT to Kotak's expected L/M
    let kotakType = 'M';
    if (order.type?.toUpperCase() === 'LMT') kotakType = 'L';
    if (order.type?.toUpperCase() === 'SL') kotakType = 'SL';
    if (order.type?.toUpperCase() === 'SL-M') kotakType = 'SL-M';

    const payload = {
      am: order.am || "NO",
      dq: "0",                                 
      es: "nse_cm",                            
      mp: "0",                                 
      pc: product,                             
      pf: "N",                                 
      pr: String(order.price || "0"),          
      pt: kotakType, // ✅ Now sends 'L' for Limit and 'M' for Market
      qt: String(order.qty),                   
      rt: "DAY",                               
      tp: String(order.triggerPrice || "0"),   
      ts: order.sym,                           
      tt: isBuy ? "B" : "S"                    
    };

    const res = await kotakRequest(userId, '/quick/order/rule/ms/place', 'POST', payload);
    console.log(`✅ [Kotak] Order Placed for ${userId}: ${res.nOrdNo} (${order.sym} ${order.side})`);
    
    return { success: true, orderId: res.nOrdNo, raw: res };

  } catch (error) {
    console.error(`❌ [Kotak] Place Order Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

/* ============================================================
   MODIFY — official endpoint /quick/order/vr/modify
   Needs: tk(token), es, ts, tt, pc, pr, pt, qt, tp, vd, dd,
          dq, mp, no(orderNo). Only OPEN orders can be modified.
   ============================================================ */
export async function modifyOrder(userId, order) {
  try {
    const isBuy = String(order.side || 'BUY').toUpperCase() === 'BUY';
    const validProducts = ['CNC', 'MIS', 'MTF'];
    const product = validProducts.includes(order.product?.toUpperCase())
                    ? order.product.toUpperCase()
                    : 'MIS';

    const tok = order.token ? String(order.token) : await resolveKotakToken(order.sym);

    const payload = {
      tk: tok,
      es: 'nse_cm',
      ts: order.sym,
      tt: isBuy ? 'B' : 'S',
      pc: product,
      pr: String(order.price || '0'),
      pt: order.type?.toUpperCase() || 'MKT',
      qt: String(order.qty),
      tp: String(order.triggerPrice || '0'),
      vd: 'DAY',
      dd: 'NA',
      dq: '0',
      mp: '0',
      am: 'NO',
      no: String(order.orderId)
    };

    const res = await kotakRequest(userId, '/quick/order/vr/modify', 'POST', payload);
    console.log(`✅ [Kotak] Order Modified for ${userId}: ${order.orderId}`);
    
    return { success: true, orderId: res.nOrdNo || String(order.orderId), raw: res };

  } catch (error) {
    console.error(`❌ [Kotak] Modify Order Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

/* ============================================================
   CANCEL — official endpoint /quick/order/cancel  { on, am }
   ============================================================ */
export async function cancelOrder(userId, orderId) {
  try {
    const payload = {
      am: "NO",
      on: String(orderId)
    };

    const res = await kotakRequest(userId, '/quick/order/cancel', 'POST', payload);
    console.log(`✅ [Kotak] Order Cancelled for ${userId}: ${orderId}`);
    
    return { success: true, raw: res };

  } catch (error) {
    console.error(`❌ [Kotak] Cancel Order Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

/* ============================================================
   ORDER BOOK — GET /quick/user/orders (live status sync)
   ============================================================ */
export async function getOrderBook(userId) {
  try {
    const data = await kotakRequest(userId, '/quick/user/orders', 'GET');
    const orders = (data.data || []).map(o => ({
      orderId: String(o.nOrdNo),
      status: String(o.ordSt || o.stat || '').toLowerCase(),
      sym: o.trdSym,
      qty: parseInt(o.qty || 0),
      price: parseFloat(o.prc || 0),
      avgPrice: parseFloat(o.avgPrc || 0),
      side: o.trnsTp === 'S' ? 'SELL' : 'BUY',
      rejReason: o.rejRsn || null,
      raw: o
    }));
    return { success: true, orders };
  } catch (error) {
    console.error(`❌ [Kotak] Order Book Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}
