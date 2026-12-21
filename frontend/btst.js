/* ============================================================
   BTST Frontend Logic (btst.js) - Auto-Scan, Live Feed & UI Filter
   ============================================================ */

const API = ''; 

// Bulletproof token fetcher for iframe context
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

// Extracts just the username string, preventing duplicate orders
const getUserId = () => {
  let uid = localStorage.getItem('ta_user') || localStorage.getItem('username') || 'admin';
  try {
    if (uid.startsWith('{')) {
      const parsed = JSON.parse(uid);
      uid = parsed.username || parsed.id || 'admin';
    }
  } catch (e) {}
  return uid;
};

const $ = id => document.getElementById(id);
const fmt = (v, d = 2) => v === null || v === undefined ? '—' : Number(v).toFixed(d);
const pctClass = v => v > 0 ? 'pos' : v < 0 ? 'neg' : '';

// Helper: Get Last Working Day (Yesterday)
function getLastWorkingDay() {
  let d = new Date(Date.now() + 5.5 * 3600 * 1000);
  d.setDate(d.getDate() - 1); // Start with yesterday
  while (d.getDay() === 0 || d.getDay() === 6) { // Skip Sat/Sun
    d.setDate(d.getDate() - 1);
  }
  return d.toISOString().slice(0, 10);
}

const formatDateOnly = (dateStr) => {
  if (!dateStr) return '—';
  return String(dateStr).split('T')[0]; 
};

const formatDateTimeNoSec = (ts) => {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
    return ist.toISOString().replace('T', ' ').slice(0, 16);
  } catch { return '—'; }
};

let scanData = [];
let todayEntries = {};   // SYM -> { status, order_id } for today's manual BTST entries
let btstRows = {};       // token -> { sym, mother_high, mother_date } (for the Entry button)
let liveSSE = null;
let latestTicks = {}; 
let motherHighMap = {}; 
let refreshTimer = null;
let budgetQty = {};      // token -> { qty, lev, perShare, est } computed from Budget
let lastUiData = [];     // last rendered setup rows (for budget re-computation)

// ─── 0b. BUDGET -> PER-STOCK QTY (real Kotak MTF margin) ─────
// Budget = user capital PER STOCK. For each row we ask the backend's
// RMS margin endpoint for qty=1 at the entry price -> userMargin per
// share. Qty = floor(Budget / perShare). Leverage shown in the tooltip.
// Margin API fail -> honest 25% MTF assumption, flagged in the tooltip.
const getBudget = () => Math.max(0, Number($('tradeBudget') ? $('tradeBudget').value : 0) || 0);

function sortSetups(arr) {
  // Confirmed first, then NEAREST -> FAR from mother_high (change% desc).
  // Applied inside render() so EVERY render path (scan, EMA toggle,
  // entry re-render) keeps the same order.
  const getEffectivePct = (item) => {
    const ltp = latestTicks[item.token] ? Number(latestTicks[item.token]) : null;
    if (ltp !== null && item.mother_high) {
      return ((ltp - Number(item.mother_high)) / Number(item.mother_high)) * 100;
    }
    return item.change_pct != null ? Number(item.change_pct) : -999;
  };
  const isConfirmed = (item) => {
    const ltp = latestTicks[item.token] ? Number(latestTicks[item.token]) : null;
    if (ltp !== null) return ltp >= Number(item.mother_high);
    return item.is_breakout === 'Yes';
  };
  return [...arr].sort((a, b) => {
    const aConf = isConfirmed(a) ? 0 : 1;
    const bConf = isConfirmed(b) ? 0 : 1;
    if (aConf !== bConf) return aConf - bConf;
    return getEffectivePct(b) - getEffectivePct(a);
  });
}

function paintQty(token, info) {
  const el = document.querySelector(`td[data-qty-token="${token}"]`);
  if (!el) return;
  if (!info) { el.textContent = getBudget() > 0 ? '…' : '—'; el.title = ''; return; }
  el.textContent = info.qty;
  el.title = info.est
    ? `Budget ₹${getBudget()} / assumed 25% MTF margin ₹${info.perShare.toFixed(2)}/share (margin API failed)`
    : `Budget ₹${getBudget()} / user margin ₹${info.perShare.toFixed(2)}/share → ${info.lev} leverage`;
}

