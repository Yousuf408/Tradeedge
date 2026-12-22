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
let eodCloseBySym = {};   // DB me saved Angel EOD close (market closed ke liye official price)

// ── Session check (IST) — sirf LTP SOURCE choose karne ke liye. Market timings unchanged. ──
// Open  = Mon-Fri 09:15-15:30 IST  → Angel live tick preferred
// Closed= baaki sab (raat/weekend) → Kotak official close (p.ltp) preferred,
//         warna Angel feed ka purana intraday tick close ke upar chha jata hai.
function isMarketOpenIST() {
  const ist = new Date(Date.now() + (330 + new Date().getTimezoneOffset()) * 60000);
  const day = ist.getDay();
  if (day === 0 || day === 6) return false;
  const mins = ist.getHours() * 60 + ist.getMinutes();
  return mins >= 555 && mins <= 930;   // 09:15 = 555, 15:30 = 930
}
function pickLtp(tok, sym, fallbackLtp) {
  const live = livePrices[tok] != null && livePrices[tok] !== '' ? Number(livePrices[tok]) : null;
  const kot  = fallbackLtp != null && fallbackLtp !== '' ? Number(fallbackLtp) : null;
  const eod  = eodCloseBySym[normSym(sym)] != null ? Number(eodCloseBySym[normSym(sym)]) : null;
  if (isMarketOpenIST()) return live || kot || 0;      // live session: Angel WS tick
  return eod || live || kot || 0;                      // closed: DB EOD close (official)
}
let currentPositions = [];   // COMBINED: positions + holdings, one list
let currentHoldings = [];
let currentClosed = [];      // v5b: closed trade history from /portfolio/data
let posOnlyCount = 0, holdOnlyCount = 0;
let activeBroker = '';
let lastBalance = null;      // ← never blank the budget when a refresh fails
let lastBudget = null;
let portfolioError = '';

// ✅ Bulk Square-Off selection state
let selectedPortfolioKeys = new Set(); // Set of "SYM|PRODUCT"

function makeRowKey(sym, product) {
  return `${String(sym || '').toUpperCase()}|${String(product || 'CNC').toUpperCase()}`;
}

function updateSquareOffButton() {
  const btn = $('squareOffAllBtn');
  const cnt = $('sqCount');
  if (cnt) cnt.innerText = String(selectedPortfolioKeys.size);
  if (btn) btn.style.display = selectedPortfolioKeys.size > 0 ? 'inline-flex' : 'none';
}

function toggleSelectAllPortfolio(checked) {
  selectedPortfolioKeys.clear();
  if (checked) {
    for (const p of currentPositions) {
      const prod = (p.product || 'CNC').toUpperCase();
      if (/MTF|MIS|CNC|NRML/i.test(prod)) {
        selectedPortfolioKeys.add(makeRowKey(p.sym, prod));
      }
    }
  }
  renderPositions();
  updateSquareOffButton();
}

function toggleRowSelect(sym, product, checked) {
  const key = makeRowKey(sym, product);
  if (checked) selectedPortfolioKeys.add(key);
  else selectedPortfolioKeys.delete(key);
  updateSquareOffButton();
  const master = $('selectAllPortfolio');
  if (master) {
    const totalEligible = currentPositions.length;
    master.checked = totalEligible > 0 && selectedPortfolioKeys.size >= totalEligible;
  }
}

