/* ============================================================
   portfolio.js — Multi-Broker Portfolio Frontend Logic
   ------------------------------------------------------------
   CHANGE (2026-12-15): "MTF Positions" + "CNC Holdings" tabs merged
   into ONE default "All Portfolio" tab backed by a single detailed
   table (Symbol, Product, Qty, Avg Price, LTP, Overall P&L, Day P&L,
   Invested, Cur Value, User Margin, Broker Funded, Lev, Age, Action).

   Both books still come from the same GET /api/watchlist/portfolio/data
   call — nothing extra is fetched, and every previous fix is preserved:
   1. A failed Kotak call used to look like "No open positions." — now an
      error/stale banner is shown and the last good rows stay on screen.
   2. Portfolio + global budget still auto-refresh the moment an order is
      placed/filled (backend pushes {type:'portfolio_updated'} on the SSE
      stream), plus a 20s safety poll and a manual reloadAll() hook.
   3. Budget is still re-read from /balance + /budget-summary and pushed
      to the header/sidebar via a 'budget:updated' event.

   LIVE-PRICE SAFETY: a symbol can be in BOTH books at once (e.g. a CNC
   delivery holding plus an intraday MIS position), so ticks keyed by
   token can legitimately target two rows. Row DOM ids are therefore
   built from a UNIQUE row key (kind+token+index), not the bare token,
   and one tick updates every matching row.
   ============================================================ */

const API = '';
const readCookie = k => {
  const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + k + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
};
const getToken = () => {
  try {
    if (window.parent && typeof window.parent.getToken === 'function') {
      const pToken = window.parent.getToken();
      if (pToken && pToken !== 'undefined') return pToken;
    }
  } catch (e) {}
  const keys = ['ta_token', 'token', 'jwt', 'auth_token', 'access_token', 'ta_auth', 'ta_auth_token'];
  // Mobile webviews often land here before the parent injects the token, and
  // some builds keep it in sessionStorage/a cookie instead of localStorage —
  // look everywhere, and in the parent frame too (same-origin iframes share it).
  const stores = [localStorage, sessionStorage];
  try { if (window.parent && window.parent.localStorage) stores.push(window.parent.localStorage); } catch (e) {}
  try { if (window.parent && window.parent.sessionStorage) stores.push(window.parent.sessionStorage); } catch (e) {}
  for (const store of stores) {
    for (let k of keys) {
      let val = '';
      try { val = store.getItem(k); } catch (e) {}
      if (val && val.length > 20 && val !== 'undefined' && val !== 'null') return val;
    }
  }
  for (let k of keys) {
    const val = readCookie(k);
    if (val && val.length > 20 && val !== 'undefined' && val !== 'null') return val;
  }
  try {
    const urlToken = new URLSearchParams(location.search).get('token');
    if (urlToken && urlToken.length > 20) return urlToken;
  } catch (e) {}
  return '';
};

const $ = id => document.getElementById(id);
const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const esc = s => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
const normSym = s => String(s || '').toUpperCase().replace(/[\s.\-]/g, '');
const num = (v, dflt = 0) => { const n = Number(v); return isFinite(n) ? n : dflt; };

let livePrices = {};        // token(String) -> last traded price
let currentPositions = [];  // raw rows from the API (shape untouched)
let currentHoldings = [];   // raw rows from the API (shape untouched)
let allRows = [];           // normalized + derived rows currently rendered
let rowsByKey = new Map();  // rowKey -> row      (for live patching)
let keysByAlias = new Map();// alias -> Set(rowKey); alias = token / symbol /
                            // symbol-without-suffix, so a tick keyed ANY of those
                            // ways still reaches the row (broker feeds are not
                            // consistent about token vs symbol keys).
let activeBroker = '';
let lastBalance = null;      // ← never blank the budget when a refresh fails
let lastBudget = null;
let portfolioError = '';
let rowFilter = 'all';       // 'all' | 'pos' | 'hold'
let authRetries = 0;         // backoff counter for the Invalid-token retry loop

// ─── 1. TAB SWITCHING / FILTER ────────────────────────────
// There is only one tab now ("All Portfolio"). switchTab() is kept as the
// public entry point (other pages call it) and accepts the legacy 'pos' /
// 'hold' arguments by mapping them onto the table filter.
function switchTab(tab) {
  if (tab === 'pos' || tab === 'hold') { setFilter(tab); return; }
  setFilter('all');
}