async function computeBudgetQtys() {
  const budget = getBudget();
  const product = $('productType').value;
  const rows = lastUiData || [];
  if (!budget) { budgetQty = {}; rows.forEach(d => paintQty(d.token, null)); return; }
  const queue = rows.filter(d => !budgetQty[d.token]);
  const CONC = 4;
  await Promise.all(Array.from({ length: Math.min(CONC, queue.length) }, async () => {
    while (queue.length) {
      const d = queue.shift();
      const price = latestTicks[d.token] ? Number(latestTicks[d.token]) : Number(d.mother_high);
      if (!(price > 0)) { paintQty(d.token, null); continue; }
      let perShare = null, lev = null, est = false;
      try {
        const res = await fetch(`${API}/api/watchlist/margin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
          body: JSON.stringify({ sym: d.sym, qty: 1, ltp: price, product, side: 'B', token: d.token })
        });
        const j = await res.json();
        if (j.success && Number(j.userMargin) > 0) { perShare = Number(j.userMargin); lev = j.leverage; }
      } catch (e) {}
      if (!perShare) { perShare = price * 0.25; lev = '4.0x'; est = true; }
      const qty = Math.max(1, Math.floor(budget / perShare));
      budgetQty[d.token] = { qty, lev, perShare, est, price };
      paintQty(d.token, budgetQty[d.token]);
    }
  }));
}

// Set default date on load
$('scanDate').value = getLastWorkingDay();

// ─── 1. LIVE SSE CONNECTION ───────────────────────────────
function startSSE() {
  if (liveSSE) return;
  const token = getToken();
  if (!token) {
    $('liveStatus').textContent = '🔴 Auth token missing';
    $('liveStatus').style.color = 'var(--danger)';
    return;
  }

  const url = `${API}/api/screener/stream?token=${encodeURIComponent(token)}`;
  liveSSE = new EventSource(url);
  
  liveSSE.onopen = () => {
    $('liveStatus').textContent = '🟢 Live Feed Connected';
    $('liveStatus').style.color = 'var(--success)';
  };

  liveSSE.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'ltp' && msg.ticks) {
        Object.assign(latestTicks, msg.ticks);
        updateLiveUI(msg.ticks);
      }
    } catch (err) {}
  };

  liveSSE.onerror = () => {
    $('liveStatus').textContent = '🔴 Reconnecting...';
    $('liveStatus').style.color = 'var(--warning)';
  };
}

// ─── 2. UPDATE DOM (LTP + Dynamic 3-State Badge) ───────────
function updateLiveUI(ticks) {
  const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0];
  const selectedDate = $('scanDate').value;
  if (selectedDate !== todayIST && selectedDate !== getLastWorkingDay()) return; // Lock older historical dates

  for (const [token, price] of Object.entries(ticks)) {
    const data = motherHighMap[token];
    if (!data || !data.trEl) continue;

    // Update LTP
    if (data.ltpEl) {
      data.ltpEl.textContent = '₹' + (+price).toFixed(2);
    }

    // Update Change % dynamically based on LTP vs Mother High
    if (data.changePctEl && data.mother_high) {
      const pct = ((price - data.mother_high) / data.mother_high) * 100;
      data.changePctEl.className = `change-pct-cell ${pctClass(pct)}`;
      data.changePctEl.textContent = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
    }

    // 1. Price crossed above Mother High -> Confirmed Breakout
    if (price > data.mother_high) {
      data.hasCrossed = true;
      data.badgeEl.innerHTML = `<span class="badge b-yes">✅ YES</span>`;
      data.trEl.style.backgroundColor = 'rgba(16, 185, 129, 0.08)';
    } 
    // 2. Price fell back below Mother High after crossing -> False Break
    else if (data.hasCrossed && price < data.mother_high) {
      data.badgeEl.innerHTML = `<span class="badge b-warn">⚠️ FAKE</span>`;
      data.trEl.style.backgroundColor = 'rgba(239, 68, 68, 0.08)';
    }
  }

  // Recalculate summary confirmed counter dynamically on live tick update
  updateSummaryCounters();
}

// Helper to update summary counts without re-rendering entire table
function updateSummaryCounters() {
  const rows = document.querySelectorAll('#tbody tr[data-token]');
  let confirmedCount = 0;

  rows.forEach(tr => {
    const badge = tr.querySelector('.action-cell');
    if (badge && badge.textContent.includes('YES')) confirmedCount++;
  });

  const confirmedEl = document.querySelector('.card:nth-child(3) .card-val');
  if (confirmedEl) confirmedEl.textContent = confirmedCount;
}

// ─── 3. RUN SCAN ──────────────────────────────────────────
async function runScan(isAutoRefresh = false) {
  const date = $('scanDate').value;
  
  if (!isAutoRefresh) {
    $('tbody').innerHTML = `<tr><td colspan="15" style="text-align:center; padding: 20px; color: var(--text-muted);">Scanning ${date}... (this may take a few seconds)</td></tr>`;
    if ($('stopAutoBtn').style.display === 'inline-flex') {
        $('stopAutoBtn').click();
    }
  }

  try {
    const res = await fetch(`${API}/api/btst/scan?date=${date}`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    
    if (!json.success) throw new Error(json.error);
    
    scanData = json.data; 
    motherHighMap = {}; 
    
    if (scanData.length > 0) {
      const tokens = scanData.map(d => d.token);
      try {
        const ltpRes = await fetch(`${API}/api/screener/ltp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
          body: JSON.stringify({ tokens })
        });
        const ltpJson = await ltpRes.json();
        if (ltpJson.results) {
          ltpJson.results.forEach(r => {
            if (r.ltp) latestTicks[r.token] = r.ltp;
          });
        }
      } catch (err) {}
    }

    // FILTER DATA FOR UI: ALWAYS SHOW every scanned setup (breakout + pending ❌ No). Only 'Ignore' stays hidden.
   const uiData = scanData.filter(d => {
  if (d.is_breakout === 'Ignore') return false; // 🚫 Skip ignored stocks
  return true;
});

    // SORT DATA: Confirmed first (highest change_pct on top), then False Breaks (highest change_pct on top)
    uiData.sort((a, b) => {
      const getEffectivePct = (item) => {
        const ltp = latestTicks[item.token] ? Number(latestTicks[item.token]) : null;
        if (ltp !== null && item.mother_high) {
          return ((ltp - Number(item.mother_high)) / Number(item.mother_high)) * 100;
        }
        return item.change_pct != null ? Number(item.change_pct) : -999;
      };

      const isConfirmed = (item) => {
        const ltp = latestTicks[item.token] ? Number(latestTicks[item.token]) : null;
        if (ltp !== null) return ltp >= Number(item.mother_high);
        return item.is_breakout === 'Yes';
      };

      const aConf = isConfirmed(a) ? 0 : 1;
      const bConf = isConfirmed(b) ? 0 : 1;
      if (aConf !== bConf) return aConf - bConf;

      return getEffectivePct(b) - getEffectivePct(a);
    });

    // Entry chips reflect today's real orders -> pull them before rendering
    await loadTodayEntries();

    // Render only the filtered & sorted setups
    render({ 
      data: uiData, 
      totalScanned: scanData.length, 
      isLive: json.isLive, 
      scanMs: json.scanMs 
    });

    if (!isAutoRefresh && scanData.length > 0 && $('tradeMode').value === 'PAPER') {
    const stocksToTrade = scanData.filter(d => d.is_breakout !== 'Yes' && d.is_breakout !== 'Ignore').map(d => ({
  sym: d.sym, token: d.token, mother_high: d.mother_high, sector: d.sector,
  qty: (budgetQty[d.token] && budgetQty[d.token].qty) || null
   }));
      
      if (stocksToTrade.length > 0 && $('startAutoBtn').style.display !== 'none') {
        $('startAutoBtn').click();
      }
    }
    
  } catch (e) {
    if (!isAutoRefresh) {
      $('tbody').innerHTML = `<tr><td colspan="15" style="text-align:center; padding: 20px; color: var(--danger);">Error: ${e.message}</td></tr>`;
    }
  }
}

// ─── 4. RENDER UI ─────────────────────────────────────────
// Optional UI-only filter (checkbox #emaOnly). Backend untouched.
//   OFF  -> every stock (current behaviour)
//   ON   -> ema_state 'Above'                 -> keep
//           ema_state 'Below' & dist <= 3%    -> keep
//           ema_state 'Below' & dist > 3%     -> hide
//           no EMA data (ema_state null)      -> hide (status unknown)
// ema_dist_pct is an ABSOLUTE value from the API (direction lives in
// ema_state), so we compare dist and never assume a sign.
function emaPass(d) {
  const cb = $('emaOnly');
  if (!cb || !cb.checked) return true;
  if (!d.ema_state) return false;
  if (d.ema_state === 'Above') return true;
  return Number(d.ema_dist_pct) <= 3;
}

// Action column: one button per setup -> POST /api/btst/entry -> Kotak.
function entryCell(d) {
  const key = String(d.sym || '').toUpperCase();
  const e = todayEntries[key];
  if (e && (e.status === 'EXECUTED' || e.status === 'OPEN' || e.status === 'FILLED')) {
    return e.order_id === 'PAPER'
      ? `<span class="chip-entry chip-warn">📝 Paper</span>`
      : `<span class="chip-entry chip-ok">✅ #${e.order_id}</span>`;
  }
  if (e && e.status === 'PENDING')  return `<span class="chip-entry chip-warn">⏳ Queued</span>`;
  // SKIPPED / REJECTED / CANCELLED = dead row -> allow a retry click, with the
  // broker reason in the tooltip (a dead Kotak session must not lock the setup)
  const dead = e && ['SKIPPED', 'REJECTED', 'CANCELLED'].includes(e.status);
  return `<button class="btn-entry${dead ? ' btn-retry' : ''}" data-entry-token="${d.token}"
          ${dead ? `title="Previous attempt failed: ${e.rej_reason || 'order rejected'} — click to retry"` : ''}>${dead ? '🔁 Retry' : '🎯 Entry'}</button>`;
}

function render({ data, totalScanned, isLive, scanMs }) {
  const beforeEma = (data || []).length;
  data = (data || []).filter(emaPass);
  data = sortSetups(data);                     // nearest -> far change% on EVERY render path
  const emaHidden = beforeEma - data.length;   // rows hidden ONLY by the EMA checkbox
  lastUiData = data;
  const broke = data.filter(d => d.breakout_ts != null).length;
  
  // Confirmed: Count how many are currently above mother_high using live price or DB flag
  const confirmed = data.filter(d => {
    const livePrice = latestTicks[d.token] ? Number(latestTicks[d.token]) : null;
    if (livePrice !== null) {
      return livePrice >= Number(d.mother_high);
    }
    return d.is_breakout === 'Yes';
  }).length;
  
  let sumChg = 0, validChg = 0;
  data.forEach(d => {
    const livePrice = latestTicks[d.token] ? Number(latestTicks[d.token]) : null;
    if (livePrice !== null && d.mother_high) {
      sumChg += ((livePrice - Number(d.mother_high)) / Number(d.mother_high)) * 100;
      validChg++;
    } else if (d.change_pct !== null) {
      sumChg += Number(d.change_pct);
      validChg++;
    }
  });
  const avgChg = validChg ? (sumChg / validChg) : 0;

  $('summary').innerHTML = `
    <div class="card"><div class="card-label">Total Setups${emaHidden ? ' <span style="font-size:10px;color:var(--text-muted);font-weight:600;">(EMA filter: ' + emaHidden + ' hidden)</span>' : ''}</div><div class="card-val">${totalScanned || data.length}</div></div>
    <div class="card"><div class="card-label">Intraday Breakouts</div><div class="card-val" style="color: var(--warning)">${broke}</div></div>
    <div class="card"><div class="card-label">Confirmed (Close)</div><div class="card-val" style="color: var(--success)">${confirmed}</div></div>
    <div class="card"><div class="card-label">Avg Change %</div><div class="card-val ${pctClass(avgChg)}">${validChg ? avgChg.toFixed(2) : '0.00'}%</div></div>
    <div class="card"><div class="card-label">Scan Time</div><div class="card-val" style="font-size: 14px; margin-top: 6px;">${scanMs}ms</div></div>
  `;

  if (!data.length) {
    $('tbody').innerHTML = `<tr><td colspan="15" style="text-align:center; padding: 40px; color: var(--text-muted);">No setups found for this date.</td></tr>`;
    return;
  }

  $('tbody').innerHTML = data.map((d, i) => {
    const livePrice = latestTicks[d.token] ? Number(latestTicks[d.token]) : null;
    const hasCrossed = d.is_breakout === 'Yes' || d.breakout_ts != null || (livePrice !== null && livePrice > Number(d.mother_high));

    let badge = `<span class="badge b-no">❌ NO</span>`;
    if (hasCrossed) {
      if (livePrice !== null && livePrice < Number(d.mother_high)) {
        badge = `<span class="badge b-warn">⚠️ FAKE</span>`;
      } else if (livePrice !== null && livePrice >= Number(d.mother_high)) {
        badge = `<span class="badge b-yes">✅ YES</span>`;
      } else if (d.is_breakout === 'Yes') {
        badge = `<span class="badge b-yes">✅ YES</span>`;
      } else if (d.breakout_ts) {
        badge = `<span class="badge b-warn">⚠️ FAKE</span>`;
      }
    }

    const currentLtp = latestTicks[d.token] ? '₹' + (+latestTicks[d.token]).toFixed(2) : '—';
    
    let currentPct = d.change_pct;
    if (latestTicks[d.token] && d.mother_high) {
       currentPct = ((latestTicks[d.token] - d.mother_high) / d.mother_high) * 100;
    }

    motherHighMap[d.token] = { 
      mother_high: Number(d.mother_high), 
      hasCrossed: hasCrossed,
      trEl: null, 
      badgeEl: null, 
      ltpEl: null, 
      changePctEl: null 
    };

    return `<tr data-token="${d.token}">
      <td>${i + 1}</td>
      <td><span class="sym">${d.sym}</span></td>
      <td class="ltp-cell" style="font-weight:700;">${currentLtp}</td>
      <td>${formatDateOnly(d.mother_date)}</td>
      <td class="change-pct-cell ${pctClass(currentPct)}">${currentPct != null ? Number(currentPct).toFixed(2) + '%' : '—'}</td>
      <td class="${pctClass(d.t1_pct)}">${d.t1_pct != null ? d.t1_pct + '%' : '—'}</td>
      <td>${d.breakout_rvol != null ? fmt(d.breakout_rvol, 2) + 'x' : '—'}</td>
      <td>${formatDateTimeNoSec(d.breakout_ts)}</td>
      <td class="action-cell">${badge}</td>
      <td class="qty-cell" data-qty-token="${d.token}" style="font-weight:700;">${budgetQty[d.token] ? budgetQty[d.token].qty : (getBudget() > 0 ? '…' : '—')}</td>
      <td>${entryCell(d)}</td>
      <td>${d.ema_state ? `<span class="${d.ema_state === 'Above' ? 'pos' : 'neg'}" style="font-weight:700;">${d.ema_state}</span> <span style="color: var(--text-muted);">${d.ema_dist_pct != null ? d.ema_dist_pct + '%' : '—'}</span>` : '—'}</td>
      <td><strong>${d.sector || '—'}</strong> (${d.sector_rank || '—'})</td>
      <td>₹${fmt(d.mother_high)}</td>
      <td>${d.days_inside}</td>
    </tr>`;
  }).join('');

  // Keep a token -> setup map so the Entry button can send the right details.
  btstRows = {};
  (data || []).forEach(d => { btstRows[String(d.token)] = d; });

  document.querySelectorAll('#tbody tr').forEach(tr => {
    const token = tr.dataset.token;
    if (motherHighMap[token]) {
      motherHighMap[token].trEl = tr;
      motherHighMap[token].badgeEl = tr.querySelector('.action-cell');
      motherHighMap[token].ltpEl = tr.querySelector('.ltp-cell');
      motherHighMap[token].changePctEl = tr.querySelector('.change-pct-cell');
    }
  });

  computeBudgetQtys();   // fill the Qty column from Budget (cached per token)
}

// ─── 5. AUTO-TRADE CONTROLS ───────────────────────────────
$('startAutoBtn').addEventListener('click', async () => {
  if (!scanData || scanData.length === 0) {
    alert('Please scan a date first to load the watchlist.');
    return;
  }

  const mode = $('tradeMode').value;
  const product = $('productType').value;
  const qty = parseInt($('tradeQty').value) || 1;

  if (mode === 'REAL') {
    const confirmReal = confirm(`⚠️ WARNING: You are about to place REAL money orders via Kotak Neo.\n\nQty: ${qty}\nProduct: ${product}\n\nAre you sure?`);
    if (!confirmReal) return;
  }

  const stocksToTrade = scanData.filter(d => d.is_breakout !== 'Yes').map(d => ({
    sym: d.sym,
    token: d.token,
    mother_high: d.mother_high,
    sector: d.sector,
    qty: (budgetQty[d.token] && budgetQty[d.token].qty) || null   // budget-computed qty
  }));

  if (stocksToTrade.length === 0) {
    if (mode === 'REAL') alert('All stocks in this scan have already broken out.');
    return;
  }

  try {
    const res = await fetch(`${API}/api/btst/start`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({
        userId: getUserId(),
        stocks: stocksToTrade,
        config: { tradeMode: mode, productType: product, qty: qty, budget: getBudget() }
      })
    });
    
    const json = await res.json();
    if (json.success) {
      $('startAutoBtn').style.display = 'none';
      $('stopAutoBtn').style.display = 'inline-flex';
      $('liveStatus').innerHTML = `<span style="color: var(--warning); font-weight: 700;">🚀 Auto-Trading ACTIVE (${mode} - ${product})</span>`;
    } else {
      alert('Error: ' + json.error);
    }
  } catch (err) {
    alert('Failed to start Auto-Trade: ' + err.message);
  }
});

