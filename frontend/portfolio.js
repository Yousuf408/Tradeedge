/* ============================================================
   portfolio.js — Multi-Broker Portfolio Frontend Logic
   ------------------------------------------------------------
   FIX (2026-12-14):
   1. A failed Kotak call used to look like "No open positions." — now an
      error/stale banner is shown and the last good rows stay on screen.
   2. Portfolio + global budget now auto-refresh the moment an order is
      placed/filled (backend pushes {type:'portfolio_updated'} on the SSE
      stream), plus a 20s safety poll and a manual reloadAll() hook.
   3. Budget is re-read from /balance + /budget-summary and pushed to the
      header/sidebar via a 'budget:updated' event (and any existing element
      ids), so the number moves the second a stock is bought.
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
let lastBalance = null;      // ← never blank the budget when a refresh fails
let lastBudget = null;
let portfolioError = '';

// ─── 1. TAB SWITCHING ─────────────────────────────────────
function switchTab(tab) {
  if (tab === 'pos') {
    $('tabPos')?.classList.add('active');
    $('tabHold')?.classList.remove('active');
    $('sectionPos').style.display = 'block';
    $('sectionHold').style.display = 'none';
  } else {
    $('tabHold')?.classList.add('active');
    $('tabPos')?.classList.remove('active');
    $('sectionHold').style.display = 'block';
    $('sectionPos').style.display = 'none';
  }
}

// ─── 2. FETCH PORTFOLIO DATA ──────────────────────────────
async function loadPortfolio(showLoading = true) {
  try {
    const res = await fetch(`${API}/api/watchlist/portfolio/data`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();

    if (!json.success) throw new Error(json.error || 'portfolio fetch failed');

    activeBroker = json.broker || 'Broker';
    if ($('pBrokerName')) $('pBrokerName').innerText = activeBroker.toUpperCase();

    // ✅ Only overwrite with real arrays; keep the previous snapshot otherwise.
    currentPositions = Array.isArray(json.positions) ? json.positions : [];
    currentHoldings = Array.isArray(json.holdings) ? json.holdings : [];

    // balance === null → backend could not read live cash: keep the old number
    // and badge it, instead of freezing silently on the pre-buy value.
    if (json.balance !== null && json.balance !== undefined) lastBalance = Number(json.balance);

    portfolioError = (json.errors && json.errors.length)
      ? `Broker feed problem: ${json.errors.join(' | ')}` : '';

    renderPositions();
    renderHoldings();
    renderStatus();
    if (showLoading) refreshBudget();
  } catch (err) {
    console.error('Failed to load portfolio:', err);
    portfolioError = err.message;
    renderStatus();          // ← keep rows, show why they may be incomplete
  }
}

// ─── 3. GLOBAL BUDGET ─────────────────────────────────────
async function refreshBudget() {
  const out = {};
  try {
    const r = await fetch(`${API}/api/watchlist/balance`, { headers: { Authorization: 'Bearer ' + getToken() } });
    const j = await r.json();
    if (j.success && j.balance !== null && j.balance !== undefined) {
      lastBalance = Number(j.balance);
      out.balance = lastBalance; out.balanceSource = j.source; out.balanceStale = !!j.stale;
    } else { out.balance = lastBalance; out.balanceStale = true; out.balanceError = j.error; }
  } catch (e) { out.balance = lastBalance; out.balanceStale = true; }

  try {
    const r = await fetch(`${API}/api/watchlist/budget-summary`, { headers: { Authorization: 'Bearer ' + getToken() } });
    const j = await r.json();
    if (j.success) {
      lastBudget = j;
      out.pendingUserMargin = Number(j.pendingUserMargin || 0);
      out.pendingBrokerMargin = Number(j.pendingBrokerMargin || 0);
      out.liveUserMargin = Number(j.liveUserMargin || 0);
      out.marginUsed = Number(j.marginUsed || 0);
      out.availableCash = (j.stale && lastBalance != null) ? lastBalance : Number(j.availableCash || 0);
      out.budgetStale = !!j.stale;
      // What the user can still deploy right now:
      out.usableBudget = Math.max(0, Number(out.availableCash) - Number(out.pendingUserMargin || 0));
    }
  } catch (e) {}

  out.balance = out.balance ?? lastBalance;
  paintBudget(out);
  // Any header/sidebar component can subscribe to this single event.
  window.dispatchEvent(new CustomEvent('budget:updated', { detail: out }));
  if (typeof window.onBudgetUpdated === 'function') { try { window.onBudgetUpdated(out); } catch (e) {} }
  return out;
}

// Update the usual budget slots if those ids exist in your HTML (no-ops if not).
function paintBudget(b) {
  const money = v => (v == null ? '—' : inr(v));
  const slots = {
    globalBudget: b.usableBudget ?? b.availableCash ?? b.balance,
    globalBudgetValue: b.usableBudget ?? b.availableCash ?? b.balance,
    availCash: b.availableCash ?? b.balance,
    headerBalance: b.availableCash ?? b.balance,
    sidebarBalance: b.availableCash ?? b.balance,
    pendingUserMargin: b.pendingUserMargin,
    usedMargin: b.marginUsed ?? b.liveUserMargin
  };
  for (const [id, val] of Object.entries(slots)) {
    const el = $(id);
    if (el && val != null && isFinite(Number(val))) el.innerText = money(Number(val));
  }
  const badge = $('budgetStaleBadge') || $('budgetAsOf');
  if (badge) badge.style.display = b.balanceStale || b.budgetStale ? 'inline-block' : 'none';
}

// ─── 4. RENDER TABLES ─────────────────────────────────────
function renderStatus() {
  const bar = $('pStatus');
  if (!bar) return;
  if (portfolioError) {
    bar.style.display = 'block';
    bar.innerHTML = `⚠️ ${portfolioError} — showing the last known book. <a href="#" onclick="reloadAll();return false;">Retry</a>`;
  } else {
    bar.style.display = 'none';
    bar.innerHTML = '';
  }
}

function renderPositions() {
  const tbody = $('posTbody');
  if (!tbody) return;

  // Only say "no positions" when the feed is actually healthy.
  if (currentPositions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding: 40px; color: var(--text-muted);">
      ${portfolioError ? 'Position feed unavailable — retrying…' : 'No open positions.'}</td></tr>`;
    $('pPosCount').innerText = '0';
    return;
  }

  tbody.innerHTML = currentPositions.map(p => {
    const ltp = livePrices[p.token] || p.ltp || 0;
    const pnl = (ltp && p.avgPrice) ? (ltp - p.avgPrice) * p.qty : (p.pnl || 0);
    const pnlClass = pnl >= 0 ? 'pos' : 'neg';
    const tag = p.provisional ? ' <span title="Filled in-app, broker book not synced yet">⏳</span>' : '';

    return `<tr>
      <td><span class="sym">${p.sym}</span>${tag}</td>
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
  if (!tbody) return;

  if (currentHoldings.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 40px; color: var(--text-muted);">
      ${portfolioError ? 'Holdings feed unavailable — retrying…' : 'No delivery holdings.'}</td></tr>`;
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
  currentPositions.forEach(p => {
    const ltp = livePrices[p.token] || p.ltp || 0;
    total += (ltp && p.avgPrice) ? (ltp - p.avgPrice) * p.qty : (p.pnl || 0);
  });
  currentHoldings.forEach(h => {
    const ltp = livePrices[h.token] || h.ltp || 0;
    total += (ltp && h.avgPrice) ? (ltp - h.avgPrice) * h.qty : (h.pnl || 0);
  });

  const el = $('pTotalPnl');
  if (!el) return;
  el.innerText = inr(total);
  el.className = total >= 0 ? 'pos' : 'neg';
}

// ─── 5. LIVE PRICE STREAM (SSE) ───────────────────────────
let sseRetryTimer = null;
function connectSSE() {
  const token = getToken();
  if (!token) return;

  const es = new EventSource(`${API}/api/screener/stream?token=${token}`);
  window.__portfolioSSE = es;

  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);

      // ✅ Broker pushed a change (order placed / filled / status synced)
      if (data.type === 'portfolio_updated') {
        clearTimeout(window.__portfolioDebounce);
        window.__portfolioDebounce = setTimeout(() => reloadAll(), 800);
        return;
      }

      if (data.type === 'ltp' && data.ticks) {
        Object.assign(livePrices, data.ticks);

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

  es.onerror = () => {           // reconnect: dropped SSE = frozen budget book
    es.close();
    clearTimeout(sseRetryTimer);
    sseRetryTimer = setTimeout(connectSSE, 5000);
  };
}

// ─── 6. ACTION HANDLERS ───────────────────────────────────
async function exitPosition(sym, qty) {
  if (!confirm(`Are you sure you want to square off ${sym}?`)) return;
  // Note: We will wire this to the backend order placement route in the next step
  alert(`Order placement to square off ${sym} will be wired in the next step.`);
  reloadAll();
}

// ─── 7. RELOAD / INIT ─────────────────────────────────────
async function reloadAll() {
  await loadPortfolio(false);
  await refreshBudget();
}
window.reloadAll = reloadAll;
window.refreshBudget = refreshBudget;
window.loadPortfolio = loadPortfolio;
// handy for the MTF section: window.__portfolio.positions.filter(p => /MTF/i.test(p.product))
Object.defineProperty(window, '__portfolio', {
  configurable: true,
  get: () => ({ positions: currentPositions, holdings: currentHoldings, balance: lastBalance, budget: lastBudget })
});

window.addEventListener('load', () => {
  reloadAll();
  connectSSE();
  // Safety net if the SSE push never reaches this page (20s is gentle on Kotak)
  setInterval(() => refreshBudget(), 20000);
  setInterval(() => loadPortfolio(false), 45000);
});
