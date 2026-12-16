/* ============================================================
   watchlist.js — Manual Watchlist Frontend Logic
   v3: budget bifurcation, modify modal, budget strip, status sync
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
const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
const moneyOrDash = (v, row) =>
  (v == null || (Number(v) === 0 && row && row.status === 'PENDING')) ? '—' : inr(v);
const inr2 = n => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

let allStocks = []; 
let livePrices = {}; // Stores latest LTPs from WebSocket
const PRICE_CACHE_KEY = 'wl_last_prices_v1';
let lastSeenPrices = {};   // token → last known LTP (survives reload: shows last close when WS is offline)
try { lastSeenPrices = JSON.parse(localStorage.getItem(PRICE_CACHE_KEY) || '{}'); } catch (e) { lastSeenPrices = {}; }
let priceDir = {};         // token → 'up' | 'down' for tick-over-tick coloring
let persistTimer = null;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try { localStorage.setItem(PRICE_CACHE_KEY, JSON.stringify(lastSeenPrices)); } catch (e) {}
  }, 2000);
}
const fmtPrice = n => Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
let lastRows = [];   // Last loaded watchlist rows (for edit modal)
let editingId = null;

// ─── 1. LOAD STOCK LIST (For Autocomplete) ────────────────
// STEP 2 (2026-12-16): search now covers the dynamic universe too.
//   /api/stocks/all = core Nifty 500 (dyn:false) + ~2405 catalog symbols (dyn:true).
//   dyn:true symbols are LIVE-LTP-ONLY: no candles, no VWAP, no screener entry —
//   they exist so a user can search a scrip and buy it straight away.
//   Falls back to /api/stocks if the backend is not deployed yet (safe rollback).
async function loadStockList() {
  try {
    const headers = { Authorization: 'Bearer ' + getToken() };
    let res = await fetch(`${API}/api/stocks/all`, { headers });
    if (!res.ok) res = await fetch(`${API}/api/stocks`, { headers });
    if (!res.ok) return;

    const list = await res.json();

    // one row per symbol, core wins if a symbol ever appears in both lists
    const seen = new Set();
    allStocks = list
      .slice()
      .sort((a, b) => (a.dyn === b.dyn ? 0 : a.dyn ? 1 : -1))
      .filter(s => {
        const k = String(s.sym || '').toUpperCase().trim();
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      });

    $('stockList').innerHTML = allStocks.map(s =>
      `<option value="${s.sym}">${s.sym}${s.dyn ? '  •  live price only' : '  ·  ' + (s.sector || 'CORE')}</option>`
    ).join('');

    console.log(`🌐 Search universe: ${allStocks.filter(s => !s.dyn).length} core + ${allStocks.filter(s => s.dyn).length} dynamic`);
  } catch (err) {
    console.error('Failed to load stock list:', err);
  }
}

// ─── 2. FETCH & RENDER WATCHLIST ──────────────────────────
function badgeFor(status) {
  if (status === 'PENDING') return 'b-pending';
  if (status === 'REJECTED' || status === 'CANCELLED' || status === 'SKIPPED') return 'b-rejected';
  if (status === 'OPEN') return 'b-open';
  return 'b-executed'; // EXECUTED / FILLED
}

async function loadWatchlist() {
  try {
    const res = await fetch(`${API}/api/watchlist/list`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    
    if (!json.success) throw new Error(json.error);

    // ✅ Strict Date Filtering (Local Timezone YYYY-MM-DD)
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    
    const displayData = json.data.filter(r => {
      // ✅ REJECTED / SKIPPED: hidden permanently
      if (r.status === 'REJECTED' || r.status === 'SKIPPED') return false;
      // CANCELLED: only today's visible (older ones hidden, as before)
      if (r.status === 'CANCELLED') {
        const orderDate = new Date(r.created_at);
        const orderStr = `${orderDate.getFullYear()}-${String(orderDate.getMonth() + 1).padStart(2, '0')}-${String(orderDate.getDate()).padStart(2, '0')}`;
        return orderStr >= todayStr;
      }
      return true;
    });

    lastRows = displayData; // Update memory with only visible rows

    const tbody = $('wTbody');
    if (displayData.length === 0) {
       tbody.innerHTML = `<tr><td colspan="11" style="text-align:center; padding: 40px; color: var(--text-muted);">No orders in watchlist.</td></tr>`;
      return;
    }

    tbody.innerHTML = displayData.map(r => {
      // LTP: live tick → else last seen price (cached close) → else dash
      const p = livePrices[r.token] ?? lastSeenPrices[r.token];
      const dir = priceDir[r.token];
      const ltpColor = dir === 'up' ? 'var(--success)' : dir === 'down' ? 'var(--danger)' : '';
      const currentLtp = p == null ? '—' : (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + fmtPrice(p);
      const title = r.rej_reason ? ` title="${r.rej_reason}"` : (r.fill_price ? ` title="Filled @ ₹${r.fill_price}"` : '');
      
      // ✅ Note rendering below Symbol
      const noteHtml = r.note ? `<div style="font-size: 10px; color: var(--text-muted); margin-top: 4px; max-width: 150px; white-space: normal;">📝 ${r.note}</div>` : '';

      return `<tr>
        <td><span class="sym">${r.sym}</span>${noteHtml}</td>
        <td id="ltp-${r.token}" style="font-weight:700${ltpColor ? '; color:' + ltpColor : ''}">${currentLtp}</td>
        <td class="${r.side === 'BUY' ? 'pos' : 'neg'}" style="font-weight:700">${r.side}</td>
        <td>₹${r.target_price}</td>
        <td>${r.qty}</td>
        <td>${r.product}</td>
        <td style="font-weight:600">${moneyOrDash(r.user_margin, r)}</td>
        <td style="font-weight:600; color: var(--brand)">${moneyOrDash(r.broker_margin, r)}</td>
        <td style="font-weight:600">${inr(r.total_value)}</td>
        <td>
          <span class="badge ${badgeFor(r.status)}"${title}>${r.status}</span>
          ${(r.status === 'SKIPPED' || r.status === 'REJECTED') && r.rej_reason 
            ? `<div style="font-size: 10px; color: var(--danger); margin-top: 4px; max-width: 120px; white-space: normal; line-height: 1.2;">${r.rej_reason}</div>` 
            : ''}
        </td>
        <td style="white-space:nowrap">
          ${r.status === 'PENDING'
            ? `<button class="btn btn-edit btn-sm" onclick="openEdit(${r.id})">✏️ Edit</button>
               <button class="btn btn-danger btn-sm" onclick="deleteOrder(${r.id})">❌</button>`
            : '—'}
        </td>
      </tr>`;
    }).join('');
  } catch (err) {
    console.error('Failed to load watchlist:', err);
  }
}

// ─── 3. CALCULATE MARGIN (Dynamic from Kotak) ─────────────
let marginRetryTimer = null;

function renderMarginBox(json) {
  clearTimeout(marginRetryTimer);

  if (json.success && json.source === 'kotak') {
    $('marginInfo').style.display = 'flex';
    $('mLev').innerText = json.leverage;
    $('mUser').innerText = inr2(json.userMargin);
    $('mBroker').innerText = inr2(json.brokerMargin);
    $('mTotal').innerText = inr2(json.totalValue);
    $('mAvail').innerText = inr2(json.availableBalance);

    const src = $('mSrc');
    src.innerText = 'LIVE'; src.className = 'badge b-executed';

    if (Number(json.availableBalance) > 0 && Number(json.availableBalance) < Number(json.userMargin)) {
      $('mAvail').style.color = 'var(--danger)';
    } else {
      $('mAvail').style.color = 'var(--success)';
    }
    return;
  }

  // ❌ No real margin → honest error state + auto retry
  $('marginInfo').style.display = 'flex';
  const src = $('mSrc');
  src.innerText = 'ERR'; src.className = 'badge b-rejected';
  $('mLev').innerText = '—';
  $('mUser').innerText = '—';
  $('mBroker').innerText = '—';
  $('mTotal').innerText = json.totalValue != null ? inr2(json.totalValue) : '—';
  $('mAvail').innerText = '—';
  $('mAvail').style.color = 'var(--text-muted)';
  console.warn('Real margin unavailable:', json.error || json.source);
  if (json.retry) marginRetryTimer = setTimeout(checkMargin, 5000);
}

async function checkMargin() {
  const symInput = $('wSym').value.trim();
  const qty = $('wQty').value;
  const product = $('wProduct').value;
  
  if (!symInput || !qty) { $('marginInfo').style.display = 'none'; return; }
  
  const stock = allStocks.find(s => s.sym === symInput);
  if (!stock) { $('marginInfo').style.display = 'none'; return; }

  const currentLtp = livePrices[stock.token] || lastSeenPrices[stock.token] || $('wPrice').value || 100;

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
        product: product,
        side: $('wType').value
      })
    });
    
    const json = await res.json();
    renderMarginBox(json);
    if (!json.success && json.error) console.warn('Real margin unavailable (auto-retry):', json.error);
  } catch (err) {
    console.error('Margin check failed:', err);
  }
}

// Attach listeners to recalculate margin when you change inputs
$('wSym').addEventListener('change', checkMargin);
$('wQty').addEventListener('input', checkMargin);
$('wProduct').addEventListener('change', checkMargin);
$('wPrice').addEventListener('input', checkMargin);
$('wType').addEventListener('change', checkMargin);

// ─── 4. ADD NEW ORDER ─────────────────────────────────────
async function addOrder() {
  const symInput = $('wSym').value.trim();
  const target_price = $('wPrice').value;
  const qty = $('wQty').value;
  const side = $('wType').value;
  const product = $('wProduct').value;
  const note = $('wNote') ? $('wNote').value.trim() : ''; // ✅ Capture Note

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
      body: JSON.stringify({ sym: kotakSym, token: angelToken, target_price, qty, side, product, note }) // ✅ Send Note
    });
    const json = await res.json();
    
    // STEP 8: if this was a dynamic (non-Nifty 500) symbol and the live feed
    // could not be subscribed (quota full / WS down), tell the user instead of
    // showing a dead ₹— in the LTP column.
    if (json.dynFeed && json.dynFeed.ok === false) {
      console.warn('⚠️ Live feed not subscribed:', json.dynFeed.reason);
      alert(`Order saved, but live price is unavailable for ${symInput} right now.\n\n${json.dynFeed.reason || 'Feed quota full or WebSocket offline.'}`);
    }

    if (json.success) {
      $('wSym').value = '';
      $('wPrice').value = '';
      $('wQty').value = '1';
      if ($('wNote')) $('wNote').value = ''; // ✅ Clear Note
      $('marginInfo').style.display = 'none'; 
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

// ─── 5b. MODIFY ORDER (modal + live margin re-check) ──────
function openEdit(id) {
  const row = lastRows.find(r => r.id === id);
  if (!row) return;
  editingId = id;

  $('eSym').innerText = row.sym;
  $('ePrice').value = row.target_price;
  $('eQty').value = row.qty;
  $('eSide').value = row.side;
  $('eProduct').value = row.product;
  if ($('eNote')) $('eNote').value = row.note || ''; // ✅ Populate Note
  $('eUser').innerText = row.user_margin == null ? '—' : inr2(row.user_margin);
  $('eBroker').innerText = row.broker_margin == null ? '—' : inr2(row.broker_margin);
  $('eTotal').innerText = inr2(row.total_value);
  $('eWarn').style.display = 'none';
  $('editModal').style.display = 'flex';
  previewEditMargin();
}

function closeEdit() {
  editingId = null;
  $('editModal').style.display = 'none';
}

let editMarginTimer = null;
function previewEditMargin() {
  clearTimeout(editMarginTimer);
  editMarginTimer = setTimeout(async () => {
    const row = lastRows.find(r => r.id === editingId);
    if (!row) return;
    const qty = $('eQty').value || row.qty;
    const price = $('ePrice').value || row.target_price;
    try {
      const res = await fetch(`${API}/api/watchlist/margin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
        body: JSON.stringify({ sym: row.sym, qty, ltp: price, product: $('eProduct').value, side: $('eSide').value })
      });
      const json = await res.json();
      if (!json.success) {
        $('eUser').innerText = '—';
        $('eBroker').innerText = '—';
        $('eTotal').innerText = json.totalValue != null ? inr2(json.totalValue) : '—';
        $('eWarn').style.display = 'none';
        return;
      }
      $('eUser').innerText = inr2(json.userMargin);
      $('eBroker').innerText = inr2(json.brokerMargin);
      $('eTotal').innerText = inr2(json.totalValue);
      $('eWarn').style.display = json.rmsValidated === false ? 'block' : 'none';
    } catch (e) { console.error('Edit margin preview failed:', e); }
  }, 400);
}

async function saveEdit() {
  if (!editingId) return;
  $('eSaveBtn').disabled = true;
  try {
    const res = await fetch(`${API}/api/watchlist/modify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({
        id: editingId,
        target_price: $('ePrice').value,
        qty: $('eQty').value,
        side: $('eSide').value,
        product: $('eProduct').value,
        note: $('eNote') ? $('eNote').value.trim() : undefined // ✅ Send Note
      })
    });
    const json = await res.json();
    if (json.success) {
      closeEdit();
      loadWatchlist();
    } else {
      alert('Modify failed: ' + json.error);
    }
  } catch (err) {
    alert('Modify failed: ' + err.message);
  } finally {
    $('eSaveBtn').disabled = false;
  }
}

['ePrice', 'eQty', 'eSide', 'eProduct'].forEach(id =>
  $(id).addEventListener('input', previewEditMargin));

// ─── 5c. LIVE STATUS SYNC ─────────────────────────────────
async function syncStatus() {
  try {
    const res = await fetch(`${API}/api/watchlist/sync-status`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    if (json.success && json.updated > 0) loadWatchlist();
  } catch (e) { /* silent */ }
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
        for (const [tk, price] of Object.entries(data.ticks)) {
          const prev = livePrices[tk] ?? lastSeenPrices[tk];
          if (prev !== undefined && Number(price) !== Number(prev)) {
            priceDir[tk] = Number(price) > Number(prev) ? 'up' : 'down';
          }
          lastSeenPrices[tk] = price;   
          const dir = priceDir[tk];
          const el = $(`ltp-${tk}`);
          if (el) {
            el.style.color = dir === 'up' ? 'var(--success)' : dir === 'down' ? 'var(--danger)' : '';
            el.innerHTML = (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + fmtPrice(price);
          }
        }
        Object.assign(livePrices, data.ticks);
        schedulePersist();
      }
    } catch (e) {}
  };
}

// ─── 7. INIT ──────────────────────────────────────────────
$('addBtn').addEventListener('click', addOrder);
window.addEventListener('load', () => {
  loadStockList();
  loadWatchlist();
  syncStatus();
  connectSSE();
  setInterval(syncStatus, 300000);        
});
