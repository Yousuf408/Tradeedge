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

    // STEP 9: the <datalist> is kept filled for backward compatibility (if an old
    // cached HTML still has list="stockList"), but the new filtered dropdown below
    // is what the user actually sees.
    const datalist = $('stockList');
    if (datalist) datalist.innerHTML = allStocks.map(st =>
      `<option value="${st.sym}">${st.sym}</option>`
    ).join('');

    initStockSearch();

    console.log(`🌐 Search universe: ${allStocks.filter(s => !s.dyn).length} core + ${allStocks.filter(s => s.dyn).length} dynamic`);
  } catch (err) {
    console.error('Failed to load stock list:', err);
  }
}

// ─── 1b. BROKER-STYLE SYMBOL SEARCH DROPDOWN (STEP 9) ──────
// Behaviour like a standard broker: empty box = no giant dump, typing = only
// matching names (starts-with ranked above contains), max 50 rows, keyboard
// + mouse pick. Data source is the already-loaded `allStocks` array, so this
// adds ZERO network calls. Selecting a row sets the exact symbol and fires a
// 'change' event, which is what the existing checkMargin listener expects —
// so nothing downstream (margin, add order, token lookup) had to be touched.
const DD_LIMIT = 50;
let ddBox = null, ddInput = null, ddMatches = [], ddActive = -1, ddTimer = null, ddBound = false;

function ddSearch(raw) {
  const q = String(raw || '').toUpperCase().trim();
  if (!q) return [];
  const starts = [], contains = [];
  for (const st of allStocks) {
    const sym = String(st.sym || '').toUpperCase();
    if (sym.startsWith(q)) starts.push(st);
    else if (sym.includes(q)) contains.push(st);
    if (starts.length >= DD_LIMIT) break;
  }
  return starts.concat(contains).slice(0, DD_LIMIT);
}

function ddPaint() {
  if (!ddBox) return;
  if (!ddMatches.length) {
    ddBox.innerHTML = `<div class="stock-dd-hint">No symbol matches “${(ddInput.value || '').toUpperCase()}”</div>`;
    ddBox.style.display = 'block';
    return;
  }
  ddBox.innerHTML = ddMatches.map((st, i) => `
    <div class="stock-dd-row${i === ddActive ? ' active' : ''}" data-i="${i}">
      <span class="sym">${st.sym}</span>
      <span class="meta${st.dyn ? ' dyn' : ''}" ${st.dyn ? 'title="Catalog scrip — live price only"' : ''}>${st.dyn ? '*' : (st.sector || 'CORE')}</span>
    </div>`).join('');
  ddBox.style.display = 'block';
}

function ddOpenWith(q) {
  ddMatches = ddSearch(q);
  ddActive = ddMatches.length ? 0 : -1;
  ddPaint();
}

function ddClose() {
  if (!ddBox) return;
  ddBox.style.display = 'none';
  ddBox.innerHTML = '';
  ddMatches = []; ddActive = -1;
}

function ddMove(step) {
  if (!ddMatches.length) return;
  ddActive = (ddActive + step + ddMatches.length) % ddMatches.length;
  ddPaint();
  const row = ddBox && ddBox.querySelector('.stock-dd-row.active');
  if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
}

