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

  function mountSyncWidget() {
    if (document.getElementById('pk-sync-bar')) return;
    const bar = document.createElement('div');
    bar.id = 'pk-sync-bar';
    bar.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:999999;background:rgba(15,23,42,0.95);backdrop-filter:blur(8px);color:#f8fafc;padding:10px 14px;border-radius:10px;border:1px solid #3c80fe;box-shadow:0 8px 24px rgba(0,0,0,0.6);font-family:sans-serif;font-size:12px;display:flex;flex-direction:column;gap:8px;min-width:250px;';
    bar.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
        <span id="pk-offers-status" style="color:#10b981;font-weight:600;">Offers: Ready</span>
        <button id="pk-sync-offers-btn" style="background:#10b981;color:#fff;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px;">
          Sync Offers
        </button>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid rgba(255,255,255,0.12);padding-top:6px;">
        <span id="pk-sync-status" style="color:#94a3b8;font-weight:500;">Orders: Ready</span>
        <button id="pk-sync-btn" style="background:#3c80fe;color:#fff;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px;">
          Sync Orders
        </button>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid rgba(255,255,255,0.12);padding-top:6px;">
        <span id="pk-cookies-status" style="color:#a7f3d0;font-weight:500;">Cookies: Auto-sync ON</span>
        <button id="pk-sync-cookies-btn" style="background:#8b5cf6;color:#fff;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px;">
          Sync Cookies
        </button>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid rgba(255,255,255,0.12);padding-top:6px;">
        <span id="pk-autoauth-status" style="color:#94a3b8;font-weight:500;">Auto-Auth: OFF</span>
        <button id="pk-autoauth-btn" style="background:#475569;color:#fff;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px;">
          Turn ON
        </button>
      </div>
    `;
    document.body.appendChild(bar);

    function renderAutoAuthState(enabled) {
      const statusEl = document.getElementById('pk-autoauth-status');
      const btn = document.getElementById('pk-autoauth-btn');
      if (!statusEl || !btn) return;
      statusEl.innerText = enabled ? 'Auto-Auth: ON (new orders)' : 'Auto-Auth: OFF';
      statusEl.style.color = enabled ? '#10b981' : '#94a3b8';
      btn.innerText = enabled ? 'Turn OFF' : 'Turn ON';
      btn.style.background = enabled ? '#dc2626' : '#475569';
    }

    if (chrome.storage?.local) {
      chrome.storage.local.get('autoAuthEnabled', (stored) => {
        renderAutoAuthState(Boolean(stored?.autoAuthEnabled));
      });
      chrome.storage.onChanged?.addListener((changes, areaName) => {
        if (areaName === 'local' && changes?.autoAuthEnabled) {
          renderAutoAuthState(Boolean(changes.autoAuthEnabled.newValue));
        }
      });
      document.getElementById('pk-autoauth-btn').onclick = () => {
        chrome.storage.local.get('autoAuthEnabled', (stored) => {
          const next = !stored?.autoAuthEnabled;
          chrome.runtime.sendMessage({ type: 'SET_AUTO_AUTH', enabled: next }, (res) => {
            if (chrome.runtime.lastError) return;
            if (res?.ok) renderAutoAuthState(Boolean(res.enabled));
          });
        });
      };
    }

    function renderSyncedCookiesTimestamp(timestampMs) {
      const cookiesStatusEl = document.getElementById('pk-cookies-status');
      if (!cookiesStatusEl || typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return;
      const timeLabel = new Date(timestampMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      cookiesStatusEl.innerText = `Cookies: Auto-synced ${timeLabel}`;
      cookiesStatusEl.style.color = '#10b981';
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
      statusEl.innerText = 'Scanning offers...';
      statusEl.style.color = '#38bdf8';
      window.postMessage({ source: 'PLAYEROK_WIDGET_OFFERS_SCAN' }, '*');
    };

    document.getElementById('pk-sync-btn').onclick = (event) => {
      const statusEl = document.getElementById('pk-sync-status');
      event.currentTarget.disabled = true;
      statusEl.innerText = 'Syncing orders...';
      window.postMessage({ source: 'PLAYEROK_FORCE_SYNC' }, '*');
    };

    document.getElementById('pk-sync-cookies-btn').onclick = (event) => {
      const statusEl = document.getElementById('pk-cookies-status');
      const btn = event.currentTarget;
      btn.disabled = true;
      statusEl.innerText = 'Syncing cookies...';
      statusEl.style.color = '#c084fc';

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

        chrome.runtime.sendMessage({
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
            if (res.hasOrdersQuery) {
              statusEl.innerText = `Cookies & Sales query ready!`;
              statusEl.style.color = '#10b981';
            } else {
              statusEl.innerText = `Cookies synced! Click between Sales tabs to link query`;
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

    const existing = document.getElementById('pk-auth-btn-wrap');
    if (existing && existing.isConnected && existing.dataset.chatId === chatId) {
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
    wrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:10px;vertical-align:middle;flex-shrink:0;';

    const btn = document.createElement('button');
    btn.id = 'pk-auth-btn';
    btn.type = 'button';
    btn.textContent = 'Authenticate';
    btn.style.cssText = 'background:#0ea5e9;color:#ffffff;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px;line-height:1.2;white-space:nowrap;transition:background 0.15s ease;';
    btn.onmouseenter = () => {
      if (!btn.disabled) btn.style.background = '#0284c7';
    };
    btn.onmouseleave = () => {
      if (!btn.disabled) btn.style.background = '#0ea5e9';
    };

    const statusSpan = document.createElement('span');
    statusSpan.id = 'pk-auth-status';
    statusSpan.style.cssText = 'font-size:11px;font-weight:600;white-space:nowrap;display:none;';

    wrap.appendChild(btn);
    wrap.appendChild(statusSpan);

    mountAfter.insertAdjacentElement('afterend', wrap);

    btn.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      btn.disabled = true;
      btn.style.background = '#0369a1';
      statusSpan.style.display = 'inline';
      statusSpan.style.color = '#38bdf8';
      statusSpan.textContent = 'Reading…';

      try {
        const context = await relayWindowRpc(
          'PLAYEROK_EXTRACT_EPIC_QUEUE_CONTEXT',
          'PLAYEROK_EPIC_QUEUE_CONTEXT_RESULT',
          { chatId, buyerUsernameHint: expectedName || undefined },
          9000
        );
        if (context?.error) {
          btn.disabled = false;
          btn.style.background = '#0ea5e9';
          statusSpan.style.color = '#f87171';
          statusSpan.textContent = context.error;
          return;
        }

        chrome.runtime.sendMessage({
          type: 'QUEUE_BUYER_IN_EPIC_MANAGER',
          context
        }, (res) => {
          btn.disabled = false;
          btn.style.background = '#0ea5e9';
          const err = chrome.runtime.lastError;
          if (err || res?.error || !res?.ok) {
            statusSpan.style.color = '#f87171';
            statusSpan.textContent = res?.error || err?.message || 'Start epic_manager.py';
            return;
          }
          const emailCount = Number(res.emails || 0);
          const passCount = Number(res.passwords || res.combos || 0);
          const invalidLoginCount = Number(res.invalidLogins || 0);
          if (emailCount > 0 || res.combos > 0) {
            statusSpan.style.color = '#10b981';
            statusSpan.textContent = `Queued (${emailCount || 1} email, ${passCount} pass)`;
          } else if (invalidLoginCount > 0) {
            statusSpan.style.color = '#f59e0b';
            statusSpan.textContent = `Queued (not an email${passCount > 0 ? `, ${passCount} pass` : ''})`;
          } else if (passCount > 0) {
            statusSpan.style.color = '#f59e0b';
            statusSpan.textContent = `Queued (no email, ${passCount} pass)`;
          } else {
            statusSpan.style.color = '#f59e0b';
            statusSpan.textContent = 'Queued (no email yet)';
          }
        });
      } catch (err) {
        btn.disabled = false;
        btn.style.background = '#0ea5e9';
        statusSpan.style.color = '#f87171';
        statusSpan.textContent = err?.message || 'Failed';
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
    let container = document.getElementById('pk-bridge-toast');
    if (!container) {
      container = document.createElement('div');
      container.id = 'pk-bridge-toast';
      container.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:999999;background:rgba(17,24,39,0.95);backdrop-filter:blur(8px);color:#f9fafb;padding:14px 16px;border-radius:10px;border:1px solid #9144fb;box-shadow:0 10px 25px rgba(0,0,0,0.6);font-family:sans-serif;font-size:13px;max-width:320px;';
      document.body.appendChild(container);
    }

    container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <span style="font-weight:700;color:#10b981;">✅ Order Logged</span>
        <span id="pk-toast-close" style="cursor:pointer;color:#9ca3af;font-size:14px;">✕</span>
      </div>
      <div style="margin-bottom:10px;color:#d1d5db;font-size:12px;word-break:break-word;">
        <b>${itemTitle || 'Order'}</b> (#${String(orderId).slice(0, 8)})
      </div>
      <button id="pk-copy-auth" style="background:linear-gradient(90deg,#3c80fe,#9144fb);color:#fff;border:none;padding:7px 12px;border-radius:6px;cursor:pointer;font-weight:600;width:100%;font-size:12px;">
        Copy Prepared Auth Link
      </button>
    `;

    document.getElementById('pk-toast-close').onclick = () => container.remove();
    document.getElementById('pk-copy-auth').onclick = () => {
      navigator.clipboard.writeText(authLink);
      const btn = document.getElementById('pk-copy-auth');
      btn.innerText = 'Copied to Clipboard!';
      btn.style.background = '#10b981';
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