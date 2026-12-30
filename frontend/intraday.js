/* ============================================================
   INTRADAY.JS — 15-min ORB SETUP screener (screening only, no trade logic)
   ------------------------------------------------------------
   Funnel (backend computes it on completed candles, /api/intraday/scan):
     ORB  = first 15-min candle 09:15–09:30, mid = (H+L)/2 (reference only)
     GATE = candles #2..#4 (09:45/10:00/10:15 closes) must stay
            inside the ORB; a close above high -> PREMATURE_BREAK,
            a close below low -> EARLY_BREAK
     after 10:15: LTP above ORB high (live tick, no close condition)
            -> TRIGGERED  (the setup list)
   Live: /api/screener/stream SSE ticks re-judge TRIGGERED instantly.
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

/* fetch with a hard 12s timeout + clear errors — never hangs on "Loading…"
   and tells you when the backend returns HTML (route not mounted / not restarted) */
async function fetchJson(url, opts = {}, ms = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  let res;
  try {
    res = await fetch(url, { ...opts, signal: ctl.signal });
  } catch (e) {
    throw new Error(e.name === 'AbortError'
      ? `Server did not respond in ${Math.round(ms / 1000)}s — check the backend is running`
      : `Network error: ${e.message}`);
  } finally { clearTimeout(timer); }

  const text = await res.text();
  if (text.trim().startsWith('<')) {
    throw new Error(res.status === 404
      ? 'API route not found (404 HTML page) — server.js must call registerIntradayRoutes(app, db, auth). Restart the backend after updating it.'
      : `Server returned HTML (HTTP ${res.status}) instead of JSON — check the backend logs.`);
  }
  let json; try { json = JSON.parse(text); } catch { throw new Error(`Invalid JSON (HTTP ${res.status})`); }
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}
const fmt = (v, d = 2) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? '—' : Number(v).toFixed(d);
const pctCls = v => v > 0 ? 'pos' : v < 0 ? 'neg' : 'mut';
const istNow = () => new Date(Date.now() + 5.5 * 3600 * 1000);
const todayIst = () => istNow().toISOString().slice(0, 10);

const GROUPS = {
  setups:    ['TRIGGERED'],
  triggered: ['TRIGGERED'],
  tracking:  ['TRACKING'],
  ignored:   ['IGNORED'],
  all:       null                                   // everything
};
const STATE_RANK = { TRIGGERED: 0, READY: 1, TRACKING: 2, IGNORED: 3, PENDING: 4 };

let scanRows = [];      // rows straight from /api/intraday/scan
let viewRows = [];      // after filters+sort (what the table shows)
let rowMap = {};
let liveTicks = {};     // token -> last SSE LTP
let tickDir = {};       // token -> 'up' | 'down'
let sse = null;
let refreshTimer = null;
let lastScan = null;
let lastScanDate = null;
let sortBy = 'state';
let sortDir = 1;
let side = 'setups';
let isToday = true;   // viewing today -> live ticks may upgrade state

const AUTO_REFRESH_MS = 60000;

/* ============================================================
   1 — PRICE + STATE  (single source of truth for the page)
   ------------------------------------------------------------
   _ltp   = what the LTP column SHOWS (live tick first)
   _state = backend funnel state, upgraded live by SSE ticks
   ============================================================ */
function livePrice(d) {
  /* PAST DATE: today's SSE/seed LTP has nothing to do with that session's
     rows — use the stored snapshot price only (this was the "yesterday
     view shows wrong prices/states" bug). */
  if (!isToday) {
    return (d.ltp != null) ? Number(d.ltp)
         : (d.last_close != null) ? Number(d.last_close) : null;
  }
  const live = liveTicks[String(d.token)];
  if (live != null) return Number(live);
  return (d.ltp != null) ? Number(d.ltp)
       : (d.last_close != null) ? Number(d.last_close) : null;
}

/* backend state is sticky once TRIGGERED / IGNORED; while the gate is still
   running (TRACKING) a live tick above the ORB high decides right now — but
   only after 10:15 IST, because before that the gate judges on closes. */
function liveState(d, px) {
  if (!isToday) return d.state;              // no live ticks on a historical date
  if (d.state === 'TRIGGERED' || d.state === 'IGNORED' || d.state === 'PENDING') return d.state;
  if (d.orb_high == null || px == null) return d.state;
  const ist = istNow();
  const istMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (px > Number(d.orb_high) && istMin >= 615) return 'TRIGGERED';
  return d.state;
}

