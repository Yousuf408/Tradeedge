/* ============================================================
   watchlist.js — Manual Watchlist Frontend Logic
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

let allStocks = []; 
let livePrices = {}; // Stores latest LTPs from WebSocket

// ─── 1. LOAD STOCK LIST (For Autocomplete) ────────────────
async function loadStockList() {
  try {
    const res = await fetch(`${API}/api/stocks`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    if (res.ok) {
      allStocks = await res.json();
      
      const datalist = $('stockList');
      datalist.innerHTML = allStocks.map(s => 
        `<option value="${s.sym}">${s.sym}</option>`
      ).join('');
    }
  } catch (err) {
    console.error('Failed to load stock list:', err);
  }
}

// ─── 2. FETCH & RENDER WATCHLIST ──────────────────────────
async function loadWatchlist() {
  try {
    const res = await fetch(`${API}/api/watchlist/list`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    
    if (!json.success) throw new Error(json.error);

    const tbody = $('wTbody');
    if (json.data.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding: 40px; color: var(--text-muted);">No orders in watchlist.</td></tr>`;
      return;
    }

    tbody.innerHTML = json.data.map(r => {
      const badgeClass = r.status === 'PENDING' ? 'b-pending' : 'b-executed';
      const currentLtp = livePrices[r.token] || '—';
      
      return `<tr>
        <td><span class="sym">${r.sym}</span></td>
        <td id="ltp-${r.token}" style="font-weight:700">${currentLtp}</td>
        <td class="${r.side === 'BUY' ? 'pos' : 'neg'}" style="font-weight:700">${r.side}</td>
        <td>₹${r.target_price}</td>
        <td>${r.qty}</td>
        <td>${r.product}</td>
        <td><span class="badge ${badgeClass}">${r.status}</span></td>
        <td>
          ${r.status === 'PENDING' ? `<button class="btn btn-danger btn-sm" onclick="deleteOrder(${r.id})">❌ Cancel</button>` : '—'}
        </td>
      </tr>`;
    }).join('');
  } catch (err) {
    console.error('Failed to load watchlist:', err);
  }
}

// ─── 3. CALCULATE MARGIN (Dynamic from Kotak) ─────────────
async function checkMargin() {
  const symInput = $('wSym').value.trim();
  const qty = $('wQty').value;
  const product = $('wProduct').value;
  
  if (!symInput || !qty) { $('marginInfo').style.display = 'none'; return; }
  
  const stock = allStocks.find(s => s.sym === symInput);
  if (!stock) { $('marginInfo').style.display = 'none'; return; }

  // Use live LTP if we have it, otherwise fallback to Target Price input
  const currentLtp = livePrices[stock.token] || $('wPrice').value || 100;

  try {
    const res = await fetch(`${API}/api/watchlist/margin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ 
        sym: stock.sym.includes('-') ? stock.sym : `${stock.sym}-EQ`, 
        qty: qty, 
        ltp: currentLtp, 
        product: product 
      })
    });
    
    const json = await res.json();
    if (json.success) {
      $('marginInfo').style.display = 'flex'; // Show flex container
      $('mLev').innerText = json.leverage;
      $('mReq').innerText = '₹' + json.requiredMargin;
      $('mAvail').innerText = '₹' + json.availableBalance;
      
      // Turn red if available balance is less than required
      if (Number(json.availableBalance) > 0 && Number(json.availableBalance) < Number(json.requiredMargin)) {
        $('mAvail').style.color = 'var(--danger)';
      } else {
        $('mAvail').style.color = 'var(--success)';
      }
    }
  } catch (err) {
    console.error('Margin check failed:', err);
  }
}

// Attach listeners to recalculate margin when you change inputs
$('wSym').addEventListener('change', checkMargin);
$('wQty').addEventListener('input', checkMargin);
$('wProduct').addEventListener('change', checkMargin);

// ─── 4. ADD NEW ORDER ─────────────────────────────────────
async function addOrder() {
  const symInput = $('wSym').value.trim();
  const target_price = $('wPrice').value;
  const qty = $('wQty').value;
  const side = $('wType').value;
  const product = $('wProduct').value;

  if (!symInput || !target_price) {
    alert('Please fill all fields (Symbol, Price).');
    return;
  }

  const stock = allStocks.find(s => s.sym === symInput);
  if (!stock) {
    alert('Invalid Symbol. Please select a stock from the dropdown list.');
    return;
  }

  const kotakSym = stock.sym.includes('-') ? stock.sym : `${stock.sym}-EQ`;
  const angelToken = String(stock.token);

  try {
    const res = await fetch(`${API}/api/watchlist/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ sym: kotakSym, token: angelToken, target_price, qty, side, product })
    });
    const json = await res.json();
    
    if (json.success) {
      $('wSym').value = '';
      $('wPrice').value = '';
      $('wQty').value = '1';
      $('marginInfo').style.display = 'none'; // Hide margin box
      loadWatchlist();
    } else {
      alert('Error: ' + json.error);
    }
  } catch (err) {
    alert('Failed to add order: ' + err.message);
  }
}

// ─── 5. DELETE ORDER ──────────────────────────────────────
async function deleteOrder(id) {
  if (!confirm('Remove this order from watchlist?')) return;
  
  try {
    const res = await fetch(`${API}/api/watchlist/remove`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ id })
    });
    
    if (res.ok) {
      loadWatchlist();
    }
  } catch (err) {
    alert('Failed to remove order: ' + err.message);
  }
}

// ─── 6. LIVE PRICE STREAM (SSE) ───────────────────────────
function connectSSE() {
  const token = getToken();
  if (!token) return;

  const es = new EventSource(`${API}/api/screener/stream?token=${token}`);
  
  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      
      if (data.type === 'ltp' && data.ticks) {
        // Update our local map of prices
        Object.assign(livePrices, data.ticks);
        
        // Instantly update the LTP column for any matching rows
        for (const [tk, price] of Object.entries(data.ticks)) {
          const el = $(`ltp-${tk}`);
          if (el) el.innerText = price;
        }
      }
    } catch (e) {}
  };
}

// ─── 7. INIT ──────────────────────────────────────────────
$('addBtn').addEventListener('click', addOrder);
window.addEventListener('load', () => {
  loadStockList();
  loadWatchlist();
  connectSSE();
});
