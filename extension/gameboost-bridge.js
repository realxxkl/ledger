(function () {
  if (window.__GAMEBOOST_LEDGER_BRIDGE__) return;
  window.__GAMEBOOST_LEDGER_BRIDGE__ = true;

  let currentEpicStatus = { online: false, activeBuyers: [] };
  let autoAuthEnabled = false;
  let widgetExpanded = false;
  let currentOrderId = null;
  let lastAuthStatusText = '';
  let lastAuthStatusColor = '#94a3b8';

  const STATE_LABELS = {
    STARTING: ['Starting…', '#38bdf8'],
    QUEUED: ['Queued (slot)', '#94a3b8'],
    MANUAL: ['Manual browser', '#94a3b8'],
    MANUAL_LOGIN: ['Manual login', '#38bdf8'],
    WAITING_CREDENTIALS: ['Waiting creds', '#c084fc'],
    ENTERING_EMAIL: ['Entering email…', '#38bdf8'],
    WRONG_EMAIL: ['Wrong email', '#f87171'],
    TRYING_PASSWORD: ['Trying password…', '#38bdf8'],
    WRONG_PASSWORD: ['Wrong password', '#f87171'],
    NEEDS_CAPTCHA: ['Solve CAPTCHA', '#fbbf24'],
    SWITCHING_2FA_EMAIL: ['Switching 2FA…', '#38bdf8'],
    RESENDING_2FA: ['Resending 2FA…', '#38bdf8'],
    WAITING_2FA_EMAIL: ['Waiting 2FA code', '#c084fc'],
    WAITING_2FA_APP: ['Waiting app 2FA', '#fbbf24'],
    SUBMITTING_2FA: ['Submitting 2FA…', '#38bdf8'],
    LINKING_LEDGER: ['Linking Ledger…', '#38bdf8'],
    AUTHENTICATED: ['Authenticated ✓', '#34d399'],
    NO_LEDGER_ORDER: ['Sync order first', '#fbbf24'],
    AUTH_FAILED: ['Auth failed', '#f87171']
  };

  function relayWindowRpc(requestSource, responseSource, payloadData, timeoutMs = 15000) {
    const requestId =
      payloadData?.requestId ||
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        window.removeEventListener('message', listener);
        resolve({ error: 'Timed out waiting for GameBoost page response.' });
      }, timeoutMs);

      function listener(event) {
        if (
          event.source !== window ||
          event.origin !== window.location.origin ||
          event.data?.source !== responseSource ||
          event.data.requestId !== requestId
        ) {
          return;
        }
        clearTimeout(timeout);
        window.removeEventListener('message', listener);
        resolve(event.data.payload || { error: 'Empty response from GameBoost page.' });
      }

      window.addEventListener('message', listener);
      window.postMessage(
        {
          source: requestSource,
          ...payloadData,
          requestId
        },
        window.location.origin
      );
    });
  }

  // MAIN -> background events
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const src = event.data?.source;
    if (src === 'GAMEBOOST_SESSION_CAPTURED' && event.data.session) {
      chrome.runtime.sendMessage({
        type: 'GAMEBOOST_SESSION_CAPTURED',
        session: event.data.session
      }).catch?.(() => {});
      return;
    }
    if (src === 'GAMEBOOST_ORDERS_CAPTURED' && Array.isArray(event.data.orders)) {
      chrome.runtime.sendMessage({
        type: 'GAMEBOOST_ORDERS_CAPTURED',
        orders: event.data.orders,
        eurToUsdRate: event.data.eurToUsdRate,
        force: event.data.force === true
      }).catch?.(() => {});
      return;
    }
    if (src === 'GAMEBOOST_LIVE_CHAT_MESSAGE' && event.data.message) {
      chrome.runtime.sendMessage({
        type: 'GAMEBOOST_LIVE_CHAT_MESSAGE',
        message: event.data.message
      }).catch?.(() => {});
    }
  });

  // background -> MAIN RPCs
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'GAMEBOOST_GET_SESSION_SNAPSHOT') {
      relayWindowRpc('GAMEBOOST_GET_SESSION_SNAPSHOT', 'GAMEBOOST_SESSION_SNAPSHOT_RESULT', {}, 10000)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Failed to read GameBoost session snapshot.' }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_SYNC_ORDERS_NOW') {
      relayWindowRpc('GAMEBOOST_SYNC_ORDERS_NOW', 'GAMEBOOST_SYNC_ORDERS_RESULT', {}, 25000)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, ordersFound: 0, error: 'Failed to sync GameBoost orders.' }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_POLL_RECENT_ORDERS') {
      relayWindowRpc('GAMEBOOST_POLL_RECENT_ORDERS', 'GAMEBOOST_POLL_RECENT_ORDERS_RESULT', {}, 12000)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, count: 0 }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_EXTRACT_ORDER_CONTEXT') {
      relayWindowRpc(
        'GAMEBOOST_EXTRACT_ORDER_CONTEXT',
        'GAMEBOOST_EXTRACT_ORDER_CONTEXT_RESULT',
        {
          orderId: msg.orderId,
          chatId: msg.chatId || undefined,
          buyerUsernameHint: msg.buyerUsernameHint || undefined
        },
        20000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ error: 'Could not extract GameBoost order context.' }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_POLL_CHAT_MESSAGES') {
      relayWindowRpc(
        'GAMEBOOST_POLL_CHAT_MESSAGES',
        'GAMEBOOST_POLL_CHAT_MESSAGES_RESULT',
        { requestId: msg.requestId, chatId: msg.chatId },
        12000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, messages: [] }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_SEND_SINGLE_MESSAGE') {
      relayWindowRpc(
        'GAMEBOOST_SEND_SINGLE_MESSAGE',
        'GAMEBOOST_SEND_SINGLE_MESSAGE_RESULT',
        { requestId: msg.requestId, chatId: msg.chatId, text: msg.text },
        15000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ success: false, error: 'Could not send GameBoost message.' }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_OFFERS_ACTION') {
      relayWindowRpc(
        'GAMEBOOST_OFFERS_ACTION',
        'GAMEBOOST_OFFERS_ACTION_RESULT',
        { requestId: msg.requestId, action: msg.action, payload: msg.payload || {} },
        25000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ error: 'Could not run GameBoost offers action.' }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_FETCH_ORDER_DETAIL') {
      relayWindowRpc(
        'GAMEBOOST_FETCH_ORDER_DETAIL',
        'GAMEBOOST_FETCH_ORDER_DETAIL_RESULT',
        { requestId: msg.requestId, orderId: msg.orderId },
        20000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Could not fetch GameBoost order detail.' }));
      return true;
    }
    if (msg?.type === 'GAMEBOOST_COMPLETE_ORDER_SALE') {
      relayWindowRpc(
        'GAMEBOOST_COMPLETE_ORDER_SALE',
        'GAMEBOOST_COMPLETE_ORDER_SALE_RESULT',
        {
          requestId: msg.requestId,
          orderId: msg.orderId,
          proofBase64: msg.proofBase64,
          mimeType: msg.mimeType,
          filename: msg.filename
        },
        45000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Could not complete GameBoost order sale.' }));
      return true;
    }
  });

  function getOrderIdFromUrl() {
    const m = window.location.pathname.match(/\/currencies\/orders\/(\d+)/i);
    return m ? m[1] : null;
  }

  function findActiveBuyerForOrder(orderId) {
    if (!orderId || !Array.isArray(currentEpicStatus.activeBuyers)) return null;
    const clean = String(orderId).replace(/^gb:/i, '').trim().toLowerCase();
    return currentEpicStatus.activeBuyers.find((b) => {
      if (!b) return false;
      const deal = String(b.dealId || '').replace(/^gb:/i, '').trim().toLowerCase();
      return deal && deal === clean;
    }) || null;
  }

  function updateOrderAuthBadge() {
    const badge = document.getElementById('gb-epic-auth-status');
    if (!badge) return;
    const active = findActiveBuyerForOrder(currentOrderId);
    if (active) {
      const [label, color] = STATE_LABELS[active.state] || [active.state || 'Active', '#94a3b8'];
      badge.textContent = label;
      badge.style.color = color;
      badge.style.borderColor = `${color}55`;
      return;
    }
    if (lastAuthStatusText) {
      badge.textContent = lastAuthStatusText;
      badge.style.color = lastAuthStatusColor;
      badge.style.borderColor = `${lastAuthStatusColor}55`;
    } else {
      badge.textContent = currentEpicStatus.online ? 'Ready' : 'Manager offline';
      badge.style.color = currentEpicStatus.online ? '#94a3b8' : '#f87171';
      badge.style.borderColor = currentEpicStatus.online ? '#334155' : '#ef444455';
    }
  }

  async function handleAuthenticateClick(btn) {
    const orderId = getOrderIdFromUrl();
    if (!orderId) return;
    btn.disabled = true;
    btn.textContent = 'Reading…';
    lastAuthStatusText = 'Fetching order & chat…';
    lastAuthStatusColor = '#38bdf8';
    updateOrderAuthBadge();

    try {
      const ctx = await relayWindowRpc(
        'GAMEBOOST_EXTRACT_ORDER_CONTEXT',
        'GAMEBOOST_EXTRACT_ORDER_CONTEXT_RESULT',
        { orderId },
        20000
      );
      if (!ctx || ctx.error) {
        lastAuthStatusText = ctx?.error || 'Could not read order';
        lastAuthStatusColor = '#f87171';
        updateOrderAuthBadge();
        return;
      }

      const emailCount = (ctx.checkoutCombos?.length || 0) + (ctx.extraEmails?.length || 0);
      lastAuthStatusText = emailCount > 0 ? 'Queueing Epic…' : 'Queued (no email yet)';
      lastAuthStatusColor = emailCount > 0 ? '#38bdf8' : '#fbbf24';
      updateOrderAuthBadge();

      chrome.runtime.sendMessage(
        { type: 'QUEUE_BUYER_IN_EPIC_MANAGER', context: ctx },
        (res) => {
          const err = chrome.runtime.lastError;
          if (err || !res?.ok) {
            lastAuthStatusText = err?.message || res?.error || 'Epic Manager offline';
            lastAuthStatusColor = '#f87171';
          } else {
            lastAuthStatusText = emailCount > 0 ? 'Queued ✓' : 'Queued (no email yet)';
            lastAuthStatusColor = emailCount > 0 ? '#34d399' : '#fbbf24';
          }
          updateOrderAuthBadge();
        }
      );
    } finally {
      btn.disabled = false;
      btn.textContent = 'Authenticate';
    }
  }

  function ensureOrderAuthButton() {
    const orderId = getOrderIdFromUrl();
    if (orderId !== currentOrderId) {
      currentOrderId = orderId;
      lastAuthStatusText = '';
    }
    const existing = document.getElementById('gb-epic-auth-wrap');
    if (!orderId) {
      if (existing) existing.remove();
      return;
    }

    const header = document.querySelector('.t-theme-chat-header');
    if (!header) return;
    if (existing && header.contains(existing)) {
      updateOrderAuthBadge();
      return;
    }
    if (existing) existing.remove();

    const wrap = document.createElement('div');
    wrap.id = 'gb-epic-auth-wrap';
    wrap.style.cssText =
      'display:inline-flex;align-items:center;gap:6px;margin-left:auto;margin-right:8px;flex-shrink:0;z-index:20;';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Authenticate';
    btn.style.cssText =
      'background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#fff;border:1px solid #60a5fa;' +
      'border-radius:8px;padding:4px 10px;font-size:12px;font-weight:700;cursor:pointer;' +
      'line-height:1.2;white-space:nowrap;box-shadow:0 2px 6px rgba(37,99,235,0.3);';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void handleAuthenticateClick(btn);
    });

    const status = document.createElement('span');
    status.id = 'gb-epic-auth-status';
    status.style.cssText =
      'font-size:11px;font-weight:600;padding:3px 7px;border-radius:999px;' +
      'background:#0f172a;border:1px solid #334155;color:#94a3b8;max-width:170px;' +
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

    wrap.appendChild(btn);
    wrap.appendChild(status);

    const actions = header.querySelector('.t-actions');
    if (actions && actions.parentNode === header) {
      header.insertBefore(wrap, actions);
    } else {
      header.appendChild(wrap);
    }
    updateOrderAuthBadge();
  }

  function renderWidgetState() {
    const body = document.getElementById('gb-ledger-widget-body');
    const toggleBtn = document.getElementById('gb-ledger-widget-toggle');
    const autoBtn = document.getElementById('gb-ledger-auto-btn');
    const mgrDot = document.getElementById('gb-ledger-mgr-status');
    if (body) body.style.display = widgetExpanded ? 'flex' : 'none';
    if (toggleBtn) toggleBtn.textContent = widgetExpanded ? '×' : 'GB';
    if (autoBtn) {
      autoBtn.textContent = `Auto-Auth: ${autoAuthEnabled ? 'ON' : 'OFF'}`;
      autoBtn.style.background = autoAuthEnabled ? '#065f46' : '#1e293b';
      autoBtn.style.borderColor = autoAuthEnabled ? '#10b981' : '#334155';
      autoBtn.style.color = autoAuthEnabled ? '#a7f3d0' : '#cbd5e1';
    }
    if (mgrDot) {
      mgrDot.textContent = currentEpicStatus.online ? 'Epic Manager: Online' : 'Epic Manager: Offline';
      mgrDot.style.color = currentEpicStatus.online ? '#34d399' : '#f87171';
    }
  }

  function ensureFloatingWidget() {
    if (!document.body || document.getElementById('gb-ledger-widget')) return;
    const host = document.createElement('div');
    host.id = 'gb-ledger-widget';
    host.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:99999;font-family:Inter,-apple-system,Segoe UI,Roboto,sans-serif;' +
      'display:flex;flex-direction:column;align-items:flex-end;gap:6px;';

    const body = document.createElement('div');
    body.id = 'gb-ledger-widget-body';
    body.style.cssText =
      'display:none;flex-direction:column;gap:8px;width:230px;padding:10px 12px;border-radius:12px;' +
      'background:rgba(15,23,42,0.96);border:1px solid #334155;box-shadow:0 10px 28px rgba(0,0,0,0.45);color:#f8fafc;';

    const title = document.createElement('div');
    title.textContent = 'GameBoost · Ledger Bridge';
    title.style.cssText = 'font-size:12px;font-weight:700;color:#e2e8f0;letter-spacing:0.02em;';

    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.id = 'gb-ledger-sync-btn';
    syncBtn.textContent = 'Sync GameBoost';
    syncBtn.style.cssText =
      'width:100%;padding:6px 10px;border-radius:8px;border:1px solid #3b82f6;background:#2563eb;' +
      'color:#fff;font-size:12px;font-weight:700;cursor:pointer;';

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.id = 'gb-ledger-auto-btn';
    autoBtn.style.cssText =
      'width:100%;padding:6px 10px;border-radius:8px;border:1px solid #334155;background:#1e293b;' +
      'color:#cbd5e1;font-size:12px;font-weight:700;cursor:pointer;';

    const statusLine = document.createElement('div');
    statusLine.id = 'gb-ledger-sync-status';
    statusLine.textContent = 'Idle';
    statusLine.style.cssText = 'font-size:11px;color:#94a3b8;word-break:break-word;';

    const mgrDot = document.createElement('div');
    mgrDot.id = 'gb-ledger-mgr-status';
    mgrDot.style.cssText = 'font-size:11px;font-weight:600;color:#94a3b8;';

    syncBtn.addEventListener('click', () => {
      syncBtn.disabled = true;
      syncBtn.textContent = 'Syncing…';
      statusLine.textContent = 'Syncing session & orders…';
      chrome.runtime.sendMessage({ type: 'GAMEBOOST_SYNC_ALL' }, (res) => {
        syncBtn.disabled = false;
        syncBtn.textContent = 'Sync GameBoost';
        const err = chrome.runtime.lastError;
        if (err || !res) {
          statusLine.textContent = err?.message || 'Sync failed.';
          return;
        }
        if (res.error) {
          statusLine.textContent = res.error;
          return;
        }
        const talkStatus = res.session?.hasTalkjsToken ? 'chat ✓' : 'reload once';
        statusLine.textContent = `Synced ${res.ordersFound || 0} order(s) · ${talkStatus}`;
      });
    });

    autoBtn.addEventListener('click', () => {
      const next = !autoAuthEnabled;
      chrome.runtime.sendMessage({ type: 'SET_AUTO_AUTH', enabled: next }, (res) => {
        if (res?.ok) {
          autoAuthEnabled = Boolean(res.enabled);
          renderWidgetState();
        }
      });
    });

    body.appendChild(title);
    body.appendChild(syncBtn);
    body.appendChild(autoBtn);
    body.appendChild(mgrDot);
    body.appendChild(statusLine);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = 'gb-ledger-widget-toggle';
    toggleBtn.title = 'Toggle GameBoost Ledger Bridge';
    toggleBtn.textContent = 'GB';
    toggleBtn.style.cssText =
      'width:40px;height:40px;border-radius:999px;border:1px solid #3b82f6;background:linear-gradient(135deg,#0f172a,#1e3a8a);' +
      'color:#dbeafe;font-size:13px;font-weight:800;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,0.4);';
    toggleBtn.addEventListener('click', () => {
      widgetExpanded = !widgetExpanded;
      renderWidgetState();
    });

    host.appendChild(body);
    host.appendChild(toggleBtn);
    document.body.appendChild(host);
    renderWidgetState();
  }

  if (chrome.storage?.local) {
    chrome.storage.local.get(['autoAuthEnabled', 'epicManagerStatus'], (stored) => {
      autoAuthEnabled = Boolean(stored?.autoAuthEnabled);
      if (stored?.epicManagerStatus && typeof stored.epicManagerStatus === 'object') {
        currentEpicStatus = stored.epicManagerStatus;
      }
      renderWidgetState();
      updateOrderAuthBadge();
    });
  }

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.autoAuthEnabled) {
        autoAuthEnabled = Boolean(changes.autoAuthEnabled.newValue);
        renderWidgetState();
      }
      if (changes.epicManagerStatus && changes.epicManagerStatus.newValue) {
        currentEpicStatus = changes.epicManagerStatus.newValue;
        renderWidgetState();
        updateOrderAuthBadge();
      }
    });
  }

  function tickUi() {
    ensureFloatingWidget();
    ensureOrderAuthButton();
  }

  setInterval(tickUi, 1200);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tickUi);
  } else {
    tickUi();
  }
})();
