/* ═══════════════════════════════════════════════════════════════════════════
   ⛔ v9.3 (2026-12-24) — DEPRECATED / DISCONNECTED — Angel autoTrader
   ---------------------------------------------------------------------------
   server.js no longer imports this file: the tick handlers no longer call
   onTickPos(), initAutoTrader()/loadOpenPositions() were removed from boot, and
   computeDepthList() now takes open positions from the Kotak BTST engine
   (app.getSwingOpenTokens, registered in btstRoutes.js).
   Why: a 4th per-tick consumer writing auto_positions (strategy='swing') that
   no page reads, plus Angel quote/order calls that keep failing — DB pool
   exhaustion, 'fetch failed', '[BS] retry' spam and '[PAPER] SELL (Exit)' noise.
   The guards below keep it dead even if somebody re-wires an import.
   Kotak execution lives in: btstRoutes.js (BTST/SWING) and watchlistRoutes.js.
   ═══════════════════════════════════════════════════════════════════════════ */
/* ============================================================
   autoTrader.js — v6.2 (Swing Trading Engine)
   - v9: global env AUTO_TRADE removed — per-user LIVE toggle (tradeMode.js)
   - Removed MAX_ENTRIES_PER_USER limit
   - Open trades carry forward to next day (no clear)
   - Date-wise DB tracking using entryDate
   - Entry: LTP > PWH + LTP > DayOpen + RVOL >= 0.80
   - SL: PDL | Target: Entry * 1.04 (4%)
   ============================================================ */

const BIGPLAYER_ENTRY_END_MIN = Number(process.env.BIGPLAYER_ENTRY_END_MIN ?? 14 * 60 + 30);

const bigPlayerEntered = new Set(); 
const swingData = new Map();        

let db = null;
let getJwt = null;
let apiKey = null;
let clientCode = null;
let symByToken = {};
let getLtp = () => null;
let getLev = null;
let getDayOpen = () => null;
let getUsers = async () => [];
let getRvol = () => null;
let getMode = async () => 'PAPER';   // v9: per-user LIVE toggle (was global env AUTO_TRADE)

const positions = new Map();
const liveOrdered = new Set();
let posDate = null;

const getIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000);
const todayIST = () => getIST().toISOString().split('T')[0];
const pkey = (userId, token, side) => `${userId}|${token}|${side}`;

export function initAutoTrader(deps) {
  // ⛔ v9.3: intentionally disabled — see the file header. Do not re-enable
  // without removing the Kotak engines' duplicate work first.
  console.log('⛔ [autoTrader] DISABLED since v9.3 — Angel engine not started (Kotak only).');
  if (!process.env.ALLOW_AUTO_TRADER_LEGACY) return;
  db = deps.db;
  getJwt = deps.getJwt;
  apiKey = deps.apiKey;
  clientCode = deps.clientCode;
  symByToken = deps.symByToken || {};
  getLtp = deps.getLtp || (() => null);
  getLev = deps.getLeverage || null;
  getDayOpen = deps.getDayOpen || (() => null);
  getUsers = deps.getUsers || (async () => []);
  getRvol = deps.getRvol || (() => null);
  // v9: NO global env flag anymore — every fill checks the user's own LIVE toggle.
  getMode = deps.getTradeMode || (async () => 'PAPER');

  console.log('🤖 AutoTrader v6.2 (SWING) init — mode: per-user LIVE toggle (default PAPER)');
  
  loadSwingData(); 
  scheduleSwingDataRefresh();
}