async function squareOffSelected() {
  if (selectedPortfolioKeys.size === 0) return;

  const targets = currentPositions.filter(p => {
    const prod = (p.product || 'CNC').toUpperCase();
    return selectedPortfolioKeys.has(makeRowKey(p.sym, prod));
  });

  if (!targets.length) return;

  const lines = targets.map(t => `• ${t.sym} (${t.product || 'CNC'}) Qty: ${Math.abs(Number(t.qty))} @ LTP ₹${t.ltp}`).join('\n');
  const ok = confirm(
    `⚠️ Really want to SQUARE OFF ${targets.length} position(s)?\n\n${lines}\n\n` +
    `A LIMIT order will be placed on Kotak for each selected stock.`
  );
  if (!ok) return;

  const btn = $('squareOffAllBtn');
  if (btn) { btn.disabled = true; btn.innerText = '⏳ Placing...'; }

  let okCount = 0, failCount = 0;
  const failures = [];

  for (const t of targets) {
    const prod = (t.product || 'CNC').toUpperCase();
    try {
      const res = await fetch(`${API}/api/watchlist/exit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
        body: JSON.stringify({
          sym: t.sym,
          qty: Math.abs(Number(t.qty)),
          product: prod,
          ltp: Number(t.ltp) || 0
        })
      });
      const json = await res.json();
      if (json.success) { okCount++; optimisticExit(t.sym, Math.abs(Number(t.qty)), prod, t.ltp); }
      else { failCount++; failures.push(`${t.sym}: ${json.error || 'failed'}`); }
    } catch (e) {
      failCount++; failures.push(`${t.sym}: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, 400)); // small gap so Kotak isn't hammered
  }

  selectedPortfolioKeys.clear();
  updateSquareOffButton();

  if (typeof showToast === 'function') {
    if (failCount === 0) showToast('✅ Square Off Sent', `${okCount} exit order(s) placed on Kotak.`);
    else showToast('⚠️ Partial Square Off', `Success: ${okCount}, Failed: ${failCount}. ${failures[0] || ''}`);
  } else {
    alert(`Square off done: Success ${okCount}, Failed ${failCount}`);
  }

  setTimeout(() => reloadAll(), 3500);   // v6: after the 3s status sync
}

// ✅ Angel One token map — SSE ticks are keyed by Angel token, not Kotak token
let angelTokenBySym = {};
const normSym = s => String(s || '').toUpperCase().trim().replace(/-EQ$|-BE$|-BL$|-BZ$/, '');
async function loadAngelTokenMap() {
  if (Object.keys(angelTokenBySym).length) return;
  try {
    // STEP 8 (2026-12-16): use the full universe so watchlist symbols that are
    // NOT in Nifty 500 still resolve an Angel token → live LTP column updates.
    // Falls back to /api/stocks if the backend version is older (safe rollback).
    const headers = { Authorization: 'Bearer ' + getToken() };
    let res = await fetch(`${API}/api/stocks/all`, { headers });
    if (!res.ok) res = await fetch(`${API}/api/stocks`, { headers });
    if (!res.ok) return;
    const stocks = await res.json();
    for (const s of stocks) {
      if (s && s.sym && s.token) angelTokenBySym[normSym(s.sym)] = String(s.token);
    }
  } catch (e) { console.error('Failed to load Angel token map:', e); }
}