function setFilter(f) {
  rowFilter = (f === 'pos' || f === 'hold') ? f : 'all';
  // Reflect the choice on the segment control (no-ops if it isn't present).
  document.querySelectorAll('#pFilter button').forEach(b => {
    b.classList.toggle('on', b.dataset.f === rowFilter);
  });
  const all = $('tabAll');
  if (all) all.classList.add('active');
  renderAll();
}

// ─── 2. FETCH PORTFOLIO DATA ──────────────────────────────
async function loadPortfolio(showLoading = true) {
  try {
    const res = await fetch(`${API}/api/watchlist/portfolio/data`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();

    if (!json.success) throw new Error(json.error || 'portfolio fetch failed');

    authRetries = 0;         // a good response cancels the retry backoff
    activeBroker = json.broker || 'Broker';
    if ($('pBrokerName')) $('pBrokerName').textContent = activeBroker.toUpperCase();

    // ✅ Only overwrite with real arrays; keep the previous snapshot otherwise.
    currentPositions = Array.isArray(json.positions) ? json.positions : [];
    currentHoldings = Array.isArray(json.holdings) ? json.holdings : [];

    // balance === null → backend could not read live cash: keep the old number
    // and badge it, instead of freezing silently on the pre-buy value.
    if (json.balance !== null && json.balance !== undefined) lastBalance = Number(json.balance);

    portfolioError = (json.errors && json.errors.length)
      ? `Broker feed problem: ${json.errors.join(' | ')}` : '';

    renderAll();
    renderStatus();
    if (showLoading) refreshBudget();
  } catch (err) {
    console.error('Failed to load portfolio:', err);
    portfolioError = err.message;
    renderStatus();          // ← keep rows, show why they may be incomplete
    // Mobile/iframes can boot before the parent injects the auth token: every
    // call 401s ("Invalid token") and the page sat on zeros forever. Retry with
    // backoff so it heals itself the moment the token becomes available.
    if (/invalid token|unauthorised|unauthorized|401/i.test(err.message) && authRetries < 4) {
      authRetries++;
      setTimeout(() => loadPortfolio(showLoading), 1500 * authRetries);
    } else {
      authRetries = 0;
    }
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
    if (el && val != null && isFinite(Number(val))) el.textContent = money(Number(val));
  }
  const badge = $('budgetStaleBadge') || $('budgetAsOf');
  if (badge) badge.style.display = b.balanceStale || b.budgetStale ? 'inline-block' : 'none';
}

// ─── 4. RENDER ────────────────────────────────────────────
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

// Rupees on top, % underneath. ids let a live tick rewrite just the numbers
// without re-rendering the row.
function stacked(rupees, percent, cls, idBase) {
  const v = idBase ? ` id="${idBase}-v"` : '';
  const p = idBase ? ` id="${idBase}-p"` : '';
  return `<td class="${cls || ''}" style="font-weight:700"><span${v}>${rupees}</span>` +
         `<div${p} style="font-size:11px;opacity:.75;font-weight:600">${percent}</div></td>`;
}

const POS_COLS = ['SYMBOL', 'PRODUCT', 'QTY', 'AVG PRICE', 'LTP',
  'OVERALL P&L', 'DAY P&L', 'INVESTED', 'CUR. VALUE',
  'USER MARGIN', 'BROKER FUNDED', 'LEV', 'AGE', 'ACTION'];

// Keeps the <thead> in the HTML in sync with the columns we render, and makes
// the wide table scroll horizontally on small screens.
function syncHeader(tbody) {
  const table = tbody && tbody.closest('table');
  const thead = table && table.tHead;
  if (!thead) return;
  thead.innerHTML = `<tr>${POS_COLS.map(c => `<th>${c}</th>`).join('')}</tr>`;
  table.style.minWidth = '1080px';
  if (table.parentElement) table.parentElement.style.overflowX = 'auto';
}

/*
  Normalize one broker row (position OR holding) into the shape the single
  table needs. The backend enriches POSITIONS with userMargin / brokerMargin /
  ageDays / dayOpen / confirmed, but not HOLDINGS — so every derived field
  falls back gracefully (and reads snake_case too, in case the API shape
  changes) instead of producing NaN. "—" is shown where the feed is silent;
  no numbers are invented.
*/
function buildRow(item, kind, idx) {
  const token = item.token ?? item.nseCode ?? item.instrumentToken ?? null;
  const sym = item.sym || item.symbol || item.tradingSymbol || '—';
  const qty = num(item.qty ?? item.quantity ?? item.netQty, 0);
  const avg = num(item.avgPrice ?? item.averagePrice ?? item.buyPrice, 0);
  const ltp = num(livePrices[String(token)] ?? item.ltp ?? item.lastPrice, avg);

  const product = item.product
    || (kind === 'hold' ? 'CNC' : (kind === 'pos' ? 'MIS' : ''));

  const invested = avg * qty;
  const curValue = ltp * qty;
  const reportedPnl = num(item.pnl, 0);
  const pnl = (ltp && avg) ? (ltp - avg) * qty : reportedPnl;
  const pnlPct = invested > 0 ? (pnl / invested) * 100 : null;

  const dayOpen = num(item.dayOpen ?? item.day_open, 0);
  // Driven by dayOpen only — so a row that has an open price but no tick yet
  // still gets live ids and fills in the moment the first price arrives.
  const hasDay = dayOpen > 0;
  const dayPnl = (hasDay && ltp) ? (ltp - dayOpen) * qty : null;
  const dayPct = (hasDay && ltp) ? ((ltp - dayOpen) / dayOpen) * 100 : null;

  const userM0 = (item.userMargin ?? item.user_margin) != null ? num(item.userMargin ?? item.user_margin, 0) || null : null;
  const brokerM0 = (item.brokerMargin ?? item.broker_margin) != null ? num(item.brokerMargin ?? item.broker_margin, 0) || null : null;

  /*
     Every column the old MTF tab had must also be LIVE for a CNC row.
     - If the (now enriched) API supplies the split, we always use it.
     - Otherwise a non-MTF position is funded entirely by the trader's own
       cash: user margin = invested, broker funded = 0, leverage = 1.0x.
       That is a definitional truth for delivery, not a guess — so it is
       shown, but flagged with "≈" + a tooltip.
     - MTF rows are NEVER defaulted like this: their whole purpose is the
       leverage split, so an unknown split stays "—" rather than pretending
       to be 1.0x.
  */
  const isMTF = /MTF/i.test(product);
  let userM = userM0, brokerM = brokerM0, derived = false;
  if (!isMTF && invested > 0) {
    if (userM == null) { userM = invested; derived = true; }
    if (brokerM == null) brokerM = 0;
  }
  const lev = userM > 0 ? invested / userM : null;

  let ageDays = item.ageDays ?? item.age_days ?? null;
  if (ageDays == null) {
    const since = item.executedAt || item.executed_at || item.updatedAt || item.entryDate;
    ageDays = since ? Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 86400000)) : null;
  }

  return {
    kind, idx, token, sym, qty, avg, ltp, product,
    invested, curValue, pnl, pnlPct,
    dayOpen: hasDay ? dayOpen : 0,
    dayPnl, dayPct, hasDay,
    userM, brokerM, lev, derived, ageDays,
    provisional: !!item.provisional,
    confirmed: item.confirmed !== false,
    // UNIQUE key: kind + token-or-symbol + index. Two rows for the same
    // symbol (holding + intraday) must never share DOM ids.
    key: `${kind}-${esc(token || sym)}-${idx}`
  };
}