/* ---------- DB: Load PWH, PDL, Yesterday High ---------- */
async function loadSwingData() {
  if (!db) return;
  try {
    const { rows } = await db.query(`
      WITH ist_date AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date AS today
      ),
      prev_week AS (
        SELECT token, MAX(day_high) AS pwh
        FROM strategy_bs_snapshot, ist_date
        WHERE strategy_id = 'momentum'
          AND date >= date_trunc('week', today)::date - 7
          AND date <  date_trunc('week', today)::date
        GROUP BY token
      ),
      prev_day AS (
        SELECT token, day_low AS pdl, day_close AS yest_close
        FROM strategy_bs_snapshot, ist_date
        WHERE strategy_id = 'momentum'
          AND date = (SELECT MAX(date) FROM strategy_bs_snapshot WHERE date < today)
      )
      SELECT pw.token, pw.pwh, pd.pdl, pd.yest_close
      FROM prev_week pw
      JOIN prev_day pd ON pw.token = pd.token
    `);
    
    swingData.clear();
    bigPlayerEntered.clear(); 
    for (const r of rows) {
      swingData.set(String(r.token), {
        pwh: +r.pwh,
        pdl: +r.pdl,
        yestClose: +r.yest_close
      });
    }
    console.log(`📊 Swing Data Loaded: ${swingData.size} tokens (PWH, PDL, YestClose)`);
  } catch (e) {
    console.error('Swing data load failed:', e.message);
  }
}

function scheduleSwingDataRefresh() {
  const now = getIST();
  const next9AM = new Date(now);
  next9AM.setUTCHours(9, 0, 0, 0);
  if (next9AM <= now) next9AM.setUTCDate(next9AM.getUTCDate() + 1);
  
  const ms = next9AM.getTime() - now.getTime();
  setTimeout(() => {
    loadSwingData().catch(() => {});
    setInterval(() => loadSwingData().catch(() => {}), 24 * 60 * 60 * 1000); 
  }, ms);
}

/* ---------- Order placement ---------- */
async function placeOrder({ token, sym, side, qty }) {
  const jwt = getJwt ? getJwt() : null;
  if (!jwt) throw new Error('No Angel JWT');
  const r = await fetch('https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/placeOrder', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Accept': 'application/json',
      'X-UserType': 'USER', 'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1', 'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00', 'X-PrivateKey': apiKey,
      'Authorization': 'Bearer ' + jwt
    },
    body: JSON.stringify({
      variety: 'NORMAL', exchange: 'NSE', symboltoken: String(token),
      transactiontype: side, quantity: qty, ordertype: 'MARKET',
      producttype: 'DELIVERY', 
      duration: 'DAY', price: 0, squareoff: 0, stoploss: 0, tradingsymbol: sym
    })
  });
  const j = await r.json();
  if (!j.status) throw new Error(j.message || 'order rejected');
  return j.data?.orderid || null;
}

/* ============================================================
   SWING ENGINE
   ============================================================ */
function swingOnTick(tk, ltp) {
  if (bigPlayerEntered.has(tk)) return;

  const ist = getIST();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins < 9 * 60 + 16 || mins >= BIGPLAYER_ENTRY_END_MIN) return;

  const data = swingData.get(tk);
  if (!data) return;
  const { pwh, pdl, yestClose } = data;

  // 1. Fresh Breakout today
  if (yestClose >= pwh) return;
   
  // 2. Price > PWH & Price > Day Open
  const open = getDayOpen(tk);
  if (!open || open <= 0) return;
  if (ltp <= open) return;
  if (ltp <= pwh) return; 

  // 3. RVOL >= 0.80
  const rvol = getRvol(tk);
  if (rvol == null || Number(rvol) < 0.80) return;
   
  // All conditions met
  bigPlayerEntered.add(tk);
  
  console.log(`🚀 SWING TRIGGER ${symByToken[tk] || tk} BUY @${ltp} | PWH: ${pwh} | PDL: ${pdl} | RVOL: ${rvol}`);
  
  placeEntries(tk, { 
    sym: symByToken[tk] || '?', 
    side: 'BUY', 
    sl: pdl,              
    target: ltp * 1.04,   
    strat: 'swing', 
    tag: 'SWING' 
  }, ltp).then(placed => {
    // Don't delete if it failed due to existing position or low capital
  }).catch(e => {
    // Only delete on actual network errors
    setTimeout(() => bigPlayerEntered.delete(tk), 60000);
    console.error('🤖 Swing entry error:', e.message);
  });
}

