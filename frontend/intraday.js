/* ============================================================
   intraday.js — EMA10 Pullback Screener UI
   ------------------------------------------------------------
   Day-wise calendar (backtest) + live monitoring for TODAY.
   LTP ticks: server.js ka existing SSE (/api/screener/stream) —
   copy of btst.js ka startSSE pattern. Status refresh = 15s poll.
   Queue entry: existing POST /api/btst/entry (watchlistRoutes) —
   BTST page wala hi manual-order flow reuse hota hai.
   ============================================================ */

const API = '';
const getToken = () => {
  try {
    if (window.parent && typeof window.parent.getToken === 'function') {
      const p = window.parent.getToken(); if (p) return p;
    }
  } catch (e) {}
  for (const k of ['ta_token','token','jwt','auth_token','access_token']) {
    const v = localStorage.getItem(k); if (v) return v;
  }
  return null;
};
const $ = id => document.getElementById(id);
// HAR baar fresh token — stale JWT = 401 'Invalid token' (server.js:1073)
const hdr = () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() });

let DATES = [];               // [{date,setups,triggered,warned}] DESC
let NOTE = '';                // backend ka date-remap note
let selIdx = 0;               // calendar cursor
let CUR = null;               // current scan payload
let isLive = false;           // selected date ka monitor-day AAJ hai?
let liveSSE = null, ticks = {}, pollTimer = null;

/* ---------------- helpers ---------------- */
const fmtDate = ds => {
  const iso = String(ds).slice(0, 10);            // pg Date / ISO-string dono safe
  const d = new Date(iso + 'T00:00:00+05:30');
  if (isNaN(d)) return '—';
  return d.toLocaleDateString('en-IN', { weekday:'short', day:'2-digit', month:'short', timeZone:'Asia/Kolkata' });
};
const num = (v, dp = 2) => v == null ? '—' : Number(v).toFixed(dp);
const toast = (t, ms = 3500) => { const x = $('toast'); x.textContent = t; x.style.display = 'block'; setTimeout(() => x.style.display = 'none', ms); };
const pctCls = v => v == null ? '' : (v > 0 ? 'pos' : v < 0 ? 'neg' : '');