function ddPick(i) {
  const st = ddMatches[i];
  if (!st || !ddInput) return;
  ddInput.value = st.sym;          // exact symbol → allStocks.find(...) keeps working
  ddClose();
  ddInput.blur();
  // keep the existing margin flow alive: checkMargin is bound to 'change'
  try { ddInput.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
}

function initStockSearch() {
  ddInput = $('wSym');
  ddBox = $('stockListDD');
  if (!ddInput || !ddBox) return;   // old HTML without the new div → datalist path still works
  if (ddBound) return;
  ddBound = true;

  ddInput.addEventListener('input', () => {
    clearTimeout(ddTimer);
    const q = ddInput.value;
    ddTimer = setTimeout(() => {
      if (!String(q || '').trim()) { ddClose(); return; }   // empty box shows nothing, not 2816 rows
      ddOpenWith(q);
    }, 60);
  });

  ddInput.addEventListener('focus', () => {
    if (String(ddInput.value || '').trim()) ddOpenWith(ddInput.value);
  });

  ddInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); ddActive < 0 ? ddOpenWith(ddInput.value) : ddMove(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); ddMove(-1); }
    else if (e.key === 'Escape') { ddClose(); }
    else if (e.key === 'Enter' && ddMatches.length && ddBox.style.display !== 'none') {
      e.preventDefault();          // stops the panel submitting while picking a symbol
      ddPick(ddActive < 0 ? 0 : ddActive);
    }
  });

  // mousedown (not click) so it wins over blur
  ddBox.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.stock-dd-row');
    if (!row) return;
    e.preventDefault();
    ddPick(Number(row.dataset.i));
  });

  document.addEventListener('click', (e) => {
    if (e.target !== ddInput && ddBox && !ddBox.contains(e.target)) ddClose();
  });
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
// v6: debounced + deduped + capped-retry margin strip.
//   WHY: the old code fired /api/watchlist/margin on EVERY keystroke
//   ('input' on qty/price) and, on failure, re-fired forever every 5s. One
//   symbol therefore produced 5-10 Kotak RMS calls (server-log spam), raced
//   stale responses against fresh ones (panel flickered between values and
//   ERR), and sent nonsense ltp values while typing (₹1 → ₹13 → ₹130 …)
//   which Kotak RMS rejects → "blank / never shows" margin box.
//   Now: 450ms debounce, identical-payload dedup, out-of-order response
//   guard, max 3 retries (5s/10s/20s) until the next input change.
let marginRetryTimer = null;
let marginDebounceTimer = null;
let marginAttempts = 0;      // consecutive failed auto-retries (reset on input)
let marginSeq = 0;           // stale-response guard
let lastMarginKey = '';      // dedupes double 'change' (dropdown pick fires blur-change + dispatched change)
let lastMarginKeyAt = 0;

function scheduleMarginCheck(delay = 450) {
  clearTimeout(marginDebounceTimer);
  clearTimeout(marginRetryTimer);     // a fresh input supersedes any pending auto-retry
  marginAttempts = 0;
  marginDebounceTimer = setTimeout(() => checkMargin(), delay); // () => important: raw ref would pass timer-id as forceLive
}

const stripSuffix = s => String(s || '').toUpperCase().replace(/[-. ](EQ|BZ|BE|SM|ST)$/g, '').trim();

// Case-insensitive + suffix-tolerant lookup. The old exact `s.sym === symInput`
// failed on lower-case typing / a failed /api/stocks/all load and silently
// HID the whole margin box ("some times it will not show anything").
function resolveStock(symRaw) {
  const typed = String(symRaw || '').trim().toUpperCase();
  const bare = stripSuffix(typed);
  if (!bare) return null;
  return allStocks.find(x => String(x.sym).toUpperCase() === typed)
      || allStocks.find(x => stripSuffix(x.sym) === bare)
      || null;
}

// ─── v8: BUDGET ⇄ QTY (two-way) ──────────────────────────────────────────
// Qty type karo → Budget box me "your margin" khud aa jayega (margin response se).
// Budget type karo → qty = floor(budget / per-unit user margin) ho jayegi.
// Loop-guard: budgetTyping flag; agar margin data abhi nahi hai to pendingBudget
// rakho aur agla margin response aate hi qty set kar do.
let budgetTyping = false, pendingBudget = 0, lastAsk = null;   // { qty, userMargin }
const unitUserMargin = () =>
  (lastAsk && lastAsk.qty > 0 && Number(lastAsk.userMargin) > 0)
    ? Number(lastAsk.userMargin) / lastAsk.qty : 0;