// ─── 1. TAB SWITCHING ─────────────────────────────────────
// Section 1 = All Portfolio (open book), Section 2 = Exit Trades (history).
function switchTab(tab) {
  const pos = tab !== 'closed';
  const secP = $('sectionPos'), secC = $('sectionClosed');
  if (secP) secP.style.display = pos ? 'block' : 'none';
  if (secC) secC.style.display = pos ? 'none' : 'block';
  const tP = $('tabPos'), tC = $('tabClosed');
  if (tP) tP.classList.toggle('active', pos);
  if (tC) tC.classList.toggle('active', !pos);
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
    const pos = Array.isArray(json.positions) ? json.positions : [];
    const hold = Array.isArray(json.holdings) ? json.holdings : [];
    posOnlyCount = pos.length;
    holdOnlyCount = hold.length;
    // Holdings are appended to the SAME list so the proven positions renderer
    // draws them with all 14 columns. The backend enrichment supplies their
    // product/userMargin/brokerMargin/ageDays/dayOpen; defaults cover the rest.
    currentPositions = [
      ...pos,
      ...hold.map(h => ({ ...h, product: h.product || 'CNC' }))
    ].map(p => ({ ...p, angelToken: angelTokenBySym[normSym(p.sym)] || null }));

    // balance === null → backend could not read live cash: keep the old number
    // and badge it, instead of freezing silently on the pre-buy value.
    if (json.balance !== null && json.balance !== undefined) lastBalance = Number(json.balance);

    portfolioError = (json.errors && json.errors.length)
      ? `Broker feed problem: ${json.errors.join(' | ')}` : '';

    // v5b: exit history — group by parent BUY + confirmed SELL legs
    currentClosed = Array.isArray(json.closedTrades) ? json.closedTrades : [];
    renderClosedTrades();

    renderPositions();
    renderHoldings();
    renderStatus();
    if (showLoading) refreshBudget();
    fetchLtpSnapshot();   // ← seed/refresh Angel LTP for symbols the SSE misses
  } catch (err) {
    console.error('Failed to load portfolio:', err);
    portfolioError = err.message;
    renderStatus();          // ← keep rows, show why they may be incomplete
    // 'Invalid token' on a late-injected session: retry a few times, then stop
    if (/invalid token|unauthor/i.test(err.message) && (window.__authRetry = (window.__authRetry || 0) + 1) <= 3) {
      setTimeout(() => loadPortfolio(false), 1500 * window.__authRetry);
    } else if (!/invalid token|unauthor/i.test(err.message)) window.__authRetry = 0;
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

const pct = n => (n == null || !isFinite(n)) ? '—'
  : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}%`;
const ageStr = d => (d == null ? '—' : d === 0 ? '<1d' : `${d}d`);
const stacked = (rupees, percent, cls) =>
  `<td class="${cls || ''}" style="font-weight:700">${rupees}<div style="font-size:11px;opacity:.75;font-weight:600">${percent}</div></td>`;

const POS_COLS = ['SELECT', 'SYMBOL', 'PRODUCT', 'QTY', 'AVG PRICE', 'LTP',
  'OVERALL P&L', 'DAY P&L', 'INVESTED', 'CUR. VALUE',
  'USER MARGIN', 'BROKER FUNDED', 'LEV', 'MY ROI %', 'AGE', 'ACTION'];

// Keeps the <thead> in your HTML in sync with the columns we render below,
// and makes the now-wider table scroll horizontally on small screens.
function syncPosHeader() {
  const tbody = $('posTbody');
  const table = tbody && tbody.closest('table');
  const thead = table && table.tHead;
  if (!thead) return;
  // already synced → skip (prevents header rebuild on every 500ms tick render)
  if (thead.rows.length === 1 && thead.rows[0].cells.length === POS_COLS.length) {
    table.style.minWidth = '1080px';
    if (table.parentElement) table.parentElement.style.overflowX = 'auto';
    return;
  }
  thead.innerHTML = `<tr>
    <th style="width:34px; text-align:center;">
      <input type="checkbox" id="selectAllPortfolio" onclick="toggleSelectAllPortfolio(this.checked)" title="Select All" style="cursor:pointer;" />
    </th>
    ${POS_COLS.slice(1).map(c => `<th>${c}</th>`).join('')}
  </tr>`;
   
  table.style.minWidth = '1080px';
  if (table.parentElement) table.parentElement.style.overflowX = 'auto';
}

function renderPositions() {
  const tbody = $('posTbody');
  if (!tbody) return;
  syncPosHeader();

  // Only say "no positions" when the feed is actually healthy.
  if (currentPositions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${POS_COLS.length + 1}" style="text-align:center; padding: 40px; color: var(--text-muted);">
      ${portfolioError ? 'Position feed unavailable — retrying…' : 'No open positions.'}</td></tr>`;
     
    $('pPosCount').innerText = '0';
    $('pHoldCount').innerText = '0';
    const tf = tbody.closest('table') && tbody.closest('table').tFoot;
    if (tf) tf.innerHTML = '';
    return;
  }

  // ── derived per-row numbers (all from data the backend already sends) ──
  const rows = currentPositions.map(p => {
    const liveTok = p.angelToken || p.token;
    const ltp = pickLtp(liveTok, p.sym, p.ltp);
    const qty = Number(p.qty) || 0;
    const avg = Number(p.avgPrice) || 0;
    const invested = avg * qty;
    const curValue = ltp * qty;
    const pnl = (ltp && avg) ? (ltp - avg) * qty : (Number(p.pnl) || 0);
    const pnlPct = invested > 0 ? (pnl / invested) * 100 : null;
    const dayPnl = (ltp && p.dayOpen) ? (ltp - p.dayOpen) * qty : null;
    const dayPct = (ltp && p.dayOpen) ? ((ltp - p.dayOpen) / p.dayOpen) * 100 : null;
    const userM = p.userMargin != null ? Number(p.userMargin) : null;
    const brokerM = p.brokerMargin != null ? Number(p.brokerMargin) : null;
    const lev = userM > 0 ? invested / userM : null;
    // v5c: ROI on OWN capital — the real "my money" return after leverage.
    // (221,800 ke position pe ₹2,350 = 1.06%... but user margin ₹44,360 pe = 5.3%!)
    const roiOwn = (userM > 0 && invested > 0) ? (pnl / userM) * 100 : null;
    return { p, ltp, qty, avg, invested, curValue, pnl, pnlPct, dayPnl, dayPct, userM, brokerM, lev, roiOwn };
  });

  const totalInvested = rows.reduce((s, r) => s + r.invested, 0);
  const t = {
    invested: totalInvested,
    cur: rows.reduce((s, r) => s + r.curValue, 0),
    pnl: rows.reduce((s, r) => s + r.pnl, 0),
    day: rows.reduce((s, r) => s + (r.dayPnl || 0), 0),
    userM: rows.reduce((s, r) => s + (r.userM || 0), 0),
    brokerM: rows.reduce((s, r) => s + (r.brokerM || 0), 0)
  };
  const anyDay = rows.some(r => r.dayPnl != null);

  tbody.innerHTML = rows.map(r => {
    const { p } = r;
    const liveTok = p.angelToken || p.token;
    const cls = r.pnl >= 0 ? 'pos' : 'neg';
    const dayCls = r.dayPnl == null ? '' : (r.dayPnl >= 0 ? 'pos' : 'neg');
    // ⏳ only while the fill is NOT yet confirmed by the broker book (FILLED).
    const tag = (p.provisional && p.confirmed === false)
      ? ' <span title="Placed, awaiting broker confirmation">⏳</span>' : '';

     const prod = (p.product || 'MIS').toUpperCase();
    const rowKey = makeRowKey(p.sym, prod);
    const isChecked = selectedPortfolioKeys.has(rowKey) ? 'checked' : '';

    return `<tr>
      <td style="text-align:center;">
        <input type="checkbox" class="port-sel-cb" data-key="${rowKey}" ${isChecked}
               onclick="toggleRowSelect('${p.sym}', '${prod}', this.checked)" style="cursor:pointer;" />
      </td>
      <td><span class="sym">${p.sym}</span>${tag}${p.exitPending
          ? ` <span title="${p.exitSoldQty || 0} qty exit order pending at broker" style="font-size:10px;color:var(--warning,#f59e0b);font-weight:700;">⏳ exit</span>` : ''}</td>
      <td>${p.product || 'MIS'}</td>
      
      <td style="font-weight:600">${r.qty}</td>
      <td>${inr(r.avg)}</td>
      <td id="ltp-pos-${liveTok}" style="font-weight:600">${inr(r.ltp)}</td>
      ${stacked(inr(r.pnl), pct(r.pnlPct), cls)}
      ${r.dayPnl == null ? '<td style="opacity:.5">—</td>' : stacked(inr(r.dayPnl), pct(r.dayPct), dayCls)}
      <td>${inr(r.invested)}</td>
      <td id="cv-pos-${liveTok}" class="${r.curValue >= r.invested ? 'pos' : 'neg'}" style="font-weight:600">${inr(r.curValue)}</td>
      <td>${r.userM == null ? '<span style="opacity:.5">—</span>' : inr(r.userM)}</td>
      <td>${r.brokerM == null ? '<span style="opacity:.5">—</span>' : inr(r.brokerM)}</td>
      <td>${r.lev ? r.lev.toFixed(1) + 'x' : '—'}</td>
      <td class="${cls}" style="font-weight:700"
          title="P&L ${inr(r.pnl)} on own capital ${r.userM == null ? '—' : inr(r.userM)}">
        ${r.roiOwn == null ? '<span style="opacity:.5">—</span>' : pct(r.roiOwn)}</td>
      <td>${ageStr(p.ageDays)}</td>
            <td><button class="btn btn-danger" onclick="exitPosition('${p.sym}', '${r.qty}', '${p.product || 'CNC'}', '${r.ltp}')">Exit</button></td>
    </tr>`;
  }).join('');

  // ── totals footer ──
  const table = tbody.closest('table');
  let tf = table && table.tFoot;
  if (table && !tf) { tf = table.createTFoot(); }
  if (tf) {
    tf.innerHTML = `<tr style="font-weight:700">
      <td></td><td>BOOK TOTAL</td><td></td><td></td><td></td><td></td>
      ${stacked(inr(t.pnl), pct(totalInvested > 0 ? (t.pnl / totalInvested) * 100 : null), t.pnl >= 0 ? 'pos' : 'neg')}
      ${anyDay ? stacked(inr(t.day), '', t.day >= 0 ? 'pos' : 'neg') : '<td>—</td>'}
      <td>${inr(t.invested)}</td>
      <td class="${t.cur >= t.invested ? 'pos' : 'neg'}">${inr(t.cur)}</td>
      <td>${inr(t.userM)}</td><td>${inr(t.brokerM)}</td><td></td>
      <td class="${t.pnl >= 0 ? 'pos' : 'neg'}" title="Book P&L ${inr(t.pnl)} on own capital ${inr(t.userM)}">
        ${t.userM > 0 ? pct((t.pnl / t.userM) * 100) : '—'}</td>
      <td></td><td></td>
    </tr>`;
  }

  $('pPosCount').innerText = posOnlyCount;
  $('pHoldCount').innerText = holdOnlyCount;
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
    const liveTok = angelTokenBySym[normSym(h.sym)] || h.token;
    const ltp = pickLtp(liveTok, h.sym, h.ltp);
    const pnl = (ltp && h.avgPrice) ? (ltp - h.avgPrice) * h.qty : (h.pnl || 0);
    const pnlClass = pnl >= 0 ? 'pos' : 'neg';

    return `<tr>
      <td><span class="sym">${h.sym}</span></td>
      <td style="font-weight:600">${h.qty}</td>
      <td>${inr(h.avgPrice)}</td>
      <td id="ltp-hold-${liveTok}" style="font-weight:600">${inr(ltp)}</td>
      <td class="${pnlClass}" style="font-weight:700">${inr(pnl)}</td>
    </tr>`;
  }).join('');

  $('pHoldCount').innerText = currentHoldings.length;
}

