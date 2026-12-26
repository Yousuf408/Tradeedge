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
   v12 (2026-12-26) — LOGIN STORM KILLER
   ────────────────────────────────────────────────────────────────────────
   PROBLEM: every failed margin/LTP call ran ensureKotakSession → loginKotak.
   Kotak's block page answers 503/303 with HTML, so res.json() threw
   "Unexpected end of JSON input" -> caller could not tell "blocked" from
   "wrong password" -> it retried immediately -> block refreshed forever.
   THREE GUARDS, all per-user, all invisible to a HEALTHY session:
     1. BACKOFF   : after a failed login this user is muted 5 min, doubling
                    5→10→20→40→60 min max (KOTAK_BACKOFF_MINUTES override).
     2. SINGLE-FLIGHT: 200 concurrent margin calls = 1 login attempt.
     3. REAL HTTP : status + content-type + raw body head go into the error
                    message (and the console) — no more "Unexpected end of
                    JSON input". A real session re-login (force:true) skips
                    the backoff ONCE, it is a genuine need, not a hammer.
   NOTE: the normal 12h session refresh in getKotakSession() is untouched —
         healthy users keep exactly the old behaviour.
   ════════════════════════════════════════════════════════════════════════ */
const BACKOFF_STEPS = (process.env.KOTAK_BACKOFF_MINUTES || '5,10,20,40,60')
  .split(',').map(n => Math.max(1, parseInt(n, 10) || 5));
const backoff = new Map();  // userId -> { fails, blockedUntil, lastError, lastStatus }
const loginInflight = new Map(); // userId -> Promise (single-flight)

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
  return { blocked: true, retryInMs: left, fails: b.fails, lastError: b.lastError, lastStatus: b.lastStatus };
}

/** Test/admin hook: clear the cooldown (e.g. after the user fixes creds). */
export function resetKotakLoginBackoff(userId) {
  if (userId === undefined) backoff.clear();
  else backoff.delete(userId);
}

function noteLoginFailure(userId, err) {
  const prev = backoff.get(userId);
  const fails = (prev?.fails || 0) + 1;
  const mins = BACKOFF_STEPS[Math.min(fails - 1, BACKOFF_STEPS.length - 1)];
  backoff.set(userId, {
    fails,
    blockedUntil: Date.now() + mins * 60000,
    lastError: String(err?.message || err).slice(0, 300),
    lastStatus: err?.httpStatus ?? null
  });
  console.error(`🛑 [Kotak] login failed for ${userId} (${err?.httpStatus || 'no HTTP'}: ${err?.message}) → next attempt in ${mins} min (backoff #${fails})`);
}

/**
 * Read a Kotak response safely and NEVER lose the HTTP status.
 * Kotak's WAF returns 503/303 + HTML when the IP/ucc is temporarily blocked;
 * res.json() on that throws "Unexpected end of JSON input" (the message that
 * hid the real problem). text-first + JSON.parse keeps the truth in the error.
 */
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
    (head || 'empty body') + (res.status === 303 ? ' (Kotak WAF redirect — IP/UCC temporarily blocked)' : '')
  );
  err.httpStatus = res.status;
  err.blockedByWaf = blocked;
  err.retryable = res.status === 429 || res.status >= 500 || res.status === 303;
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
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          mobileNumber: creds.mobile,
          ucc: creds.ucc,
          totp: totp
        })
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
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          mpin: creds.mpin
        })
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
      console.error(`❌ [Kotak] Login Error for User ${userId} @ ${step}:`,
        error.httpStatus ? `HTTP ${error.httpStatus}` : '(no HTTP response)', '—', error.message);
      return {
        success: false,
        error: error.message,
        httpStatus: error.httpStatus ?? null,
        blockedByWaf: !!error.blockedByWaf,
        badCreds: !!error.badCreds,
        retryInMs: backoff.get(userId)?.blockedUntil - Date.now()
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