/* ---------------- calendar ---------------- */
async function loadDates() {
  try {
    const r = await fetch(`${API}/api/intraday/dates`, { headers: hdr() });
    const ct = r.headers.get('content-type') || '';
    if (!r.ok || !ct.includes('json')) throw new Error('backend not deployed');
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'dates failed');
    DATES = j.dates;
    if (!DATES.length) DATES = fallbackWeekdays();
  } catch (e) {
    // backend nahi hai / pehli baar: pichhle ~25 weekdays khud banao.
    // Deploy ke baad chip-click pe backend auto-scan karega (backtest).
    DATES = fallbackWeekdays();
    $('liveStatus').textContent = '⚪ ' + e.message;
  }
  renderChips();
  selectIdx(0);
}
function fallbackWeekdays(n = 25) {
  const out = [];
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  while (out.length < n) {
    const iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push({ date: iso, setups: 0, triggered: 0, warned: 0 });
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}
function renderChips() {
  const box = $('calChips');
  box.innerHTML = DATES.map((d, i) => `
    <button class="chip ${i === selIdx ? 'on' : ''} ${+d.warned > 0 ? 'wn' : 'has'}" data-i="${i}">
      <div class="d1">${fmtDate(d.date).split(' ')[0]} ${fmtDate(d.date).split(' ')[1]}</div>
      <div class="d2">${fmtDate(d.date).split(' ').slice(2).join(' ')}</div>
      ${+d.setups > 0 ? `<span class="cnt">${d.setups}${+d.triggered > 0 ? ' ⚡' + d.triggered : ''}</span>` : ''}
    </button>`).join('');
  box.querySelectorAll('.chip').forEach(c => c.onclick = () => selectIdx(+c.dataset.i));
  const on = box.querySelector('.chip.on'); if (on) on.scrollIntoView({ inline:'center', block:'nearest' });
}
function selectIdx(i) {
  if (i < 0 || i >= DATES.length) return;
  selIdx = i; renderChips();
  loadScan(DATES[i].date);
}

/* ---------------- scan load ---------------- */
async function loadScan(date) {
  try {
    const r = await fetch(`${API}/api/intraday?date=${date}`, { headers: hdr() });
    const ct = r.headers.get('content-type') || '';
    if (!r.ok || !ct.includes('json')) throw new Error('backend not deployed');
    const j = await r.json();
    if (!j.ok) throw new Error(j.error);
    CUR = j;
    NOTE = j.note || '';
    isLive = !!j.liveDay;            // backend bolta hai: PD=kal, monitor-day=aaj
    renderTable(); renderStats(); setupLive();
  } catch (e) {
    CUR = { date, rows: [], lastDataDate: date };
    renderTable(); renderStats();
    $('tbody').innerHTML = `<tr><td colspan="13" class="empty">Backend reachable nahi (${e.message}).<br>intradayRoutes.js mount karo → phir is date pe auto-scan chalega (backtest).</td></tr>`;
  }
}

/* ---------------- table ---------------- */
function rowHtml(r, i) {
  const tk = r.token ? String(r.token) : '';
  const ltp = ticks[tk];
  const dist = ltp != null ? ((ltp - +r.pd_high) / +r.pd_high * 100) : null;
  const distTxt = dist == null ? '—' : (dist >= 0 ? '⚡ ' : '') + dist.toFixed(2) + '%';
  const nxt = r.next_date ? fmtDate(r.next_date).split(' ').slice(0, 2).join(' ') : '—';
  // OUTCOME = pd_high ke upar: close tak % aur din ke PEAK tak % (max gain)
  let outTxt = '—';
  if (r.outcome_pct != null || (r.next_high != null && r.pd_high != null)) {
    const closeP = r.outcome_pct != null ? Number(r.outcome_pct) : null;
    const maxP = (r.next_high != null) ? (+r.next_high - +r.pd_high) / +r.pd_high * 100 : null;
    outTxt = `${closeP == null ? '—' : (closeP > 0 ? '+' : '') + closeP.toFixed(1) + '%'}` +
             (maxP != null ? ` <span class="${pctCls(maxP)}">/ ${maxP > 0 ? '+' : ''}${maxP.toFixed(1)}%↑</span>` : '');
  }
  return `<tr id="in-${r.id}" class="${r.status === 'TRIGGERED' ? 'flash' : ''}">
    <td>${i + 1}</td>
    <td class="sym">${r.sym}</td>
    <td data-ltp="${tk}">${ltp == null ? '—' : num(ltp)}</td>
    <td><b>${num(r.pd_high)}</b></td>
    <td class="${pctCls(dist)}" data-dist="${tk}">${distTxt}</td>
    <td>${num(r.ema10)}</td>
    <td>${num(r.touch_depth_pct)}%</td>
    <td>${num(r.pd_low)} → ${num(r.pd_close)}</td>
    <td><span class="tag ${r.status}">${r.status}</span></td>
    <td>${nxt}</td>
    <td class="${pctCls(r.outcome_pct)}">${outTxt}</td>
    <td>${r.warn ? '⚠️' : (r.verify_pct != null ? '✅' : '—')}</td>
    <td>
      <button class="btn sm" onclick="openTV('${r.sym}')">📈</button>
      ${r.status === 'WATCH' || r.status === 'TRIGGERED'
        ? `<button class="btn sm" onclick="queueEntry('${r.sym}','${tk}',${r.pd_high})">★ Queue</button>` : ''}
    </td>
  </tr>`;
}
let SHOW_EXPIRED = false;                 // expired default hidden
function renderTable() {
  const all = CUR.rows || [];
  const rows = all.filter(r => SHOW_EXPIRED || r.status !== 'EXPIRED');
  const hidden = all.length - rows.length;
  $('tbody').innerHTML = rows.length
    ? rows.map(rowHtml).join('')
    : `<tr><td colspan="13" class="empty">${hidden ? `Is date ke saare ${hidden} setups EXPIRED the (hidden). ⏱ Expired chip se dekho.` : 'Is date pe koi setup nahi mila (low ne EMA touch + close upar — dono condition).'}</td></tr>`;
  $('footCount').textContent = `${rows.length} shown${hidden ? ` (${hidden} expired hidden)` : ''} · PD ${CUR.date} · scan source: strategy_bs_snapshot (${CUR.lastDataDate} last full day)` + (NOTE ? ' · ⚠ ' + NOTE : '');
}
function renderStats() {
  const rows = CUR.rows || [];
  const g = s => rows.filter(r => r.status === s).length;
  const outs = rows.map(r => r.outcome_pct).filter(v => v != null).map(Number);
  const avg = outs.length ? (outs.reduce((a, b) => a + b, 0) / outs.length) : null;
  $('stats').innerHTML = [
    ['Setups', rows.length], ['⚡ Triggered', g('TRIGGERED')],
    ['🟠 Gap-up', g('GAPUP')], ['👀 Watching', g('WATCH')],
    ['Avg outcome', avg == null ? '—' : avg.toFixed(2) + '%'],
  ].map(([l, v]) => `<div class="stat"><div class="l">${l}</div><div class="v">${v}</div></div>`).join('')
   + `<div class="stat" id="tgExp" style="cursor:pointer;${SHOW_EXPIRED ? 'outline:2px solid var(--brand);' : 'opacity:.6;'}"
       title="Click: expired rows table me dikhao / chhupao">
       <div class="l">⏱ Expired</div><div class="v">${g('EXPIRED')} <small style="font-size:9px">${SHOW_EXPIRED ? 'shown' : 'hidden'}</small></div></div>`;
  $('tgExp').onclick = () => { SHOW_EXPIRED = !SHOW_EXPIRED; renderTable(); renderStats(); };
}

/* ---------------- live: SSE ticks + status poll ---------------- */
function setupLive() {
  if (liveSSE) { liveSSE.close(); liveSSE = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  ticks = {};
  if (!isLive) { $('liveStatus').textContent = '📖 Backtest mode'; return; }

  const token = getToken();
  if (token) {
    liveSSE = new EventSource(`${API}/api/screener/stream?token=${token}`);
    liveSSE.onopen  = () => $('liveStatus').textContent = '🟢 Live';
    liveSSE.onerror = () => $('liveStatus').textContent = '🔴 Reconnecting…';
    liveSSE.onmessage = e => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'ltp' && m.ticks) { Object.assign(ticks, m.ticks); paintLive(); }
      } catch (err) {}
    };
  }
  pollTimer = setInterval(refreshStatus, 15000);   // WATCH→TRIGGERED DB flip
}
function paintLive() {
  (CUR?.rows || []).forEach(r => {
    const tk = r.token ? String(r.token) : ''; if (!ticks[tk]) return;
    const px = ticks[tk];
    document.querySelectorAll(`[data-ltp="${tk}"]`).forEach(td => td.textContent = num(px));
    document.querySelectorAll(`[data-dist="${tk}"]`).forEach(td => {
      const d = (px - +r.pd_high) / +r.pd_high * 100;
      td.textContent = (d >= 0 ? '⚡ ' : '') + d.toFixed(2) + '%';
      td.className = pctCls(d);
      if (d >= 0) { const tr = document.getElementById('in-' + r.id); if (tr) tr.classList.add('flash'); }
    });
  });
}
async function refreshStatus() {
  const r = await fetch(`${API}/api/intraday?date=${CUR.date}`, { headers: hdr() });
  const j = await r.json();
  if (j.ok) { CUR.rows = j.rows; renderTable(); renderStats(); paintLive(); }
}