// ─── v5b: CLOSED TRADES TABLE ─────────────────────────────
const fmtDT = d => d ? new Date(d).toLocaleString('en-IN', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  timeZone: 'Asia/Kolkata'
}) : '—';

function renderClosedTrades() {
  const tbody = $('closedTbody');
  if (!tbody) return;
  const cnt = $('tabClosedCount'); if (cnt) cnt.innerText = String(currentClosed.length);
  if (!currentClosed.length) {
    tbody.innerHTML = '<tr><td colspan="14" style="text-align:center; padding: 40px; color: var(--text-muted);">No closed trades yet.</td></tr>';
    return;
  }

  // v6: pending exits are listed but NOT counted as realized money yet.
  const tot = currentClosed.filter(t => !t.pending).reduce((s, t) => s + (Number(t.realized) || 0), 0);
  const pendCnt = currentClosed.filter(t => t.pending).length;
  const cntEl = $('tabClosedCount'); if (cntEl && pendCnt) cntEl.title = `${pendCnt} exit order(s) still awaiting fill`;

  tbody.innerHTML = currentClosed.map(t => {
    const booked = Number(t.realized) || 0;
    const est = Number(t.estRealized) || 0;
    const shown = t.pending ? est : booked;
    const cls = shown >= 0 ? 'pos' : 'neg';
    const pend = t.pending
      ? ` <span title="Exit order placed, awaiting broker fill" style="font-size:10px;color:var(--warning,#f59e0b);font-weight:700;">⏳ pending</span>` : '';
    const pctStr = (t.invested > 0 && shown)
      ? ` <span style="opacity:.65;font-size:11px">(${pct((shown / t.invested) * 100)}${t.pending ? ' est' : ''})</span>` : '';
    const part = t.partial
      ? ` <span title="Partial exit — remaining qty still open" style="font-size:10px;color:var(--warning);font-weight:700;">partial</span>` : '';
    const multi = t.sellCount > 1 ? ` <span style="opacity:.6;font-size:11px">×${t.sellCount}</span>` : '';
    return `<tr>
      <td><span class="sym">${t.sym}</span>${part}${pend}</td>
      <td>${t.product || '—'}</td>
      <td>${fmtDT(t.buyAt)}</td>
      <td>${t.buyQty}</td>
      <td>${inr(t.buyPx)}</td>
      <td>${fmtDT(t.sellAt)}${multi}</td>
      <td>${t.sellQty}</td>
      <td>${inr(t.sellAvg)}</td>
      <td>${inr(t.invested)}</td>
      <td style="font-weight:600">${t.ownCapital != null ? inr(t.ownCapital) : '<span style="opacity:.5">—</span>'}</td>
      <td>${inr(t.proceeds)}</td>
      <td class="${cls}" style="font-weight:700">${inr(shown)}${t.pending ? ' <span style="opacity:.6;font-size:10px">est.</span>' : ''}${pctStr}</td>
      <td class="${cls}" style="font-weight:700"
          title="${t.pending ? 'Estimated' : 'Realized'} ${inr(shown)} on own capital ${t.ownCapital != null ? inr(t.ownCapital) : '—'}">
        ${t.roiOnCapital == null ? '<span style="opacity:.5">—</span>' : pct(t.roiOnCapital)}</td>
      <td>${t.daysHeld == null ? '—' : t.daysHeld + 'd'}</td>
    </tr>`;
  }).join('');

  const totCap = currentClosed.reduce((s, t) => s + (Number(t.ownCapital) || 0), 0);
  tbody.innerHTML += `<tr style="font-weight:700;background:var(--bg-main);">
      <td colspan="9">TOTAL REALIZED (30d)</td>
      <td>${totCap ? inr(totCap) : '—'}</td>
      <td></td>
      <td class="${tot >= 0 ? 'pos' : 'neg'}">${inr(tot)}</td>
      <td class="${tot >= 0 ? 'pos' : 'neg'}">${totCap ? pct((tot / totCap) * 100) : '—'}</td>
      <td></td>
    </tr>`;
}

