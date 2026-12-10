/* ============================================================
   Kotak_Portfolio.js — Margins, Positions & Holdings for Kotak
   ============================================================ */

import { getKotakSession } from './Kotak_Auth.js';

// Helper for GET requests
async function kotakGet(userId, endpoint) {
  const session = getKotakSession(userId);
  if (!session) {
    throw new Error('Kotak session not found or expired. Please login again.');
  }

  const url = `${session.baseUrl}${endpoint}`;
  const headers = {
    'Auth': session.token,
    'Sid': session.sid,
    'neo-fin-key': 'neotradeapi'
  };

  const res = await fetch(url, { method: 'GET', headers });
  const data = await res.json();

  if (data.stat !== 'Ok') {
    throw new Error(data.emsg || data.message || 'Failed to fetch data');
  }

  return data;
}

export async function getMargins(userId) {
  try {
    const data = await kotakGet(userId, '/quick/user/limits');
    const limits = Array.isArray(data.data) ? data.data[0] : data.data;
    
    return {
      success: true,
      availableCash: parseFloat(limits?.Net || 0),
      collateral: parseFloat(limits?.CollateralValue || 0),
      raw: limits
    };
  } catch (error) {
    console.error(`❌ [Kotak] Fetch Margins Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}

export async function getPositions(userId) {
  try {
    const data = await kotakGet(userId, '/quick/user/positions');
    const positions = (data.data || []).map(p => ({
      sym: p.trdSym,
      qty: parseInt(p.netQty),
      avgPrice: parseFloat(p.avgPrc),
      ltp: parseFloat(p.ltp),
      pnl: parseFloat(p.upl || 0),
      product: p.prod,
      raw: p
    }));
    return { success: true, positions };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

export async function getHoldings(userId) {
  try {
    const data = await kotakGet(userId, '/quick/user/holdings');
    const holdings = (data.data || []).map(h => ({
      sym: h.trdSym,
      qty: parseInt(h.qty),
      avgPrice: parseFloat(h.avgPrc),
      ltp: parseFloat(h.ltp),
      pnl: parseFloat(h.upl || 0),
      raw: h
    }));
    return { success: true, holdings };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/* ============================================================
   Calculate Exact Margin from Kotak (Fixed JSON parsing)
   ============================================================ */
export async function calculateOrderMargin(userId, sym, qty, price, product) {
  try {
    const session = getKotakSession(userId);
    if (!session) throw new Error('Kotak session not found. Please login again.');

    const payload = {
      am: "NO", dq: "0", es: "nse_cm", mp: "0", pc: product, pf: "N",
      pr: String(price), pt: "LMT", qt: String(qty), rt: "DAY",
      tp: "0", ts: sym, tt: "B"
    };

    // FIX: Remove trailing slash from baseUrl to prevent 404
    const cleanBaseUrl = session.baseUrl.replace(/\/$/, '');
    const url = `${cleanBaseUrl}/quick/order/margin`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Auth': session.token, 'Sid': session.sid,
        'neo-fin-key': 'neotradeapi', 'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ jData: JSON.stringify(payload) })
    });
    
    const rawText = await res.text();
    
    // Check if Kotak returned a 404 HTML page
    if (rawText.includes('404 page not found')) {
      throw new Error('Kotak API 404: Endpoint not found');
    }
    
    const jsonStart = rawText.indexOf('{');
    const jsonEnd = rawText.lastIndexOf('}');
    
    if (jsonStart === -1 || jsonEnd === -1) {
      throw new Error(`Invalid response: ${rawText.substring(0, 50)}`);
    }
    
    const cleanJson = rawText.substring(jsonStart, jsonEnd + 1);
    const data = JSON.parse(cleanJson);
    
    if (data.stat === 'Ok' && data.data) {
      return { 
        success: true, 
        requiredMargin: parseFloat(data.data.reqdMargin || 0),
        availableBalance: parseFloat(data.data.availMargin || 0)
      };
    }
    throw new Error(data.emsg || 'Margin calc failed from Kotak');
  } catch (error) {
    console.error(`❌ [Kotak] Margin Calc Failed for ${userId}:`, error.message);
    return { success: false, error: error.message };
  }
}
