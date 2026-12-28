/* ============================================================
   Kotak_Auth.js — Multi-User Authentication for Kotak Neo
   ============================================================
   Flow:
   1. Generate TOTP from user's secret using Node's built-in crypto.
   2. Login (Get View Token).
   3. Validate MPIN (Get Trading Token).
   4. Store session in a Map isolated by userId.
   ============================================================ */

import crypto from 'crypto';

// In-memory session store: Map<userId, { token, sid, baseUrl, lastLogin }>
const kotakSessions = new Map();

/**
 * Generate a 6-digit TOTP code from a Base32 secret.
 * (RFC 6238 standard - no external packages required)
 */
function generateTOTP(secret) {
  // Decode Base32 secret
  const base32chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  secret = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  
  for (let i = 0; i < secret.length; i++) {
    const val = base32chars.indexOf(secret.charAt(i));
    if (val === -1) throw new Error('Invalid Base32 character in TOTP secret');
    bits += val.toString(2).padStart(5, '0');
  }
  
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.substring(i, i + 8), 2));
  }
  const key = Buffer.from(bytes);

  // Calculate time step (30 seconds)
  const epoch = Math.round(new Date().getTime() / 1000.0);
  const time = Math.floor(epoch / 30);
  
  // Create buffer for time
  const timeBuffer = Buffer.alloc(8);
  timeBuffer.writeUInt32BE(0, 0);
  timeBuffer.writeUInt32BE(time, 4);

  // HMAC-SHA1
  const hmac = crypto.createHmac('sha1', key);
  hmac.update(timeBuffer);
  const hmacResult = hmac.digest();

  // Dynamic truncation
  const offset = hmacResult[hmacResult.length - 1] & 0xf;
  const code =
    ((hmacResult[offset] & 0x7f) << 24) |
    ((hmacResult[offset + 1] & 0xff) << 16) |
    ((hmacResult[offset + 2] & 0xff) << 8) |
    (hmacResult[offset + 3] & 0xff);

  return (code % 1000000).toString().padStart(6, '0');
}

/* ════════════════════════════════════════════════════════════════════════
   v12.1 (2026-12-28) — LOGIN STORM KILLER, restored + hardened
   ────────────────────────────────────────────────────────────────────────
   PROBLEM (why the 503 never goes away): every failed margin/LTP call ran
   ensureKotakSession → loginKotak, and res.json() on Kotak's block page threw
   "Unexpected end of JSON input" -> the caller could not tell "blocked" from
   "wrong MPIN" -> it retried immediately. A LOGIN endpoint receiving 5-15
   refused POSTs per minute for the same UCC is a textbook brute-force
   signature, so the WAF keeps extending the block. The v12 commit (450bbd6,
   2026-12-26) fixed this; commit 22e8aa8 (2026-12-28) reverted it. This is
   v12 again, plus the three holes that let the storm through anyway:
     1. BACKOFF    : after a failed login the user is muted 5 min, doubling
                     5→10→20→40→60 min max (KOTAK_BACKOFF_MINUTES override).
                     v12.1: a *credential* refusal (Kotak answered JSON and
                     said no) mutes for the FULL ladder top — hammering a
                     wrong TOTP/MPIN is how an account gets locked for real.
     2. SINGLE-FLIGHT: 200 concurrent margin calls = 1 login attempt.
                     v12.1: `force:true` (post-session-death re-login) is no
                     longer unlimited — one real attempt per
                     KOTAK_FORCE_MIN_GAP_MS (default 20s), otherwise N dead
                     sessions = N force logins every tick.
     3. REAL HTTP  : status + content-type + raw body head go into the error
                     (and the console), and describeKotakLoginState() prints
                     the VERDICT (blocked-by-edge / bad-creds / network) so a
                     human knows whether to wait, fix creds, or call Kotak.
     4. v12.1: every login POST now has AbortSignal.timeout — a hung socket
                     used to park the single-flight promise forever.
   NOTE: the normal 12h session refresh in getKotakSession() is untouched —
         a HEALTHY user keeps exactly the old behaviour (one login / 12h).
   ════════════════════════════════════════════════════════════════════════ */
const BACKOFF_STEPS = (process.env.KOTAK_BACKOFF_MINUTES || '5,10,20,40,60')
  .split(',').map(n => Math.max(1, parseInt(n, 10) || 5));
const BACKOFF_MAX_MS = BACKOFF_STEPS[BACKOFF_STEPS.length - 1] * 60000;
const FORCE_MIN_GAP_MS = Math.max(1000, parseInt(process.env.KOTAK_FORCE_MIN_GAP_MS || '20000', 10) || 20000);
const LOGIN_TIMEOUT_MS = Math.max(3000, parseInt(process.env.KOTAK_LOGIN_TIMEOUT_MS || '12000', 10) || 12000);