$('stopAutoBtn').addEventListener('click', async () => {
  try {
    const res = await fetch(`${API}/api/btst/stop`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ userId: getUserId() })
    });
    
    if (res.ok) {
      $('startAutoBtn').style.display = 'inline-flex';
      $('stopAutoBtn').style.display = 'none';
      $('liveStatus').innerHTML = `<span style="color: var(--success);">🟢 Live Feed Connected (Auto-Trade Stopped)</span>`;
    }
  } catch (err) {
    alert('Failed to stop Auto-Trade: ' + err.message);
  }
});

// ─── 5b. MANUAL ENTRY -> KOTAK (reuses watchlist engine) ────
async function loadTodayEntries() {
  try {
    const res = await fetch(`${API}/api/btst/entries?userId=${encodeURIComponent(getUserId())}`, {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const json = await res.json();
    if (json.success) {
      const LIVE = ['EXECUTED', 'OPEN', 'FILLED', 'PENDING'];
      todayEntries = {};
      json.data.forEach(r => {
        const key = String(r.sym || '').toUpperCase().replace(/-EQ$/, '');
        // live row wins over a dead/rejected one; otherwise newest wins
        const cur = todayEntries[key];
        if (!cur || (!LIVE.includes(cur.status) && LIVE.includes(r.status))) todayEntries[key] = r;
      });
    }
  } catch (e) { console.warn('entries load skipped:', e.message); }
}

async function placeBtstEntry(token, btn) {
  const d = btstRows[String(token)];
  if (!d) return alert('Setup row not found — please rescan.');
  const live = latestTicks[token] ? Number(latestTicks[token]) : Number(d.ltp || 0);
  // Budget mode -> the SAME qty the Qty column shows; else manual Qty input.
  const qty  = (getBudget() > 0 && budgetQty[token]) ? budgetQty[token].qty
             : (parseInt($('tradeQty').value) || 1);
  const product = $('productType').value;

  if (!confirm(`🎯 REAL ENTRY → Kotak\n\n${d.sym}\nSide: BUY\nQty: ${qty}  |  Product: ${product}${product === 'MIS' ? '\n⚠️ MIS intraday hai — broker ~3:25 pm auto square-off kar dega.\nBTST ke liye MTF/CNC chahiye. OK dabao to MIS hi jayega.' : ''}\nOrder type: LIMIT ~${live ? '₹' + live.toFixed(2) : 'LTP'} (execute-on-touch, like the watchlist)\nSetup: mother ${d.mother_date} @ ₹${d.mother_high}\n\nConfirm?`)) return;

  btn.disabled = true; btn.textContent = 'Placing…';
  try {
    const res = await fetch(`${API}/api/btst/entry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({
        userId: getUserId(), sym: d.sym, token: d.token, qty, product,
        ltp: live > 0 ? live : null,
        scanDate: $('scanDate').value, motherDate: d.mother_date
      })
    });
    const json = await res.json();
    if (json.ok) {
      alert(json.queued
        ? `⏳ Order queued as PENDING (Kotak session down).\n${json.error || ''}`
        : `✅ Order placed on Kotak.\nOrder ID: ${json.orderId}\n${json.qty} x ${json.sym} (${json.product}) @ ₹${json.price}${json.warning ? '\n\n⚠️ ' + json.warning : ''}`);
      if (json.warning && !json.queued) console.warn('⚠️ [BTST Entry]', json.warning);
      await loadTodayEntries();
      render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
    } else {
      alert('❌ ' + (json.error || 'Order failed'));
      await loadTodayEntries();
      render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
    }
  } catch (err) {
    alert('❌ Request failed: ' + err.message);
    btn.disabled = false; btn.textContent = '🎯 Entry';
  }
}

document.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-entry-token]');
  if (btn) placeBtstEntry(btn.dataset.entryToken, btn);
});

// ─── 6. INIT & EVENTS ─────────────────────────────────────
// Product default = MTF (set via `selected` in btst.html — BTST holds
// overnight, MIS would get auto square-off at ~3:25 pm). If the user
// deliberately picks MIS/CNC, remember that choice for the next load.
try {
  const savedProd = localStorage.getItem('ta_btst_product');
  if (savedProd && ['MIS', 'CNC', 'MTF'].includes(savedProd)) $('productType').value = savedProd;
} catch (e) {}
$('productType').addEventListener('change', () => {
  try { localStorage.setItem('ta_btst_product', $('productType').value); } catch (e) {}
  budgetQty = {};   // margin/leverage depends on product -> recompute Qty column
  render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
});

// Budget (user capital per stock) persisted like the product choice.
try {
  const savedBudget = localStorage.getItem('ta_btst_budget');
  if (savedBudget && Number(savedBudget) > 0) $('tradeBudget').value = savedBudget;
} catch (e) {}
$('tradeBudget').addEventListener('change', () => {
  try { localStorage.setItem('ta_btst_budget', $('tradeBudget').value); } catch (e) {}
  budgetQty = {};
  render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
});

$('scanDate').addEventListener('change', () => runScan(false));

// 10 EMA filter is UI-only: re-render from cached scan data, no API call.
$('emaOnly').addEventListener('change', () => {
  if (!scanData || !scanData.length) return;
  render({
    data: scanData.filter(d => d.is_breakout !== 'Ignore'),
    totalScanned: scanData.length,
    isLive: true,
    scanMs: '—'
  });
});

window.addEventListener('load', () => {
  startSSE(); 
  runScan(false);  // Initial manual scan

  // Start auto-refresh every 60 seconds
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    const date = $('scanDate').value;
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0];
    if (date === today || date === getLastWorkingDay()) {
      runScan(true); 
    }
  }, 60000); 
});
