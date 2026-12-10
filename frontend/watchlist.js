/* ============================================================
   watchlist.js — Manual Watchlist Frontend Logic (Auto-Search)
   ============================================================ */

const API = '';
const getToken = () => {
  try {
    if (window.parent && typeof window.parent.getToken === 'function') {
      const pToken = window.parent.getToken();
      if (pToken && pToken !== 'undefined') return pToken;
    }
  } catch (e) {}
  
  // Wildcard search for the token in localStorage
  const keys = ['ta_token', 'token', 'jwt', 'auth_token', 'access_token', 'ta_auth', 'ta_auth_token'];
  for (let k of keys) {
    const val = localStorage.getItem(k);
    if (val && val.length > 20 && val !== 'undefined' && val !== 'null') return val;
  }
  return '';
};

const $ = id => document.getElementById(id);

let allStocks = []; // To hold the JSON data

// ─── 1. LOAD STOCK LIST (For Autocomplete) ────────────────
async function loadStockList() {
  try {
    const res = await fetch(`${API}/api/stocks`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    if (res.ok) {
      allStocks = await res.json();
      
      // Populate the datalist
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
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding: 40px; color: var(--text-muted);">No pending orders in watchlist.</td></tr>`;
      return;
    }

    tbody.innerHTML = json.data.map(r => {
      const badgeClass = r.status === 'PENDING' ? 'b-pending' : 'b-executed';
      return `<tr>
        <td><span class="sym">${r.sym}</span></td>
        <td class="${r.side === 'BUY' ? 'pos' : 'neg'}" style="font-weight:700">${r.side}</td>
        <td>₹${r.target_price}</td>
        <td>${r.qty}</td>
        <td>${r.product}</td>
        <td><span class="badge ${badgeClass}">${r.status}</span></td>
        <td>
          <button class="btn btn-danger btn-sm" onclick="deleteOrder(${r.id})">❌ Cancel</button>
        </td>
      </tr>`;
    }).join('');
  } catch (err) {
    console.error('Failed to load watchlist:', err);
  }
}

// ─── 3. ADD NEW ORDER ─────────────────────────────────────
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

  // Find the stock in our JSON list to get the correct Token & Trading Symbol
  const stock = allStocks.find(s => s.sym === symInput);
  
  if (!stock) {
    alert('Invalid Symbol. Please select a stock from the dropdown list.');
    return;
  }

  // For Kotak, we need the symbol with -EQ (e.g., TCS-EQ)
  // If it already has -EQ, use it, otherwise add it.
  const kotakSym = stock.sym.includes('-') ? stock.sym : `${stock.sym}-EQ`;
  const angelToken = String(stock.token);

  try {
    const res = await fetch(`${API}/api/watchlist/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ 
        sym: kotakSym, 
        token: angelToken, 
        target_price, 
        qty, 
        side, 
        product 
      })
    });
    const json = await res.json();
    
    if (json.success) {
      $('wSym').value = '';
      $('wPrice').value = '';
      $('wQty').value = '1';
      loadWatchlist();
    } else {
      alert('Error: ' + json.error);
    }
  } catch (err) {
    alert('Failed to add order: ' + err.message);
  }
}

// ─── 4. DELETE ORDER ──────────────────────────────────────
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

// ─── 5. INIT ──────────────────────────────────────────────
$('addBtn').addEventListener('click', addOrder);
window.addEventListener('load', () => {
  loadStockList();  // Load autocomplete data
  loadWatchlist();  // Load pending orders
});
