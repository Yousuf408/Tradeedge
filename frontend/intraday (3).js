/* ============================================================
   INTRADAY.JS — 15-min ORB screener (screening only, no trade logic)
   ------------------------------------------------------------
   Levels : first15_high / first15_low  (fallback ws_15min_*[1])
   Mid    : (high + low) / 2
   Screen : 15-min candle CLOSE (ws_15min_close) below the mid
   Live   : /api/screener/stream SSE ticks → state re-judged instantly
   ============================================================ */

const API = '';

const getToken = () => {
  try {
    if (window.parent && typeof window.parent.getToken === 'function') {
      const p = window.parent.getToken();
      if (p && p !== 'undefined') return p;
    }
  } catch (e) {}
  const keys = ['ta_token', 'token', 'jwt', 'auth_token', 'access_token', 'ta_auth', 'ta_auth_token'];
  for (const k of keys) {
    const v = localStorage.getItem(k);
    if (v && v.length > 20 && v !== 'undefined' && v !== 'null') return v;
  }
  return '';
};

const $ = id => document.getElementById(id);
const fmt = (v, d = 2) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? '—' : Number(v).toFixed(d);
const pctCls = v => v > 0 ? 'pos' : v < 0 ? 'neg' : 'mut';
const istNow = () => new Date(Date.now() + 5.5 * 3600 * 1000);
const todayIst = () => istNow().toISOString().slice(0, 10);

const BEAR_STATES = ['BELOW_MID', 'BREAKDOWN'];
const BULL_STATES = ['ABOVE_MID', 'BREAKOUT'];

let scanRows = [];      // rows straight from /api/intraday/scan
let viewRows = [];      // after filters+sort (what the table shows)
let liveTicks = {};     // token -> last SSE LTP
let tickDir = {};       // token -> 'up' | 'down'
let sse = null;
let refreshTimer = null;
let sortBy = 'vs_mid_pct';
let sortDir = 1;        // 1 = asc (closest above mid first for bear = most-negative on top handled below)
let side = 'bear';

const AUTO_REFRESH_MS = 60000;

/* ============================================================
   1 — PRICE + STATE  (single source of truth for the page)
   ------------------------------------------------------------
   _ltp = what the LTP column SHOWS  (live tick first)
   _px  = what the STATE is judged on (candle close, or live tick)
   ============================================================ */
function livePrice(d) {
  const live = liveTicks[String(d.token)];
  if (live != null) return Number(live);
  return (d.ltp != null) ? Number(d.ltp)
       : (d.last_close != null) ? Number(d.last_close) : null;
}
function refPrice(d) {                       // judging price
  if (!$('useClose').checked) return livePrice(d);
  return (d.last_close != null) ? Number(d.last_close) : livePrice(d);
}

function stateOf(d, px) {
  if (d.orb_mid == null || d.orb_low == null || px == null) return 'PENDING';
  if (!d.candles_after) return 'PENDING';      // ORB formed, but no 15-min close after it yet
  if (px > Number(d.orb_high)) return 'BREAKOUT';
  if (px < Number(d.orb_low))  return 'BREAKDOWN';
  if (Math.abs(px - Number(d.orb_mid)) / Number(d.orb_mid) * 100 <= 0.05) return 'INSIDE';
  return px >= Number(d.orb_mid) ? 'ABOVE_MID' : 'BELOW_MID';
}

const isBelowMid = d => BEAR_STATES.includes(stateOf(d, refPrice(d)));
const isAboveMid = d => BULL_STATES.includes(stateOf(d, refPrice(d)));

function applyRowCalc(d) {                    // live price fields, recomputed on every tick
  const px = refPrice(d);
  const lp = livePrice(d);
  const mid = d.orb_mid != null ? Number(d.orb_mid) : null;
  d._px = px;                                 // judged
  d._ltp = lp;                                // shown
  d._state = stateOf(d, px);
  d._live_state = stateOf(d, lp);             // for the "crossed but candle open" hint
  d._vs_mid = (mid && px != null) ? ((px - mid) / mid) * 100 : null;
  d._vs_high = (d.orb_high && px != null) ? ((px - Number(d.orb_high)) / Number(d.orb_high)) * 100 : null;
  d._chg = (d.prev_close && lp != null) ? ((lp - Number(d.prev_close)) / Number(d.prev_close)) * 100 : d.day_chg_pct;
  return d;
}

/* ============================================================
   2 — LIVE FEED (SSE) — same stream the screener/BTST page uses
   ============================================================ */