function updateTotalPnl() {
  let total = 0, invested = 0;
  currentPositions.forEach(p => {
    const ltp = pickLtp(p.angelToken || p.token, p.sym, p.ltp);
     total += (ltp && p.avgPrice) ? (ltp - p.avgPrice) * p.qty : (p.pnl || 0);
    invested += (Number(p.avgPrice) || 0) * (Number(p.qty) || 0);
  });
  currentHoldings.forEach(h => {
    const ltp = pickLtp(angelTokenBySym[normSym(h.sym)] || h.token, h.sym, h.ltp);
     total += (ltp && h.avgPrice) ? (ltp - h.avgPrice) * h.qty : (h.pnl || 0);
    invested += (Number(h.avgPrice) || 0) * (Number(h.qty) || 0);
  });

  const el = $('pTotalPnl');
  if (!el) return;
  const p = invested > 0 ? (total / invested) * 100 : null;   // ← % gain/loss on the strip
  el.innerText = inr(total) + (p == null ? '' : ` (${pct(p)})`);
  el.className = total >= 0 ? 'pos' : 'neg';
}

// ─── 5. LIVE PRICE STREAM (SSE) ───────────────────────────
let sseRetryTimer = null;

// ✅ Throttled table re-render on live ticks → P&L %, Day P&L, footer stay live
let portfolioRerenderTimer = null;
function schedulePortfolioRerender() {
  if (portfolioRerenderTimer) return;
  portfolioRerenderTimer = setTimeout(() => {
    portfolioRerenderTimer = null;
    renderPositions();
  }, 500);
}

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

        let touched = false;   // ✅ did any of these ticks belong to our book?
        for (const [tk, price] of Object.entries(data.ticks)) {
          if (currentPositions.some(x => String(x.angelToken || x.token) === String(tk))) touched = true;

          const posEl = $(`ltp-pos-${tk}`);
          if (posEl) posEl.innerText = inr(price);

          const cvEl = $(`cv-pos-${tk}`);
          if (cvEl) {
            const p = currentPositions.find(x => String(x.angelToken || x.token) === String(tk));
            if (p) {
              const cur = price * (Number(p.qty) || 0);
              const inv = (Number(p.avgPrice) || 0) * (Number(p.qty) || 0);
              cvEl.innerText = inr(cur);
              cvEl.className = cur >= inv ? 'pos' : 'neg';
            }
          }

          const holdEl = $(`ltp-hold-${tk}`);
          if (holdEl) holdEl.innerText = inr(price);
        }
        updateTotalPnl();

        // ✅ Recompute ALL P&L columns (% too) + BOOK TOTAL at most once / 500ms
        if (touched) schedulePortfolioRerender();
      }
       
    } catch (e) {}
  };

  es.onerror = () => {           // reconnect: dropped SSE = frozen budget book
    es.close();
    clearTimeout(sseRetryTimer);
    sseRetryTimer = setTimeout(connectSSE, 5000);
  };
}

