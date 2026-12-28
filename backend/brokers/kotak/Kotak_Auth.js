/* ============================================================
   Kotak_Auth.js — Kotak Neo login + session store   (v13, simplified)
   ============================================================
   Is file ka kaam sirf ek hai: (TOTP secret + MPIN) se ek LIVE session banana,
   aur fail hone par ek line me sach bolna. Margins, order book, backfill pacing
   — sab watchlistRoutes.js me hai, yahan nahi.

   Rules (ye poore policy hai, bas 6 line):
     1. TOTP Kotak ki clock pe hash hota hai (response ke Date header se skew
        nikaal ke), aur code kabhi tab nahi bheja jata jab window me 7s se kam
        bacha ho — boundary pe "Invalid TOTP" isiliye aata tha.
     2. Ek login = ek call ke ANDAR max KOTAK_LOGIN_TRIES (3) attempts, 2.5s/5s
        ke gap pe. Attempts ke beech koi mute nahi — pehle bhi 2-3 try me login
        ho jata tha, wo behaviour wapas.
     3. Saari tries fail → KOTAK_COOLDOWN_MS (60s) chup. 3 login lagataar fail
        hue to 5 min. Bas. Koi 5/10/20/40/60 ki ladder nahi.
     4. Kotak ne *naam se* mana ki (TOTP/MPIN/access token/UCC/mobile galat) →
        sirf 1 attempt, seedha 5 min. Galat MPIN pe tap karna account lock hai.
     5. Ek hi waqt pe ek hi asli login (single-flight): 200 concurrent calls =
        1 login POST.
     6. Live session kabhi us attempt ke liye nahi phenka jata jo chal hi nahi
        sakta (cooldown khula ho to session jaisa hai waisa rakho).
     7. Har decision ke saath reason: 'creds' | 'blocked' | 'network' — kyunki
        in teen ka ilaaj ulta-ulta hai (fix creds / wait+Kotak support / retry).

   Exports: loginKotak, getKotakSession, logoutKotak, getKotakLoginBlock,
            describeKotakLoginState, classifyKotakAnswer, generateTOTP
   ============================================================ */

import crypto from 'crypto';

/* ─── config (sab optional, defaults hi chalenge) ───────────────────── */
let TRIES = Math.max(1, Math.min(5, parseInt(process.env.KOTAK_LOGIN_TRIES || '3', 10) || 3));
let TRY_GAP_MS = Math.max(300, parseInt(process.env.KOTAK_LOGIN_RETRY_MS || '2500', 10) || 2500);
let COOLDOWN_MS = Math.max(5000, parseInt(process.env.KOTAK_COOLDOWN_MS || '60000', 10) || 60000);
let LONG_COOLDOWN_MS = Math.max(COOLDOWN_MS, parseInt(process.env.KOTAK_CREDS_COOLDOWN_MS || '300000', 10) || 300000);
const LOGIN_TIMEOUT_MS = Math.max(3000, parseInt(process.env.KOTAK_LOGIN_TIMEOUT_MS || '12000', 10) || 12000);
let TOTP_MIN_FRESH_MS = Math.max(0, parseInt(process.env.KOTAK_TOTP_MIN_FRESH_MS || '7000', 10) || 0);
const SESSION_MAX_MS = 12 * 60 * 60 * 1000;

/* ─── state ─────────────────────────────────────────────────────────── */
const kotakSessions = new Map();   // userId -> { token, sid, baseUrl, apiKey, lastLogin }
const cooldown = new Map();        // userId -> { until, loginsFailed, reason, detail }
const inflight = new Map();        // userId -> Promise  (single-flight)

/* A login POST with no User-Agent at all is what a bot-rule looks for. Measured
   2026-12-28: it is NOT what triggers the KS-WebSec page (an empty-UA POST got a
   clean JSON gateway answer), but sending one costs nothing. KOTAK_LOGIN_UA=""
   turns it off. */