function startSSE() {
  if (sse) return;
  const tk = getToken();
  if (!tk) { setLiveStatus('🔴 Auth token missing', 'var(--danger)'); return; }

  sse = new EventSource(`${API}/api/screener/stream?token=${encodeURIComponent(tk)}`);
  sse.onopen = () => setLiveStatus('🟢 Live Feed Connected', 'var(--success)');
  sse.onerror = () => setLiveStatus('🔴 Reconnecting…', 'var(--warning)');

  sse.onmessage = ev => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type !== 'ltp' || !msg.ticks) return;

    let touched = false;
    for (const [token, px] of Object.entries(msg.ticks)) {
      const prev = liveTicks[token];
      if (prev !== undefined && Number(px) !== Number(prev)) tickDir[token] = Number(px) > Number(prev) ? 'up' : 'down';
      liveTicks[token] = Number(px);
      if (rowMap[token]) touched = true;
    }
    if (!touched) return;

    if (!$('useClose').checked) {              // live-LTP judging → re-filter/re-sort
      paint();
    } else {                                   // candle-close judging → only LTP/Chg cells move
      paintLiveCells();
    }
  };
}

function setLiveStatus(txt, color) {
  const el = $('liveStatus');
  if (!el) return;
  el.textContent = txt;
  el.style.color = color;
}

/* ============================================================
   3 — SCAN
   ============================================================ */
async function runScan({ silent = false, force = false } = {}) {
  const date = $('scanDate').value || todayIst();
  if (!silent) $('tbody').innerHTML =
    `<tr><td colspan="18" style="text-align:center;padding:30px;color:var(--text-muted)">Loading ${date} ORB levels…</td></tr>`;

  try {
    const res = await fetch(`${API}/api/intraday/scan?date=${date}${force ? '&force=true' : ''}`,
      { headers: { Authorization: 'Bearer ' + getToken() } });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'scan failed');

    scanRows = (json.data || []).map(d => applyRowCalc(d));
    rowMap = {};
    scanRows.forEach(d => { rowMap[String(d.token)] = d; });
    lastScan = json;

    buildSectorOptions();
    paint();

    if (scanRows.length) seedLTP();            // first-paint LTP without waiting for a tick
  } catch (e) {
    $('tbody').innerHTML =
      `<tr><td colspan="18" style="text-align:center;padding:30px;color:var(--danger)">Scan failed: ${e.message}</td></tr>`;
  }
}

