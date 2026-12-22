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

// Helper: Monday of the CURRENT trading week (Mon-Fri), IST based.
// Sunday is treated as part of the week that just ended, so you get that
// week's Monday (the last completed session) instead of a future date.
function getWeekMonday() {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  const day = d.getUTCDay();                 // weekday in IST terms
  const diff = day === 0 ? -6 : 1 - day;     // Sun -> last Mon, Mon -> 0, Sat -> -5
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

const todayIst = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0];

// Live ticking / auto-refresh is only allowed while the selected mother date
// belongs to the CURRENT week (or is today / last working day).
function isLiveScanDate() {
  const sel = $('scanDate') ? $('scanDate').value : '';
  if (!sel) return false;
  return sel === todayIst() || sel === getLastWorkingDay() || sel >= getWeekMonday();
}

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

/* v7: Breakout column = DATE + TIME. Priority: broker/scanned breakout_ts →
   the live tick stamp this browser saw → the scan's breakout_time_ist string. */
function breakoutLabel(d, token) {
  const tk = String(token ?? d.token);
  const ts = d.breakout_ts || liveBreakout[tk];
  if (ts) return formatDateTimeNoSec(ts);
  if (d.breakout_time_ist) return String(d.breakout_time_ist).slice(0, 16);   // "YYYY-MM-DD HH:MM"
  return '—';
}

const formatDateTimeNoSec = (ts) => {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
    return ist.toISOString().replace('T', ' ').slice(0, 16);
  } catch { return '—'; }
};

let scanData = [];
let lastScanWeek = null;   // Monday of the week the CURRENT scan came from (fresh-week entry gate)
let todayEntries = {};   // SYM -> { status, order_id } for today's manual BTST entries
let btstRows = {};       // token -> { sym, mother_high, mother_date } (for the Entry button)
let liveSSE = null;
let latestTicks = {}; 
let motherHighMap = {};
let liveBreakout = {};   // v7: token → ISO time of the FIRST tick above Mother High
let refreshTimer = null;
let budgetQty = {};      // token -> { qty, lev, perShare, est } computed from Budget
let lastUiData = [];     // last rendered setup rows (for budget re-computation)
let priceDir = {};       // token -> 'up' | 'down' : last tick direction (LTP colour, like the watchlist)
let priceBase = {};      // token -> last close from the scan (baseline for the first live tick)
let stockOverrides = {}; // token -> { budget, qty, price, product } : per-stock tweaks from the Entry modal

// ─── 0b. BUDGET -> PER-STOCK QTY (real Kotak MTF margin) ─────
// Budget = user capital PER STOCK. For each row we ask the backend's
// RMS margin endpoint for qty=1 at the entry price -> userMargin per
// share. Qty = floor(Budget / perShare). Leverage shown in the tooltip.
// Margin API fail -> honest 25% MTF assumption, flagged in the tooltip.
const getBudget = () => Math.max(0, Number($('tradeBudget') ? $('tradeBudget').value : 0) || 0);

// ─── 0a'. PER-STOCK OVERRIDES (set from the Entry modal) ─────
// A manual per-stock budget/qty/price/product chosen in the popup wins over
// the global Budget box for that one setup. Persisted per scan date so a new
// day starts clean. Automation still uses its own path (mother-high trigger),
// but it reads budgetQty, so an override also sizes that stock in Auto-Trade.
const ovrKey = () => 'ta_btst_ovr_' + (($('scanDate') && $('scanDate').value) || 'none');
function loadOverrides() {
  try {
    const raw = JSON.parse(localStorage.getItem(ovrKey()) || '{}');
    stockOverrides = raw && typeof raw === 'object' ? raw : {};
  } catch (e) { stockOverrides = {}; }
}
function saveOverrides() {
  try { localStorage.setItem(ovrKey(), JSON.stringify(stockOverrides)); } catch (e) {}
}
function setOverride(token, patch) {
  const k = String(token);
  stockOverrides[k] = Object.assign({}, stockOverrides[k] || {}, patch);
  saveOverrides();
  delete budgetQty[k];            // force a recompute from the new budget/qty
}
function clearOverride(token) {
  delete stockOverrides[String(token)];
  delete budgetQty[String(token)];
  saveOverrides();
}
// Budget that actually sizes this stock: per-stock override first, else global.
const budgetFor = token => {
  const o = stockOverrides[String(token)];
  if (o && Number(o.budget) > 0) return Number(o.budget);
  return getBudget();
};

// Small non-blocking toast (replaces the alert() popups on entry results).
function toast(msg, kind = 'ok', ms = 4200) {
  let box = document.getElementById('btstToasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'btstToasts';
    box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:90;display:flex;flex-direction:column;gap:8px;max-width:min(420px,92vw);';
    document.body.appendChild(box);
  }
  const t = document.createElement('div');
  t.className = 'toast toast-' + kind;
  t.textContent = msg;
  box.appendChild(t);
  const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : (fn => setTimeout(fn, 16));
  raf(() => t.classList.add('in'));
  setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 260); }, ms);
}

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

function qtyLabel(token, info) {
  const o = stockOverrides[String(token)];
  if (!info) return budgetFor(token) > 0 ? '…' : '—';
  return (info.stale ? '⚠️' : '') + info.qty + (o && Number(o.budget) > 0 ? ' ✎' : '');
}

function paintQty(token, info) {
  const el = document.querySelector(`td[data-qty-token="${token}"]`);
  if (!el) return;
  const o = stockOverrides[String(token)];
  if (!info) { el.textContent = qtyLabel(token, null); el.title = ''; return; }
  el.textContent = qtyLabel(token, info);
  const src = info.nodata
    ? 'kotak_margin_cache me is stock ka MTF/intraday margin nahi hai (aur Kotak call fail) — Qty khali. Table me row bharo ya ek baar Entry popup kholo, wo auto-save ho jayegi.'
    : info.cached
      ? `kotak_margin_cache: ₹${info.perShare.toFixed(2)}/share → ${info.lev}${info.stale ? ' · ⚠️ leverage ' + (info.ageDays ?? '') + 'd purana, background me refresh ho raha hai' : ''}`
      : `live Kotak RMS: ₹${info.perShare.toFixed(2)}/share → ${info.lev}`;
  el.title = (o && o.budget > 0 ? 'Per-stock budget (Entry popup) — ' : '') +
    `Budget ₹${budgetFor(token)} / ${src}`;
}

