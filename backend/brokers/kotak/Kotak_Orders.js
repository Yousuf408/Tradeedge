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

/* v12.1 — two silent failures fixed here:
   1. `await res.json()` on Kotak's block page (503/303 + HTML, often an EMPTY
      body) threw "Unexpected end of JSON input", so an order rejection was
      indistinguishable from an edge block — and the caller's only clue was a
      log line. Now the HTTP status + content-type ride along on the error.
   2. no timeout at all: a hung socket inside an order path blocks the whole
      tick processor (undici has no default request timeout). Same
      Connection: close + AbortSignal that fixed Kotak_Portfolio (v7).
   Nothing about the payload/endpoints changed. */
const ORDER_TIMEOUT_MS = Math.max(3000, parseInt(process.env.KOTAK_ORDER_TIMEOUT_MS || '15000', 10) || 15000);

async function readOrderResponse(res, label) {
  const ctype = String(res.headers?.get?.('content-type') || '');
  const raw = (await res.text().catch(() => '')) || '';
  const head = raw.trim().replace(/\s+/g, ' ').slice(0, 160);
  const jsonStart = raw.search(/[{[]/);
  if (jsonStart !== -1) {
    try { return JSON.parse(raw.slice(jsonStart, Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']')) + 1)); }
    catch { /* fall through to the typed error below */ }
  }
  const e = new Error(`${label} → HTTP ${res.status} ${ctype.split(';')[0] || 'no-ctype'}: ${head || 'empty body'}`);
  e.httpStatus = res.status;
  e.blockedByWaf = res.status === 303 || res.status === 403 || res.status === 429 || res.status >= 500;
  if (res.status === 401 || res.status === 403) e.sessionExpired = true;   // let the caller re-login once
  throw e;
}

// Helper to make Kotak API requests
async function kotakRequest(userId, endpoint, method, payloadJson) {
  const session = getKotakSession(userId);
  if (!session) {
    const e = new Error('Kotak session not found or expired. Please login again.');
    e.sessionExpired = true;   // v12.1: typed, so callers stop guessing from a string
    throw e;
  }

  const url = `${session.baseUrl}${endpoint}`;
  const headers = {
    'accept': 'application/json',
    'Auth': session.token,
    'Sid': session.sid,
    'neo-fin-key': 'neotradeapi',
    'Content-Type': 'application/x-www-form-urlencoded',
    'Connection': 'close'
  };

  const options = { method, headers, signal: AbortSignal.timeout(ORDER_TIMEOUT_MS) };

  if (method === 'POST' || method === 'PUT') {
    options.body = new URLSearchParams({ jData: JSON.stringify(payloadJson) });
  }

   const res = await fetch(url, options);
  const data = await readOrderResponse(res, `Kotak ${method} ${endpoint}`);

  // Print the exact Kotak error to understand why it failed
  if (data.stat !== 'Ok' && !data.nOrdNo) {
    
    // ✅ FIX: If Kotak says "No Data" (5203), it means the order book is empty.
    if (data.stCode === 5203 || data.errMsg === 'No Data') {
      console.log(`ℹ️ [Kotak] Empty order book (No active orders today).`);
      return { stat: 'Ok', data: [] }; // Return empty array to prevent crashes
    }

    // stCode 1002/1003/1103 = dead session, not a rejection (same rule as Kotak_Portfolio)
    if (res.status === 401 || [1002, 1003, 1103].includes(Number(data.stCode))) {
      const e = new Error(data.emsg || `Kotak session invalid (stCode ${data.stCode})`);
      e.sessionExpired = true;
      e.httpStatus = res.status;
      throw e;
    }

    console.error('🔴 Kotak API Rejection:', JSON.stringify(data));
    const e = new Error(data.emsg || data.message || data.errMsg || JSON.stringify(data));
    e.httpStatus = res.status;
    throw e;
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
    console.error(`❌ [Kotak] Place Order Failed for ${userId}:`, error.httpStatus ? `HTTP ${error.httpStatus}` : '', error.message);
    return { success: false, error: error.message, httpStatus: error.httpStatus ?? null, sessionExpired: !!error.sessionExpired };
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
    console.error(`❌ [Kotak] Modify Order Failed for ${userId}:`, error.httpStatus ? `HTTP ${error.httpStatus}` : '', error.message);
    return { success: false, error: error.message, httpStatus: error.httpStatus ?? null, sessionExpired: !!error.sessionExpired };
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
    console.error(`❌ [Kotak] Cancel Order Failed for ${userId}:`, error.httpStatus ? `HTTP ${error.httpStatus}` : '', error.message);
    return { success: false, error: error.message, httpStatus: error.httpStatus ?? null, sessionExpired: !!error.sessionExpired };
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
    console.error(`❌ [Kotak] Order Book Failed for ${userId}:`, error.httpStatus ? `HTTP ${error.httpStatus}` : '', error.message);
    return { success: false, error: error.message, httpStatus: error.httpStatus ?? null, sessionExpired: !!error.sessionExpired };
  }
}