function applyRowCalc(d) {
  const lp = livePrice(d);
  const mid = d.orb_mid != null ? Number(d.orb_mid) : null;
  d._ltp = lp;
  d._state = liveState(d, lp);
  d._live_trigger = (d._state === 'TRIGGERED' && d.state !== 'TRIGGERED');   // crossed on SSE, scan not yet back
  d._vs_mid  = (mid && lp != null) ? ((lp - mid) / mid) * 100 : null;
  d._vs_high = (d.orb_high && lp != null) ? ((lp - Number(d.orb_high)) / Number(d.orb_high)) * 100 : null;
  d._chg = (d.prev_close && lp != null) ? ((lp - Number(d.prev_close)) / Number(d.prev_close)) * 100 : d.day_chg_pct;
  d._event_ts = d._state === 'TRIGGERED' ? (d._live_trigger ? 'LIVE' : (d.trigger_ts || 'LIVE'))
              : d._state === 'IGNORED'  ? (d.ignore_ts || '—')
              : null;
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
    if (!touched || !isToday) return;      // SSE ticks are TODAY's prices
    paint();                       // a tick can trigger / prematurely-break a setup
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
let scanBusy = false;
async function runScan({ silent = false, force = false } = {}) {
  if (scanBusy) return;                       // spam-click guard: one request at a time
  scanBusy = true;
  const btn = $('scanBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Scanning…'; }
  const date = $('scanDate').value || todayIst();
  const dateChanged = date !== lastScanDate;
  if (dateChanged) { liveTicks = {}; tickDir = {}; }   // never carry today's ticks into another session
  if (!silent) $('tbody').innerHTML =
    `<tr><td colspan="15" style="text-align:center;padding:30px;color:var(--text-muted)">Loading ${date} ORB setups…</td></tr>`;

  try {
    const json = await fetchJson(`${API}/api/intraday/scan?date=${date}${force || dateChanged ? '&force=true' : ''}`,
      { headers: { Authorization: 'Bearer ' + getToken() } });
    if (!json.success) throw new Error(json.error || 'scan failed');

    isToday = json.is_today !== false;                 // backend decides, not the browser clock
    lastScanDate = date;
    scanRows = (json.data || []).map(d => applyRowCalc(d));
    rowMap = {};
    scanRows.forEach(d => { rowMap[String(d.token)] = d; });
    lastScan = json;

    setLiveStatus(isToday ? '🟢 Live Feed Connected' : `🕘 ${date} · historical snapshot (ticks frozen)`,
                  isToday ? 'var(--success)' : 'var(--text-muted)');

    buildSectorOptions();
    paint();

    if (scanRows.length && isToday) seedLTP();         // first-paint LTP without waiting for a tick
  } catch (e) {
    $('tbody').innerHTML =
      `<tr><td colspan="15" style="text-align:center;padding:30px;color:var(--danger)">Scan failed: ${e.message}
        <br><span class="mut" style="font-size:11px">Check: backend running with the new server.js (registerIntradayRoutes mounted) → restart it, then click Scan again.</span></td></tr>`;
    renderSummary();
  } finally {
    scanBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = '🔍 Scan'; }
  }
}

