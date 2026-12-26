/* ============================================================
   APP.JS
   Settings + Theme toggle + Broker Connection Test
   ============================================================ */

/* ============================================================
   SECTION 1 — THEME (light / dark)
   ============================================================ */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.body.setAttribute('data-theme', theme);
  localStorage.setItem('ta_theme', theme);
  updateThemeIcon(theme);
}

function toggleTheme() {
  const current = localStorage.getItem('ta_theme') || 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  if (typeof showToast === 'function') {
    showToast(
      next === 'dark' ? '🌙 Dark Mode' : '☀️ Light Mode',
      `Theme switched to ${next}`
    );
  }
}

function updateThemeIcon(theme) {
  const icon = document.getElementById('themeIcon');
  if (!icon) return;
  icon.textContent = theme === 'dark' ? '☀️' : '🌙';
}

(function initTheme() {
  const saved = localStorage.getItem('ta_theme') || 'light';
  applyTheme(saved);
})();

/* ============================================================
   SECTION 2 — PORTFOLIO (REMOVED)
   ============================================================ */
function loadPortfolio() { /* removed — no-op */ }

/* ============================================================
   SECTION 3 — SETTINGS: BROKER FIELDS TOGGLE
   ============================================================ */
function toggleBrokerFields() {
  const b = document.getElementById('brokerSelect').value;
  
  const dhanDiv = document.getElementById('dhanFields');
  if (dhanDiv) dhanDiv.style.display = (b === 'dhan') ? 'grid' : 'none';
  
  const kotakDiv = document.getElementById('kotakFields');
  if (kotakDiv) kotakDiv.style.display = (b === 'kotak') ? 'grid' : 'none';
  
  const otherDiv = document.getElementById('otherBrokerFields');
  if (otherDiv) otherDiv.style.display = (b && b !== 'dhan' && b !== 'kotak') ? 'block' : 'none';

  // Hide connection status when switching brokers
  const badge = document.getElementById('connStatusBadge');
  if (badge) badge.style.display = 'none';
}

async function saveBrokerDetails() {
  const broker = document.getElementById('brokerSelect').value;
  if (!broker) return showToast('⚠️ Error', 'Please select a broker first');

  let payload = { broker };

  if (broker === 'kotak') {
    payload.client_id = document.getElementById('kotakUcc').value;
    payload.user_api_key = document.getElementById('kotakApiKey').value;
    payload.totp_secret = document.getElementById('kotakTotpSecret').value;
    payload.mpin = document.getElementById('kotakMpin').value;
    
    if (!payload.client_id || !payload.user_api_key || !payload.totp_secret || !payload.mpin) {
      return showToast('⚠️ Missing Fields', 'Please fill all Kotak details');
    }
  } else {
    return showToast('⚠️ Not Supported', 'Only Kotak is implemented for saving right now');
  }

  try {
    const res = await fetch(API + '/api/user/broker-credentials', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    
    if (data.success) {
      showToast('✅ Saved', 'Broker details saved successfully. Testing connection...');
      // Automatically trigger test after save
      testBrokerConnection();
    } else {
      showToast('❌ Error', data.error || 'Failed to save');
    }
  } catch (err) {
    showToast('❌ Error', 'Network error');
  }
}

/* ============================================================
   SECTION 4 — TEST BROKER CONNECTION
   ============================================================ */
async function testBrokerConnection() {
  const broker = document.getElementById('brokerSelect').value;
  if (!broker) return showToast('⚠️ Error', 'Please select a broker first');

  const btn = document.getElementById('testConnBtn');
  const badge = document.getElementById('connStatusBadge');
  
  btn.disabled = true;
  btn.textContent = '⏳ Testing...';
  badge.style.display = 'none';

  try {
    const res = await fetch(API + '/api/broker/test-connection', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken()
      },
      body: JSON.stringify({ broker })
    });
    
    const data = await res.json();
    
    badge.style.display = 'inline-block';
    
    if (data.success) {
      badge.textContent = '🟢 Connected';
      badge.style.color = 'var(--success)';
      showToast('✅ Connection Successful', `${broker.toUpperCase()} is connected and ready to trade.`);
    } else {
      badge.textContent = '🔴 Failed';
      badge.style.color = 'var(--danger)';
      showToast('❌ Connection Failed', data.error || 'Could not authenticate with broker.');
    }
  } catch (err) {
    badge.style.display = 'inline-block';
    badge.textContent = '🔴 Network Error';
    badge.style.color = 'var(--danger)';
    showToast('❌ Error', 'Network error while testing connection');
  }

  btn.disabled = false;
  btn.textContent = '🔌 Test Connection';
}