// Recompute the price-dependent fields for a row at a given LTP.
// (Day P&L is recomputed inside applyTickToRow, which needs dayOpen on the row.)
function derive(r, ltp) {
  const price = Number(ltp) || r.ltp || 0;
  const curValue = price * r.qty;
  const pnl = (price && r.avg) ? (price - r.avg) * r.qty : r.pnl;
  const pnlPct = r.invested > 0 ? (pnl / r.invested) * 100 : null;
  return { price, curValue, pnl, pnlPct };
}

// Every spelling a tick key or a row key may use: raw, de-normalized-away
// punctuation, and the bare symbol before any exchange suffix (CGCL-EQ → CGCL).
const aliasesOf = v => {
  const u = String(v == null ? '' : v).toUpperCase().trim();
  if (!u) return [];
  return [...new Set([u, u.replace(/[\s.\-_/]/g, ''), u.split(/[\s.\-_/]/)[0]])];
};

function visibleRows() {
  const rows = [];
  if (rowFilter !== 'hold') currentPositions.forEach((p, i) => rows.push(buildRow(p, 'pos', i)));
  if (rowFilter !== 'pos') currentHoldings.forEach((h, i) => rows.push(buildRow(h, 'hold', i)));
  return rows;
}

function renderAll() {
  const tbody = $('allTbody');
  if (!tbody) return;            // old two-table markup — nothing to draw
  syncHeader(tbody);

  rowsByKey = new Map();
  keysByAlias = new Map();

  const emptyBoth = !currentPositions.length && !currentHoldings.length;
  if (emptyBoth) {
    tbody.innerHTML = `<tr><td colspan="${POS_COLS.length}" style="text-align:center; padding: 40px; color: var(--text-muted);">
      ${portfolioError ? 'Portfolio feed unavailable — retrying…' : 'No open positions or holdings.'}</td></tr>`;
    $('pPosCount') && ($('pPosCount').textContent = '0');
    $('pHoldCount') && ($('pHoldCount').textContent = '0');
    $('pRowCount') && ($('pRowCount').textContent = '0');
    allRows = [];
    const tf = tbody.closest('table') && tbody.closest('table').tFoot;
    if (tf) tf.innerHTML = '';
    updateTotalPnl();
    return;
  }

  allRows = visibleRows();

  // Filter active but that book is empty: say so, rather than drawing a blank grid.
  if (!allRows.length) {
    tbody.innerHTML = `<tr><td colspan="${POS_COLS.length}" style="text-align:center; padding: 40px; color: var(--text-muted);">
      ${portfolioError ? 'Feed unavailable — retrying…' : (rowFilter === 'pos' ? 'No open positions.' : 'No delivery holdings.')}</td></tr>`;
    $('pRowCount') && ($('pRowCount').textContent = '0');
    const tf = tbody.closest('table') && tbody.closest('table').tFoot;
    if (tf) tf.innerHTML = '';
    updateTotalPnl();
    return;
  }

  allRows.forEach(r => {
    rowsByKey.set(r.key, r);
    for (const a of [...aliasesOf(r.token), ...aliasesOf(r.sym)]) {
      if (!keysByAlias.has(a)) keysByAlias.set(a, new Set());
      keysByAlias.get(a).add(r.key);
    }
  });

  tbody.innerHTML = allRows.map(r => {
    const cls = r.pnl >= 0 ? 'pos' : 'neg';
    const dayCls = r.dayPnl == null ? '' : (r.dayPnl >= 0 ? 'pos' : 'neg');
    // ⏳ only while the fill is NOT yet confirmed by the broker book (FILLED).
    const tag = (r.provisional && r.confirmed === false)
      ? ' <span title="Placed, awaiting broker confirmation">⏳</span>' : '';
    const pill = `<span class="kind-pill ${r.kind === 'pos' ? 'kind-pos' : 'kind-hold'}" style="margin-left:6px">${r.kind === 'pos' ? 'POS' : 'HOLD'}</span>`;

    return `<tr>
      <td><span class="sym">${r.sym}</span>${pill}${tag}</td>
      <td>${r.product}</td>
      <td style="font-weight:600">${r.qty}</td>
      <td>${inr(r.avg)}</td>
      <td id="ltp-${r.key}" style="font-weight:600">${inr(r.ltp)}</td>
      ${stacked(inr(r.pnl), pct(r.pnlPct), cls, `pnl-${r.key}`)}
      ${r.hasDay
        ? stacked(r.dayPnl == null ? '—' : inr(r.dayPnl), pct(r.dayPct), dayCls, `day-${r.key}`)
        : '<td style="opacity:.5">—</td>'}
      <td>${inr(r.invested)}</td>
      <td id="cv-${r.key}" class="${r.curValue >= r.invested ? 'pos' : 'neg'}" style="font-weight:600">${inr(r.curValue)}</td>
      <td${r.derived ? ' title="Derived: delivery/intraday is funded entirely by your own cash"' : ''}>${r.userM == null ? '<span style="opacity:.5" title="Leverage split not reported by the broker">—</span>' : (r.derived ? '≈' : '') + inr(r.userM)}</td>
      <td${r.derived ? ' title="No broker funding on a delivery/intraday leg"' : ''}>${r.brokerM == null ? '<span style="opacity:.5" title="Leverage split not reported by the broker">—</span>' : inr(r.brokerM)}</td>
      <td>${r.lev ? (r.derived ? '≈' : '') + r.lev.toFixed(1) + 'x' : '—'}</td>
      <td>${ageStr(r.ageDays)}</td>
      <td><button class="btn btn-danger" onclick="exitPosition('${r.sym}', '${r.qty}', '${r.product}', '${r.kind}')">Exit</button></td>
    </tr>`;
  }).join('');

  $('pPosCount') && ($('pPosCount').textContent = currentPositions.length);
  $('pHoldCount') && ($('pHoldCount').textContent = currentHoldings.length);
  $('pRowCount') && ($('pRowCount').textContent = allRows.length);

  renderTotals();
  updateTotalPnl();
}