function applyBudget(b) {
  const u = unitUserMargin();
  if (!(u > 0)) { pendingBudget = b; scheduleMarginCheck(); return; }
  budgetTyping = true;
  $('wQty').value = Math.max(1, Math.floor(b / u));
  scheduleMarginCheck();
  setTimeout(() => { budgetTyping = false; }, 1500);
}

let budgetTimer = null;
document.getElementById('wBudget')?.addEventListener('input', () => {
  clearTimeout(budgetTimer);
  const b = Number(document.getElementById('wBudget').value);
  budgetTimer = setTimeout(() => { if (b > 0) applyBudget(b); }, 500);
});

function renderMarginBox(json) {
  clearTimeout(marginRetryTimer);
  const src = $('mSrc');

  if (json.success && (json.source === 'kotak' || json.source === 'cache')) {
    $('marginInfo').style.display = 'flex';
    $('mLev').innerText = json.leverage || '—';
    $('mUser').innerText = json.userMargin != null ? inr2(json.userMargin) : '—';
    // v8: remember per-unit cost so the Budget box can size qty
    lastAsk = { qty: Number($('wQty').value) || 1, userMargin: json.userMargin };
    if (pendingBudget > 0) { const pb = pendingBudget; pendingBudget = 0; applyBudget(pb); }
    else if (!budgetTyping) $('wBudget').value = Math.round(Number(json.userMargin) || 0) || '';
    $('mBroker').innerText = json.brokerMargin != null ? inr2(json.brokerMargin) : '—';
    $('mTotal').innerText = json.totalValue != null ? inr2(json.totalValue) : '—';
    $('mAvail').innerText = json.availableBalance != null ? inr2(json.availableBalance) : '—';

    if (json.source === 'kotak') {
      src.innerText = 'LIVE'; src.className = 'badge b-executed';
      src.title = 'Live Kotak RMS margin';
    } else {
      src.innerText = 'CACHE'; src.className = 'badge b-open';
      // v12: the panel answer can now come from leverage math while Kotak is in
      // login backoff. Say so — with the real reason + minutes left — instead of
      // pretending a live check is running.
      let t = `kotak_margin_cache (${json.cacheHow || 'db'}, ${json.cacheAgeDays ?? '?'}d old) — instant, no Kotak call`;
      if (json.rmsSkipped) t += `\nLive RMS skipped: ${json.rmsSkipped}`;
      if (json.retryInMs) t += `\nKotak retry in ${Math.ceil(json.retryInMs / 60000)} min`;
      if (json.availableBalance == null) t += `\nAvailable Cash needs a live Kotak session (margin/qty do not).`;
      src.title = t;
    }

    const avail = Number(json.availableBalance);
    $('mAvail').style.color = (isFinite(avail) && avail > 0 && avail < Number(json.userMargin))
      ? 'var(--danger)' : 'var(--success)';
    return;
  }

  // ❌ No usable margin at all → honest state.
  // v12: COOL = Kotak is paused (login backoff / per-symbol throttle) and this
  // symbol has no cache row yet → show WAITING, not ERR, and do NOT auto-retry
  // (the server sends retry:false there). Retrying is what kept the block fresh.
  const cooling = json.source === 'cooloff' || (json.retryInMs && json.retryInMs > 20000);
  $('marginInfo').style.display = 'flex';
  src.innerText = cooling ? 'COOL' : 'ERR';
  src.className = 'badge ' + (cooling ? 'b-pending' : 'b-rejected');
  src.title = (json.error || 'margin unavailable') +
    (json.retryInMs ? `\nNext Kotak attempt in ${Math.ceil(json.retryInMs / 60000)} min — fix: add this symbol's leverage in kotak_margin_cache (DB only, no login needed).` : '');
  $('mLev').innerText = '—';
  $('mUser').innerText = '—';
  $('mBroker').innerText = '—';
  $('mTotal').innerText = json.totalValue != null ? inr2(json.totalValue) : '—';
  $('mAvail').innerText = '—';
  $('mAvail').style.color = 'var(--text-muted)';
  console.warn('Real margin unavailable:', json.error || json.source);
  if (json.retry && marginAttempts < 3) {   // v12: retry:false while Kotak is muted
    marginAttempts += 1;
    marginRetryTimer = setTimeout(() => checkMargin(), 5000 * Math.pow(2, marginAttempts - 1));
  }
}