/* ============================================================
   SECTION 5 — INIT
   ============================================================ */
toggleBrokerFields();

/* ============================================================
   SECTION 6 — GLOBAL BROKER STATUS (Ticker Bar)
   ============================================================ */
async function updateBrokerStatus() {
  const btn = document.getElementById('globalBrokerBtn');
  const dot = document.getElementById('globalBrokerDot');
  const text = document.getElementById('globalBrokerText');
  const sidebarBal = document.getElementById('sidebarBalance'); 
  if (!btn) return;

  try {
    // ✅ ONLY fetch the balance API (it handles both status and balance)
    const res = await fetch(API + '/api/watchlist/balance', {
      headers: { Authorization: 'Bearer ' + getToken() }
    });
    const data = await res.json();
    
    if (data.success) {
      dot.textContent = '🟢';
      btn.style.color = 'var(--success)';
      btn.style.borderColor = 'var(--success)';
      btn.style.background = 'rgba(0, 184, 148, 0.1)';
      
      // v13: balance null = kabhi live value mili hi nahi (Kotak paused) → fake ₹0 nahi, '—' dikhao;
      // stale (cache/backup-file value) pe tooltip me IST fetch-time.
      const balStr = data.balance != null ? '₹' + Number(data.balance).toLocaleString('en-IN') : '—';
      const istTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
      text.textContent = `${data.broker} | ${balStr}`;
      text.title = data.stale
        ? `Last known balance${data.asOf ? ' — fetched ' + istTime(data.asOf) + ' IST' : ''} (Kotak paused/off-hours — zero live calls)`
        : `Live Kotak balance — as of ${data.asOf ? istTime(data.asOf) + ' IST' : 'now'} · refreshes on every fill + max 1/hr`;
      if (sidebarBal) sidebarBal.textContent = balStr;
    } else {
      dot.textContent = '🔴';
      text.textContent = 'Connect Broker';
      btn.style.color = 'var(--danger)';
      btn.style.borderColor = 'var(--danger)';
      btn.style.background = 'rgba(225, 112, 85, 0.1)';
      if (sidebarBal) sidebarBal.textContent = '₹0';
    }
  } catch (e) {
    console.error('Failed to get broker balance');
    text.textContent = 'KOTAK (Error)';
  }
}

async function quickConnectBroker() {
  const btn = document.getElementById('globalBrokerBtn');
  const dot = document.getElementById('globalBrokerDot');
  const text = document.getElementById('globalBrokerText');
  
  if (text.textContent !== 'Connect Broker') {
    if (typeof showToast === 'function') showToast('ℹ️ Status', 'Broker is already connected.');
    return;
  }

  // We need to know which broker to connect. Defaulting to Kotak for this button.
  const brokerToConnect = 'kotak'; 

  btn.disabled = true;
  text.textContent = 'Connecting...';
  dot.textContent = '⏳';

  try {
    const res = await fetch(API + '/api/broker/test-connection', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getToken() 
      },
      body: JSON.stringify({ broker: brokerToConnect }) 
    });
    const data = await res.json();

    if (data.success) {
      if (typeof showToast === 'function') showToast('✅ Connected', 'Broker reconnected successfully!');
      updateBrokerStatus(); // Refresh the badge
    } else {
      if (typeof showToast === 'function') showToast('❌ Failed', data.error || 'Could not connect.');
      dot.textContent = '🔴';
      text.textContent = 'Connect Broker';
    }
  } catch (e) {
    if (typeof showToast === 'function') showToast('❌ Error', 'Network error while connecting.');
    dot.textContent = '🔴';
    text.textContent = 'Connect Broker';
  }

  btn.disabled = false;
}

// Run status check on load, then refresh every 2 minutes
window.addEventListener('load', () => {
    setTimeout(updateBrokerStatus, 1000);
    setInterval(updateBrokerStatus, 300000); // v13: ye poll Sasta hai — server 99% cache se answer karta hai (live call max 1/hr + fills pe)
    // v13: fill ke SECOND pe server {type:'balance'} SSE push karta hai → badge instantly refresh
    // (stream wahi /api/screener/stream hai jo watchlist/screener already use karte hain)
    try {
      const balES = new EventSource(API + '/api/screener/stream?token=' + encodeURIComponent(getToken()));
      balES.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m && m.type === 'balance') updateBrokerStatus(); } catch {} };
    } catch {}
});