const LOGIN_HEADERS_BASE = {
  'neo-fin-key': 'neotradeapi',
  'accept': 'application/json',
  'Content-Type': 'application/json',
  'user-agent': process.env.KOTAK_LOGIN_UA !== undefined
    ? process.env.KOTAK_LOGIN_UA
    : `Mozilla/5.0 (X11; Linux x86_64) Tradeedge (+api-client) node/${process.versions.node}`,
  'accept-language': 'en-US,en;q=0.9'
};

/* ════════════════════════════════════════════════════════════════════════
   1. TOTP  (RFC 6238, no external package)
   ════════════════════════════════════════════════════════════════════════ */
const STEP_MS = 30000;
let clockSkewMs = 0;                       // local − Kotak, in ms (positive = we are ahead)

const keyCache = new Map();
function hmacKey(secret) {
  const b32 = String(secret || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (keyCache.has(b32)) return keyCache.get(b32);
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of b32) {
    const v = A.indexOf(ch);
    if (v === -1) throw new Error('Invalid Base32 character in TOTP secret');
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.substring(i, i + 8), 2));
  if (!bytes.length) throw new Error('Empty TOTP secret');
  const key = Buffer.from(bytes);
  keyCache.set(b32, key);
  return key;
}

/** 6-digit code. offset: 0 = current window, +1 = next, −1 = previous. */
export function generateTOTP(secret, offset = 0) {
  const step = Math.floor((Date.now() - clockSkewMs) / STEP_MS) + offset;
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(0, 0);
  buf.writeUInt32BE(step, 4);
  const h = crypto.createHmac('sha1', hmacKey(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const code = (((h[o] & 0x7f) << 24) | ((h[o + 1] & 0xff) << 16) | ((h[o + 2] & 0xff) << 8) | (h[o + 3] & 0xff)) % 1000000;
  return String(code).padStart(6, '0');
}

const msLeftInWindow = () => STEP_MS - ((Date.now() - clockSkewMs) % STEP_MS);

/** Kotak ka apna clock yaad rakho — drift = "Invalid TOTP", wrong secret nahi. */
export function noteServerClock(res) {
  const d = res?.headers?.get?.('date');
  if (!d) return;
  const theirs = Date.parse(d);
  if (!Number.isFinite(theirs)) return;
  clockSkewMs = Date.now() - theirs;
  if (Math.abs(clockSkewMs) > 2000) {
    console.warn(`⚠️  [Kotak] VPS clock is ${clockSkewMs}ms off Kotak — TOTP ab Kotak ki clock pe banega. Fix: sudo timedatectl set-ntp true`);
  }
}

/** Window ke end pe code mat bhejo — 7s ruk jaana ek login me sasta hai. */
async function waitFreshWindow() {
  if (!TOTP_MIN_FRESH_MS) return;
  const left = msLeftInWindow();
  if (left >= TOTP_MIN_FRESH_MS) return;
  await new Promise(r => setTimeout(r, left + 300));
}

/* ════════════════════════════════════════════════════════════════════════
   2. Reading Kotak's answer (status + body kabhi nahi khona chahiye)
   ════════════════════════════════════════════════════════════════════════ */
const WEBSEC = /KS-WebSec|Unauthorized Request Blocked/i;
const CREDS_MSG = /(invalid|incorrect|wrong|unauthorized).{0,14}(totp|otp|mpin|access\s+token|api\s+key|consumer\s+key|ucc|client\s*code|mobile|credential|user)|(consumer\s*key|access\s+token|ucc|mobile\s*number|credential).{0,24}(does\s+not\s+exist|not\s+exist|not\s+found|not\s+registered|inactive|expired|deleted)|account.{0,10}(locked|blocked)/i;
const BLOCKED_MSG = /dependenc|internal\s*(server\s*)?error|temporar|try\s+again|later|please\s+wait|service\s+error|cooldown|rate\s*limit|too\s+many|throttl|high\s+demand|maintenance|not\s+available|already\s+(active|logged)|session.{0,12}(already|active)/i;

/**
 * Kotak ka JSON refusal → { reason, detail }. Teen hi jawab hain:
 *   creds   → tumhari details galat hain (fix karo, retry se account lock)
 *   blocked → Kotak refuse kar raha hai (wait karo / support ko transid bhejo)
 *   network → jawab aaya hi nahi
 * Teeno shapes handle karta hai: {data:{...}}, top-level, aur {error:[{...}]}.
 */
export function classifyKotakAnswer(body, httpStatus) {
  const d = body?.data ?? body ?? {};
  const gw = Array.isArray(body?.error) ? body.error[0] : null;
  const code = String(d.errorcode ?? d.errorCode ?? body?.errorcode ?? gw?.code ?? d.stCode ?? '');
  const msg = String(d.errorMessage ?? d.errormessage ?? d.message ?? gw?.message ??
    body?.errorMessage ?? body?.errormessage ?? body?.message ?? '') || JSON.stringify(body ?? {}).slice(0, 160);
  const text = `${msg} ${code}`;

  if (/mpin/i.test(text) && /(invalid|incorrect|wrong|block|attempt)/i.test(text)) {
    return { reason: 'creds', detail: `MPIN refused ("${msg.trim()}") — do NOT retry, Kotak locks the MPIN`, msg };
  }
  if (CREDS_MSG.test(text)) return { reason: 'creds', detail: `Kotak refused the credentials: "${msg.trim()}"`, msg };
  if (BLOCKED_MSG.test(text) || httpStatus === 424 || httpStatus === 429 || httpStatus >= 500) {
    return { reason: 'blocked', detail: `Kotak refused temporarily: "${msg.trim()}"${code ? ` (code ${code})` : ''} — retry is fine, this is not a credential problem`, msg };
  }
  /* status !== success but Kotak ne kuch naam nahi diya → credential maan ke
     5 minute chup rehna hi pichla bug tha. Blocked maano: sasta side-effect. */
  return { reason: 'blocked', detail: `Kotak answered "status != success" without naming a fault: ${JSON.stringify(body ?? {}).slice(0, 160)}`, msg };
}

async function readKotakResponse(res, label) {
  noteServerClock(res);
  const ctype = String(res.headers?.get?.('content-type') || '');
  const raw = (await (res.text ? res.text() : Promise.resolve('')).catch(() => '')) || '';
  const trimmed = raw.trim();
  if (trimmed) {
    try { return JSON.parse(trimmed.slice(trimmed.search(/[{[]/))); } catch { /* not JSON */ }
  }
  const head = trimmed.replace(/\s+/g, ' ').slice(0, 160);
  const e = new Error(`${label} → HTTP ${res.status} ${ctype.split(';')[0] || 'no-ctype'}: ${head || 'empty body'}`);
  e.reason = WEBSEC.test(trimmed) || res.status === 303 || res.status === 429 || res.status >= 500 || /<html/i.test(head)
    ? 'blocked'
    : (res.status === 401 || res.status === 403 ? 'creds' : 'network');
  e.transid = (trimmed.match(/_event_transid=([0-9a-f]+)/i) || [])[1] || null;
  if (e.transid) e.message += ` ← Kotak KS-WebSec block (transid ${e.transid} — quote it to Kotak support)`;
  throw e;
}

/* ════════════════════════════════════════════════════════════════════════
   3. Cooldown (poora rate-limiting policy = ye 12 line)
   ════════════════════════════════════════════════════════════════════════ */
function noteLoginFailure(userId, reason, detail) {
  const prev = cooldown.get(userId);
  const loginsFailed = (prev?.loginsFailed || 0) + 1;
  const ms = reason === 'creds' || loginsFailed >= 3 ? LONG_COOLDOWN_MS : COOLDOWN_MS;
  cooldown.set(userId, { until: Date.now() + ms, loginsFailed, reason, detail: String(detail || '').slice(0, 300) });
  console.error(`🛑 [Kotak] login failed for ${userId} [${reason}] → ${detail} | ${loginsFailed} failed login(s) → next attempt in ${Math.round(ms / 1000)}s`);
}

/** null = login allowed. Warna { retryInMs, reason, detail }. */
export function getKotakLoginBlock(userId) {
  const c = cooldown.get(userId);
  if (!c) return null;
  const left = c.until - Date.now();
  if (left <= 0) return null;
  return { blocked: true, retryInMs: left, reason: c.reason, detail: c.detail, loginsFailed: c.loginsFailed };
}

/** Ek line, human + UI ke liye. */
export function describeKotakLoginState(userId) {
  const c = cooldown.get(userId);
  if (!c) return { state: 'clean', message: 'no failed login recorded' };
  const left = c.until - Date.now();
  if (left <= 0) return { state: 'ready', reason: c.reason, message: `cooldown over — one login allowed (last: ${c.reason})` };
  return {
    state: c.reason, retryInMs: left, loginsFailed: c.loginsFailed, clockSkewMs,
    message: `${c.detail} — waiting ${Math.ceil(left / 60000) || Math.ceil(left / 1000) + 's'} more`
  };
}

export function resetKotakLoginCooldown(userId) {
  if (userId === undefined) cooldown.clear(); else cooldown.delete(userId);
}

/* ════════════════════════════════════════════════════════════════════════
   4. loginKotak — 3 tries inside one call, then cooldown
   ════════════════════════════════════════════════════════════════════════ */
/**
 * @param {string} userId
 * @param {Object} creds { apiKey, mobile, ucc, totpSecret, mpin }
 * @returns {Promise<{success:boolean, session?:Object, reason?:string, error?:string, retryInMs?:number}>}
 */
export async function loginKotak(userId, creds) {
  const blocked = getKotakLoginBlock(userId);
  if (blocked) {
    console.warn(`⏸️  [Kotak] login skipped for ${userId} — ${blocked.reason}, retry in ${Math.ceil(blocked.retryInMs / 1000)}s`);
    return { success: false, blocked: true, reason: blocked.reason, retryInMs: blocked.retryInMs, error: blocked.detail };
  }
  if (inflight.has(userId)) return inflight.get(userId);          // rule 5

  const work = (async () => {
    let last = { reason: 'network', detail: 'login did not run' };
    for (let i = 1; i <= TRIES; i++) {
      try {
        return await attemptLogin(userId, creds, i);
      } catch (error) {
        last = {
          reason: error.reason || 'network',
          detail: error.detail || error.message,
          transid: error.transid || null
        };
        // creds = kotii try se nahi sudhrega (account lock) → turant ruk jao
        if (last.reason === 'creds') i = TRIES;
        if (i < TRIES) {
          const wait = TRY_GAP_MS * i + Math.floor(Math.random() * 400);
          console.warn(`🔁 [Kotak] ${userId} try ${i}/${TRIES} failed (${last.reason}: ${String(last.detail).slice(0, 120)}) — retrying in ${Math.round(wait / 1000)}s`);
          await new Promise(r => setTimeout(r, wait));
        }
      }
    }
    noteLoginFailure(userId, last.reason, last.detail);           // rule 3 — ONE entry per login
    return { success: false, ...last, retryInMs: cooldown.get(userId)?.until - Date.now() || null };
  })();

  inflight.set(userId, work);
  try { return await work; } finally { if (inflight.get(userId) === work) inflight.delete(userId); }
}

/** Ek asli TOTP → MPIN round trip. Fail = classified Error (reason set). */
async function attemptLogin(userId, creds, tryNo = 1) {
  await waitFreshWindow();

  /* step 1 — TOTP. Window +1/−1 bhi try kiye ja sakte hain, par pehle
     fresh-window rule se zyadatar boundary fails khatam ho jate hain. */
  const loginRes = await fetch('https://mis.kotaksecurities.com/login/1.0/tradeApiLogin', {
    method: 'POST',
    headers: { Authorization: creds.apiKey, ...LOGIN_HEADERS_BASE },
    body: JSON.stringify({ mobileNumber: creds.mobile, ucc: creds.ucc, totp: generateTOTP(creds.totpSecret, 0) }),
    signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS)
  }).catch(e => {
    const err = new Error(`login POST got no answer (${e?.cause?.code || e?.name || e?.message || 'failed'})`);
    err.reason = 'network'; err.detail = err.message; throw err;
  });
  console.log(`🔑 [Kotak] try ${tryNo}/${TRIES} tradeApiLogin ${userId}: HTTP ${loginRes.status} (skew ${clockSkewMs}ms)`);

  const loginData = await readKotakResponse(loginRes, 'tradeApiLogin');
  if (loginData.data?.status !== 'success') {
    const c = classifyKotakAnswer(loginData, loginRes.status);
    const e = new Error(`Login refused: HTTP ${loginRes.status} ${c.msg || ''}`.trim());
    e.reason = c.reason; e.detail = c.detail; throw e;
  }

  /* step 2 — MPIN validate */
  const validateRes = await fetch('https://mis.kotaksecurities.com/login/1.0/tradeApiValidate', {
    method: 'POST',
    headers: { Authorization: creds.apiKey, sid: loginData.data.sid, Auth: loginData.data.token, ...LOGIN_HEADERS_BASE },
    body: JSON.stringify({ mpin: creds.mpin }),
    signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS)
  }).catch(e => {
    const err = new Error(`validate POST got no answer (${e?.cause?.code || e?.name || e?.message || 'failed'})`);
    err.reason = 'network'; err.detail = err.message; throw e;
  });

  const validateData = await readKotakResponse(validateRes, 'tradeApiValidate');
  if (validateData.data?.status !== 'success') {
    const c = classifyKotakAnswer(validateData, validateRes.status);
    const e = new Error(`MPIN validation refused: HTTP ${validateRes.status} ${c.msg || ''}`.trim());
    e.reason = 'creds'; e.detail = c.detail;      // MPIN stage = credentials, hamesha
    throw e;
  }

  const session = {
    token: validateData.data.token,
    sid: validateData.data.sid,
    baseUrl: validateData.data.baseUrl,
    apiKey: creds.apiKey,                        // consumer key — Quotes API ke liye
    lastLogin: Date.now()
  };
  kotakSessions.set(userId, session);
  cooldown.delete(userId);                       // healthy
  console.log(`✅ [Kotak] Logged in for ${userId} (try ${tryNo})`);
  return { success: true, session };
}

/* ════════════════════════════════════════════════════════════════════════
   5. Session store
   ════════════════════════════════════════════════════════════════════════ */
/** Live session, warna null (12h ke baad auto-expire). */
export function getKotakSession(userId) {
  const s = kotakSessions.get(userId);
  if (!s) return null;
  if (Date.now() - s.lastLogin > SESSION_MAX_MS) { kotakSessions.delete(userId); return null; }
  return s;
}

export function logoutKotak(userId) { kotakSessions.delete(userId); }

/* test-only surface (scripts/kotak-login-selftest.mjs) — koi secret nahi */
export const __testing = {
  generateTOTP, classifyKotakAnswer, noteLoginFailure, noteServerClock, msLeftInWindow, cooldown, kotakSessions,
  constants: () => ({ TRIES, TRY_GAP_MS, COOLDOWN_MS, LONG_COOLDOWN_MS, TOTP_MIN_FRESH_MS, clockSkewMs }),
  setTimings: (o = {}) => { if (o.tries != null) TRIES = o.tries; if (o.gapMs != null) TRY_GAP_MS = o.gapMs;
    if (o.cooldownMs != null) COOLDOWN_MS = o.cooldownMs; if (o.longMs != null) LONG_COOLDOWN_MS = o.longMs;
    if (o.freshMs != null) TOTP_MIN_FRESH_MS = o.freshMs; }
};