const backoff = new Map();  // userId -> { fails, blockedUntil, lastError, lastStatus, kind }
const loginInflight = new Map(); // userId -> Promise (single-flight)
const lastAttemptAt = new Map(); // userId -> ms  (the force floor)

/**
 * Is this user still in login cooldown? Routes MUST check this before
 * calling ensureKotakSession for anything optional (margin display, LTP
 * warm-up, balance refresh). Returns null when login is allowed.
 */
export function getKotakLoginBlock(userId) {
  const b = backoff.get(userId);
  if (!b) return null;
  const left = b.blockedUntil - Date.now();
  if (left <= 0) return null;               // window passed -> next attempt allowed
  return {
    blocked: true, retryInMs: left, fails: b.fails, kind: b.kind,
    lastError: b.lastError, lastStatus: b.lastStatus, verdict: b.verdict || null
  };
}

/** One-line human verdict for logs / the "Test Connection" response. */
export function describeKotakLoginState(userId) {
  const b = backoff.get(userId);
  if (!b) return { state: 'clean', message: 'no failed login recorded for this user' };
  const left = b.blockedUntil - Date.now();
  if (left <= 0) return { state: 'ready', fails: b.fails, message: b.verdict || 'cooldown over — one attempt allowed' };
  const mins = Math.ceil(left / 60000);
  return {
    state: b.kind || 'unknown', fails: b.fails, retryInMs: left,
    httpStatus: b.lastStatus, message: `${b.verdict || 'login failing'} — muted ${mins} more min (backoff #${b.fails})`
  };
}

/** Test/admin hook: clear the cooldown (e.g. after the user fixes creds). */
export function resetKotakLoginBackoff(userId) {
  if (userId === undefined) { backoff.clear(); lastAttemptAt.clear(); }
  else { backoff.delete(userId); lastAttemptAt.delete(userId); }  // also drops the force floor
}

function noteLoginFailure(userId, err) {
  const prev = backoff.get(userId);
  const fails = (prev?.fails || 0) + 1;
  const mins = BACKOFF_STEPS[Math.min(fails - 1, BACKOFF_STEPS.length - 1)];

  /* Classify so a human sees WHAT to do next — these three need opposite fixes:
     edge   : 303/403/429/5xx or an HTML body  -> WAIT (or Kotak whitelist);
              retrying is what keeps it alive.
     creds  : Kotak answered JSON and refused  -> FIX the TOTP secret / MPIN /
              consumer key / registered mobile. Retrying burns an account lock.
     network: no HTTP answer at all (timeout/DNS/TLS) -> usually transient. */
  let kind = 'network', verdict = 'no HTTP answer from Kotak (timeout / DNS / TLS)';
  if (err?.httpStatus) {
    if (err.badCreds && !err.blockedByWaf) {
      kind = 'creds';
      verdict = 'Kotak answered and REFUSED the credentials (bad TOTP/MPIN/key/mobile)';
    } else {
      kind = 'edge';
      verdict = err.websec
        ? `Kotak KS-WebSec policy block${err.transid ? ` (transid ${err.transid})` : ''} on HTTP ${err.httpStatus} — NOT a credential problem: check the API Dashboard IP whitelist / access token, then quote the transid to Kotak support`
        : `Kotak edge refused the request (HTTP ${err.httpStatus}${err.blockedByWaf ? ' — WAF/rate-limit block' : ''})`;
    }
  }

  /* A credential refusal gets the max window: hammering a wrong MPIN is how a
     real account lock is triggered, and an account lock is far worse than the
     current session-less state. */
  const muteMs = kind === 'creds' ? BACKOFF_MAX_MS : mins * 60000;

  backoff.set(userId, {
    fails,
    blockedUntil: Date.now() + muteMs,
    lastError: String(err?.message || err).slice(0, 300),
    lastStatus: err?.httpStatus ?? null,
    kind, verdict
  });
  console.error(`🛑 [Kotak] login failed for ${userId} [${kind}] → ${verdict} | ${err?.message} → next attempt in ${Math.round(muteMs / 60000)} min (backoff #${fails})`);
}

/**
 * Read a Kotak response safely and NEVER lose the HTTP status.
 * Kotak's WAF returns 503/303 + HTML when the IP/ucc is temporarily blocked;
 * res.json() on that throws "Unexpected end of JSON input" (the message that
 * hid the real problem). text-first + JSON.parse keeps the truth in the error.
 */