async function placeEntries(tk, o, ltp) {
  // 🆕 Date change hui toh sirf liveOrdered clear hoga, positions nahi
  if (posDate !== todayIST()) {
    liveOrdered.clear(); 
    posDate = todayIST();
  }
  
  const users = await getUsers();
  let placed = 0;

  for (const u of users) {
    const userMode = u.sideMode || 'MIX';
    if (userMode !== 'MIX' && userMode !== o.side) continue;

    // v9.1: users.trade_mode runtime toggle (old AUTO_TRADE env flag is dead).
    // OFF = NO trade at all (fail-safe); LIVE = real order. No paper positions.
    const liveUser = (await getMode(u.userId)) === 'LIVE';
    if (!liveUser) {
      console.log(`⏸️ AUTO ${o.tag} ${o.sym} — LIVE toggle OFF for ${u.userId} → no trade`);
      continue;
    }

    const key = pkey(u.userId, tk, o.side);
    if (positions.has(key)) continue;

    const entryLtp = getLtp(tk) || ltp;
    const lev = getLev ? getLev('angelone', tk) : 1;
    const qty = (lev && lev > 0) ? Math.floor((u.capital * lev) / entryLtp) : Math.floor(u.capital / entryLtp);
    if (qty < 1) continue;

    const pos = {
      userId: u.userId, token: tk, sym: o.sym, qty,
      side: o.side,
      entry: +entryLtp.toFixed(2),
      sl: +o.sl.toFixed(2),
      target: +o.target.toFixed(2),
      stage: 0,
      status: 'open', reason: null, exitPrice: null,
      entryAt: new Date().toISOString(), exitAt: null,
      entryDate: todayIST(), // 🆕 DB date tracking ke liye
      strat: o.strat,
      real: true            // v9.1: only LIVE entries exist; is_real tracks broker success
    };
    positions.set(key, pos);
    placed++;

    const orderKey = `${o.side}:${tk}`;
    if (!liveOrdered.has(orderKey)) {
      liveOrdered.add(orderKey);
      try {
        const oid = await placeOrder({ token: tk, sym: pos.sym, side: pos.side, qty: pos.qty });
        console.log(`🤖 ${o.tag} ${pos.side} ${pos.sym} qty=${pos.qty} @${pos.entry} SL=${pos.sl} Tgt=${pos.target} order=${oid}`);
      } catch (e) {
        console.error(`🤖 ${o.tag} failed ${pos.sym}: ${e.message}`);
        pos.real = false;   // order never reached the broker → don't try a real exit later
      }
    }
    savePos(pos).catch(() => {});
  }
  return placed;
}

/* ============================================================
   MAIN TICK HANDLER
   ============================================================ */
export function onTickPos(token, ltp) {
  // ⛔ v9.3: dead — server.js no longer routes ticks here (see file header).
  if (!process.env.ALLOW_AUTO_TRADER_LEGACY) return;
  const tk = String(token);
  swingOnTick(tk, ltp);

  for (const [, pos] of positions) {
    if (pos.token !== tk || pos.status !== 'open') continue;
    let changed = false;

    if (pos.strat === 'swing') {
      // 1. Check Target (4%)
      if (pos.stage === 0 && ltp >= pos.target) {
        pos.stage = 1;
        pos.sl = pos.target; // Bring SL to 4% (Lock profit)
        changed = true;
        console.log(`🤖 SWING ${pos.sym}: Target 4% reached → SL moved to @${pos.sl}`);
      }

      // 2. Check SL
      const hitSL = ltp <= pos.sl;
      if (hitSL) {
        exitPosition(pos, ltp, pos.stage >= 1 ? 'TARGET_TRAIL' : 'SL');
        continue;
      }
      if (changed) savePos(pos).catch(() => {});
      continue;
    }
  }
}