// MARGIN per share — PRIMARY SOURCE = server ka `kotak_margin_cache` table
// (aapne MTF/Intraday margin/leverage Kotak website se manually bhara hai).
// => Qty instantly bhar jata hai, Kotak pe EK bhi call nahi, restart ka asar nahi.
// Fallback = /api/watchlist/margin (server pehle table padhta hai, tabhi Kotak),
// aur har real call ka result server table me wapas likh deta hai (self-healing).
// Data nahi mila = '—'. Purana `price * 0.25` estimate hataya — wo galat Qty deta tha.
const marginCache = {};                        // sym|qty|price|product -> real call result
const cacheMargin = {};                        // token|product -> { perShare, at, lev, stale }
const marginFailAt = {};                       // token|product -> last fail ts (backoff)
const MARGIN_RETRY_MS = 90 * 1000;             // fail ke baad 90 sec dobara call nahi
let batchInflight = null;

const marginKey = (d, qty, price, product) => `${d.token}|${qty}|${(+price).toFixed(2)}|${product}`;
const cKey = (d, product) => `${d.token}|${String(product || 'MTF').toUpperCase()}`;

// Poora Qty column EK batch call me — sirf table se, 0 Kotak request.
async function loadMarginCacheBatch(rows, product) {
  const items = (rows || []).filter(d => d && d.sym).map(d => ({
    sym: d.sym, token: d.token, product,
    price: latestTicks[d.token] ? Number(latestTicks[d.token]) : Number(d.mother_high)
  })).filter(i => Number(i.price) > 0);
  if (!items.length) return;
  try {
    const res = await fetch(`${API}/api/watchlist/margin/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({ items, product, warm: 12 })
    });
    const j = await res.json();
    if (!j.success || !j.data) return;
    for (const [k, v] of Object.entries(j.data)) {
      if (v && v.ok) cacheMargin[`${k}|${String(v.product || product).toUpperCase()}`] =
        { perShare: Number(v.perShare), at: Number(v.price), lev: v.lev, stale: !!v.stale };
    }
    console.log(`📦 [BTST Qty] cache ${j.hits} instant · ${j.misses} no-data · ${j.stale || 0} stale · ${j.warmed || 0} warming-up`);
  } catch (e) {}
}

async function fetchMargin(d, qty, price, product) {
  // 1) TABLE value, current price ke liye rescale (server ka same math)
  const c = cacheMargin[cKey(d, product)];
  if (c && c.perShare > 0 && c.at > 0 && price > 0) {
    return { perShare: +(c.perShare * (Number(price) / c.at)).toFixed(2),
             lev: c.lev, cached: true, stale: c.stale, est: false };
  }
  // 2) server: cache row first, Kotak call sirf tab jab table me kuch na ho
  //    backoff: last 90s me fail hua tha to call hi mat karo (retry storm se Bachat)
  const ck = cKey(d, product);
  if (Date.now() - (marginFailAt[ck] || 0) < MARGIN_RETRY_MS) return null;
  const key = marginKey(d, qty, price, product);
  if (marginCache[key]) return marginCache[key];
  let out = null;
  try {
    const res = await fetch(`${API}/api/watchlist/margin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({ sym: d.sym, qty, ltp: price, product, side: 'B', token: d.token, useCache: true })
    });
    const j = await res.json();
    if (j.success && Number(j.userMargin) > 0) {
      out = { perShare: +(Number(j.userMargin) / Math.max(1, Number(qty))).toFixed(2),
              lev: j.leverage || '—', cached: j.source === 'cache', stale: !!j.stale, est: false };
      if (out.cached) cacheMargin[cKey(d, product)] = { perShare: out.perShare, at: Number(price), lev: out.lev, stale: !!j.stale };
    } else if (j.blocked) {
      out = { perShare: 0, lev: '—', blocked: true, est: false };   // product-eligible nahi
    }
  } catch (e) {}
  if (out && out.perShare > 0) { marginCache[key] = out; delete marginFailAt[ck]; return out; }
  marginFailAt[ck] = Date.now();       // fail/no-data -> Qty '—' rahega, 90s tak chup
  return out && out.blocked ? out : null;
}

async function computeBudgetQtys(rowList) {
  const product = $('productType').value;
  const rows = rowList || lastUiData || [];
  const queue = rows.filter(d => !budgetQty[d.token]);

  // Table se ek batch me saari per-share values -> loop me mostly 0 API call.
  if (queue.length) {
    if (!batchInflight) batchInflight = loadMarginCacheBatch(rows, product)
      .then(r => { batchInflight = null; return r; });
    await batchInflight;
  }
  const CONC = 4;
  await Promise.all(Array.from({ length: Math.min(CONC, queue.length) }, async () => {
    while (queue.length) {
      const d = queue.shift();
      const o = stockOverrides[String(d.token)] || {};
      const budget = budgetFor(d.token);

      // Explicit qty typed in the Entry popup wins outright.
      if (Number(o.qty) > 0) {
        const price = latestTicks[d.token] ? Number(latestTicks[d.token]) : Number(d.mother_high);
        const m = price > 0 ? await fetchMargin(d, 1, Number(o.price) > 0 ? Number(o.price) : price, o.product || product) : null;
        budgetQty[d.token] = { qty: Math.floor(Number(o.qty)), lev: m ? m.lev : '—',
                               perShare: m ? m.perShare : 0, cached: !!(m && m.cached),
                               stale: !!(m && m.stale), manual: true, price: o.price || null };
        paintQty(d.token, budgetQty[d.token]);
        continue;
      }
      if (!(budget > 0)) { paintQty(d.token, null); continue; }

      const price = latestTicks[d.token] ? Number(latestTicks[d.token]) : Number(d.mother_high);
      if (!(price > 0)) { paintQty(d.token, null); continue; }
      const m = await fetchMargin(d, 1, price, product);
      if (!m || !(m.perShare > 0)) {
        // No cached margin + Kotak call failed / not eligible -> honest '—',
        // stock Start par unsized reh jayega (galat qty se better hai).
        budgetQty[d.token] = { qty: 0, lev: '—', perShare: 0, nodata: !(m && m.blocked),
                               blocked: !!(m && m.blocked), price };
        paintQty(d.token, null);
        continue;
      }
      const qty = Math.max(1, Math.floor(budget / m.perShare));
      budgetQty[d.token] = { qty, lev: m.lev, perShare: m.perShare, cached: m.cached,
                             stale: m.stale, price };
      paintQty(d.token, budgetQty[d.token]);
    }
  }));
}