/* ── 2026-12-28: what Kotak actually answers when it refuses us ──────────
   The live log proved it is NOT a plain HTTP 503 any more. The edge returns
   HTTP 200 + an HTML page titled:  "KS-WebSec:Unauthorized Request Blocked"
   (served from https://www.kotakneo.com/websec/websec.html?_event_transid=<id>).
   That page is Kotak's own web-security layer saying "this request is not
   allowed from here" — it carries a *_event_transid* which support can look
   up, so we always capture it into the error message. It is a policy block
   (IP whitelist / token / signature), not a wrong password. */
const WEBSEC_TRANSID_RE = /_event_transid=([0-9]+)/i;

function websecHint(raw) {
  const m = String(raw || '').match(WEBSEC_TRANSID_RE);
  if (!/KS-WebSec|Unauthorized Request Blocked/i.test(raw || '')) return '';
  return ' ← Kotak KS-WebSec block page' + (m
    ? ` (transid ${m[1]} — quote this to Kotak support, they can look the rule up)`
    : ' (quote the body to Kotak support)');
}

/* Docs (Kotak-Neo/docs/troubleshooting.md Q8-Q9): the login APIs need ONLY
   Authorization: <access token, NO "Bearer"> + neo-fin-key: neotradeapi.
   The official cURL sends no User-Agent/Origin/Referer, so we do not invent
   any — KOTAK_LOGIN_UA is opt-in only (in case their WAF starts keying on it). */
const LOGIN_UA = process.env.KOTAK_LOGIN_UA
  ? { 'user-agent': process.env.KOTAK_LOGIN_UA } : {};

async function readKotakResponse(res, label) {
  const ctype = String(res.headers?.get?.('content-type') || '');
  const raw = await (res.text ? res.text() : Promise.resolve('')).catch?.(() => '') ?? '';
  let parsed = null;
  const trimmed = raw.trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed.slice(trimmed.search(/[{[]/)));
    } catch (e) {
      parsed = null;
    }
  }
  if (parsed) return parsed;

  const head = trimmed.replace(/\s+/g, ' ').slice(0, 160);
  const blocked = res.status === 303 || res.status === 403 || res.status === 429 || res.status >= 500
    || /access denied|request blocked|captcha|cloudfront|rate limit|<html/i.test(head);
  const err = new Error(
    `${label} → HTTP ${res.status} ${ctype.split(';')[0] || 'no-ctype'}: ` +
    (head || 'empty body') + (res.status === 303 ? ' (Kotak WAF redirect — IP/UCC temporarily blocked)' : '') + websecHint(trimmed)
  );
  err.httpStatus = res.status;
  err.blockedByWaf = blocked;
  err.websec = /KS-WebSec|Unauthorized Request Blocked/i.test(trimmed);
  err.transid = (trimmed.match(WEBSEC_TRANSID_RE) || [])[1] || null;
  err.retryable = res.status === 429 || res.status >= 500 || res.status === 303 || err.websec;
  if (res.status === 401 || res.status === 403) err.badCreds = true;
  throw err;
}

/**
 * Main Login Function
 * @param {string} userId - Unique ID of the user in your system
 * @param {Object} creds - { apiKey, mobile, ucc, totpSecret, mpin }
 */