/* POST /api/screener/ltp — server-side cached LTP for the whole list */
async function seedLTP() {
  try {
    const tokens = scanRows.map(d => d.token);
    const json = await fetchJson(`${API}/api/screener/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() },
      body: JSON.stringify({ tokens })
    }, 8000);
    (json.results || []).forEach(r => {
      if (r.ltp != null) {
        const prev = liveTicks[r.token];
        if (prev !== undefined && Number(r.ltp) !== Number(prev)) tickDir[r.token] = Number(r.ltp) > Number(prev) ? 'up' : 'down';
        liveTicks[String(r.token)] = Number(r.ltp);
      }
    });
    paint();
  } catch (e) { /* SSE will fill it in */ }
}

/* ============================================================
   4 — FILTERS / SORT
   ============================================================ */
function passFilters(d) {
  const want = GROUPS[side];
  if (want && !want.includes(d._state)) return false;

  const q = ($('searchBox').value || '').trim().toUpperCase();
  if (q && !String(d.sym || '').toUpperCase().includes(q)) return false;

  const sec = $('sectorSel').value;
  if (sec && d.sector !== sec) return false;

  const minR = Number($('minRange').value || 0);
  if (minR > 0 && !(Number(d.orb_range_pct) >= minR)) return false;

  return true;
}

function sortRows(rows) {
  const k = sortBy;
  const val = d => {
    switch (k) {
      case 'ltp': return d._ltp;
      case 'day_chg_pct': return d._chg;
      case 'vs_mid_pct': return d._vs_mid;
      case 'vs_high_pct': return d._vs_high;
      case 'state': return STATE_RANK[d._state] ?? 9;
      case 'event_ts': return String(d._event_ts || '');
      case 'sym': return String(d.sym || '');
      default: return d[k];
    }
  };
  rows.sort((a, b) => {
    const x = val(a), y = val(b);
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
function badge(st, d) {
  switch (st) {
    case 'TRIGGERED': return `<span class="badge b-tr">🚀 TRIGGERED${d && d._live_trigger ? ' ·LIVE' : ''}</span>`;
    case 'READY':     return `<span class="badge b-rd">✅ GATE ${d ? d.above_mid_candles : 3}/3</span>`;
    case 'TRACKING':  return `<span class="badge b-tk">⏳ GATE ${d ? d.above_mid_candles : 0}/3 · AWAITING HIGH BREAK</span>`;
    case 'IGNORED':   return `<span class="badge b-ig">🚫 IGNORED</span>`;
    default:          return `<span class="badge b-pd">⏳ ORB PENDING</span>`;
  }
}

const IGNORE_TXT = {
  EARLY_BREAK: 'a gate candle (before 10:15) closed below the ORB low',
  OPEN_BELOW_MID: 'a candle opened below mid',
  CLOSE_BELOW_MID: 'a candle closed below mid',
  BELOW_MID: 'a boundary close below mid (quote-grade)',
  PREMATURE_BREAK: 'a gate candle (09:45/10:00/10:15) closed above the ORB high'
};

function tapeCell(d) {
  const cs = (d.candles || []).slice(-10);
  if (!cs.length) return '<span class="mut">—</span>';
  return `<span class="tape">${cs.map(c => {
    const cls = c.flag === 'TRIGGER' ? 'trig' : c.flag === 'IGNORED' ? 'ign' : (c.flag === 'CONS' || c.flag === 'GATE' || c.flag === 'TRACK') ? 'cons' : 'na';
    return `<i class="${cls}" title="${c.ts || ''} · O ${fmt(c.open)} C ${fmt(c.close)} · ${c.flag || ''}"></i>`;
  }).join('')}</span>`;
}

function paint() {
  viewRows = sortRows(scanRows.filter(passFilters).map(applyRowCalc));

  renderSummary();
  if (!viewRows.length) {
    const hint = {
      setups:    'No setups yet — a stock triggers when LTP crosses the ORB high after 10:15, provided the 3 gate candles (09:45/10:00/10:15 closes) stayed inside the ORB.',
      triggered: 'No triggers yet — watch Tracking for stocks whose gate candles are holding inside the ORB; the trigger fires on the LTP break of the high after 10:15.',
      tracking:  'Nothing inside the ORB gate right now.',
      ignored:   'Nothing ignored yet.',
      all:       'No ORB rows for this date yet — the 15-min snapshot lands after 09:30 (or run “Fetch 15-min History” on the Screener page).'
    }[side];
    $('tbody').innerHTML = `<tr><td colspan="15" style="text-align:center;padding:36px;color:var(--text-muted)">
      ${scanRows.length ? hint : 'No ORB rows for this date yet — the 15-min snapshot lands after 09:30 (or run “Fetch 15-min History” on the Screener page).'}</td></tr>`;
    return;
  }

  $('tbody').innerHTML = viewRows.map((d, i) => {
    const dir = tickDir[String(d.token)];
    const ltpTxt = d._ltp != null
      ? (dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : '') + fmt(d._ltp)
      : '—';
    const event = d._state === 'TRIGGERED'
      ? `<b class="pos">${d._event_ts}</b> <span class="mut" style="font-size:11px">${d.trigger_mode === 'close' ? 'candle close' : 'live tick'}</span>`
      : d._state === 'IGNORED'
      ? `<b class="neg">${d._event_ts || '—'}</b> <span class="mut" style="font-size:11px" title="${IGNORE_TXT[d.ignore_reason] || ''}">${(d.ignore_reason || '').replace(/_/g, ' ').toLowerCase()}</span>`
      : '<span class="mut">—</span>';
    return `<tr data-token="${d.token}" style="cursor:pointer">
      <td class="mut">${i + 1}</td>
      <td><span class="sym">${d.sym || '—'}</span></td>
      <td class="c-ltp lvl" style="font-weight:700;${dir === 'up' ? 'color:var(--success)' : dir === 'down' ? 'color:var(--danger)' : ''}">${ltpTxt}</td>
      <td class="c-chg ${pctCls(d._chg)}">${d._chg != null ? Number(d._chg).toFixed(2) + '%' : '—'}</td>
      <td class="lvl mut">${fmt(d.orb_high)}</td>
      <td class="lvl" style="font-weight:700;color:var(--brand)">${fmt(d.orb_mid)}</td>
      <td class="lvl mut">${fmt(d.orb_low)}</td>
      <td class="lvl">${d.above_mid_candles ?? 0}<span class="mut">/${d.min_cons ?? 3}</span></td>
      <td class="c-state">${badge(d._state, d)}</td>
      <td>${event}</td>
      <td class="c-mid ${pctCls(d._vs_mid)}" style="font-weight:700">${d._vs_mid != null ? (d._vs_mid > 0 ? '+' : '') + d._vs_mid.toFixed(2) + '%' : '—'}</td>
      <td class="c-high ${pctCls(d._vs_high)}">${d._vs_high != null ? (d._vs_high > 0 ? '+' : '') + d._vs_high.toFixed(2) + '%' : '—'}</td>
      <td class="lvl">${d.rvol != null ? d.rvol + 'x' : '—'}</td>
      <td class="mut">${d.sector || '—'}</td>
      <td>${tapeCell(d)}</td>
    </tr>`;
  }).join('');

  $('scanInfo').textContent = lastScan
    ? `Scan ${lastScan.date} · ${lastScan.scanned_at} IST · ${lastScan.total} stocks${lastScan.cached ? ' · cached' : ''}`
    : '';
}

function renderSummary() {
  const c = st => scanRows.filter(d => d._state === st).length;
  $('summary').innerHTML = `
    <div class="card"><div class="card-label">In view (${side})</div><div class="card-val">${viewRows.length}</div></div>
    <div class="card"><div class="card-label">Triggered</div><div class="card-val" style="color:var(--success)">${c('TRIGGERED')}</div></div>
    <div class="card"><div class="card-label">Gate 3/3</div><div class="card-val" style="color:var(--brand)">${scanRows.filter(d => d._state === 'TRACKING' && (d.above_mid_candles ?? 0) >= (d.min_cons ?? 3)).length}</div></div>
    <div class="card"><div class="card-label">Tracking</div><div class="card-val" style="color:var(--warning)">${c('TRACKING')}</div></div>
    <div class="card"><div class="card-label">Ignored</div><div class="card-val" style="color:var(--danger)">${c('IGNORED')}</div></div>
    <div class="card"><div class="card-label">ORB formed</div><div class="card-val">${scanRows.filter(d => d._state !== 'PENDING').length}/${scanRows.length}</div></div>`;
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
    <div><span class="m-k">Gate candles (pre-10:15)</span>${d.above_mid_candles ?? 0}/${d.min_cons ?? 3}</div>
    <div><span class="m-k">State</span>${badge(d._state, d)}</div>
    <div><span class="m-k">${d._state === 'IGNORED' ? 'Ignored' : 'Trigger'}</span>${d._state === 'IGNORED' ? `${d.ignore_ts || '—'} · ${(d.ignore_reason || '').replace(/_/g, ' ').toLowerCase()}` : (d.trigger_ts || '—')}</div>`;

  const mid = Number(d.orb_mid);
  const rows = [{ ts: '09:15–09:30 · ORB candle', open: d.orb_open, close: d.orb_close, isOrb: true }]
    .concat(d.candles || []);
  $('mTape').innerHTML = rows.map(c => {
    if (c.isOrb) return `<tr><td class="mut">${c.ts}</td><td>${fmt(c.open)}</td><td>${fmt(c.close)}</td><td class="mut">—</td><td class="mut">range set</td></tr>`;
    const vs = (c.close != null && mid) ? ((c.close - mid) / mid) * 100 : null;
    const flag = c.flag === 'TRIGGER' ? '<span class="badge b-tr">TRIGGER</span>'
               : c.flag === 'IGNORED' ? '<span class="badge b-ig">IGNORED</span>'
               : c.flag === 'GATE' ? '<span class="badge b-tk">GATE OK</span>'
               : '<span class="badge b-tk">TRACKING</span>';
    return `<tr>
      <td>${c.ts || '—'}</td>
      <td>${fmt(c.open)}</td>
      <td>${fmt(c.close)}</td>
      <td class="${pctCls(vs)}">${vs != null ? (vs > 0 ? '+' : '') + vs.toFixed(2) + '%' : '—'}</td>
      <td>${flag}</td>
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
  $('searchBox').value = ''; $('sectorSel').value = ''; $('minRange').value = '';
  setSide('setups');
});
['searchBox', 'sectorSel', 'minRange'].forEach(id => $(id).addEventListener('input', paint));

function setSide(s) {
  side = s;
  document.querySelectorAll('#sideSeg button').forEach(b =>
    b.classList.toggle('on', b.dataset.side === s));
  sortBy = 'state'; sortDir = 1;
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
setSide('setups');

window.addEventListener('load', () => {
  startSSE();
  runScan();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (!document.hidden && isToday) runScan({ silent: true }); }, AUTO_REFRESH_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && isToday) runScan({ silent: true }); });
});