// Set default date on load: MONDAY of the current trading week (was: last
// working day). Overrides are keyed by scan date, so load them with it.
$('scanDate').value = getWeekMonday();
loadOverrides();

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
        // Remember tick direction BEFORE overwriting the prices (watchlist-style
        // LTP colouring: last move up = green, down = red).
        for (const [tk, px] of Object.entries(msg.ticks)) {
          // compare with the last tick, else with the scan's close -> the very
          // first tick after a scan is coloured too
          const prev = latestTicks[tk] !== undefined ? latestTicks[tk] : priceBase[tk];
          if (prev !== undefined && Number(px) !== Number(prev)) {
            priceDir[tk] = Number(px) > Number(prev) ? 'up' : 'down';
          }
        }
        Object.assign(latestTicks, msg.ticks);
        updateLiveUI(msg.ticks);
        if (modalToken && msg.ticks[modalToken] !== undefined) paintModalLive();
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
  if (!isLiveScanDate()) return;  // Lock historical dates outside the current week

  for (const [token, price] of Object.entries(ticks)) {
    const data = motherHighMap[token];
    if (!data || !data.trEl) continue;

    // Update LTP (colour = last tick direction, like the watchlist page)
    if (data.ltpEl) {
      const dir = priceDir[token];
      data.ltpEl.innerHTML = (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + '₹' + (+price).toFixed(2);
      data.ltpEl.style.color = dir === 'up' ? 'var(--success)' : dir === 'down' ? 'var(--danger)' : '';
    }

    // Update Change % dynamically based on LTP vs Mother High
    if (data.changePctEl && data.mother_high) {
      const pct = ((price - data.mother_high) / data.mother_high) * 100;
      data.changePctEl.className = `change-pct-cell ${pctClass(pct)}`;
      data.changePctEl.textContent = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
    }

    // v7: pehla cross = breakout moment — Date+Time abhi cell me likho, scan ka
    //      wait mat karo (backend isi time ko btst_setups me stamp karta hai).
    if (price > data.mother_high && !liveBreakout[token] && data.btEl
        && (data.btEl.textContent || '').trim() === '—') {
      liveBreakout[token] = new Date().toISOString();
      data.btEl.textContent = formatDateTimeNoSec(liveBreakout[token]);
      data.btEl.style.color = 'var(--success)';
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

    // 2b. >0.5% above Mother High = extended -> auto engine does NOT chase,
    //     it waits for the retest back into the entry window.
    else if (price > data.mother_high * 1.005) {
      data.hasCrossed = true;
      data.badgeEl.innerHTML = `<span class="badge b-warn">🚫 EXT · wait retest</span>`;
      data.trEl.style.backgroundColor = 'rgba(243, 156, 18, 0.08)';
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
    lastScanWeek = json.week || null;   // fresh-week entry gate
    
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

    if (!isAutoRefresh && scanData.length > 0 && $('tradeMode').value === 'PAPER' && isLiveScanDate()) {
    const stocksToTrade = scanData.filter(d => d.is_breakout !== 'Ignore' && isFreshWeekBreakout(d)).map(d => ({
  sym: d.sym, token: d.token, mother_high: d.mother_high, sector: d.sector,
  ema_state: d.ema_state || null, ema_dist_pct: d.ema_dist_pct != null ? Number(d.ema_dist_pct) : null,
  qty: (budgetQty[d.token] && budgetQty[d.token].qty) || null
   }));
      
      if (stocksToTrade.length > 0 && $('startAutoBtn').style.display !== 'none') {
        setTimeout(() => $('startAutoBtn').click(), 250);  // let the Qty column size first
      }
    }
    
  } catch (e) {
    if (!isAutoRefresh) {
      $('tbody').innerHTML = `<tr><td colspan="15" style="text-align:center; padding: 20px; color: var(--danger);">Error: ${e.message}</td></tr>`;
    }
  }
}

// FRESH WEEK = jis week me BREAKOUT hua (mother_date nahi — wo kitna bhi purana
// ho sakta hai). breakout_time_ist backend se IST string aati hai "YYYY-MM-DD HH:MM:SS".
// Rows with no breakout yet = future setups, wo bhi fresh maane jaayenge.
function isFreshWeekBreakout(d) {
  if (!d.breakout_time_ist) return true;
  const day = String(d.breakout_time_ist).slice(0, 10);
  const mon = getWeekMonday();                    // current running week (Mon-Fri)
  const fri = (() => { const x = new Date(mon + 'T00:00:00+05:30'); x.setUTCDate(x.getUTCDate() + 4); return x.toISOString().slice(0, 10); })();
  return day >= mon && day <= fri;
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
  const key = String(d.sym || '').toUpperCase().replace(/-EQ$/, '');
  const e = todayEntries[key];
  if (e && (e.status === 'EXECUTED' || e.status === 'OPEN' || e.status === 'FILLED')) {
    return e.order_id === 'PAPER'
      ? `<span class="chip-entry chip-warn">📝 Paper</span>`
      : `<span class="chip-entry chip-ok">✅ #${e.order_id}</span>`;
  }
  if (e && e.status === 'PENDING') {
    // v7: BTST entry price above LTP is queued as a STOP (never sent as AMO)
    // v8: a queued row has NO broker order yet → the chip IS the edit button.
    //     Clicking reopens the same popup prefilled with ₹/qty/product, and
    //     saving MODIFIES that row (watchlistRoutes → dup PENDING branch).
    const isStop = String(e.note || '').includes('|STOP');
    const px = e.target_price != null ? Number(e.target_price).toFixed(2) : '—';
    return `<span class="chip-entry chip-warn" data-entry-token="${d.token}" style="cursor:pointer;"
            title="Queued ${isStop ? 'STOP' : 'LIMIT'} ₹${px} × ${e.qty || '—'} (${e.product || 'MTF'}) — no order at Kotak yet. Click to change price / qty / product or re-save.">
            ${isStop ? '🛑' : '⏳'} ₹${px} × ${e.qty || '—'} ✎</span>`
      + (e.id ? `<button class="chip-x" data-cancel-entry="${e.id}" data-cancel-sym="${d.sym}"
                 title="Cancel this queued entry — nothing has gone to Kotak yet"
                 style="margin-left:4px;border:1px solid var(--danger,#ef4444);background:transparent;color:var(--danger,#ef4444);border-radius:6px;cursor:pointer;font-size:11px;padding:1px 5px;">✕</button>` : '');
  }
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

    const ltpDir = priceDir[d.token];
    const currentLtp = latestTicks[d.token]
      ? (ltpDir === 'up' ? '▲ ' : ltpDir === 'down' ? '▼ ' : '') + '₹' + (+latestTicks[d.token]).toFixed(2)
      : '—';
    
    let currentPct = d.change_pct;
    if (latestTicks[d.token] && d.mother_high) {
       currentPct = ((latestTicks[d.token] - d.mother_high) / d.mother_high) * 100;
    }

    if (Number(d.next_close) > 0) priceBase[d.token] = Number(d.next_close);
    else if (Number(d.close) > 0) priceBase[d.token] = Number(d.close);

    motherHighMap[d.token] = { 
      mother_high: Number(d.mother_high), 
      hasCrossed: hasCrossed,
      trEl: null, 
      badgeEl: null, 
      ltpEl: null, 
      changePctEl: null,
      btEl: null                       // v7
    };

    return `<tr data-token="${d.token}">
      <td>${i + 1}</td>
      <td><span class="sym">${d.sym}</span></td>
      <td class="ltp-cell" data-ltp-token="${d.token}" style="font-weight:700;${ltpDir === 'up' ? 'color:var(--success);' : ltpDir === 'down' ? 'color:var(--danger);' : ''}">${currentLtp}</td>
      <td>${formatDateOnly(d.mother_date)}</td>
      <td class="change-pct-cell ${pctClass(currentPct)}">${currentPct != null ? Number(currentPct).toFixed(2) + '%' : '—'}</td>
      <td class="${pctClass(d.t1_pct)}">${d.t1_pct != null ? d.t1_pct + '%' : '—'}</td>
      <td>${d.breakout_rvol != null ? fmt(d.breakout_rvol, 2) + 'x' : '—'}</td>
      <td class="bt-cell" data-bt-token="${d.token}">${breakoutLabel(d, d.token)}</td>
      <td class="action-cell">${badge}</td>
      <td class="qty-cell" data-qty-token="${d.token}" style="font-weight:700;">${qtyLabel(d.token, budgetQty[d.token])}</td>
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
      motherHighMap[token].btEl = tr.querySelector('.bt-cell');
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

  // FRESH WEEK: arm list niche breakout_time se filter hoti hai. Ye sirf tab rokta
  // jab screen pe IS week ka setup hi nahi (jaise puri purani date ka scan).
  const thisWeekMonday = getWeekMonday();
  if (!scanData.some(d => d.is_breakout !== 'Ignore' && isFreshWeekBreakout(d))) {
    alert(`🚫 Auto-Trade is allowed only for THIS week's breakouts.\n\nCurrent week: ${thisWeekMonday} → +4 days\nNo row in this scan has a breakout inside that window.\n\n(Setup ki mother candle purani ho sakti hai — wo theek hai, breakout is week ka hona chahiye.)`);
    $('liveStatus').innerHTML = '🔴 Auto-Trade blocked — no current-week breakout';
    return;
  }

  const mode = $('tradeMode').value;
  let product = $('productType').value;
  const budget = getBudget();          // Budget is the single sizing source

  // Stocks to arm: CURRENT-WEEK breakouts only.
  // NOTE: 'Yes' ko ab block nahi kar rahe — 'Yes' ka matlab breakout IS week me hua
  // (breakout_time check niche). Aise stocks engine LEVEL_UP state me retest ka wait
  // karenge (+0.5% se upar kabhi chase nahi). Mother candle date purani ho to bhi
  // chalega — wo sirf batata hai level kis din bna tha.
  const pending = scanData.filter(d => d.is_breakout !== 'Ignore');
  const fresh = pending.filter(isFreshWeekBreakout);
  const stale = pending.filter(d => !isFreshWeekBreakout(d));
  if (stale.length) {
    console.warn(`🚫 [BTST] ${stale.length} setup(s) ka breakout IS week ka nahi -> not armed: ` +
      stale.slice(0, 8).map(d => `${d.sym}(${String(d.breakout_time_ist).slice(0,10)})`).join(', '));
  }

  // 0.5% rule: live price already above Mother High + 0.5% = extended, NOT chasing.
  // (Backend same check per-tick karta hai — ye sirf Start se pehle transparent warn.)
  const extended = fresh.filter(d => {
    const mh = Number(d.mother_high), ltp = latestTicks[d.token] ? Number(latestTicks[d.token]) : null;
    return mh > 0 && ltp != null && ltp > mh * 1.005;
  });
  if (extended.length) {
    console.warn(`🚫 [BTST] ${extended.length} setup(s) already >0.5% above Mother High -> no chase, entry only on retest into the level: ` + extended.slice(0, 8).map(d => d.sym).join(', '));
  }
  if (fresh.length === 0) {
    if (mode === 'REAL') alert('No CURRENT-week breakouts to arm (all are ignored or from past weeks).');
    $('liveStatus').innerHTML = '🔴 Auto-Trade not started — no fresh-week setups';
    return;
  }
  const ready = fresh;   // fresh = pending minus old-week breakouts

  // SIZE THEM FIRST. Budget -> per-stock qty uses the real Kotak margin for the
  // selected product (MTF / MIS / CNC give different leverage), so a mis-timed
  // Start used to fall through to the manual Qty box (=1) for every order.
  $('liveStatus').innerHTML = '<span style="color:var(--warning)">⏳ Sizing ' + ready.length + ' fresh-week setups from Budget…</span>';
  await computeBudgetQtys(ready);

  // Per-stock size comes from the Qty column: global Budget, a per-stock Budget
  // override, or a qty pinned in the Entry popup. Anything unsized is NOT armed
  // (it used to fall through to a mystery 1-lot order).
  const hasSize = d => budgetQty[d.token] && budgetQty[d.token].qty > 0;
  const sized   = ready.filter(hasSize);
  const unsized = ready.filter(d => !hasSize(d));
  const qtyOf   = d => budgetQty[d.token] ? budgetQty[d.token].qty : 0;

  if (budget <= 0 && sized.length === 0) {
    alert('💰 Budget ₹ / stock is required for Auto-Trade.\n\nQty is derived from Budget ÷ real Kotak margin per share (for the selected product), so with no Budget nothing can be sized.\n\nSet the Budget box (or pin a size for individual stocks in their Entry popup) and press Start again.');
    $('liveStatus').innerHTML = '🔴 Auto-Trade not started — Budget is empty';
    return;
  }

  const stocksToTrade = sized.map(d => ({
    sym: d.sym,
    token: d.token,
    mother_high: d.mother_high,
    mother_low: d.mother_low != null ? d.mother_low : null,   // weekly stop, if the scan has it
    ema_state: d.ema_state || null,                           // 10 EMA gate (2nd requirement)
    ema_dist_pct: d.ema_dist_pct != null ? Number(d.ema_dist_pct) : null,
    breakout_time_ist: d.breakout_time_ist || null,           // fresh-week proof
    sector: d.sector,
    qty: qtyOf(d)
  }));

  if (stocksToTrade.length === 0) {
    alert('❌ The margin API has not returned a size for any stock yet.\n\nWait a moment for the Qty column to fill (it queries Kotak RMS per stock), then press Start again.');
    $('liveStatus').innerHTML = '🔴 Auto-Trade not started — no sizes';
    return;
  }

  const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
  const pxOf = d => (latestTicks[d.token] ? Number(latestTicks[d.token]) : Number(d.mother_high) || 0);
  const totalValue  = sized.reduce((a, d) => a + qtyOf(d) * pxOf(d), 0);
  const totalMargin = sized.reduce((a, d) => a + qtyOf(d) * ((budgetQty[d.token] && budgetQty[d.token].perShare) || 0), 0);
  const samples     = sized.slice(0, 6).map(d => `${d.sym} ${qtyOf(d)}`).join(', ');
  const avgQ        = Math.round(sized.reduce((a, d) => a + qtyOf(d), 0) / sized.length);

  if (mode === 'REAL') {
    let msg = `⚠️ REAL MONEY → Kotak Neo\n\n`
      + `Mode: REAL · Product: ${product}\n`
      + `Budget: ${inr(budget)} per stock · margin needed ${inr(totalMargin)} (leverage from Kotak)\n`
      + `Stocks armed: ${stocksToTrade.length}` + (avgQ ? ` · avg qty ${avgQ}` : '') + `\n`
      + `Sizes: ${samples}${sized.length > 6 ? ' …' : ''}\n`
      + `Full order value if all fire: ~${inr(totalValue)}\n`
      + (unsized.length ? `\n⚠️ Skipping ${unsized.length} stock(s) with no size: ${unsized.slice(0, 5).map(d => d.sym).join(', ')}${unsized.length > 5 ? ' …' : ''}\n` : '')
      + `\nTrigger: live price crosses Mother High → MARKET BUY, but ONLY within +0.5% of Mother High (no chasing an extended move — wait for the retest).`
      + `\nGate: 10 EMA (2nd rule) — Above = OK, Below & ≤3% = OK, Below & >3% = entry blocked.`
      + `\nExit: SL to cost at +2R, then 12% trail; a REAL SELL goes out automatically.`
      + `\n\nStart auto-trading?`;

    if (product === 'MIS') {
      msg += `\n\n🚨 Product = MIS (intraday): Kotak ~3:25 pm auto square-off kar dega — BTST overnight hold nahi milega. MTF/CNC chahiye.`;
      const fixNow = confirm(msg + `\n\n[OK] = MTF pe switch karke start karo\n[Cancel] = bina start ke ruk jao`);
      if (!fixNow) { $('liveStatus').innerHTML = '🔴 Auto-Trade not started'; return; }
      product = 'MTF';
      $('productType').value = 'MTF';
      try { localStorage.setItem('ta_btst_product', 'MTF'); } catch (e) {}
      budgetQty = {};                       // margin changes with product -> re-size
      await computeBudgetQtys(ready);
      const relisted = ready.map(d => ({ d, q: budgetQty[d.token] })).filter(x => x.q && x.q.qty > 0);
      stocksToTrade.length = 0;
      relisted.forEach(({ d, q }) => stocksToTrade.push({
        sym: d.sym, token: d.token, mother_high: d.mother_high,
        mother_low: d.mother_low != null ? d.mother_low : null, sector: d.sector, qty: q.qty,
        ema_state: d.ema_state || null,
        ema_dist_pct: d.ema_dist_pct != null ? Number(d.ema_dist_pct) : null,
        breakout_time_ist: d.breakout_time_ist || null
      }));
      $('liveStatus').innerHTML = `<span style="color: var(--warning); font-weight: 700;">🚀 Product switched to MTF — ${stocksToTrade.length} setups re-armed</span>`;
    } else if (!confirm(msg)) {
      $('liveStatus').innerHTML = '🔴 Auto-Trade not started';
      return;
    }
  } else if (unsized.length) {
    console.warn(`⚠️ [BTST Auto] PAPER: skipping ${unsized.length} unsized stock(s): ` + unsized.map(d => d.sym).join(', '));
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
        scanWeek: thisWeekMonday,          // backend fresh-week guard
        config: { tradeMode: mode, productType: product, budget: budget }
      })
    });
    
    const json = await res.json();
    if (json.success) {
      $('startAutoBtn').style.display = 'none';
      $('stopAutoBtn').style.display = 'inline-flex';
      $('liveStatus').innerHTML = `<span style="color: var(--warning); font-weight: 700;">🚀 Auto-Trading ACTIVE (${mode} - ${product}) · ${stocksToTrade.length} setups armed · Budget ${inr(budget)}/stock</span>`;
      if (unsized.length) toast(`⏳ ${unsized.length} stock(s) not armed (no margin size yet): ${unsized.slice(0, 4).map(d => d.sym).join(', ')}${unsized.length > 4 ? '…' : ''} — press Start again in a second`, 'warn', 6000);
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

// ─── 5c. MANUAL ENTRY POPUP (Budget / Qty / Entry price per stock) ──────────
// The old flow was a native confirm() with zero controls. This is a proper
// modal: it shows the setup, lets you re-budget THIS stock, override Qty,
// pick the exact Entry (LIMIT) price and the Product for this one order,
// and re-checks real Kotak margin live as you type.
// Nothing here touches Auto-Trade: that still fires on the mother-candle high
// through /api/btst/start + the tick engine (it just reads the same Qty column,
// so a pinned per-stock size is respected there too).
let modalToken  = null;   // token of the row whose popup is open
let modalDriver = 'budget'; // which field drives the other: 'budget' | 'qty'
let modalTouched = false;   // did the user change anything from the defaults?
let modalMargin  = null;    // last margin result for the open popup
let marginTimer  = null;

const modalRow   = () => (modalToken ? btstRows[String(modalToken)] : null) || null;
const modalLtp   = () => (modalToken && latestTicks[modalToken] ? Number(latestTicks[modalToken]) : 0);
const modalPx    = () => (Number($('mPrice').value) > 0 ? Number($('mPrice').value) : 0);
const modalQty   = () => Math.floor(Number($('mQty').value) || 0);
const modalBudget= () => Math.max(0, Number($('mBudget').value) || 0);

function openEntryModal(token) {
  const d = btstRows[String(token)];
  if (!d) return toast('Setup row not found — please rescan.', 'bad');

  modalToken = String(token);
  modalTouched = false;
  const o = stockOverrides[modalToken] || {};
  const ltp = modalLtp() || Number(d.mother_high) || 0;
  const globalBudget = getBudget();
  const budget = Number(o.budget) > 0 ? Number(o.budget) : globalBudget;
  const autoQty = budgetQty[modalToken] ? budgetQty[modalToken].qty : 0;
  // v8: if this setup is already queued (PENDING, no broker order), prefill the
  //     popup with the queued values — otherwise you could never see/edit them.
  const queued = todayEntries[String(d.sym || '').toUpperCase().replace(/-EQ$/, '')];
  const isQueued = queued && queued.status === 'PENDING' && !queued.order_id;

  const qty = Number(o.qty) > 0 ? Math.floor(Number(o.qty))
          : (isQueued && Number(queued.qty) > 0 ? Math.floor(Number(queued.qty)) : (autoQty || 1));
  const price = Number(o.price) > 0 ? Number(o.price)
          : (isQueued && Number(queued.target_price) > 0 ? Number(queued.target_price)
             : (ltp ? +ltp.toFixed(2) : 0));
  const product = ['MTF', 'MIS', 'CNC'].includes(o.product) ? o.product
          : (isQueued && ['MTF', 'MIS', 'CNC'].includes(queued.product) ? queued.product : $('productType').value);

  $('mSym').textContent = d.sym;
  $('mSetup').innerHTML =
    `Mother candle <b>${formatDateOnly(d.mother_date)}</b> @ <b>₹${fmt(d.mother_high)}</b>`
    + ` &nbsp;·&nbsp; days inside <b>${d.days_inside != null ? d.days_inside : '—'}</b>`
    + ` &nbsp;·&nbsp; sector <b>${d.sector || '—'} (${d.sector_rank != null ? d.sector_rank : '—'})</b>`
    + ` &nbsp;·&nbsp; 10 EMA <b>${d.ema_state || '—'}</b>`;
  $('mHigh').textContent = '₹' + fmt(d.mother_high);
  $('mBudget').value = budget || '';
  $('mQty').value = qty;
  $('mPrice').value = price || '';
  $('mProduct').value = product;
  $('mMode').textContent = $('tradeMode').value === 'REAL' ? '💸 REAL · Kotak' : '📝 PAPER';
  $('mReset').style.visibility = (o.budget > 0 || o.qty > 0) ? 'visible' : 'hidden';
  $('mWarn').textContent = isQueued
    ? `🛑 Already queued at ₹${Number(queued.target_price).toFixed(2)} × ${queued.qty} (${queued.product}) — saving UPDATES this row, it does not place a second order.`
    : '';
  $('mSide').textContent = 'BUY';

  modalDriver = Number(o.qty) > 0 && !(Number(o.budget) > 0) ? 'qty' : 'budget';
  paintModalLive();
  $('entryModal').classList.add('open');
  refreshModalMargin(true);           // immediate, then debounced on typing
  setTimeout(() => { const el = $('mPrice'); if (el) el.focus(); }, 40);
}

function closeEntryModal() {
  $('entryModal').classList.remove('open');
  modalToken = null;
  modalMargin = null;
  if (marginTimer) { clearTimeout(marginTimer); marginTimer = null; }
}

// Live LTP / distance line inside the popup (also refreshed on every tick).
function paintModalLive() {
  if (!modalToken) return;
  const d = modalRow(); if (!d) return;
  const ltp = modalLtp();
  const dir = priceDir[modalToken];
  const el = $('mLtp');
  el.textContent = ltp > 0 ? (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + '₹' + ltp.toFixed(2) : '₹—';
  el.style.color = dir === 'up' ? 'var(--success)' : dir === 'down' ? 'var(--danger)' : '';
  const mh = Number(d.mother_high) || 0;
  const ref = modalPx() || ltp;
  if (ref > 0 && mh > 0) {
    const pct = ((ref - mh) / mh) * 100;
    const dist = $('mDist');
    dist.textContent = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '% vs mother';
    dist.style.color = pct >= 0 ? 'var(--success)' : 'var(--danger)';
  } else {
    $('mDist').textContent = '—'; $('mDist').style.color = '';
  }
}

// Ask the same RMS margin endpoint the Qty column uses, for THIS popup's size.
function refreshModalMargin(now) {
  if (marginTimer) clearTimeout(marginTimer);
  const run = async () => {
    const d = modalRow(); if (!d) return;
    const price = modalPx() || modalLtp() || Number(d.mother_high);
    if (!(price > 0)) { renderModalMargin(null); return; }
    const m = await fetchMargin(d, 1, price, $('mProduct').value);
    if (modalToken !== String(d.token)) return;    // popup moved on
    modalMargin = m;
    renderModalMargin(m);
  };
  if (now) run(); else marginTimer = setTimeout(run, 320);
}

function renderModalMargin(m) {
  const d = modalRow(); if (!d || !modalToken) return;
  const price = modalPx() || modalLtp() || Number(d.mother_high) || 0;
  let perShare = m ? m.perShare : (budgetQty[d.token] ? budgetQty[d.token].perShare : 0);
  let lev = m ? m.lev : (budgetQty[d.token] ? budgetQty[d.token].lev : '—');
  let budget = modalBudget();
  let qty = modalQty();

  if (perShare > 0) {
    if (modalDriver === 'budget' && budget > 0) {
      qty = Math.max(1, Math.floor(budget / perShare));
      $('mQty').value = qty;
    } else if (modalDriver === 'qty' && qty > 0) {
      budget = Math.round(qty * perShare);
      $('mBudget').value = budget;
    }
  }

  const need = perShare > 0 && qty > 0 ? perShare * qty : 0;
  $('mPerShare').textContent = perShare > 0
    ? '₹' + perShare.toFixed(2) + (m && m.cached ? ' (table)' : m && m.est ? ' (est.)' : ' (live)')
    : (m && m.blocked ? 'NOT ELIGIBLE' : '—');
  $('mLev').textContent = perShare > 0 ? lev : '—';
  $('mTotal').textContent = qty > 0 && price > 0 ? '₹' + (qty * price).toLocaleString('en-IN') : '—';
  $('mNeed').textContent = need > 0 ? '₹' + Math.round(need).toLocaleString('en-IN') : '—';
  $('mBudgetHint').textContent = perShare > 0 && budget > 0
    ? `≈ ${Math.floor(budget / perShare)} qty at ₹${perShare.toFixed(2)} margin/share`
    : 'Leave 0 to use the global Budget box / manual Qty';
  $('mQtyHint').textContent = perShare > 0 && qty > 0
    ? `needs ₹${Math.round(perShare * qty).toLocaleString('en-IN')} margin · ${lev} leverage`
    : 'querying margin…';

  // Warnings — MIS square-off, and a limit far away from the live tick.
  const warn = [];
  if ($('mProduct').value === 'MIS') warn.push('⚠️ MIS intraday hai — broker ~3:25 pm auto square-off kar dega. BTST ke liye MTF/CNC chahiye.');
  const ltp = modalLtp();
  if (ltp > 0 && price > 0 && price < ltp * 0.98) warn.push(`LIMIT ₹${price.toFixed(2)} is ${(ltp - price).toFixed(2)} below LTP ₹${ltp.toFixed(2)} — order will sit unfilled until price comes down.`);
  if (ltp > 0 && price > 0 && price > ltp * 1.02) warn.push(`LIMIT ₹${price.toFixed(2)} is ${(price - ltp).toFixed(2)} above LTP ₹${ltp.toFixed(2)} — you may pay more than market.`);
  const warnEl = $('mWarn');
  warnEl.innerHTML = warn.join('<br>');
  warnEl.style.display = warn.length ? 'block' : 'none';
  paintModalLive();
}

// Quick buttons for the entry price
function setModalPrice(mode) {
  const d = modalRow(); if (!d) return;
  const ltp = modalLtp() || Number(d.mother_high) || 0;
  let px = 0;
  if (mode === 'ltp') px = ltp;
  else if (mode === 'mother') px = Number(d.mother_high) || ltp;
  else if (mode === 'touch') px = ltp ? Math.round((ltp * 1.003) / 0.05) * 0.05 : Number(d.mother_high);
  if (px > 0) { $('mPrice').value = +px.toFixed(2); modalTouched = true; refreshModalMargin(true); }
}

async function submitBtstEntry() {
  const d = modalRow(); if (!d) return closeEntryModal();
  const qty = modalQty(), price = modalPx(), product = $('mProduct').value, budget = modalBudget();
  if (!(qty > 0)) return toast('Qty must be at least 1.', 'bad');
  if (!(price > 0)) return toast('Enter an Entry (LIMIT) price.', 'bad');

  const btn = $('mConfirm');
  btn.disabled = true; btn.textContent = '⏳ Placing…';
  try {
    const res = await fetch(`${API}/api/btst/entry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({
        userId: getUserId(), sym: d.sym, token: d.token, qty, product,
        ltp: modalLtp() > 0 ? modalLtp() : price,
        entryPrice: price,                       // exact LIMIT — see watchlistRoutes
        scanDate: $('scanDate').value, motherDate: d.mother_date
      })
    });
    const json = await res.json();
    if (json.ok) {
      // Pin the manual sizing to this stock only if the user actually changed something.
      if (modalTouched) setOverride(d.token, { budget: budget || null, qty, price, product });
      else clearOverride(d.token);
      closeEntryModal();
      await loadTodayEntries();
      render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
      if (json.queued) toast(`${json.modified ? '✏️' : (json.stopEntry ? '🛑' : '⏳')} ${d.sym} — ${json.error || 'queued as PENDING (Kotak session down)'}`, json.modified ? 'ok' : 'warn', 9000);
      else toast(`✅ ${json.qty || qty} x ${json.sym || d.sym} (${json.product || product}) @ ₹${json.price || price} · order ${json.orderId}${json.warning ? ' · ⚠️ ' + json.warning : ''}`, json.warning ? 'warn' : 'ok', 6000);
      if (json.warning && !json.queued) console.warn('⚠️ [BTST Entry]', json.warning);
    } else {
      await loadTodayEntries();
      render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
      toast('❌ ' + (json.error || 'Order failed'), 'bad', 8000);
    }
  } catch (err) {
    toast('❌ Request failed: ' + err.message, 'bad', 8000);
  } finally {
    btn.disabled = false; btn.textContent = '✅ Confirm Entry';
  }
}

// ─── popup wiring ───────────────────────────────────────────
$('mBudget').addEventListener('input', () => { modalDriver = 'budget'; modalTouched = true; renderModalMargin(modalMargin); });
$('mQty').addEventListener('input',    () => { modalDriver = 'qty';    modalTouched = true; renderModalMargin(modalMargin); });
$('mPrice').addEventListener('input',  () => { modalTouched = true; paintModalLive(); refreshModalMargin(); });
$('mProduct').addEventListener('change', () => { modalTouched = true; refreshModalMargin(true); });
document.querySelectorAll('[data-mpx]').forEach(b => b.addEventListener('click', () => setModalPrice(b.dataset.mpx)));
$('mReset').addEventListener('click', () => {
  if (!modalToken) return;
  clearOverride(modalToken);
  $('mBudget').value = getBudget() || '';
  modalDriver = 'budget'; modalTouched = false;
  budgetQty = {}; render({ data: scanData.filter(x => x.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
  refreshModalMargin(true);
  toast('↩️ Back to the global Budget / Qty settings.', 'ok', 2500);
});
$('mConfirm').addEventListener('click', submitBtstEntry);
$('mCancel').addEventListener('click', closeEntryModal);
$('mClose').addEventListener('click', closeEntryModal);
$('entryModal').addEventListener('mousedown', (ev) => { if (ev.target === $('entryModal')) closeEntryModal(); });
document.addEventListener('keydown', (ev) => {
  if (!$('entryModal').classList.contains('open')) return;
  if (ev.key === 'Escape') { ev.preventDefault(); closeEntryModal(); }
  if (ev.key === 'Enter' && ev.target && ev.target.tagName === 'INPUT') { ev.preventDefault(); submitBtstEntry(); }
});

document.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-entry-token]');
  if (btn) { openEntryModal(btn.dataset.entryToken); return; }   // manual -> popup

  // v8: cancel a queued (PENDING, no broker order) entry straight from the row
  const x = ev.target.closest('[data-cancel-entry]');
  if (x) cancelQueuedEntry(x.dataset.cancelEntry, x.dataset.cancelSym);
});

async function cancelQueuedEntry(id, sym) {
  if (!id) return;
  if (!confirm(`Cancel the queued entry for ${sym || 'this stock'}?\nNo order has gone to Kotak, so nothing is held.`)) return;
  try {
    const res = await fetch(`${API}/api/watchlist/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({ id: Number(id) })
    });
    const json = await res.json();
    if (json.success) {
      delete todayEntries[String(sym || '').toUpperCase().replace(/-EQ$/, '')];
      toast(`🗑 ${sym || 'Entry'} cancelled — queue cleared, no order sent.`, 'ok', 5000);
      render({ data: scanData.filter(d => d.is_breakout !== 'Ignore'), totalScanned: scanData.length, isLive: true, scanMs: '—' });
    } else toast('❌ ' + (json.error || 'Cancel failed'), 'bad', 6000);
  } catch (e) { toast('❌ Cancel failed: ' + e.message, 'bad', 6000); }
}

// ─── 6. INIT & EVENTS ─────────────────────────────────────
// Product default = MTF (set via `selected` in btst.html — BTST holds
// overnight, MIS would get auto square-off at ~3:25 pm). If the user
// deliberately picks MIS/CNC, remember that choice for the next load.
// BTST holds overnight, so a fresh session ALWAYS starts on MTF. The last
// choice is remembered only for MTF/CNC - MIS is never restored silently
// (it gets auto-square-off by the broker, which kills a BTST position).
try {
  const savedProd = localStorage.getItem('ta_btst_product');
  if (savedProd === 'CNC' || savedProd === 'MTF') $('productType').value = savedProd;
  else $('productType').value = 'MTF';
} catch (e) { $('productType').value = 'MTF'; }
$('productType').addEventListener('change', () => {
  try { localStorage.setItem('ta_btst_product', $('productType').value); } catch (e) {}
  Object.keys(cacheMargin).forEach(k => { if (!k.endsWith('|' + $('productType').value.toUpperCase())) delete cacheMargin[k]; });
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

$('scanDate').addEventListener('change', () => {
  loadOverrides();          // per-stock entry tweaks are stored per scan date
  budgetQty = {};
  runScan(false);
});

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
    if (isLiveScanDate()) runScan(true);   // current week (or today / last working day) only
  }, 60000); 
});