export async function loginKotak(userId, creds, { force = false } = {}) {
  /* v12 GUARD 1 — cooldown. A live session is never disturbed; only a
     FAILED login mutes this user for BACKOFF_STEPS[n] minutes. `force`
     (an explicit re-login after Kotak said the session is dead) is a real
     need, so it is allowed through — but only once, because the in-flight
     map below keeps it single. */
  const blocked = getKotakLoginBlock(userId);
  if (blocked && !force) {
    console.warn(`⏸️  [Kotak] login skipped for ${userId} — backoff active, retry in ${Math.ceil(blocked.retryInMs / 1000)}s`);
    return { success: false, blocked: true, retryInMs: blocked.retryInMs, error: `login backoff (${blocked.lastStatus || '?'}: ${blocked.lastError})` };
  }

  /* v12 GUARD 2 — single-flight: N concurrent margin/LTP calls that all
     find "no session" share ONE real login. */
  if (loginInflight.has(userId)) {
    if (!force) return loginInflight.get(userId);
  }

  /* v12.1 GUARD 2b — the force floor. Without it, every dead-session caller
     (withKotakSession, order-book sync, /balance, /list rows) is allowed to
     bypass its own backoff and the "storm killer" only throttles the
     non-forced path. One real attempt per FORCE_MIN_GAP_MS, forced or not. */
  const sinceLast = Date.now() - (lastAttemptAt.get(userId) || 0);
  if (force && sinceLast < FORCE_MIN_GAP_MS) {
    const waitMs = FORCE_MIN_GAP_MS - sinceLast;
    console.warn(`⏸️  [Kotak] forced re-login for ${userId} skipped — last attempt ${sinceLast / 1000}s ago (floor ${FORCE_MIN_GAP_MS / 1000}s, retry in ${Math.ceil(waitMs / 1000)}s)`);
    return {
      success: false, blocked: true, retryInMs: waitMs,
      error: `login attempt floor (${Math.ceil(waitMs / 1000)}s)`,
      httpStatus: blocked?.lastStatus ?? null, blockedByWaf: blocked?.kind === 'edge'
    };
  }
  lastAttemptAt.set(userId, Date.now());

  const work = (async () => {
    let step = 'login';
    try {
      const totp = generateTOTP(creds.totpSecret);

      // --- Step 2A: Login with TOTP ---
      step = 'tradeApiLogin';
      const loginRes = await fetch('https://mis.kotaksecurities.com/login/1.0/tradeApiLogin', {
        method: 'POST',
        headers: {
          'Authorization': creds.apiKey,
          'neo-fin-key': 'neotradeapi',
          'accept': 'application/json',
          'Content-Type': 'application/json',
          ...LOGIN_UA
        },
        body: JSON.stringify({
          mobileNumber: creds.mobile,
          ucc: creds.ucc,
          totp: totp
        }),
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS)
      });

      // v12 GUARD 3 — real status/body, never "Unexpected end of JSON input"
      const loginData = await readKotakResponse(loginRes, 'tradeApiLogin');
      if (loginData.data?.status !== 'success') {
        const e = new Error(`Login Failed: HTTP ${loginRes.status} ${JSON.stringify(loginData).slice(0, 200)}`);
        e.httpStatus = loginRes.status;
        e.badCreds = true;   // Kotak answered properly, it just refused the creds/TOTP
        throw e;
      }

      const viewToken = loginData.data.token;
      const viewSid = loginData.data.sid;

      // --- Step 2B: Validate with MPIN ---
      step = 'tradeApiValidate';
      const validateRes = await fetch('https://mis.kotaksecurities.com/login/1.0/tradeApiValidate', {
        method: 'POST',
        headers: {
          'Authorization': creds.apiKey,
          'sid': viewSid,
          'Auth': viewToken,
          'neo-fin-key': 'neotradeapi',
          'accept': 'application/json',
          'Content-Type': 'application/json',
          ...LOGIN_UA
        },
        body: JSON.stringify({
          mpin: creds.mpin
        }),
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS)
      });

      const validateData = await readKotakResponse(validateRes, 'tradeApiValidate');
      if (validateData.data?.status !== 'success') {
        const e = new Error(`MPIN Validation Failed: HTTP ${validateRes.status} ${JSON.stringify(validateData).slice(0, 200)}`);
        e.httpStatus = validateRes.status;
        e.badCreds = true;   // wrong MPIN -> hammering only burns the account lock
        throw e;
      }

      // --- Save Session for this specific User ---
      const session = {
        token: validateData.data.token,
        sid: validateData.data.sid,
        baseUrl: validateData.data.baseUrl,
        apiKey: creds.apiKey, // consumer_key — needed by the Quotes API (live LTP)
        lastLogin: Date.now()
      };

      kotakSessions.set(userId, session);
      backoff.delete(userId);                       // v12: healthy again
      console.log(`✅ [Kotak] Logged in successfully for User: ${userId}`);

      return { success: true, session };

    } catch (error) {
      noteLoginFailure(userId, error);              // v12: start the mute window
      const b = backoff.get(userId);
      console.error(`❌ [Kotak] Login Error for User ${userId} @ ${step}:`,
        error.httpStatus ? `HTTP ${error.httpStatus}` : '(no HTTP response)', '—', error.message);
      return {
        success: false,
        error: error.message,
        httpStatus: error.httpStatus ?? null,
        blockedByWaf: !!error.blockedByWaf,
        badCreds: !!error.badCreds,
        loginKind: b?.kind ?? 'network',
        verdict: b?.verdict ?? null,
        websec: !!error.websec,
        transid: error.transid ?? null,
        retryInMs: b ? b.blockedUntil - Date.now() : null
      };
    }
  })();

  loginInflight.set(userId, work);
  try { return await work; } finally { loginInflight.delete(userId); }
}

/**
 * Get active session for a user.
 * If session doesn't exist or is older than 12 hours, it returns null.
 */
export function getKotakSession(userId) {
  const session = kotakSessions.get(userId);
  if (!session) return null;
  
  // Kotak sessions typically expire in 24h, we'll refresh if older than 12h
  if (Date.now() - session.lastLogin > 12 * 60 * 60 * 1000) {
    kotakSessions.delete(userId);
    return null;
  }
  
  return session;
}

/**
 * Clear session (Logout)
 */
export function logoutKotak(userId) {
  kotakSessions.delete(userId);
}