/* POST /api/screener/ltp — server-side cached LTP for the whole list */
async function seedLTP() {
  try {
    const tokens = scanRows.map(d => d.token);
    const res = await fetch(`${API}/api/screener/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({ tokens })
    });
    const json = await res.json();
    (json.results || []).forEach(r => {
      if (r.ltp != null) {
        const prev = liveTicks[r.token];
        if (prev !== undefined && Number(r.ltp) !== Number(prev)) tickDir[r.token] = Number(r.ltp) > Number(prev) ? 'up' : 'down';
        liveTicks[String(r.token)] = Number(r.ltp);
      }
    });
    if (!$('useClose').checked) paint(); else paintLiveCells();
  } catch (e) { /* SSE will fill it in */ }
}

/* ============================================================
   4 — FILTERS / SORT
   ============================================================ */
let rowMap = {};
let lastScan = null;

function passFilters(d) {
  const st = d._state;
  if (st === 'PENDING') return false;                       // ORB not formed / no data
  if ($('strictOnly').checked && !['BREAKOUT', 'BREAKDOWN'].includes(st)) return false;

  if (side === 'bear' && !BEAR_STATES.includes(st)) return false;
  if (side === 'bull' && !BULL_STATES.includes(st)) return false;

  const q = ($('searchBox').value || '').trim().toUpperCase();
  if (q && !String(d.sym || '').toUpperCase().includes(q)) return false;

  const sec = $('sectorSel').value;
  if (sec && d.sector !== sec) return false;

  const minR = Number($('minRange').value || 0);
  if (minR > 0 && !(Number(d.orb_range_pct) >= minR)) return false;

  const minV = Number($('minRvol').value || 0);
  if (minV > 0 && !(Number(d.rvol) >= minV)) return false;

  return true;
}

function sortRows(rows) {
  const k = sortBy;
  rows.sort((a, b) => {
    let x = k === 'ltp' ? a._ltp : k === 'day_chg_pct' ? a._chg
          : k === 'vs_mid_pct' ? a._vs_mid : k === 'vs_high_pct' ? a._vs_high
          : k === 'state' ? a._state : k === 'sym' ? String(a.sym || '') : a[k];
    let y = k === 'ltp' ? b._ltp : k === 'day_chg_pct' ? b._chg
          : k === 'vs_mid_pct' ? b._vs_mid : k === 'vs_high_pct' ? b._vs_high
          : k === 'state' ? b._state : k === 'sym' ? String(b.sym || '') : b[k];
    if (x == null) return 1;
    if (y == null) return -1;
    if (typeof x === 'string' || typeof y === 'string') return sortDir * String(x).localeCompare(String(y));
    return sortDir * (x - y);
  });
  return rows;
}

function buildSectorOptions() {
  const sel = $('sectorSel');
  if (!sel || sel.options.length > 1) return;
  [...new Set(scanRows.map(d => d.sector).filter(Boolean))].sort()
    .forEach(s => sel.add(new Option(s, s)));
}

/* ============================================================
   5 — RENDER
   ============================================================ */
const BADGE = {
  BREAKOUT:  ['b-bo', '🚀 BREAKOUT'],
  ABOVE_MID: ['b-am', '✅ ABOVE MID'],
  INSIDE:    ['b-in', '◽ ON MID'],
  BELOW_MID: ['b-bm', '⬇ BELOW MID'],
  BREAKDOWN: ['b-bd', '🔻 BREAKDOWN'],
  PENDING:   ['b-pd', '⏳ ORB PENDING']
};

function badge(st) {
  const [cls, txt] = BADGE[st] || BADGE.PENDING;
  return `<span class="badge ${cls}">${txt}</span>`;
}

function tapeCell(d) {                       // last 8 completed 15-min closes vs mid
  const cs = (d.candles || []).slice(-8);
  if (!cs.length) return '<span class="mut">—</span>';
  return `<span class="tape">${cs.map(c => {
    if (c.below_mid === null || c.below_mid === undefined) return '<i class="na"></i>';
    return `<i class="${c.below_mid ? 'dn' : 'up'}" title="${c.ts || ''} close ${c.close} ${c.below_mid ? 'below' : 'above'} mid"></i>`;
  }).join('')}</span>`;
}

function paint() {
  viewRows = sortRows(scanRows.filter(passFilters).map(applyRowCalc));

  renderSummary();
  if (!viewRows.length) {
    $('tbody').innerHTML = `<tr><td colspan="18" style="text-align:center;padding:36px;color:var(--text-muted)">
      ${scanRows.length ? 'Nothing matches the current filter.' : 'No ORB rows for this date yet — 15-min snapshot lands after 09:30 (or run “Fetch 15-min History” on the Screener page).'}</td></tr>`;
    return;
  }

  $('tbody').innerHTML = viewRows.map((d, i) => {
    const dir = tickDir[String(d.token)];
    const ltpTxt = d._ltp != null
      ? (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + fmt(d._ltp)
      : '—';
    const crossHint = ($('useClose').checked && d._live_state !== d._state && d._live_state !== 'PENDING')
      ? ` <span class="mut" style="font-size:10.5px" title="Live LTP is ${d._live_state}, but the running 15-min candle has not closed there yet">(${d._live_state === 'BREAKOUT' || d._live_state === 'ABOVE_MID' ? '↑' : '↓'})</span>` : '';
    return `<tr data-token="${d.token}" style="cursor:pointer">
      <td class="mut">${i + 1}</td>
      <td><span class="sym">${d.sym || '—'}</span></td>
      <td class="c-ltp lvl" style="font-weight:700;${dir === 'up' ? 'color:var(--success)' : dir === 'down' ? 'color:var(--danger)' : ''}">${ltpTxt}</td>
      <td class="c-chg ${pctCls(d._chg)}">${d._chg != null ? Number(d._chg).toFixed(2) + '%' : '—'}</td>
      <td class="lvl mut">${fmt(d.orb_high)}</td>
      <td class="lvl" style="font-weight:700;color:var(--brand)">${fmt(d.orb_mid)}</td>
      <td class="lvl mut">${fmt(d.orb_low)}</td>
      <td class="lvl c-close" style="font-weight:600">${fmt(d.last_close)} <span class="mut" style="font-size:11px">${d.last_close_ts || ''}</span></td>
      <td class="c-mid ${pctCls(d._vs_mid)}" style="font-weight:700">${d._vs_mid != null ? (d._vs_mid > 0 ? '+' : '') + d._vs_mid.toFixed(2) + '%' : '—'}${crossHint}</td>
      <td class="c-high ${pctCls(d._vs_high)}">${d._vs_high != null ? (d._vs_high > 0 ? '+' : '') + d._vs_high.toFixed(2) + '%' : '—'}</td>
      <td class="c-state">${badge(d._state)}</td>
      <td>${d.first_below_mid_ts ? `<b>${d.first_below_mid_ts}</b> <span class="mut" style="font-size:11px">@ ${fmt(d.first_below_mid_close)}</span>`
                                 : '<span class="mut">not yet</span>'}</td>
      <td class="lvl">${d.below_streak ? `<span class="neg">${d.below_streak}</span>` : '<span class="mut">0</span>'}
          <span class="mut" style="font-size:11px">/${d.below_mid_candles}</span></td>
      <td class="lvl">${d.rvol != null ? d.rvol + 'x' : '—'}</td>
      <td class="lvl">${fmt(d.rsi, 0)}</td>
      <td class="lvl">${d.orb_range_pct != null ? d.orb_range_pct + '%' : '—'}</td>
      <td class="mut">${d.sector || '—'}</td>
      <td>${tapeCell(d)}</td>
    </tr>`;
  }).join('');
}

/* live tick repaint without re-filtering (candle-close mode: only LTP / vs-Mid move) */
function paintLiveCells() {
  document.querySelectorAll('#tbody tr[data-token]').forEach(tr => {
    const d = rowMap[tr.dataset.token];
    if (!d) return;
    applyRowCalc(d);
    const dir = tickDir[String(d.token)];
    const ltp = tr.querySelector('.c-ltp');
    if (ltp && d._ltp != null) {
      ltp.textContent = (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + fmt(d._ltp);
      ltp.style.color = dir === 'up' ? 'var(--success)' : dir === 'down' ? 'var(--danger)' : '';
    }
    const chg = tr.querySelector('.c-chg');
    if (chg && d._chg != null) {
      chg.textContent = Number(d._chg).toFixed(2) + '%';
      chg.className = 'c-chg ' + pctCls(d._chg);
    }
    if ($('useClose').checked) return;       // state / vs-Mid are candle-close based → frozen
    const mid = tr.querySelector('.c-mid');
    if (mid && d._vs_mid != null) {
      mid.textContent = (d._vs_mid > 0 ? '+' : '') + d._vs_mid.toFixed(2) + '%';
      mid.className = 'c-mid ' + pctCls(d._vs_mid);
    }
    const hi = tr.querySelector('.c-high');
    if (hi && d._vs_high != null) {
      hi.textContent = (d._vs_high > 0 ? '+' : '') + d._vs_high.toFixed(2) + '%';
      hi.className = 'c-high ' + pctCls(d._vs_high);
    }
  });
  renderSummary();
}

function renderSummary() {
  const live = scanRows.filter(d => d._state !== 'PENDING');
  const bear = live.filter(d => BEAR_STATES.includes(d._state)).length;
  const bull = live.filter(d => BULL_STATES.includes(d._state)).length;
  const bo = live.filter(d => d._state === 'BREAKOUT').length;
  const bd = live.filter(d => d._state === 'BREAKDOWN').length;

  $('summary').innerHTML = `
    <div class="card"><div class="card-label">Screened (${side === 'all' ? 'all' : side})</div><div class="card-val">${viewRows.length}</div></div>
    <div class="card"><div class="card-label">Below Mid</div><div class="card-val" style="color:var(--danger)">${bear}</div></div>
    <div class="card"><div class="card-label">Above Mid</div><div class="card-val" style="color:var(--success)">${bull}</div></div>
    <div class="card"><div class="card-label">Breakdowns</div><div class="card-val" style="color:var(--danger)">${bd}</div></div>
    <div class="card"><div class="card-label">Breakouts</div><div class="card-val" style="color:var(--success)">${bo}</div></div>
    <div class="card"><div class="card-label">ORB Ready</div><div class="card-val">${live.length}/${scanRows.length}</div></div>`;
}

/* ============================================================
   6 — DETAIL POPUP (read-only)
   ============================================================ */
function openModal(d) {
  $('mSym').innerHTML = `${d.sym} <span class="mut" style="font-size:12px;font-weight:600">${d.sector || ''}</span>`;
  $('mSub').textContent = `${lastScan?.date || $('scanDate').value} · ORB source: ${d.orb_src || '—'} · ${d.candles_after} fifteen-min candle(s) after the opening range`;
  $('mStrip').innerHTML = `
    <div><span class="m-k">ORB High</span>${fmt(d.orb_high)}</div>
    <div><span class="m-k">ORB Mid</span><span style="color:var(--brand)">${fmt(d.orb_mid)}</span></div>
    <div><span class="m-k">ORB Low</span>${fmt(d.orb_low)}</div>
    <div><span class="m-k">Last 15m Close</span>${fmt(d.last_close)} <span class="mut" style="font-size:11px">${d.last_close_ts || ''}</span></div>
    <div><span class="m-k">State</span>${badge(d._state)}</div>`;

  const mid = Number(d.orb_mid);
  const rows = [{ ts: (d.orb_src === 'ws_15min[1]' ? '09:15–09:30' : '09:15–09:30'), close: d.orb_close, isOrb: true }]
    .concat(d.candles || []);
  $('mTape').innerHTML = rows.map(c => {
    if (c.isOrb) return `<tr><td class="mut">09:15–09:30 · ORB candle</td><td>${fmt(c.close)}</td><td>—</td><td class="mut">range</td></tr>`;
    const vs = (c.close != null && mid) ? ((c.close - mid) / mid) * 100 : null;
    return `<tr>
      <td>${c.ts || '—'}</td>
      <td>${fmt(c.close)}</td>
      <td class="${pctCls(vs)}">${vs != null ? (vs > 0 ? '+' : '') + vs.toFixed(2) + '%' : '—'}</td>
      <td>${c.below_mid ? '<span class="badge b-bm">BELOW</span>' : '<span class="badge b-am">ABOVE</span>'}</td>
    </tr>`;
  }).join('');

  $('detailModal').classList.add('open');
}
function closeModal() { $('detailModal').classList.remove('open'); }

/* ============================================================
   7 — EVENTS + BOOT
   ============================================================ */
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('in');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('in'), 2600);
}

$('scanBtn').addEventListener('click', () => runScan({ force: true }));
$('scanDate').addEventListener('change', () => runScan());
$('resetBtn').addEventListener('click', () => {
  $('searchBox').value = ''; $('sectorSel').value = '';
  $('minRange').value = ''; $('minRvol').value = '';
  $('strictOnly').checked = false; $('useClose').checked = true;
  setSide('bear');
});
['searchBox', 'sectorSel', 'minRange', 'minRvol'].forEach(id =>
  $(id).addEventListener('input', paint));
$('useClose').addEventListener('change', () => { paint(); toast($('useClose').checked ? 'Judging on completed 15-min CLOSE' : 'Judging on LIVE LTP'); });
$('strictOnly').addEventListener('change', paint);

function setSide(s) {
  side = s;
  document.querySelectorAll('#sideSeg button').forEach(b => {
    const on = b.dataset.side === s;
    b.classList.toggle('on', on);
    b.classList.toggle('bear', on && s === 'bear');
    b.classList.toggle('bull', on && s === 'bull');
  });
  sortBy = s === 'bull' ? 'vs_mid_pct' : 'vs_mid_pct';
  sortDir = s === 'bull' ? -1 : 1;      // bear: deepest below mid first · bull: highest above mid first
  paint();
}
document.querySelectorAll('#sideSeg button').forEach(b =>
  b.addEventListener('click', () => setSide(b.dataset.side)));

document.querySelectorAll('#headRow th[data-sort]').forEach(th =>
  th.addEventListener('click', () => {
    const k = th.dataset.sort;
    if (sortBy === k) sortDir *= -1; else { sortBy = k; sortDir = -1; }
    document.querySelectorAll('#headRow th').forEach(x => x.classList.remove('sorted'));
    th.classList.add('sorted');
    th.textContent = th.textContent.replace(/[▲▼]\s*$/, '').trim() + ' ' + (sortDir === 1 ? '▲' : '▼');
    paint();
  }));

$('tbody').addEventListener('click', e => {
  const tr = e.target.closest('tr[data-token]');
  if (tr && rowMap[tr.dataset.token]) openModal(rowMap[tr.dataset.token]);
});
$('detailModal').addEventListener('click', e => { if (e.target.id === 'detailModal') closeModal(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

$('scanDate').value = todayIst();
setSide('bear');

window.addEventListener('load', () => {
  startSSE();
  runScan();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (!document.hidden) runScan({ silent: true }); }, AUTO_REFRESH_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) runScan({ silent: true }); });
});