function totalsOf(rows) {
  return {
    invested: rows.reduce((s, r) => s + r.invested, 0),
    cur: rows.reduce((s, r) => s + r.curValue, 0),
    pnl: rows.reduce((s, r) => s + r.pnl, 0),
    day: rows.reduce((s, r) => s + (r.dayPnl || 0), 0),
    userM: rows.reduce((s, r) => s + (r.userM || 0), 0),
    brokerM: rows.reduce((s, r) => s + (r.brokerM || 0), 0),
    anyDay: rows.some(r => r.dayPnl != null)
  };
}

function renderTotals() {
  const tbody = $('allTbody');
  const table = tbody && tbody.closest('table');
  if (!table) return;
  let tf = table.tFoot || table.createTFoot();
  const t = totalsOf(allRows);
  tf.innerHTML = `<tr style="font-weight:700">
    <td>BOOK TOTAL</td><td></td><td></td><td></td><td></td>
    ${stacked(inr(t.pnl), pct(t.invested > 0 ? (t.pnl / t.invested) * 100 : null), t.pnl >= 0 ? 'pos' : 'neg', 'foot-pnl')}
    ${t.anyDay ? stacked(inr(t.day), '', t.day >= 0 ? 'pos' : 'neg', 'foot-day') : '<td>—</td>'}
    <td>${inr(t.invested)}</td>
    <td id="foot-cur" class="${t.cur >= t.invested ? 'pos' : 'neg'}">${inr(t.cur)}</td>
    <td>${inr(t.userM)}</td><td>${inr(t.brokerM)}</td><td></td><td></td><td></td>
  </tr>`;
}