/* ---------- EXIT ---------- */
async function exitPosition(pos, price, reason) {
  pos.status = 'closed';
  pos.reason = reason;
  pos.exitPrice = +price.toFixed(2);
  pos.exitAt = new Date().toISOString();

  const exitSide = pos.side === 'BUY' ? 'SELL' : 'BUY';
  const exitKey = `EXIT:${pos.side}:${pos.token}`;
  // v9: exits follow the POSITION (pos.real), not the current toggle.
  if (pos.real && !liveOrdered.has(exitKey)) {
    liveOrdered.add(exitKey);
    try {
      const oid = await placeOrder({ token: pos.token, sym: pos.sym, side: exitSide, qty: pos.qty });
      console.log(`🤖 ${exitSide} (Exit) ${pos.sym} qty=${pos.qty} @~${price} (${reason}) order=${oid}`);
    } catch (e) {
      console.error(`🤖 EXIT FAILED ${pos.sym}: ${e.message}`);
    }
  } else {
    console.log(`🤖 [PAPER] ${exitSide} (Exit) ${pos.sym} qty=${pos.qty} @${price} (${reason})`);
  }
  savePos(pos).catch(() => {});
}

/* ---------- DB PERSIST ---------- */
async function savePos(p) {
  if (!db) return;
  // 🆕 Entry date use karega taaki purane open trade aaj ke date me duplicate na ho
  const dateToSave = p.entryDate || posDate; 
  
   await db.query(
    `INSERT INTO auto_positions
       (date, token, user_id, sym, qty, entry, sl, stage, peak, status, exit_price, exit_reason, entry_at, exit_at, updated_at, side, strategy, is_real)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),$15,$16,$17)
     ON CONFLICT (date, token, user_id, strategy) DO UPDATE SET
       sl=EXCLUDED.sl, stage=EXCLUDED.stage, peak=EXCLUDED.peak,
       status=EXCLUDED.status, exit_price=EXCLUDED.exit_price,
       exit_reason=EXCLUDED.exit_reason, exit_at=EXCLUDED.exit_at, updated_at=NOW(), side=EXCLUDED.side,
       is_real=EXCLUDED.is_real`,
    [dateToSave, p.token, p.userId, p.sym, p.qty, p.entry, p.sl, p.stage, p.entry,
     p.status, p.exitPrice, p.reason, p.entryAt, p.exitAt, p.side || 'BUY', p.strat || 'swing', !!p.real]
  );
}

export async function loadOpenPositions(date, userId) {
  if (!process.env.ALLOW_AUTO_TRADER_LEGACY) return;   // ⛔ v9.3: dead
  if (!db) return;
  try {
    // 🆕 Date filter hataya taaki kal ke Open trades aaj bhi load hon
    const q = userId
      ? { text: `SELECT * FROM auto_positions WHERE user_id=$1 AND status='open'`, values: [userId] }
      : { text: `SELECT * FROM auto_positions WHERE status='open'` };
    const { rows } = await db.query(q);
    
    for (const r of rows) {
      positions.set(pkey(r.user_id || 'admin', String(r.token), r.side || 'BUY'), {
        userId: r.user_id || 'admin',
        token: String(r.token), sym: r.sym, qty: +r.qty,
        side: r.side || 'BUY',
        entry: +r.entry, sl: +r.sl,
        stage: +r.stage, target: +r.entry * 1.04, 
        status: r.status, reason: r.exit_reason,
        exitPrice: r.exit_price != null ? +r.exit_price : null,
        entryAt: r.entry_at, exitAt: r.exit_at, 
        entryDate: r.date ? new Date(r.date).toISOString().split('T')[0] : date, 
        strat: 'swing',
        real: !!r.is_real          // v9: carried positions keep their real/paper nature
      });
      bigPlayerEntered.add(String(r.token));
    }
    posDate = date;
    console.log(`🤖 Positions loaded: ${rows.length} open positions carried over.`);
  } catch (e) {
    console.error('🤖 Positions load failed:', e.message);
  }
}

export function getPositions(userId) {
  const out = [];
  for (const pos of positions.values()) {
    if (!userId || pos.userId === userId) out.push(pos);
  }
  return out;
}
export function getPositionDate() { return posDate; }