async function checkMargin(forceLive = false) {
  clearTimeout(marginDebounceTimer);
  const raw = $('wSym').value.trim();
  const qty = Number($('wQty').value);
  const product = $('wProduct').value;

  if (!raw || !(qty > 0)) { $('marginInfo').style.display = 'none'; return; }

  // Margin no longer depends on allStocks membership — the backend resolves
  // the Kotak token from its own scrip master. allStocks is only needed for
  // the WS token (live LTP). If the universe failed to load at boot, retry it.
  const stock = resolveStock(raw);
  if (!stock && !allStocks.length) loadStockList();

  const sym = stock
    ? (stock.sym.includes('-') ? stock.sym : `${stock.sym}-EQ`)
    : `${stripSuffix(raw)}-EQ`;

  // Real LTP only. Do NOT fabricate ₹100 when the feed has no tick — that
  // produced wrong margins and guaranteed ERRs for catalog (dyn:true) scrips.
  const ltp = Number((stock && (livePrices[stock.token] || lastSeenPrices[stock.token]))
                  || $('wPrice').value || 0);

  if (!(ltp > 0)) {
    $('marginInfo').style.display = 'flex';
    $('mSrc').innerText = 'WAIT'; $('mSrc').className = 'badge b-pending';
    $('mSrc').title = 'Waiting for a live LTP — type the Trigger Price to size at your own level';
    ['mLev', 'mUser', 'mBroker', 'mAvail'].forEach(id => { $(id).innerText = '—'; });
    $('mTotal').innerText = '—';
    return;
  }

  // Dedup identical asks (double change events, retry re-fires) → 1 network call.
  const key = `${sym}|${qty}|${ltp}|${product}|${$('wType').value}|${forceLive ? 'L' : ''}`;
  if (key === lastMarginKey && Date.now() - lastMarginKeyAt < 4000) return;
  lastMarginKey = key; lastMarginKeyAt = Date.now();

  const seq = ++marginSeq;   // a late response for an OLD ask must not overwrite a NEWER one
  try {
    const res = await fetch(`${API}/api/watchlist/margin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ sym, qty, ltp, product, side: $('wType').value, live: forceLive || undefined })
    });
    const json = await res.json();
    if (seq !== marginSeq) return;
    renderMarginBox(json);
  } catch (err) {
    if (seq !== marginSeq) return;
    console.error('Margin check failed:', err);
    renderMarginBox({ success: false, source: 'network', retry: true, error: err.message, totalValue: qty * ltp });
  }
}

// Inputs: ALWAYS debounced — never bind checkMargin to raw keystrokes
$('wSym').addEventListener('change', () => scheduleMarginCheck());
$('wQty').addEventListener('input', () => scheduleMarginCheck());
$('wProduct').addEventListener('change', () => scheduleMarginCheck());
$('wPrice').addEventListener('input', () => scheduleMarginCheck());
$('wType').addEventListener('change', () => scheduleMarginCheck());

// Click the badge to force a LIVE Kotak RMS call (bypasses the cache path)
$('mSrc').style.cursor = 'pointer';
$('mSrc').addEventListener('click', () => { marginAttempts = 0; checkMargin(true); });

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

  // v6: tolerant lookup (was exact `s.sym === symInput` — typed lower-case or
  // a not-yet-loaded universe made valid symbols "Invalid Symbol")
  const stock = resolveStock(symInput);
  if (!stock) {
    alert(allStocks.length
      ? 'Invalid Symbol. Please select a stock from the dropdown list.'
      : 'Stock list is still loading — try again in a moment.');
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
      if ($('wBudget')) $('wBudget').value = '';   // v8: budget box bhi saaf
      lastAsk = null; pendingBudget = 0; budgetTyping = false;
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