/* ---------------- actions ---------------- */
async function rescan() {
  $('btnRescan').disabled = true; $('btnRescan').textContent = '⏳ Scanning…';
  try {
    const r = await fetch(`${API}/api/intraday/scan`, { method:'POST', headers:hdr(), body: JSON.stringify({ date: CUR.date }) });
    const j = await r.json();
    toast(j.ok ? `Scan done — ${j.setups} setups` : 'scan failed: ' + j.error);
    if (j.ok) { await loadDates(); selectIdx(DATES.findIndex(d => d.date === CUR.date) < 0 ? 0 : DATES.findIndex(d => d.date === CUR.date)); }
  } finally { $('btnRescan').disabled = false; $('btnRescan').textContent = '🔄 Re-scan'; }
}
async function verify() {
  $('btnVerify').disabled = true; $('btnVerify').textContent = '⏳ Checking…';
  try {
    const r = await fetch(`${API}/api/intraday/verify`, { method:'POST', headers:hdr(), body: JSON.stringify({ date: CUR.date }) });
    const j = await r.json();
    if (j.ok) {
      const wn = j.results.filter(x => x.warn).length;
      toast(`Verified ${j.results.length}/${(CUR.rows || []).length} — ${wn} close-mismatch ⚠ (>0.1% vs NSE official)`);
      const rr = await fetch(`${API}/api/intraday?date=${CUR.date}`, { headers: hdr() });
      const jj = await rr.json(); if (jj.ok) { CUR.rows = jj.rows; renderTable(); renderStats(); }
    } else toast('verify: ' + j.error);
  } finally { $('btnVerify').disabled = false; $('btnVerify').textContent = '🔎 Verify (Yahoo)'; }
}
function openTV(sym) { window.open(`https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(sym)}`, '_blank'); }
async function queueEntry(sym, tk, pdHigh) {
  const uid = (localStorage.getItem('ta_user') || localStorage.getItem('username') || 'admin');
  const r = await fetch(`${API}/api/btst/entry`, { method:'POST', headers:hdr(), body: JSON.stringify({
    userId: uid, sym, token: tk, entryPrice: +pdHigh, scanDate: CUR.date, source: 'PULLBACK' }) });
  const j = await r.json();
  toast(j.success ? `★ ${sym} queued → Watchlist` : 'queue: ' + (j.error || 'failed'));
}

/* ---------------- boot ---------------- */
$('btnRescan').onclick = rescan;
$('btnVerify').onclick = verify;
$('btnToday').onclick  = () => selectIdx(0);
$('calPrev').onclick   = () => selectIdx(selIdx + 1);
$('calNext').onclick   = () => selectIdx(selIdx - 1);
fetch(`${API}/api/intraday/rule`).then(r => r.json()).then(j => {
  $('footRule').textContent = 'RULE: ' + (j.conditions || []).join(' · ');
}).catch(() => {});
loadDates().catch(e => toast('init: ' + e.message));