// ✅ AngelOne LTP snapshot (same REST the scanner page uses).
// SSE only streams subscribed symbols — Kotak-book positions are usually NOT
// subscribed, so their LTP was frozen at the old broker snapshot. This pulls the
// latest LTP for every position/holding token and merges it into livePrices.
// Works while market is open AND after close (returns last traded price).
async function fetchEodCloses() {
  const syms = [...new Set(currentPositions.map(p => normSym(p.sym)).filter(Boolean))];
  if (!syms.length) return;
  try {
    const res = await fetch(`${API}/api/watchlist/eod-closes?syms=${encodeURIComponent(syms.join(','))}`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    if (json && json.closes) Object.assign(eodCloseBySym, json.closes);
  } catch (e) { console.error('EOD close fetch failed (keeping last values):', e.message); }
}

async function fetchLtpSnapshot() {
  const toks = [...new Set(currentPositions
    .map(p => String(p.angelToken || p.token || ''))
    .filter(t => t && t !== 'undefined' && t !== 'null'))];
  if (!toks.length) return;
  try {
    const res = await fetch(`${API}/api/screener/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({ tokens: toks })
    });
    const json = await res.json();
    if (Array.isArray(json.results)) {
      for (const r of json.results) {
        if (r && r.ltp) livePrices[String(r.token)] = Number(r.ltp);
      }
    }
  } catch (e) { console.error('LTP snapshot failed (keeping last values):', e.message); }
  // Market closed → DB ka EOD close official price hai; WS cache ka last tick nahi.
  if (!isMarketOpenIST()) await fetchEodCloses();
  renderPositions();   // P&L / Day P&L / BOOK TOTAL recompute with fresh LTP
}
window.fetchLtpSnapshot = fetchLtpSnapshot;

// ─── 6. ACTION HANDLERS ───────────────────────────────────
/* ─── v6 (2026-12-22): OPTIMISTIC EXIT ───────────────────────────────────
   Click par row portfolio se turant hatni hai — Kotak ki holdings book T+1
   settlement pe update hoti hai (CGCL 200 stayed live even though the SELL
   was COMPLETED), isliye hum broker refresh ka wait nahi karte.
   Same qty is also netted server-side, so a reload keeps it removed, and the
   trade goes to Exit Trades as "⏳ pending" instantly. If the exit order is
   later REJECTED/CANCELLED the row comes back on the next reload by itself. */
function optimisticExit(sym, exitQty, product, ltp) {
  const k = normSym(sym);
  const first = currentPositions.find(x => normSym(x.sym) === k) || {};
  const buyPx = Number(first.fillPrice || first.avgPrice) || 0;
  const grossQty = Math.abs(Number(first.qty) || 0) || Math.abs(Number(exitQty) || 0);

  let left = Math.abs(Number(exitQty) || 0);
  const taken = [];
  currentPositions = currentPositions.filter(p => {
    if (normSym(p.sym) !== k) return true;
    const q = Math.abs(Number(p.qty) || 0);
    const cut = Math.min(left, q);
    if (cut <= 0) return true;                       // nothing left to remove
    left -= cut;
    const net = q - cut;
    if (net <= 0) { taken.push(p); return false; }    // fully squared → drop row
    const scale = net / (q || 1);                     // partial → shrink in place
    p.qty = p.qty < 0 ? -net : net;
    if (p.userMargin != null) p.userMargin = Number(p.userMargin) * scale;
    if (p.brokerMargin != null) p.brokerMargin = Number(p.brokerMargin) * scale;
    p.exitPending = true;
    p.exitSoldQty = cut;
    return true;
  });

  const sellPx = Number(ltp) || 0;
  const est = (buyPx > 0 && sellPx > 0) ? (sellPx - buyPx) * exitQty : null;
  // Local history row — the next reload replaces it with the DB-accurate one.
  currentClosed = [{
    sym: first.sym || sym, product: first.product || product,
    buyQty: grossQty, buyPx, buyAt: first.executedAt || null,
    sellQty: exitQty, sellAvg: sellPx, sellAt: new Date().toISOString(), sellCount: 1,
    invested: Number(first.total_value) || (buyPx * grossQty),
    ownCapital: first.userMargin != null ? Number(first.userMargin) : null,
    realized: null, estRealized: est, pending: true, sellPendingQty: exitQty,
    partial: exitQty < grossQty,
    roiOnCapital: (Number(first.userMargin) > 0 && est != null)
      ? Number(((est / Number(first.userMargin)) * 100).toFixed(1)) : null,
    daysHeld: first.ageDays != null ? Number(first.ageDays) : null,
    buyStatus: 'PENDING'
  }, ...currentClosed.filter(t => normSym(t.sym) !== k)];

  renderPositions();
  renderClosedTrades();
  updateSquareOffButton();
  return taken.length > 0;
}

// ✅ Modal-driven Exit: single popup with quantity field
let pendingExit = null; // { sym, product, fullQty, ltp }

function exitPosition(sym, qty, product, ltp) {
  const prod = (product || 'CNC').toUpperCase();
  const fullQty = Math.abs(Number(qty)) || 0;
  if (!fullQty) return alert('Invalid quantity');

  pendingExit = { sym, product: prod, fullQty, ltp: Number(ltp) || 0 };

  $('exitModalSym').innerText = sym;
  $('exitModalProd').innerText = prod;
  $('exitModalFullQty').innerText = fullQty;
  $('exitModalMax').innerText = fullQty;
  $('exitModalLtp').innerText = '₹' + pendingExit.ltp;
  $('exitModalQty').value = fullQty;
  $('exitModalQty').max = fullQty;
  $('exitModalErr').innerText = '';
  $('exitModalConfirmBtn').disabled = false;
  $('exitModalConfirmBtn').innerText = '🚪 Confirm Exit';

  $('exitModal').classList.add('show');
  setTimeout(() => $('exitModalQty').focus(), 50);
}

function closeExitModal() {
  pendingExit = null;
  $('exitModal').classList.remove('show');
}

async function confirmExitModal() {
  if (!pendingExit) return;
  const { sym, product: prod, fullQty, ltp } = pendingExit;

  const rawQty = $('exitModalQty').value;
  const exitQty = Math.floor(Number(rawQty));
  if (!Number.isFinite(exitQty) || exitQty <= 0 || exitQty > fullQty) {
    $('exitModalErr').innerText = `Enter a valid qty between 1 and ${fullQty}`;
    return;
  }

  const btn = $('exitModalConfirmBtn');
  btn.disabled = true;
  btn.innerText = '⏳ Placing...';

  try {
    const res = await fetch(`${API}/api/watchlist/exit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ sym, qty: exitQty, product: prod, ltp })
    });
    const json = await res.json();

    if (json.success) {
      optimisticExit(sym, exitQty, prod, ltp);   // v6: vanish NOW, not on fill
      closeExitModal();
      if (typeof showToast === 'function') {
        showToast('✅ Exit Order Sent', `${exitQty} × ${sym} (${prod}) limit order placed. ID: ${json.orderId || '—'}`);
      } else {
        alert(`✅ Exit order placed: ${exitQty} × ${sym}`);
      }
      // 3.5s: syncOrderStatuses runs at 3s, so the reload sees the real fill.
      setTimeout(() => reloadAll(), 3500);
    } else {
      $('exitModalErr').innerText = json.error || 'Kotak rejected the exit order';
      btn.disabled = false;
      btn.innerText = '🚪 Confirm Exit';
    }
  } catch (err) {
    console.error('Exit failed:', err);
    $('exitModalErr').innerText = err.message || 'Network error';
    btn.disabled = false;
    btn.innerText = '🚪 Confirm Exit';
  }
}

// ─── 7. RELOAD / INIT ─────────────────────────────────────
async function reloadAll() {
  await loadAngelTokenMap();
  await loadPortfolio(false);
  await refreshBudget();
}
window.reloadAll = reloadAll;
window.refreshBudget = refreshBudget;
window.loadPortfolio = loadPortfolio;
// handy for the MTF section: window.__portfolio.positions.filter(p => /MTF/i.test(p.product))
Object.defineProperty(window, '__portfolio', {
  configurable: true,
  get: () => ({ positions: currentPositions.filter(p => !p.product || !/CNC|NRML/i.test(p.product)), holdings: currentPositions.filter(p => p.product && /CNC|NRML/i.test(p.product)), balance: lastBalance, budget: lastBudget })
});

window.addEventListener('load', () => {
  reloadAll();
  connectSSE();
  // Safety net if the SSE push never reaches this page (20s is gentle on Kotak)
  setInterval(() => refreshBudget(), 300000);
  setInterval(() => loadPortfolio(false), 300000);
  // Angel LTP refresh every 60s even if SSE drops or symbol never got subscribed
  setInterval(() => fetchLtpSnapshot(), 60000);
});
