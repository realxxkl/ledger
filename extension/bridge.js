(function () {
  let messageBatchInProgress = false;

  let cachedOrdersQuery = null;
  let cachedOrdersVariables = null;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.data?.source === 'PLAYEROK_SESSION_DATA_RESPONSE' || event.data?.source === 'PLAYEROK_ORDERS_QUERY_CAPTURED') {
      cachedOrdersQuery = event.data.ordersQuery || event.data.query || cachedOrdersQuery;
      cachedOrdersVariables = event.data.ordersVariables || event.data.variables || cachedOrdersVariables;
    }
  });

  // 1. Relay intercepted deals from MAIN world (injected.js) to Background Service Worker
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'PLAYEROK_BRIDGE_INTERCEPT') return;
    chrome.runtime.sendMessage({
      type: 'NEW_PLAYEROK_PAYLOAD',
      data: event.data.payload,
      force: event.data.force === true
    }, (result) => {
      const error = chrome.runtime.lastError;
      const statusEl = document.getElementById('pk-sync-status');
      if (error) {
        console.error('[Playerok Bridge] Could not reach background worker:', error.message);
        if (statusEl) statusEl.innerText = `Ledger sync failed: ${error.message}`;
        return;
      }
      if (!statusEl || !result) return;
      if (result.error) {
        statusEl.innerText = result.error;
        return;
      }

      statusEl.innerText =
        `Ledger: ${result.accepted || 0} accepted` +
        `${result.repaired ? ` (${result.repaired} repaired)` : ''}; ` +
        `${result.alreadyLogged || 0} already logged; ` +
        `${result.missingCostPreset || 0} missing cost preset; ` +
        `${result.skipped || 0} duplicate/in-flight; ${result.failed || 0} failed`;
    });
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'PLAYEROK_CHATS_SYNC') return;
    chrome.runtime.sendMessage({
      type: 'SYNC_CHATS_TO_LEDGER',
      mappings: event.data.mappings
    });
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'PLAYEROK_LIVE_CHAT_MESSAGE') return;
    if (event.data?.message) {
      chrome.runtime.sendMessage({
        type: 'PLAYEROK_LIVE_CHAT_MESSAGE',
        message: event.data.message
      }).catch?.(() => {});
    }
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.source !== 'PLAYEROK_CHAT_META_SYNC') return;
    chrome.runtime.sendMessage({
      type: 'SAVE_PLAYEROK_CHAT_META',
      chatMessagesQuery: event.data.chatMessagesQuery || null,
      sellerIdentity: event.data.sellerIdentity || null
    }).catch?.(() => {});
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'PLAYEROK_SYNC_COMPLETE') return;
    const result = event.data.payload || {};
    const statusEl = document.getElementById('pk-sync-status');
    const button = document.getElementById('pk-sync-btn');
    if (!statusEl || !button) return;

    button.disabled = false;
    statusEl.innerText = result.reason && result.complete && result.ordersFound === 1 && result.pagesFetched === 1
      ? result.reason
      : result.pagesFetched
        ? `Scanned ${result.pagesFetched} page(s); ${result.ordersFound || 0} order(s) found`
        : (result.reason || 'No order pages scanned');
  });

  // 2. Listen for background requests
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'LEDGER_PLAYEROK_OFFERS_ACTION') {
      relayLedgerOfferAction(msg)
        .then(sendResponse)
        .catch((error) => {
          console.error('[Playerok Bridge] Offer action failed:', error);
          sendResponse({ error: 'Could not process the Playerok offer action.' });
        });
      return true;
    }
    if (msg.type === 'AUTH_LINK_READY') {
      showAuthToast(msg.orderId, msg.authLink, msg.itemTitle);
      return;
    }
    if (msg.type === 'REFRESH_PLAYEROK_SESSION') {
      relayPlayerokRefreshAuth(msg)
        .then(sendResponse)
        .catch((error) => {
          console.error('[Playerok Bridge] Auth refresh failed:', error);
          sendResponse({ ok: false, error: 'Could not refresh the Playerok session.' });
        });
      return true;
    }
    if (msg.type === 'POLL_PLAYEROK_CHAT_MESSAGES') {
      relayWindowRpc('PLAYEROK_POLL_CHAT_MESSAGES', 'PLAYEROK_POLL_CHAT_MESSAGES_RESULT', {
        requestId: msg.requestId,
        chatId: msg.chatId
      }, 10000)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Could not poll chat messages.' }));
      return true;
    }
    if (msg.type === 'EXTRACT_EPIC_QUEUE_CONTEXT') {
      relayWindowRpc(
        'PLAYEROK_EXTRACT_EPIC_QUEUE_CONTEXT',
        'PLAYEROK_EPIC_QUEUE_CONTEXT_RESULT',
        {
          chatId: msg.chatId,
          dealId: msg.dealId || undefined,
          buyerUsernameHint: msg.buyerUsernameHint || undefined
        },
        15000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ error: 'Could not read chat context.' }));
      return true;
    }
    if (msg.type === 'POLL_RECENT_PLAYEROK_DEALS') {
      relayWindowRpc(
        'PLAYEROK_POLL_RECENT_DEALS',
        'PLAYEROK_POLL_RECENT_DEALS_RESULT',
        { requestId: msg.requestId },
        10000
      )
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, count: 0 }));
      return true;
    }
    if (msg.type === 'SEND_SINGLE_PLAYEROK_MESSAGE') {
      relayWindowRpc('PLAYEROK_SEND_SINGLE_MESSAGE', 'PLAYEROK_SEND_SINGLE_MESSAGE_RESULT', {
        requestId: msg.requestId,
        chatId: msg.chatId,
        text: msg.text
      }, 15000)
        .then(sendResponse)
        .catch(() => sendResponse({ success: false, error: 'Could not send Playerok message.' }));
      return true;
    }
    if (msg.type === 'SCAN_PLAYEROK_PRESENCE') {
      sendResponse(scanPlayerokPresence(msg.buyerUsernames));
      return;
    }
    if (msg.type === 'SEND_PLAYEROK_MESSAGES') {
      sendPlayerokMessages(msg.recipients, msg.message)
        .then(sendResponse)
        .catch((error) => {
          console.error('[Playerok Bridge] Message queue failed:', error);
          sendResponse({ error: 'The Playerok message queue failed unexpectedly.' });
        });
      return true;
    }
  });

  function relayLedgerOfferAction(message) {
    if (
      typeof message.requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(message.requestId) ||
      !['detect', 'republish', 'discontinue'].includes(message.action)
    ) {
      return Promise.resolve({ error: 'Invalid Playerok offer request.' });
    }

    return new Promise((resolve) => {
      const requestId = message.requestId;
      const timeout = setTimeout(() => {
        window.removeEventListener('message', listener);
        resolve({ error: 'Timed out waiting for the Playerok offers page.' });
      }, 60000);

      function listener(event) {
        if (
          event.source !== window ||
          event.origin !== window.location.origin ||
          event.data?.source !== 'PLAYEROK_LEDGER_OFFERS_RESULT' ||
          event.data.requestId !== requestId
        ) {
          return;
        }
        clearTimeout(timeout);
        window.removeEventListener('message', listener);
        resolve(event.data.payload || { error: 'The Playerok offers page returned no result.' });
      }

      window.addEventListener('message', listener);
      window.postMessage({
        source: 'PLAYEROK_LEDGER_OFFERS_ACTION',
        requestId,
        action: message.action,
        itemId: message.itemId
      }, window.location.origin);
    });
  }

  function relayWindowRpc(requestSource, responseSource, payloadData, timeoutMs = 8000) {
    const requestId = payloadData?.requestId || Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        window.removeEventListener('message', listener);
        resolve({ error: 'Timed out waiting for Playerok page response.' });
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
        resolve(event.data.payload || { error: 'Empty response from Playerok page.' });
      }

      window.addEventListener('message', listener);
      window.postMessage({
        source: requestSource,
        ...payloadData,
        requestId
      }, window.location.origin);
    });
  }

  function relayPlayerokRefreshAuth(message) {
    if (typeof message?.requestId !== 'string' || !message.requestId.trim()) {
      return Promise.resolve({ ok: false, error: 'Invalid auth refresh request ID.' });
    }

    return new Promise((resolve) => {
      const requestId = message.requestId;
      const timeout = setTimeout(() => {
        window.removeEventListener('message', listener);
        resolve({ ok: false, error: 'Timed out waiting for Playerok auth refresh.' });
      }, 12000);

      function listener(event) {
        if (
          event.source !== window ||
          event.origin !== window.location.origin ||
          event.data?.source !== 'PLAYEROK_REFRESH_AUTH_RESULT' ||
          event.data.requestId !== requestId
        ) {
          return;
        }
        clearTimeout(timeout);
        window.removeEventListener('message', listener);
        resolve(event.data.payload || { ok: false, error: 'Empty auth refresh result.' });
      }

      window.addEventListener('message', listener);
      window.postMessage({
        source: 'PLAYEROK_REFRESH_AUTH_REQUEST',
        requestId,
        forceRefresh: message.forceRefresh === true
      }, window.location.origin);
    });
  }

  function normalizeUsername(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function getChatRows() {
    return Array.from(document.querySelectorAll('a[href*="/chats/"]')).filter((row) => {
      try {
        return /^\/chats\/[^/]+\/?$/.test(new URL(row.href, window.location.href).pathname);
      } catch {
        return false;
      }
    });
  }

  function getChatUsername(row) {
    const textNodes = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    while (textNodes.nextNode()) {
      const text = String(textNodes.currentNode.textContent || '').trim();
      if (text) return text.replace(/\s+\d{1,2}:\d{2}$/, '').trim();
    }
    return '';
  }

  function isGreen(value) {
    const match = String(value || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    if (!match) return false;
    return Number(match[2]) >= 80 && Number(match[2]) - Number(match[1]) >= 35;
  }

  function hasOnlineIndicator(row) {
    const avatar = row.querySelector('img');
    if (!avatar) return false;
    const avatarBounds = avatar.getBoundingClientRect();
    if (!avatarBounds.width || !avatarBounds.height) return false;

    for (const element of row.querySelectorAll('*')) {
      if (element === avatar || element.tagName === 'IMG') continue;
      const bounds = element.getBoundingClientRect();
      if (bounds.width < 4 || bounds.height < 4 || bounds.width > 32 || bounds.height > 32) continue;

      const nearCorner =
        bounds.right >= avatarBounds.right - bounds.width * 1.5 &&
        bounds.bottom >= avatarBounds.bottom - bounds.height * 1.5;
      if (!nearCorner) continue;

      const style = window.getComputedStyle(element);
      if ([style.backgroundColor, style.borderTopColor, style.color, style.fill, style.stroke].some(isGreen)) {
        return true;
      }
    }
    return false;
  }

  function scanPlayerokPresence(buyerUsernames) {
    if (!Array.isArray(buyerUsernames) || buyerUsernames.length === 0 || buyerUsernames.length > 50) {
      return { error: 'Select between 1 and 50 orders.' };
    }

    const chatRows = getChatRows();
    const results = buyerUsernames.map((buyerUsername) => {
      const matches = chatRows.filter((row) => normalizeUsername(getChatUsername(row)) === normalizeUsername(buyerUsername));
      return {
        buyerUsername,
        status: matches.length === 1 && hasOnlineIndicator(matches[0]) ? 'online' : 'unknown'
      };
    });

    return { results, checkedAt: new Date().toISOString() };
  }

  async function sendPlayerokMessages(recipients, message) {
    if (
      messageBatchInProgress ||
      !Array.isArray(recipients) ||
      recipients.length === 0 ||
      recipients.length > 10 ||
      recipients.some((recipient) =>
        !recipient ||
        typeof recipient.buyerUsername !== 'string' ||
        !recipient.buyerUsername.trim() ||
        typeof recipient.orderId !== 'string' ||
        !recipient.orderId.trim()
      ) ||
      typeof message !== 'string' || !message.trim() || message.length > 2000
    ) {
      return {
        error: messageBatchInProgress
          ? 'Another message batch is already running.'
          : 'Select 1–10 buyers and enter a message of at most 2,000 characters.'
      };
    }

    const usernames = recipients.map((recipient) => normalizeUsername(recipient.buyerUsername));
    if (new Set(usernames).size !== recipients.length) {
      return { error: 'Duplicate buyer names are included in this batch.' };
    }

    messageBatchInProgress = true;
    try {
      return await new Promise((resolve) => {
        const requestId = Math.random().toString(36).substring(2);
        const timeout = setTimeout(() => {
          window.removeEventListener('message', listener);
          resolve({ error: 'Timed out waiting for GraphQL message sender.' });
        }, 60000);

        function listener(event) {
          if (
            event.source !== window ||
            event.origin !== window.location.origin ||
            event.data?.source !== 'PLAYEROK_EXEC_GQL_BATCH_RESPONSE' ||
            event.data.requestId !== requestId
          ) {
            return;
          }
          clearTimeout(timeout);
          window.removeEventListener('message', listener);
          resolve(event.data.payload);
        }

        window.addEventListener('message', listener);
        window.postMessage({
          source: 'PLAYEROK_EXEC_GQL_BATCH',
          requestId,
          recipients,
          messageText: message
        }, window.location.origin);
      });
    } finally {
      messageBatchInProgress = false;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'PLAYEROK_WIDGET_OFFERS_RESULT') return;
    const result = event.data.payload || {};
    const statusEl = document.getElementById('pk-offers-status');
    const btn = document.getElementById('pk-sync-offers-btn');
    if (btn) btn.disabled = false;
    if (!statusEl) return;

    if (result.error) {
      statusEl.innerText = `Offers: ${result.error}`;
      statusEl.style.color = '#f87171';
    } else {
      const count = result.offers?.length || 0;
      if (count === 0) {
        statusEl.innerText = 'Offers: No items found on page';
        statusEl.style.color = '#f87171';
        return;
      }

      statusEl.innerText = `Offers: Found ${count}! Syncing to Ledger...`;
      statusEl.style.color = '#10b981';

      chrome.runtime.sendMessage({
        type: 'SYNC_OFFERS_TO_LEDGER',
        offers: result.offers
      }, (res) => {
        if (res?.error) {
          statusEl.innerText = `Offers: ${res.error}`;
          statusEl.style.color = '#f87171';
        } else {
          statusEl.innerText = `Offers: ${count} synced to Ledger!`;
          statusEl.style.color = '#10b981';
        }
      });
    }
  });

  let latestEpicManagerStatus = { online: false, activeBuyers: [] };
  let manualAuthChatId = null;
  let manualAuthActionAt = 0;

  function safeSendRuntimeMessage(payload, callback) {
    try {
      if (!chrome?.runtime?.id) {
        if (typeof callback === 'function') callback({ error: 'Extension updated — reload tab' });
        return;
      }
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) {
          if (typeof callback === 'function') callback({ error: chrome.runtime.lastError.message });
          return;
        }
        if (typeof callback === 'function') callback(res);
      });
    } catch {
      if (typeof callback === 'function') callback({ error: 'Extension updated — reload tab' });
    }
  }

  function ensureBridgeNativeStyles() {
    if (document.getElementById('pk-bridge-native-styles')) return;
    const style = document.createElement('style');
    style.id = 'pk-bridge-native-styles';
    style.textContent = `
      #pk-sync-bar {
        position: fixed;
        bottom: 16px;
        left: 16px;
        z-index: 999999;
        width: 276px;
        background: rgba(24, 27, 35, 0.96);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        color: #f3f4f6;
        padding: 10px 12px;
        border-radius: 14px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
        font-family: inherit;
        font-size: 12px;
        box-sizing: border-box;
      }
      #pk-sync-bar * {
        box-sizing: border-box;
      }
      #pk-sync-bar .pk-bar-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      #pk-sync-bar .pk-brand {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-weight: 700;
        font-size: 12.5px;
        color: #f3f4f6;
        letter-spacing: -0.01em;
      }
      #pk-sync-bar .pk-brand-dot {
        width: 8px;
        height: 8px;
        border-radius: 9999px;
        background: #2b6ff7;
        box-shadow: 0 0 8px rgba(43, 111, 247, 0.65);
        flex-shrink: 0;
      }
      #pk-sync-bar .pk-head-right {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      #pk-epic-pill {
        font-size: 10.5px;
        font-weight: 600;
        padding: 2px 7px;
        border-radius: 9999px;
        border: 1px solid rgba(255, 255, 255, 0.09);
        background: rgba(255, 255, 255, 0.05);
        color: #8b93a7;
        line-height: 1.3;
        white-space: nowrap;
      }
      #pk-epic-pill.pk-online {
        color: #22c55e;
        background: rgba(34, 197, 94, 0.12);
        border-color: rgba(34, 197, 94, 0.28);
      }
      #pk-sync-collapse-btn {
        width: 22px;
        height: 22px;
        border-radius: 7px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: #242834;
        color: #9ca3af;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 11px;
        line-height: 1;
        padding: 0;
        transition: background 0.15s ease, color 0.15s ease;
      }
      #pk-sync-collapse-btn:hover {
        background: #2f3545;
        color: #f3f4f6;
      }
      #pk-sync-bar.pk-collapsed #pk-sync-body {
        display: none;
      }
      #pk-sync-bar .pk-bar-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        border-top: 1px solid rgba(255, 255, 255, 0.07);
        padding-top: 7px;
        margin-top: 7px;
      }
      #pk-sync-bar .pk-status {
        font-size: 11.5px;
        font-weight: 500;
        color: #8b93a7;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
        flex: 1;
      }
      #pk-sync-bar .pk-btn {
        height: 26px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.09);
        background: #252936;
        color: #e5e7eb;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
        transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
      }
      #pk-sync-bar .pk-btn:hover:not(:disabled) {
        background: #2f3545;
        border-color: rgba(255, 255, 255, 0.16);
      }
      #pk-sync-bar .pk-btn-primary {
        background: #2b6ff7;
        border-color: transparent;
        color: #ffffff;
      }
      #pk-sync-bar .pk-btn-primary:hover:not(:disabled) {
        background: #3b7cff;
      }
      #pk-sync-bar .pk-btn:disabled {
        opacity: 0.6;
        cursor: wait;
      }
      #pk-autoauth-btn.pk-switch {
        width: 38px;
        height: 22px;
        border-radius: 9999px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: #2a2f3d;
        position: relative;
        cursor: pointer;
        padding: 0;
        flex-shrink: 0;
        transition: background 0.18s ease, border-color 0.18s ease;
      }
      #pk-autoauth-btn.pk-switch.pk-on {
        background: #2b6ff7;
        border-color: #2b6ff7;
      }
      #pk-autoauth-btn .pk-switch-thumb {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 16px;
        height: 16px;
        border-radius: 9999px;
        background: #cbd5e1;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.45);
        transition: transform 0.18s ease, background 0.18s ease;
      }
      #pk-autoauth-btn.pk-switch.pk-on .pk-switch-thumb {
        transform: translateX(16px);
        background: #ffffff;
      }
      #pk-auth-btn-wrap {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        margin-left: 10px;
        vertical-align: middle;
        flex-shrink: 0;
      }
      #pk-auth-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 30px;
        padding: 0 12px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: #2b6ff7;
        color: #ffffff;
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(43, 111, 247, 0.28);
        transition: background 0.15s ease, transform 0.1s ease, opacity 0.15s ease;
      }
      #pk-auth-btn:hover:not(:disabled) {
        background: #3b7cff;
      }
      #pk-auth-btn:active:not(:disabled) {
        transform: scale(0.98);
      }
      #pk-auth-btn:disabled {
        opacity: 0.72;
        cursor: wait;
      }
      #pk-auth-status {
        display: none;
        align-items: center;
        font-size: 11.5px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(255, 255, 255, 0.09);
        color: #9ca3af;
        white-space: nowrap;
        line-height: 1.3;
      }
      #pk-bridge-toast {
        position: fixed;
        bottom: 16px;
        right: 16px;
        z-index: 999999;
        background: rgba(24, 27, 35, 0.96);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        color: #f3f4f6;
        padding: 13px 15px;
        border-radius: 14px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
        font-family: inherit;
        font-size: 13px;
        max-width: 310px;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function renderEpicManagerPill(online) {
    const pill = document.getElementById('pk-epic-pill');
    if (!pill) return;
    const isOnline = Boolean(online);
    pill.textContent = isOnline ? 'Epic ON' : 'Epic OFF';
    pill.classList.toggle('pk-online', isOnline);
  }

  function mountSyncWidget() {
    if (document.getElementById('pk-sync-bar')) return;
    ensureBridgeNativeStyles();
    const bar = document.createElement('div');
    bar.id = 'pk-sync-bar';
    bar.innerHTML = `
      <div class="pk-bar-head">
        <div class="pk-brand">
          <span class="pk-brand-dot"></span>
          <span>PlayerOK Bridge</span>
        </div>
        <div class="pk-head-right">
          <span id="pk-epic-pill">Epic OFF</span>
          <button id="pk-sync-collapse-btn" type="button" title="Collapse / Expand">▾</button>
        </div>
      </div>
      <div id="pk-sync-body">
        <div class="pk-bar-row">
          <span id="pk-offers-status" class="pk-status" style="color:#22c55e;">Offers · Ready</span>
          <button id="pk-sync-offers-btn" type="button" class="pk-btn">Offers</button>
        </div>
        <div class="pk-bar-row">
          <span id="pk-sync-status" class="pk-status">Orders · Ready</span>
          <button id="pk-sync-btn" type="button" class="pk-btn pk-btn-primary">Sync Orders</button>
        </div>
        <div class="pk-bar-row">
          <span id="pk-cookies-status" class="pk-status" style="color:#9ca3af;">Cookies · Auto ON</span>
          <button id="pk-sync-cookies-btn" type="button" class="pk-btn">Cookies</button>
        </div>
        <div class="pk-bar-row">
          <span id="pk-autoauth-status" class="pk-status">Auto-Auth · OFF</span>
          <button id="pk-autoauth-btn" type="button" role="switch" aria-checked="false" class="pk-switch" title="Auto-Auth OFF (click to turn on)">
            <span class="pk-switch-thumb"></span>
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(bar);

    function applyCollapsedState(collapsed) {
      const isCollapsed = Boolean(collapsed);
      bar.classList.toggle('pk-collapsed', isCollapsed);
      const toggleBtn = document.getElementById('pk-sync-collapse-btn');
      if (toggleBtn) toggleBtn.textContent = isCollapsed ? '▸' : '▾';
    }

    document.getElementById('pk-sync-collapse-btn').onclick = () => {
      const next = !bar.classList.contains('pk-collapsed');
      applyCollapsedState(next);
      chrome.storage?.local?.set({ pkSyncBarCollapsed: next }).catch?.(() => {});
    };

    function renderAutoAuthState(enabled) {
      const statusEl = document.getElementById('pk-autoauth-status');
      const btn = document.getElementById('pk-autoauth-btn');
      if (!statusEl || !btn) return;
      statusEl.innerText = enabled ? 'Auto-Auth · ON' : 'Auto-Auth · OFF';
      statusEl.style.color = enabled ? '#22c55e' : '#8b93a7';
      btn.setAttribute('aria-checked', enabled ? 'true' : 'false');
      btn.classList.toggle('pk-on', Boolean(enabled));
      btn.title = enabled ? 'Auto-Auth ON (click to turn off)' : 'Auto-Auth OFF (click to turn on)';
    }

    if (chrome.storage?.local) {
      chrome.storage.local.get(['autoAuthEnabled', 'pkSyncBarCollapsed', 'epicManagerStatus'], (stored) => {
        renderAutoAuthState(Boolean(stored?.autoAuthEnabled));
        applyCollapsedState(Boolean(stored?.pkSyncBarCollapsed));
        if (stored?.epicManagerStatus) {
          latestEpicManagerStatus = stored.epicManagerStatus;
          renderEpicManagerPill(stored.epicManagerStatus.online);
          refreshInlineAuthStatusFromManager();
        }
      });
      chrome.storage.onChanged?.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        if (changes?.autoAuthEnabled) {
          renderAutoAuthState(Boolean(changes.autoAuthEnabled.newValue));
        }
        if (changes?.epicManagerStatus) {
          latestEpicManagerStatus = changes.epicManagerStatus.newValue || { online: false, activeBuyers: [] };
          renderEpicManagerPill(latestEpicManagerStatus.online);
          refreshInlineAuthStatusFromManager();
        }
      });
      document.getElementById('pk-autoauth-btn').onclick = () => {
        chrome.storage.local.get('autoAuthEnabled', (stored) => {
          const next = !stored?.autoAuthEnabled;
          safeSendRuntimeMessage({ type: 'SET_AUTO_AUTH', enabled: next }, (res) => {
            if (res?.ok) renderAutoAuthState(Boolean(res.enabled));
          });
        });
      };
    }

    safeSendRuntimeMessage({ type: 'GET_EPIC_BRIDGE_STATUS' }, (res) => {
      if (res?.ok) {
        latestEpicManagerStatus = { online: Boolean(res.online), activeBuyers: res.activeBuyers || [] };
        renderEpicManagerPill(res.online);
        if (typeof res.autoAuthEnabled === 'boolean') {
          renderAutoAuthState(res.autoAuthEnabled);
        }
        refreshInlineAuthStatusFromManager();
      }
    });

    function renderSyncedCookiesTimestamp(timestampMs) {
      const cookiesStatusEl = document.getElementById('pk-cookies-status');
      if (!cookiesStatusEl || typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return;
      const timeLabel = new Date(timestampMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      cookiesStatusEl.innerText = `Cookies · ${timeLabel}`;
      cookiesStatusEl.style.color = '#22c55e';
    }

    if (chrome.storage?.local) {
      chrome.storage.local.get('lastSyncedCookieAt', (stored) => {
        if (stored?.lastSyncedCookieAt) {
          renderSyncedCookiesTimestamp(stored.lastSyncedCookieAt);
        }
      });
      chrome.storage.onChanged?.addListener((changes, areaName) => {
        if (areaName === 'local' && typeof changes?.lastSyncedCookieAt?.newValue === 'number') {
          renderSyncedCookiesTimestamp(changes.lastSyncedCookieAt.newValue);
        }
      });
    }

    document.getElementById('pk-sync-offers-btn').onclick = (event) => {
      const statusEl = document.getElementById('pk-offers-status');
      event.currentTarget.disabled = true;
      statusEl.innerText = 'Offers · Scanning…';
      statusEl.style.color = '#60a5fa';
      window.postMessage({ source: 'PLAYEROK_WIDGET_OFFERS_SCAN' }, '*');
    };

    document.getElementById('pk-sync-btn').onclick = (event) => {
      const statusEl = document.getElementById('pk-sync-status');
      event.currentTarget.disabled = true;
      statusEl.innerText = 'Orders · Syncing…';
      statusEl.style.color = '#60a5fa';
      window.postMessage({ source: 'PLAYEROK_FORCE_SYNC' }, '*');
    };

    document.getElementById('pk-sync-cookies-btn').onclick = (event) => {
      const statusEl = document.getElementById('pk-cookies-status');
      const btn = event.currentTarget;
      btn.disabled = true;
      statusEl.innerText = 'Cookies · Syncing…';
      statusEl.style.color = '#60a5fa';

      let finished = false;
      function proceed() {
        if (finished) return;
        finished = true;

        let query = cachedOrdersQuery;
        let vars = cachedOrdersVariables;

        function isInvalidUserQuery(q) {
          if (!q || typeof q !== 'string') return false;
          return q.includes('profileLegacyUser') || q.includes('operationName":"user"') || /^\s*query\s+[a-zA-Z0-9_]*user\b/i.test(q);
        }

        if (query && isInvalidUserQuery(query)) {
          query = null;
          vars = null;
        }

        if (!query) {
          try {
            const saved = localStorage.getItem('__pk_orders_query__') || sessionStorage.getItem('__pk_orders_query__');
            if (saved) {
              const parsed = JSON.parse(saved);
              if (isInvalidUserQuery(parsed.query) || isInvalidUserQuery(parsed.operationName)) {
                localStorage.removeItem('__pk_orders_query__');
                sessionStorage.removeItem('__pk_orders_query__');
              } else {
                query = parsed.query || null;
                vars = parsed.variables ? (typeof parsed.variables === 'string' ? parsed.variables : JSON.stringify(parsed.variables)) : null;
              }
            }
          } catch (_) {}
        }

        safeSendRuntimeMessage({
          type: 'SYNC_COOKIES_TO_LEDGER',
          ordersQuery: query,
          ordersVariables: vars,
          refreshFirst: true,
        }, (res) => {
          btn.disabled = false;
          if (res?.error) {
            statusEl.innerText = `Cookies: ${res.error}`;
            statusEl.style.color = '#f87171';
          } else {
            if (res?.hasOrdersQuery) {
              statusEl.innerText = `Cookies & query ready`;
              statusEl.style.color = '#22c55e';
            } else {
              statusEl.innerText = `Cookies synced (open Sales)`;
              statusEl.style.color = '#fbbf24';
            }
          }
        });
      }

      function onResponse(e) {
        if (e.source === window && e.data?.source === 'PLAYEROK_SESSION_DATA_RESPONSE') {
          window.removeEventListener('message', onResponse);
          if (e.data.ordersQuery) {
            cachedOrdersQuery = e.data.ordersQuery;
            cachedOrdersVariables = e.data.ordersVariables;
          }
          proceed();
        }
      }

      window.addEventListener('message', onResponse);
      window.postMessage({ source: 'PLAYEROK_REQUEST_SESSION_DATA' }, '*');
      setTimeout(proceed, 500);
    };
  }

  function getActiveChatIdFromUrl() {
    try {
      const m = window.location.pathname.match(/^\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  function isElementVisibleQuick(el) {
    if (!el || !el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function findActiveChatPane() {
    const vh = window.innerHeight || 900;
    const vw = window.innerWidth || 1400;
    const chatUuidRe = /^\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

    const sidebarRows = getChatRows().filter((a) => {
      const r = a.getBoundingClientRect();
      return r.width > 40 && r.height > 20 && r.left < vw * 0.55;
    });
    const distinctIds = new Set(
      sidebarRows.map((a) => {
        try {
          return new URL(a.href, window.location.href).pathname.match(chatUuidRe)?.[1]?.toLowerCase();
        } catch {
          return null;
        }
      }).filter(Boolean)
    );

    let sidebarEl = null;
    if (distinctIds.size >= 2 && sidebarRows.length >= 2) {
      let cur = sidebarRows[0].parentElement;
      while (cur && cur !== document.body) {
        const rect = cur.getBoundingClientRect();
        const covered = new Set(
          Array.from(cur.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]')).map((a) => {
            try {
              return new URL(a.href, window.location.href).pathname.match(chatUuidRe)?.[1]?.toLowerCase();
            } catch {
              return null;
            }
          }).filter(Boolean)
        );
        if (covered.size >= 2 && rect.width < vw * 0.6) {
          sidebarEl = cur;
          break;
        }
        cur = cur.parentElement;
      }
    }

    const composerCandidates = Array.from(
      document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"], input:not([type])')
    ).filter((el) => {
      if (el.closest('header, nav, #pk-sync-bar, #pk-auth-btn-wrap')) return false;
      if (!isElementVisibleQuick(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 20 || r.top < vh * 0.35) return false;
      if (sidebarEl && sidebarEl.contains(el)) return false;
      return true;
    });

    for (const composer of composerCandidates) {
      let bestPane = null;
      let cur = composer.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const r = cur.getBoundingClientRect();
        const coveredLinks = new Set(
          Array.from(cur.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]')).map((a) => {
            try {
              return new URL(a.href, window.location.href).pathname.match(chatUuidRe)?.[1]?.toLowerCase();
            } catch {
              return null;
            }
          }).filter(Boolean)
        );
        const hasTopShell = Boolean(cur.querySelector('header, nav'));
        if (coveredLinks.size >= 2 || (hasTopShell && r.width > vw * 0.85)) {
          break;
        }
        if (r.width >= 260 && r.height >= 260) {
          bestPane = cur;
        }
        cur = cur.parentElement;
      }
      if (bestPane) return bestPane;
    }

    if (sidebarEl && sidebarEl.parentElement) {
      const sideRect = sidebarEl.getBoundingClientRect();
      for (const sib of sidebarEl.parentElement.children) {
        if (sib === sidebarEl) continue;
        const r = sib.getBoundingClientRect();
        if (r.width >= 280 && r.height >= 250 && r.left >= sideRect.right - 20) {
          return sib;
        }
      }
    }

    return document.querySelector('main') || null;
  }

  function findChatHeaderBuyerNameTarget(pane, chatId) {
    if (!pane) return { anchorEl: null, expectedName: null };
    const paneRect = pane.getBoundingClientRect();
    let expectedName = null;

    if (chatId) {
      const matchingRow = getChatRows().find((a) => {
        try {
          return new URL(a.href, window.location.href).pathname.toLowerCase().includes(chatId.toLowerCase());
        } catch {
          return false;
        }
      });
      if (matchingRow) {
        const nameFromRow = getChatUsername(matchingRow);
        if (nameFromRow) expectedName = nameFromRow;
      }
    }

    const inHeaderBand = (el) => {
      if (!isElementVisibleQuick(el)) return false;
      if (el.closest('nav, footer, #pk-sync-bar, #pk-auth-btn-wrap')) return false;
      const r = el.getBoundingClientRect();
      return r.top >= paneRect.top - 10 && r.top <= paneRect.top + 145 && r.height <= 64;
    };

    const profileLinks = Array.from(pane.querySelectorAll('a[href*="/profile/"], a[href*="/user/"]')).filter(inHeaderBand);
    for (const link of profileLinks) {
      const txt = (link.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      if (!expectedName || normalizeUsername(txt).includes(normalizeUsername(expectedName))) {
        return { anchorEl: link, expectedName: expectedName || txt };
      }
    }
    if (profileLinks.length > 0) {
      const fallbackTxt = (profileLinks[0].textContent || '').replace(/\s+/g, ' ').trim();
      if (fallbackTxt) return { anchorEl: profileLinks[0], expectedName: expectedName || fallbackTxt };
    }

    const isStatusOrNoise = (txt) => {
      const low = txt.toLowerCase();
      return (
        low === 'онлайн' ||
        low === 'офлайн' ||
        low === 'online' ||
        low === 'offline' ||
        low === 'authenticate' ||
        low.startsWith('был') ||
        low.startsWith('в сети') ||
        /^\d{1,2}:\d{2}$/.test(low) ||
        txt.length < 2 ||
        txt.length > 60
      );
    };

    const headerEls = Array.from(pane.querySelectorAll('h1, h2, h3, h4, p, span, a, div')).filter((el) => {
      if (!inHeaderBand(el)) return false;
      if (el.children.length > 2) return false;
      const r = el.getBoundingClientRect();
      return r.top <= paneRect.top + 115 && r.width < paneRect.width * 0.7;
    });

    if (expectedName) {
      const normExpected = normalizeUsername(expectedName);
      const exactMatches = headerEls.filter((el) => {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        return t && normalizeUsername(t) === normExpected;
      });
      if (exactMatches.length > 0) {
        const best = exactMatches.sort((a, b) => a.children.length - b.children.length)[0];
        return { anchorEl: best, expectedName };
      }
    }

    const fallbackCandidate = headerEls.find((el) => {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return t && !isStatusOrNoise(t) && el.children.length === 0;
    });
    if (fallbackCandidate) {
      const txt = (fallbackCandidate.textContent || '').replace(/\s+/g, ' ').trim();
      return { anchorEl: fallbackCandidate, expectedName: expectedName || txt };
    }

    return { anchorEl: null, expectedName };
  }

  function formatEpicBuyerStateBadge(state) {
    switch (state) {
      case 'AUTHENTICATED':
        return { label: 'Authenticated ✓', color: '#22c55e', bg: 'rgba(34,197,94,0.14)', border: 'rgba(34,197,94,0.32)' };
      case 'WAITING_2FA_EMAIL':
        return { label: 'Waiting 2FA', color: '#a78bfa', bg: 'rgba(167,139,250,0.14)', border: 'rgba(167,139,250,0.32)' };
      case 'WAITING_2FA_APP':
        return { label: 'App 2FA', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)', border: 'rgba(251,191,36,0.32)' };
      case 'NEEDS_CAPTCHA':
        return { label: 'Solve CAPTCHA', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)', border: 'rgba(251,191,36,0.32)' };
      case 'WRONG_EMAIL':
        return { label: 'Wrong Email', color: '#f87171', bg: 'rgba(248,113,113,0.14)', border: 'rgba(248,113,113,0.32)' };
      case 'WRONG_PASSWORD':
        return { label: 'Wrong Password', color: '#f87171', bg: 'rgba(248,113,113,0.14)', border: 'rgba(248,113,113,0.32)' };
      case 'AUTH_FAILED':
        return { label: 'Auth Error', color: '#f87171', bg: 'rgba(248,113,113,0.14)', border: 'rgba(248,113,113,0.32)' };
      case 'WAITING_CREDENTIALS':
        return { label: 'Waiting Creds', color: '#a78bfa', bg: 'rgba(167,139,250,0.14)', border: 'rgba(167,139,250,0.32)' };
      case 'MANUAL_LOGIN':
        return { label: 'Manual Login', color: '#60a5fa', bg: 'rgba(43,111,247,0.16)', border: 'rgba(43,111,247,0.34)' };
      case 'NO_LEDGER_ORDER':
        return { label: 'Sync Order', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)', border: 'rgba(251,191,36,0.32)' };
      case 'QUEUED':
        return { label: 'Queued (Slot)', color: '#9ca3af', bg: 'rgba(255,255,255,0.06)', border: 'rgba(255,255,255,0.12)' };
      case 'RESENDING_2FA':
        return { label: 'Resending 2FA…', color: '#60a5fa', bg: 'rgba(43,111,247,0.16)', border: 'rgba(43,111,247,0.34)' };
      case 'PAUSED':
        return { label: 'Paused', color: '#9ca3af', bg: 'rgba(255,255,255,0.06)', border: 'rgba(255,255,255,0.12)' };
      case 'STARTING':
      case 'ENTERING_EMAIL':
      case 'TRYING_PASSWORD':
      case 'SWITCHING_2FA_EMAIL':
      case 'SUBMITTING_2FA':
      case 'LINKING_LEDGER':
        return {
          label: state === 'LINKING_LEDGER' ? 'Linking Ledger…' : state === 'SUBMITTING_2FA' ? 'Submitting 2FA…' : 'Authenticating…',
          color: '#60a5fa',
          bg: 'rgba(43,111,247,0.16)',
          border: 'rgba(43,111,247,0.34)'
        };
      default:
        return { label: 'Session Open', color: '#9ca3af', bg: 'rgba(255,255,255,0.06)', border: 'rgba(255,255,255,0.12)' };
    }
  }

  function applyAuthStatusPill(statusSpan, label, color, bg = 'rgba(255,255,255,0.06)', border = 'rgba(255,255,255,0.09)') {
    if (!statusSpan) return;
    statusSpan.style.display = 'inline-flex';
    statusSpan.style.color = color;
    statusSpan.style.background = bg;
    statusSpan.style.borderColor = border;
    statusSpan.textContent = label;
  }

  function refreshInlineAuthStatusFromManager() {
    const wrap = document.getElementById('pk-auth-btn-wrap');
    const statusSpan = document.getElementById('pk-auth-status');
    if (!wrap || !statusSpan) return;
    const chatId = wrap.dataset.chatId || '';
    const buyerHint = normalizeUsername(wrap.dataset.buyerName || '');
    const buyers = Array.isArray(latestEpicManagerStatus?.activeBuyers) ? latestEpicManagerStatus.activeBuyers : [];
    const match = latestEpicManagerStatus?.online
      ? buyers.find((b) => {
          if (!b) return false;
          if (chatId && b.chatId && String(b.chatId).toLowerCase() === chatId.toLowerCase()) return true;
          const bu = normalizeUsername(b.buyerUsername || b.buyer || '');
          return Boolean(buyerHint && bu && bu === buyerHint);
        })
      : null;

    const justClickedLocally = manualAuthChatId === chatId && Date.now() - manualAuthActionAt < 3500;
    if (match) {
      const badge = formatEpicBuyerStateBadge(match.state);
      const isTerminalOrWait = ['AUTHENTICATED', 'WAITING_2FA_EMAIL', 'WAITING_2FA_APP', 'NEEDS_CAPTCHA', 'WRONG_EMAIL', 'WRONG_PASSWORD'].includes(match.state);
      if (!justClickedLocally || isTerminalOrWait) {
        applyAuthStatusPill(statusSpan, badge.label, badge.color, badge.bg, badge.border);
      }
      return;
    }

    if (!justClickedLocally && statusSpan.dataset.source === 'manager') {
      statusSpan.style.display = 'none';
    }
  }

  function removeInlineAuthenticateButton() {
    const existing = document.getElementById('pk-auth-btn-wrap');
    if (existing) existing.remove();
  }

  function syncInlineAuthenticateButton() {
    const chatId = getActiveChatIdFromUrl();
    if (!chatId) {
      removeInlineAuthenticateButton();
      return;
    }

    ensureBridgeNativeStyles();

    const existing = document.getElementById('pk-auth-btn-wrap');
    if (existing && existing.isConnected && existing.dataset.chatId === chatId) {
      refreshInlineAuthStatusFromManager();
      return;
    }

    const pane = findActiveChatPane();
    if (!pane) return;

    const { anchorEl, expectedName } = findChatHeaderBuyerNameTarget(pane, chatId);
    if (!anchorEl) return;

    removeInlineAuthenticateButton();

    const inlineAnchor = anchorEl.closest('a') || anchorEl;
    const parentEl = inlineAnchor.parentElement;
    const grandParentEl = parentEl?.parentElement || null;
    const parentStyle = parentEl ? getComputedStyle(parentEl) : null;
    const grandStyle = grandParentEl ? getComputedStyle(grandParentEl) : null;

    const useParentSiblingMount = Boolean(
      parentEl &&
      grandParentEl &&
      parentStyle &&
      (parentStyle.flexDirection === 'column' || parentStyle.display === 'block') &&
      grandStyle &&
      grandStyle.display.includes('flex') &&
      !grandStyle.flexDirection.startsWith('column') &&
      (parentEl.innerText || '').length < 140
    );

    const mountAfter = useParentSiblingMount ? parentEl : inlineAnchor;
    if (!mountAfter || !mountAfter.parentElement) return;

    const wrap = document.createElement('span');
    wrap.id = 'pk-auth-btn-wrap';
    wrap.dataset.chatId = chatId;
    if (expectedName) wrap.dataset.buyerName = expectedName;

    const btn = document.createElement('button');
    btn.id = 'pk-auth-btn';
    btn.type = 'button';
    btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><path d="m9 12 2 2 4-4"></path></svg><span>Authenticate</span>`;

    const statusSpan = document.createElement('span');
    statusSpan.id = 'pk-auth-status';
    statusSpan.dataset.source = 'manager';

    wrap.appendChild(btn);
    wrap.appendChild(statusSpan);

    mountAfter.insertAdjacentElement('afterend', wrap);
    refreshInlineAuthStatusFromManager();

    btn.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      btn.disabled = true;
      manualAuthChatId = chatId;
      manualAuthActionAt = Date.now();
      statusSpan.dataset.source = 'manual';
      applyAuthStatusPill(statusSpan, 'Reading…', '#60a5fa', 'rgba(43,111,247,0.16)', 'rgba(43,111,247,0.34)');

      try {
        const context = await relayWindowRpc(
          'PLAYEROK_EXTRACT_EPIC_QUEUE_CONTEXT',
          'PLAYEROK_EPIC_QUEUE_CONTEXT_RESULT',
          { chatId, buyerUsernameHint: expectedName || undefined },
          9000
        );
        if (context?.error) {
          btn.disabled = false;
          applyAuthStatusPill(statusSpan, context.error, '#f87171', 'rgba(248,113,113,0.14)', 'rgba(248,113,113,0.32)');
          return;
        }

        safeSendRuntimeMessage({
          type: 'QUEUE_BUYER_IN_EPIC_MANAGER',
          context
        }, (res) => {
          btn.disabled = false;
          manualAuthActionAt = Date.now();
          if (res?.error || !res?.ok) {
            applyAuthStatusPill(statusSpan, res?.error || 'Start epic_manager.py', '#f87171', 'rgba(248,113,113,0.14)', 'rgba(248,113,113,0.32)');
            return;
          }
          const emailCount = Number(res.emails || 0);
          const passCount = Number(res.passwords || res.combos || 0);
          const invalidLoginCount = Number(res.invalidLogins || 0);
          if (res.manualLoginMode) {
            applyAuthStatusPill(statusSpan, 'Manual Login — Enter Creds', '#60a5fa', 'rgba(43,111,247,0.16)', 'rgba(43,111,247,0.34)');
          } else if (emailCount > 0 || res.combos > 0) {
            applyAuthStatusPill(statusSpan, `Queued (${emailCount || 1} email, ${passCount} pass)`, '#22c55e', 'rgba(34,197,94,0.14)', 'rgba(34,197,94,0.32)');
          } else if (invalidLoginCount > 0) {
            applyAuthStatusPill(statusSpan, `Not an email${passCount > 0 ? ` (${passCount} pass)` : ''}`, '#fbbf24', 'rgba(251,191,36,0.14)', 'rgba(251,191,36,0.32)');
          } else if (passCount > 0) {
            applyAuthStatusPill(statusSpan, `Queued (no email, ${passCount} pass)`, '#fbbf24', 'rgba(251,191,36,0.14)', 'rgba(251,191,36,0.32)');
          } else {
            applyAuthStatusPill(statusSpan, 'Queued (no email yet)', '#fbbf24', 'rgba(251,191,36,0.14)', 'rgba(251,191,36,0.32)');
          }
        });
      } catch (err) {
        btn.disabled = false;
        applyAuthStatusPill(statusSpan, err?.message || 'Failed', '#f87171', 'rgba(248,113,113,0.14)', 'rgba(248,113,113,0.32)');
      }
    };
  }

  let authMountTimer = null;
  function scheduleAuthenticateButtonSync() {
    if (authMountTimer) clearTimeout(authMountTimer);
    authMountTimer = setTimeout(() => {
      authMountTimer = null;
      try {
        syncInlineAuthenticateButton();
      } catch (_) {}
    }, 150);
  }

  function startAuthenticateButtonObserver() {
    scheduleAuthenticateButtonSync();
    let lastPath = window.location.pathname;
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      const obs = new MutationObserver(() => {
        scheduleAuthenticateButtonSync();
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
    window.addEventListener('popstate', scheduleAuthenticateButtonSync);
    setInterval(() => {
      if (window.location.pathname !== lastPath) {
        lastPath = window.location.pathname;
        scheduleAuthenticateButtonSync();
      } else if (getActiveChatIdFromUrl() && !document.getElementById('pk-auth-btn-wrap')) {
        syncInlineAuthenticateButton();
      }
    }, 700);
  }

  function showAuthToast(orderId, authLink, itemTitle) {
    ensureBridgeNativeStyles();
    let container = document.getElementById('pk-bridge-toast');
    if (!container) {
      container = document.createElement('div');
      container.id = 'pk-bridge-toast';
      document.body.appendChild(container);
    }

    container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:8px;">
        <span style="display:inline-flex;align-items:center;gap:6px;font-weight:700;color:#22c55e;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
          <span>Order Logged</span>
        </span>
        <span id="pk-toast-close" style="cursor:pointer;color:#8b93a7;font-size:14px;line-height:1;">✕</span>
      </div>
      <div style="margin-bottom:10px;color:#cbd5e1;font-size:12px;word-break:break-word;">
        <b>${itemTitle || 'Order'}</b> <span style="color:#8b93a7;">#${String(orderId).slice(0, 8)}</span>
      </div>
      <button id="pk-copy-auth" type="button" style="background:#2b6ff7;color:#ffffff;border:none;height:30px;padding:0 12px;border-radius:9px;cursor:pointer;font-weight:600;width:100%;font-size:12px;transition:background 0.15s ease;">
        Copy Auth Link
      </button>
    `;

    document.getElementById('pk-toast-close').onclick = () => container.remove();
    document.getElementById('pk-copy-auth').onclick = () => {
      navigator.clipboard.writeText(authLink);
      const btn = document.getElementById('pk-copy-auth');
      btn.innerText = 'Copied ✓';
      btn.style.background = '#22c55e';
    };
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => {
      mountSyncWidget();
      startAuthenticateButtonObserver();
    }, { once: true });
  } else {
    mountSyncWidget();
    startAuthenticateButtonObserver();
  }
})();