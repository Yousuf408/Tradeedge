/* ============================================================
   portfolio.js — Multi-Broker Portfolio Frontend Logic
   ============================================================ */

const API = '';
const getToken = () => {
  try {
    if (window.parent && typeof window.parent.getToken === 'function') {
      const pToken = window.parent.getToken();
      if (pToken && pToken !== 'undefined') return pToken;
    }
  } catch (e) {}
  const keys = ['ta_token', 'token', 'jwt', 'auth_token', 'access_token', 'ta_auth', 'ta_auth_token'];
  for (let k of keys) {
    const val = localStorage.getItem(k);
    if (val && val.length > 20 && val !== 'undefined' && val !== 'null') return val;
  }
  return '';
};

const $ = id => document.getElementById(id);
const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

let livePrices = {};
let currentPositions = [];
let currentHoldings = [];
let activeBroker = '';

// ─── 1. TAB SWITCHING ─────────────────────────────────────
function switchTab(tab) {
  if (tab === 'pos') {
    $('tabPos').classList.add('active');
    $('tabHold').classList.remove('active');
    $('sectionPos').style.display = 'block';
    $('sectionHold').style.display = 'none';
  } else {
    $('tabHold').classList.add('active');
    $('tabPos').classList.remove('active');
    $('sectionHold').style.display = 'block';
    $('sectionPos').style.display = 'none';
  }
}

// ─── 2. FETCH PORTFOLIO DATA ──────────────────────────────
async function loadPortfolio() {
  try {
    // ✅ FIXED URL: Added /watchlist/ to the path
    const res = await fetch(`${API}/api/watchlist/portfolio/data`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    
    if (!json.success) throw new Error(json.error);
     
    activeBroker = json.broker || 'Broker';
    $('pBrokerName').innerText = activeBroker.toUpperCase();

    currentPositions = json.positions || [];
    currentHoldings = json.holdings || [];

    renderPositions();
    renderHoldings();
  } catch (err) {
    console.error('Failed to load portfolio:', err);
  }
}

// ─── 3. RENDER TABLES ─────────────────────────────────────
function renderPositions() {
  const tbody = $('posTbody');
  if (currentPositions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding: 40px; color: var(--text-muted);">No open positions.</td></tr>`;
    $('pPosCount').innerText = '0';
    return;
  }

  let totalPnl = 0;
  tbody.innerHTML = currentPositions.map(p => {
    const ltp = livePrices[p.token] || p.ltp || 0;
    // If LTP updated, recalculate PnL (simple approximation based on qty)
    const pnl = (ltp && p.avgPrice) ? (ltp - p.avgPrice) * p.qty : (p.pnl || 0);
    totalPnl += pnl;
    const pnlClass = pnl >= 0 ? 'pos' : 'neg';

    return `<tr>
      <td><span class="sym">${p.sym}</span></td>
      <td>${p.product || 'MIS'}</td>
      <td style="font-weight:600">${p.qty}</td>
      <td>${inr(p.avgPrice)}</td>
      <td id="ltp-pos-${p.token}" style="font-weight:600">${inr(ltp)}</td>
      <td class="${pnlClass}" style="font-weight:700">${inr(pnl)}</td>
      <td><button class="btn btn-danger" onclick="exitPosition('${p.sym}', '${p.qty}')">Exit</button></td>
    </tr>`;
  }).join('');

  $('pPosCount').innerText = currentPositions.length;
  updateTotalPnl();
}

function renderHoldings() {
  const tbody = $('holdTbody');
  if (currentHoldings.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 40px; color: var(--text-muted);">No delivery holdings.</td></tr>`;
    $('pHoldCount').innerText = '0';
    return;
  }

  tbody.innerHTML = currentHoldings.map(h => {
    const ltp = livePrices[h.token] || h.ltp || 0;
    const pnl = (ltp && h.avgPrice) ? (ltp - h.avgPrice) * h.qty : (h.pnl || 0);
    const pnlClass = pnl >= 0 ? 'pos' : 'neg';

    return `<tr>
      <td><span class="sym">${h.sym}</span></td>
      <td style="font-weight:600">${h.qty}</td>
      <td>${inr(h.avgPrice)}</td>
      <td id="ltp-hold-${h.token}" style="font-weight:600">${inr(ltp)}</td>
      <td class="${pnlClass}" style="font-weight:700">${inr(pnl)}</td>
    </tr>`;
  }).join('');

  $('pHoldCount').innerText = currentHoldings.length;
}

function updateTotalPnl() {
  let total = 0;
  // Combine Pos PnL + Hold PnL for the summary strip
  currentPositions.forEach(p => {
    const ltp = livePrices[p.token] || p.ltp || 0;
    total += (ltp && p.avgPrice) ? (ltp - p.avgPrice) * p.qty : (p.pnl || 0);
  });
  currentHoldings.forEach(h => {
    const ltp = livePrices[h.token] || h.ltp || 0;
    total += (ltp && h.avgPrice) ? (ltp - h.avgPrice) * h.qty : (h.pnl || 0);
  });

  const el = $('pTotalPnl');
  el.innerText = inr(total);
  el.className = total >= 0 ? 'pos' : 'neg';
}

// ─── 4. LIVE PRICE STREAM (SSE) ───────────────────────────
function connectSSE() {
  const token = getToken();
  if (!token) return;

  const es = new EventSource(`${API}/api/screener/stream?token=${token}`);
  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'ltp' && data.ticks) {
        Object.assign(livePrices, data.ticks);
        
        // Update LTP columns instantly without reloading the whole table
        for (const [tk, price] of Object.entries(data.ticks)) {
          const posEl = $(`ltp-pos-${tk}`);
          if (posEl) posEl.innerText = inr(price);
          
          const holdEl = $(`ltp-hold-${tk}`);
          if (holdEl) holdEl.innerText = inr(price);
        }
        updateTotalPnl();
      }
    } catch (e) {}
  };
}

// ─── 5. ACTION HANDLERS ───────────────────────────────────
function exitPosition(sym, qty) {
  if (!confirm(`Are you sure you want to square off ${sym}?`)) return;
  // Note: We will wire this to the backend order placement route in the next step
  alert(`Order placement to square off ${sym} will be wired in the next step.`);
}

// ─── 6. INIT ──────────────────────────────────────────────
window.addEventListener('load', () => {
  loadPortfolio();
  connectSSE();
});