// Re-patch the money cells (and the footer totals) after a tick, without
// re-rendering rows — keeps hover/focus state and avoids layout thrash.
function patchStacked(base, rupees, percent, cls) {
  const v = $(`${base}-v`);
  const p = $(`${base}-p`);
  const td = v && v.closest ? v.closest('td') : null;
  if (v) v.textContent = rupees;
  if (p) p.textContent = percent;
  if (td) td.className = cls || '';
}

function applyTickToRow(r, price) {
  const d = derive(r, price);
  r.ltp = d.price;
  r.curValue = d.curValue;
  r.pnl = d.pnl;
  r.pnlPct = d.pnlPct;
  if (r.hasDay) {
    const dayOpen = r.dayOpen || 0;
    r.dayPnl = (d.price && dayOpen) ? (d.price - dayOpen) * r.qty : null;
    r.dayPct = (d.price && dayOpen) ? ((d.price - dayOpen) / dayOpen) * 100 : null;
  }

  const ltpEl = $(`ltp-${r.key}`);
  if (ltpEl) ltpEl.textContent = inr(d.price);

  patchStacked(`pnl-${r.key}`, inr(d.pnl), pct(d.pnlPct), d.pnl >= 0 ? 'pos' : 'neg');

  if (r.hasDay && r.dayPnl != null) {
    patchStacked(`day-${r.key}`, inr(r.dayPnl), pct(r.dayPct), r.dayPnl >= 0 ? 'pos' : 'neg');
  }

  const cvEl = $(`cv-${r.key}`);
  if (cvEl) {
    cvEl.textContent = inr(d.curValue);
    cvEl.className = d.curValue >= r.invested ? 'pos' : 'neg';
  }
}

