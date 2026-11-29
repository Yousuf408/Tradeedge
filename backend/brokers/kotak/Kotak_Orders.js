/* ============================================================
   Kotak_Orders.js — Order Execution for Kotak Neo
   ============================================================ */

import { getKotakSession } from './Kotak_Auth.js';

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

    const payload = {
      am: order.am || "NO",                    // <-- FIXED: Accepts AMO flag
      dq: "0",                                 
      es: "nse_cm",                            
      mp: "0",                                 
      pc: product,                             
      pf: "N",                                 
      pr: String(order.price || "0"),          
      pt: order.type?.toUpperCase() || "MKT",  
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

export async function modifyOrder(userId, order) {
  try {
    const payload = {
      am: "NO",
      no: String(order.orderId),               
      pr: String(order.price || "0"),          
      pt: order.type?.toUpperCase() || "MKT",  
      qt: String(order.qty),                   
      rt: "DAY",                               
      tp: String(order.triggerPrice || "0"),   
      vd: "DAY"                                
    };

    const res = await kotakRequest(userId, '/quick/order/rule/ms/modify', 'POST', payload);
    console.log(`✅ [Kotak] Order Modified for ${userId}: ${order.orderId}`);
    
    return { success: true, raw: res };

  } catch (error) {
    console.error(`❌ [Kotak] Modify Order Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

export async function cancelOrder(userId, orderId) {
  try {
    const payload = {
      am: "NO",
      no: String(orderId)
    };

    const res = await kotakRequest(userId, '/quick/order/rule/ms/cancel', 'POST', payload);
    console.log(`✅ [Kotak] Order Cancelled for ${userId}: ${orderId}`);
    
    return { success: true, raw: res };

  } catch (error) {
    console.error(`❌ [Kotak] Cancel Order Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}