function updateTotalPnl() {
  let total = 0, invested = 0;

  currentPositions.forEach(p => {
    const tk = String(p.token);
    const ltp = livePrices[tk] != null ? Number(livePrices[tk]) : num(p.ltp, 0);
    const avg = num(p.avgPrice, 0), qty = num(p.qty, 0);
    total += (ltp && avg) ? (ltp - avg) * qty : num(p.pnl, 0);
    invested += avg * qty;
  });
  currentHoldings.forEach(h => {
    const tk = String(h.token);
    const ltp = livePrices[tk] != null ? Number(livePrices[tk]) : num(h.ltp, 0);
    const avg = num(h.avgPrice, 0), qty = num(h.qty, 0);
    total += (ltp && avg) ? (ltp - avg) * qty : num(h.pnl, 0);
    invested += avg * qty;
  });

  const el = $('pTotalPnl');
  if (!el) return;
  const p = invested > 0 ? (total / invested) * 100 : null;   // ← % gain/loss on the strip
  el.textContent = inr(total) + (p == null ? '' : ` (${pct(p)})`);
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
        let touched = false;

        for (const [tk, price] of Object.entries(data.ticks)) {
          // Ticks are normally keyed by instrument token; fall back to the
          // normalized symbol so a symbol-keyed stream (or a row whose token
          // the broker omitted) still updates live.
          // Match the tick key against every alias of every row (token, symbol,
          // bare symbol) — whichever naming the stream uses, the row updates.
          let keys = null;
          for (const a of aliasesOf(tk)) {
            const hit = keysByAlias.get(a);
            if (hit && hit.size) { keys = hit; break; }
          }
          if (!keys) continue;
          touched = true;
          // NOTE: a token can map to >1 row (holding + intraday) — update all.
          keys.forEach(k => {
            const r = rowsByKey.get(k);
            if (r) applyTickToRow(r, price);
          });
        }

        if (touched) {
          syncLiveTotals();
          updateTotalPnl();
        } else {
          updateTotalPnl();
        }
      }
    } catch (e) { console.error('portfolio SSE tick error:', e); }
  };

  es.onerror = () => {           // reconnect: dropped SSE = frozen budget book
    es.close();
    clearTimeout(sseRetryTimer);
    sseRetryTimer = setTimeout(connectSSE, 5000);
  };
}

// Keep the BOOK TOTAL row honest between the 45s data polls.
function syncLiveTotals() {
  if (!allRows.length) return;
  const t = totalsOf(allRows);
  patchStacked('foot-pnl', inr(t.pnl), pct(t.invested > 0 ? (t.pnl / t.invested) * 100 : null), t.pnl >= 0 ? 'pos' : 'neg');
  if (t.anyDay) patchStacked('foot-day', inr(t.day), '', t.day >= 0 ? 'pos' : 'neg');
  const cur = $('foot-cur');
  if (cur) {
    cur.textContent = inr(t.cur);
    cur.className = t.cur >= t.invested ? 'pos' : 'neg';
  }
}

// ─── 6. ACTION HANDLERS ───────────────────────────────────
async function exitPosition(sym, qty, product, kind) {
  const label = product ? `${sym} (${product})` : sym;
  if (!confirm(`Are you sure you want to square off ${label}?`)) return;
  // Note: We will wire this to the backend order placement route in the next step
  alert(`Order placement to square off ${label} will be wired in the next step.`);
  reloadAll();
}

// ─── 7. BACK-COMPAT SHIMS ─────────────────────────────────
// Anything still calling the old two-table API keeps working: both now
// simply redraw the single combined table.
function renderPositions() { renderAll(); }
function renderHoldings() { renderAll(); }

// ─── 8. RELOAD / INIT ─────────────────────────────────────
async function reloadAll() {
  await loadPortfolio(false);
  await refreshBudget();
}
window.reloadAll = reloadAll;
window.refreshBudget = refreshBudget;
window.loadPortfolio = loadPortfolio;
window.switchTab = switchTab;
window.setFilter = setFilter;
window.renderAll = renderAll;
window.renderPositions = renderPositions;   // legacy aliases
window.renderHoldings = renderHoldings;     // legacy aliases
window.exitPosition = exitPosition;
// still valid, and now also exposes the merged view:
// window.__portfolio.rows === positions + holdings as one list
Object.defineProperty(window, '__portfolio', {
  configurable: true,
  get: () => ({
    positions: currentPositions,
    holdings: currentHoldings,
    rows: allRows,
    filter: rowFilter,
    balance: lastBalance,
    budget: lastBudget
  })
});

window.addEventListener('load', () => {
  setFilter('all');   // ← default tab is "All Portfolio"
  reloadAll();
  connectSSE();
  // Safety net if the SSE push never reaches this page (20s is gentle on Kotak)
  setInterval(() => refreshBudget(), 20000);
  setInterval(() => loadPortfolio(false), 45000);
});
