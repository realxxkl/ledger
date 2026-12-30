const LEDGER_WEBHOOK_URL = 'https://ledger-one-gules.vercel.app/api/orders/playerok';
const WEBHOOK_SECRET = '62c1194930525e81e4a1daddfb5a89971a6cfafcc70ff12b6b507c40713748f3'; // Must match WEBHOOK_SECRET in .env.local
const MAX_CONCURRENT_WEBHOOKS = 4;
const COOKIE_KEEPALIVE_ALARM = 'playerok-cookie-keepalive';
const COOKIE_KEEPALIVE_MINUTES = 3;
const COOKIE_REFRESH_SKIP_MS = 10 * 60 * 1000;
const ANALYTICS_COOKIE_PATTERN = /^(_ga|_gid|_ym_|_fbp|_tt_|utm|amplitude|intercom|crisp)/i;
const EPIC_MANAGER_URL = 'http://127.0.0.1:48123';
const EPIC_MANAGER_TOKEN = 'pk-epic-mgr-local-9f4e2a7c1b8d3e6f';
const EPIC_WATCH_ALARM = 'epic-manager-watch';
const inFlightDealIds = new Set();
let storageWriteQueue = Promise.resolve();
let activeMessageBatch = false;
let inFlightCookieSync = null;
let cookieChangeDebounceTimer = null;
const watchedChatsById = new Map();
const forwardedLiveMessageIds = new Set();
const inFlightOutboxIds = new Set();
const deliveredOutboxIds = new Set();
const DELIVERED_OUTBOX_MAX = 500;
const inFlightLedgerRpcIds = new Set();
let activeEpicBuyersCount = 0;
let hasPendingEpicWork = false;
let lastEpicChatPollAt = 0;
let epicWatchTimer = null;
let epicWatchBusy = false;
let epicChatPollBusy = false;
let epicOutboxBusy = false;
let cachedChatMessagesQuery = null;
let cachedSellerIdentity = { id: null, username: null };

const AUTO_AUTH_STATUSES = new Set(['PAID', 'IN_PROGRESS', 'PENDING']);
const U7BUY_ACTIVE_STATUS_CODES = new Set([2, 3]);
const U7BUY_DEFAULT_CLIENT_ID = '94f670c954182e9c30535fa9cad35983';
const U7BUY_TALKJS_APP_ID = 'U87CBGdq';
const U7BUY_TALKJS_WS_HOST = 'wss://realtime.talkjs.com';
const BG_TALKJS_PUSH_ID_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

function bgGenerateTalkjsIdempotencyKey(nowMs = Date.now()) {
  let n = Math.max(0, Math.floor(nowMs));
  const timeChars = new Array(8);
  for (let i = 7; i >= 0; i--) {
    timeChars[i] = BG_TALKJS_PUSH_ID_CHARS.charAt(n % 64);
    n = Math.floor(n / 64);
  }
  let id = timeChars.join('');
  for (let i = 0; i < 12; i++) {
    id += BG_TALKJS_PUSH_ID_CHARS.charAt(Math.floor(Math.random() * 64));
  }
  return id;
}
const AUTO_AUTH_MAX_ATTEMPTS = 8;
const AUTO_AUTH_RETRY_MS = 20000;
const AUTO_AUTH_BACKDATE_GRACE_MS = 2 * 60 * 1000;
const AUTO_AUTH_MAX_REMEMBERED = 500;
const AUTO_AUTH_STAGGER_MS = 2500;
const autoAuthInFlight = new Set();
const autoAuthAttempts = new Map();
let autoAuthEnabledCache = false;
let lastAutoAuthOrderPollAt = 0;
let activeEpicBuyersList = [];
let autoAuthSerialChain = Promise.resolve();
let lastEpicManagerOnline = false;
let lastPublishedEpicStatusKey = '';
let autoAuthInitPromise = null;
let autoAuthExplicitlySet = false;
let inFlightU7buySync = null;
let u7buyCookieChangeDebounceTimer = null;
let cachedU7buyMeta = null;
const inFlightU7buyOrderIds = new Set();

const GB_ACTIVE_STATUSES = new Set(['pending', 'in_delivery']);
const GB_TALKJS_APP_ID = 'MIukUCyw';
const GB_TALKJS_WS_HOST = 'wss://realtime.talkjs.com';
let inFlightGameboostSync = null;
let gbCookieChangeDebounceTimer = null;
let cachedGameboostMeta = null;
const inFlightGameboostOrderIds = new Set();

function publishEpicManagerStatus(online, activeBuyers = []) {
  const isOnline = Boolean(online);
  lastEpicManagerOnline = isOnline;
  if (!chrome.storage?.local) return;
  const compactBuyers = isOnline && Array.isArray(activeBuyers)
    ? activeBuyers
        .filter((b) => b && (b.buyer || b.buyerUsername || b.chatId))
        .map((b) => ({
          buyer: b.buyer || null,
          buyerUsername: b.buyerUsername || b.buyer || null,
          state: b.state || 'MANUAL',
          chatId: b.chatId || null,
          dealId: b.dealId || null,
          platform: b.platform || 'playerok'
        }))
    : [];
  const sig = `${isOnline ? 1 : 0}|${JSON.stringify(compactBuyers)}`;
  if (sig === lastPublishedEpicStatusKey) return;
  lastPublishedEpicStatusKey = sig;
  chrome.storage.local.set({
    epicManagerStatus: {
      online: isOnline,
      updatedAt: Date.now(),
      activeBuyers: compactBuyers
    }
  }).catch(() => {});
}

const BG_BOT_SELF_PREFIXES = [
  'Hey there, thank you so much for your purchase',
  'Incorrect email. Please check',
  'Incorrect password. Please check',
  'An Epic Games 2FA verification code has been sent',
  'Invalid or expired code.',
  "I've sent a new 2FA verification code",
  'Please wait a moment — I am processing your top-up',
  'Your top-up is currently being processed',
  'Done ✅',
  'Неверная почта. Пожалуйста',
  'Неверный пароль. Пожалуйста',
  'Код подтверждения (2FA) от Epic Games отправлен',
  'Отправил новый код подтверждения (2FA)',
  'Неверный или устаревший код.',
  'Пожалуйста, подождите немного — я обрабатываю ваше пополнение',
  'Готово ✅'
];

function ensureAutoAuthInitialized() {
  if (autoAuthInitPromise) return autoAuthInitPromise;
  if (!chrome.storage?.local) {
    autoAuthInitPromise = Promise.resolve(autoAuthEnabledCache);
    return autoAuthInitPromise;
  }
  autoAuthInitPromise = chrome.storage.local
    .get('autoAuthEnabled')
    .then((stored) => {
      if (!autoAuthExplicitlySet) {
        autoAuthEnabledCache = Boolean(stored?.autoAuthEnabled);
        updateEpicWatchInterval();
      }
      return autoAuthEnabledCache;
    })
    .catch(() => autoAuthEnabledCache);
  return autoAuthInitPromise;
}

function ensureKeepaliveAlarm() {
  if (!chrome.alarms) return;
  chrome.alarms.get(COOKIE_KEEPALIVE_ALARM, (existing) => {
    if (!existing || existing.periodInMinutes !== COOKIE_KEEPALIVE_MINUTES) {
      chrome.alarms.create(COOKIE_KEEPALIVE_ALARM, {
        periodInMinutes: COOKIE_KEEPALIVE_MINUTES
      });
    }
  });
  chrome.alarms.get(EPIC_WATCH_ALARM, (existing) => {
    if (!existing || (existing.periodInMinutes !== 0.5 && existing.periodInMinutes !== 1)) {
      try {
        chrome.alarms.create(EPIC_WATCH_ALARM, { periodInMinutes: 0.5 });
      } catch {
        chrome.alarms.create(EPIC_WATCH_ALARM, { periodInMinutes: 1 });
      }
    }
  });
}

if (chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    ensureKeepaliveAlarm();
    syncEpicWatchAndPoll(false).catch(() => {});
    collectPlayerokCookieData()
      .then(({ count, hasNonAnalyticsCookie }) => {
        if (count > 0 && hasNonAnalyticsCookie) {
          return syncPlayerokCookiesToLedger(undefined, undefined, {
            auto: true,
            force: true,
            refreshFirst: true
          });
        }
      })
      .catch(() => {});
    syncU7buySessionToLedger(undefined, { auto: true, force: true }).catch(() => {});
    syncGameboostSessionToLedger(undefined, { auto: true, force: true }).catch(() => {});
  });
}

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureKeepaliveAlarm();
    ensureAutoAuthInitialized()
      .then(() => syncEpicWatchAndPoll(false))
      .catch(() => {});
  });
}

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === EPIC_WATCH_ALARM) {
      syncEpicWatchAndPoll(false).catch(() => {});
      return;
    }
    if (alarm?.name !== COOKIE_KEEPALIVE_ALARM) return;
    collectPlayerokCookieData()
      .then(({ count, hasNonAnalyticsCookie }) => {
        if (count > 0 && hasNonAnalyticsCookie) {
          return syncPlayerokCookiesToLedger(undefined, undefined, {
            auto: true,
            refreshFirst: true,
            forceRefresh: false
          });
        }
      })
      .catch(() => {});
    syncU7buySessionToLedger(undefined, { auto: true }).catch(() => {});
    syncGameboostSessionToLedger(undefined, { auto: true }).catch(() => {});
  });
}

if (chrome.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    const domain = String(changeInfo?.cookie?.domain || '')
      .replace(/^\.+/, '')
      .toLowerCase();
    if (changeInfo.removed && changeInfo.cause === 'overwrite') return;

    if (domain === 'playerok.com' || domain.endsWith('.playerok.com')) {
      if (cookieChangeDebounceTimer) {
        clearTimeout(cookieChangeDebounceTimer);
      }
      cookieChangeDebounceTimer = setTimeout(() => {
        cookieChangeDebounceTimer = null;
        syncPlayerokCookiesToLedger(undefined, undefined, { auto: true }).catch(() => {});
      }, 2000);
      return;
    }

    if (domain === 'u7buy.com' || domain.endsWith('.u7buy.com')) {
      if (u7buyCookieChangeDebounceTimer) {
        clearTimeout(u7buyCookieChangeDebounceTimer);
      }
      u7buyCookieChangeDebounceTimer = setTimeout(() => {
        u7buyCookieChangeDebounceTimer = null;
        syncU7buySessionToLedger(undefined, { auto: true }).catch(() => {});
      }, 2000);
      return;
    }

    if (domain === 'gameboost.com' || domain.endsWith('.gameboost.com')) {
      if (gbCookieChangeDebounceTimer) {
        clearTimeout(gbCookieChangeDebounceTimer);
      }
      gbCookieChangeDebounceTimer = setTimeout(() => {
        gbCookieChangeDebounceTimer = null;
        syncGameboostSessionToLedger(undefined, { auto: true }).catch(() => {});
      }, 2000);
    }
  });
}

ensureKeepaliveAlarm();
ensureAutoAuthInitialized()
  .then(() => syncEpicWatchAndPoll(false))
  .catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'LEDGER_PLAYEROK_PRESENCE_SCAN') {
    scanPlayerokPresence(message.buyerUsernames)
      .then(sendResponse)
      .catch((error) => {
        console.error('[Playerok Bridge] Could not check buyer presence:', error);
        sendResponse({ error: 'Could not check buyer presence.' });
      });
    return true;
  }
  if (message?.type === 'LEDGER_PLAYEROK_SEND_MESSAGES') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'Message requests are only accepted from the Ledger app.' });
      return false;
    }

    sendPlayerokMessages(message.recipients, message.message)
      .then(sendResponse)
      .catch((error) => {
        console.error('[Playerok Bridge] Could not send the selected messages:', error);
        sendResponse({ error: 'Could not start the Playerok message queue.' });
      });
    return true;
  }
  if (message?.type === 'LEDGER_PLAYEROK_SYNC_COOKIES') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'Cookie sync requests are only accepted from the Ledger app.' });
      return false;
    }

    const shouldRefresh = message.refreshFirst !== false;
    syncPlayerokCookiesToLedger(undefined, undefined, {
      force: true,
      refreshFirst: shouldRefresh,
      forceRefresh: shouldRefresh
    })
      .then(sendResponse)
      .catch((err) => {
        console.error('[Playerok Bridge] Could not sync cookies to Ledger:', err);
        sendResponse({ error: err.message || 'Failed to sync cookies to Ledger.' });
      });
    return true;
  }
  if (message?.type === 'SYNC_OFFERS_TO_LEDGER') {
    syncOffersToLedger(message.offers)
      .then(sendResponse)
      .catch((err) => {
        console.error('[Playerok Bridge] Could not sync offers to Ledger:', err);
        sendResponse({ error: 'Failed to sync offers to Ledger.' });
      });
    return true;
  }
  if (message?.type === 'SYNC_COOKIES_TO_LEDGER') {
    syncPlayerokCookiesToLedger(message.ordersQuery, message.ordersVariables, {
      force: true,
      refreshFirst: message.refreshFirst !== false,
      forceRefresh: true,
      tabId: sender.tab?.id
    })
      .then(sendResponse)
      .catch((err) => {
        console.error('[Playerok Bridge] Could not sync cookies to Ledger:', err);
        sendResponse({ error: err.message || 'Failed to sync cookies to Ledger.' });
      });
    return true;
  }
  if (message?.type === 'SYNC_CHATS_TO_LEDGER') {
    syncChatsToLedger(message.mappings)
      .then(sendResponse)
      .catch((err) => {
        console.error('[Playerok Bridge] Could not sync chat mappings to Ledger:', err);
        sendResponse({ error: err.message || 'Failed to sync chat mappings to Ledger.' });
      });
    return true;
  }
  if (message?.type === 'LEDGER_PLAYEROK_OFFERS_ACTION') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'Offer requests are only accepted from the Ledger app.' });
      return false;
    }

    handlePlayerokOffersAction(message.action, message.itemId)
      .then(sendResponse)
      .catch((error) => {
        console.error('[Playerok Bridge] Could not process offer request:', error);
        sendResponse({ error: 'Could not process the Playerok offer request.' });
      });
    return true;
  }
  if (message?.type === 'QUEUE_BUYER_IN_EPIC_MANAGER') {
    queueBuyerInEpicManager(message.context, sender.tab?.id)
      .then(sendResponse)
      .catch((err) => {
        sendResponse({ ok: false, error: err?.message || 'Could not reach epic_manager.py on 127.0.0.1:48123.' });
      });
    return true;
  }
  if (message?.type === 'SET_AUTO_AUTH') {
    setAutoAuthEnabled(message.enabled, { fromManager: message.fromManager === true })
      .then(sendResponse)
      .catch((err) => {
        sendResponse({ ok: false, error: err?.message || 'Failed to update Auto-Auth state.' });
      });
    return true;
  }
  if (message?.type === 'GET_EPIC_BRIDGE_STATUS') {
    syncEpicWatchAndPoll(true)
      .then(() => {
        sendResponse({
          ok: true,
          online: lastEpicManagerOnline,
          autoAuthEnabled: autoAuthEnabledCache,
          activeBuyers: activeEpicBuyersList
        });
      })
      .catch(() => {
        sendResponse({
          ok: true,
          online: lastEpicManagerOnline,
          autoAuthEnabled: autoAuthEnabledCache,
          activeBuyers: activeEpicBuyersList
        });
      });
    return true;
  }
  if (message?.type === 'PLAYEROK_LIVE_CHAT_MESSAGE') {
    forwardLiveChatMessageToEpicManager(message.message)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'SAVE_PLAYEROK_CHAT_META') {
    savePlayerokChatMeta(message.chatMessagesQuery, message.sellerIdentity)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'LEDGER_U7BUY_SYNC_SESSION') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'U7BUY session sync requests are only accepted from the Ledger app.' });
      return false;
    }
    syncU7buySessionToLedger(undefined, { force: true })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'U7BUY session sync failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_U7BUY_OFFERS_ACTION') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'U7BUY offer requests are only accepted from the Ledger app.' });
      return false;
    }
    handleU7buyOffersAction(message.action, message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err?.message || 'U7BUY offers request failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_U7BUY_SEND_MESSAGES') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'U7BUY message requests are only accepted from the Ledger app.' });
      return false;
    }
    sendU7buyMessagesFromLedger(message.recipients, message.message)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err?.message || 'U7BUY message queue failed.' }));
    return true;
  }
  if (message?.type === 'U7BUY_SESSION_CAPTURED') {
    syncU7buySessionToLedger(message.session, { auto: true })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to sync U7BUY session.' }));
    return true;
  }
  if (message?.type === 'U7BUY_ORDERS_CAPTURED') {
    processU7buyOrdersPayload(message.orders, sender.tab?.id, message.force === true)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to sync U7BUY orders.' }));
    return true;
  }
  if (message?.type === 'U7BUY_LIVE_CHAT_MESSAGE') {
    forwardLiveChatMessageToEpicManager(message.message)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'U7BUY_SYNC_ALL') {
    handleU7buySyncAll(sender.tab?.id)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'U7BUY sync failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_GAMEBOOST_SYNC_SESSION') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'GameBoost session sync requests are only accepted from the Ledger app.' });
      return false;
    }
    syncGameboostSessionToLedger(undefined, { force: true })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'GameBoost session sync failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_GAMEBOOST_SYNC_ORDER') {
    if (!isLedgerSender(sender)) {
      sendResponse({ ok: false, error: 'GameBoost order sync requests are only accepted from the Ledger app.' });
      return false;
    }
    handleGameboostSyncOrder(message.orderId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'GameBoost order sync failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_GAMEBOOST_SYNC_ORDERS') {
    if (!isLedgerSender(sender)) {
      sendResponse({ ok: false, error: 'GameBoost orders sync requests are only accepted from the Ledger app.' });
      return false;
    }
    handleGameboostSyncOrders()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'GameBoost orders sync failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_GAMEBOOST_COMPLETE_SALE') {
    if (!isLedgerSender(sender)) {
      sendResponse({ ok: false, error: 'GameBoost completion requests are only accepted from the Ledger app.' });
      return false;
    }
    handleGameboostCompleteSale(message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'GameBoost completion failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_GAMEBOOST_OFFERS_ACTION') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'GameBoost offer requests are only accepted from the Ledger app.' });
      return false;
    }
    handleGameboostOffersAction(message.action, message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err?.message || 'GameBoost offers request failed.' }));
    return true;
  }
  if (message?.type === 'LEDGER_GAMEBOOST_SEND_MESSAGES') {
    if (!isLedgerSender(sender)) {
      sendResponse({ error: 'GameBoost message requests are only accepted from the Ledger app.' });
      return false;
    }
    sendGameboostMessagesFromLedger(message.recipients, message.message)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err?.message || 'GameBoost message queue failed.' }));
    return true;
  }
  if (message?.type === 'GAMEBOOST_SESSION_CAPTURED') {
    syncGameboostSessionToLedger(message.session, { auto: true })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to sync GameBoost session.' }));
    return true;
  }
  if (message?.type === 'GAMEBOOST_ORDERS_CAPTURED') {
    processGameboostOrdersPayload(message.orders, sender.tab?.id, message.force === true, message.eurToUsdRate)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to sync GameBoost orders.' }));
    return true;
  }
  if (message?.type === 'GAMEBOOST_LIVE_CHAT_MESSAGE') {
    forwardLiveChatMessageToEpicManager(message.message)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'GAMEBOOST_SYNC_ALL') {
    handleGameboostSyncAll(sender.tab?.id)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'GameBoost sync failed.' }));
    return true;
  }
  if (message?.type !== 'NEW_PLAYEROK_PAYLOAD') return false;

  processDealsPayload(message.data, sender.tab?.id, message.force === true)
    .then(sendResponse)
    .catch((error) => {
      console.error('[Playerok Bridge] Could not process order batch:', error);
      sendResponse({ accepted: 0, repaired: 0, alreadyLogged: 0, missingCostPreset: 0, skipped: 0, failed: 0, error: 'Order batch processing failed' });
    });
  return true;
});

function isLedgerSender(sender) {
  try {
    const url = new URL(sender.url || sender.tab?.url || '');
    return ['ledger-one-gules.vercel.app', 'localhost', '127.0.0.1'].includes(url.hostname);
  } catch {
    return false;
  }
}

async function handlePlayerokOffersAction(action, itemId) {
  if (!['detect', 'republish', 'discontinue'].includes(action)) {
    return { error: 'Unsupported Playerok offer action.' };
  }
  if (
    action !== 'detect' &&
    (typeof itemId !== 'string' || !/^[0-9a-zA-Z-]{8,64}$/.test(itemId))
  ) {
    return { error: 'Invalid Playerok offer ID.' };
  }

  const allPlayerokTabs = await chrome.tabs.query({
    url: ['*://playerok.com/*', '*://*.playerok.com/*']
  });
  const tab = allPlayerokTabs.find((candidate) => candidate.active && /profile|products|sell/i.test(candidate.url || '')) ||
    allPlayerokTabs.find((candidate) => /profile.*products|products/i.test(candidate.url || '')) ||
    allPlayerokTabs.find((candidate) => /profile/i.test(candidate.url || '')) ||
    allPlayerokTabs.find((candidate) => candidate.active) ||
    allPlayerokTabs[0];
  if (!tab?.id) {
    return { error: 'Open your Playerok seller products page in a browser tab first.' };
  }

  try {
    return await chrome.tabs.sendMessage(tab.id, {
      type: 'LEDGER_PLAYEROK_OFFERS_ACTION',
      requestId: crypto.randomUUID(),
      action,
      itemId: action === 'detect' ? undefined : itemId
    });
  } catch (error) {
    console.warn('[Playerok Bridge] Could not reach the Playerok seller page:', error);
    return { error: 'Reload the Playerok seller products page and try again.' };
  }
}

async function scanPlayerokPresence(buyerUsernames) {
  if (
    !Array.isArray(buyerUsernames) ||
    buyerUsernames.length === 0 ||
    buyerUsernames.length > 50 ||
    buyerUsernames.some((username) => typeof username !== 'string' || !username.trim())
  ) {
    return { error: 'Select between 1 and 50 orders with buyer usernames.' };
  }

  const chatTabs = await chrome.tabs.query({
    url: ['*://playerok.com/chats*', '*://*.playerok.com/chats*']
  });
  const chatTab = chatTabs.find((tab) => tab.active) || chatTabs[0];
  if (!chatTab?.id) {
    return { error: 'Open Playerok Chats in a tab, then check the selected orders again.' };
  }

  try {
    return await chrome.tabs.sendMessage(chatTab.id, {
      type: 'SCAN_PLAYEROK_PRESENCE',
      buyerUsernames
    });
  } catch (error) {
    console.warn('[Playerok Bridge] Could not read the Playerok Chats tab:', error);
    return { error: 'Could not read Playerok Chats. Reload that tab and try again.' };
  }
}

async function sendPlayerokMessages(recipients, message) {
  if (
    activeMessageBatch ||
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
    typeof message !== 'string' ||
    !message.trim() ||
    message.length > 2000
  ) {
    if (activeMessageBatch) return { error: 'Another message batch is already running.' };
    return { error: 'Select 1–10 buyers and enter a message of at most 2,000 characters.' };
  }

  const normalizedUsernames = recipients.map((recipient) => recipient.buyerUsername.trim().replace(/\s+/g, ' ').toLowerCase());
  if (new Set(normalizedUsernames).size !== recipients.length) {
    return { error: 'Duplicate buyers were included. Refresh the selection and try again.' };
  }
  const orderIds = recipients.map((recipient) => recipient.orderId.trim());
  if (new Set(orderIds).size !== orderIds.length) {
    return { error: 'Duplicate order IDs were included. Refresh the selection and try again.' };
  }

  activeMessageBatch = true;
  try {
    const chatTabs = await chrome.tabs.query({
      url: ['*://playerok.com/chats*', '*://*.playerok.com/chats*']
    });
    const chatTab = chatTabs.find((tab) => tab.active) || chatTabs[0];
    if (!chatTab?.id) {
      return { error: 'Open Playerok Chats in a tab before sending the selected messages.' };
    }

    await chrome.tabs.update(chatTab.id, { active: true });
    return await chrome.tabs.sendMessage(chatTab.id, {
      type: 'SEND_PLAYEROK_MESSAGES',
      recipients,
      message
    });
  } catch (error) {
    console.warn('[Playerok Bridge] Could not reach the Playerok Chats tab:', error);
    return { error: 'Could not reach Playerok Chats. Reload that tab and try again.' };
  } finally {
    activeMessageBatch = false;
  }
}

async function setAutoAuthEnabled(enabled, options = {}) {
  const next = Boolean(enabled);
  autoAuthExplicitlySet = true;
  autoAuthEnabledCache = next;
  if (chrome.storage?.local) {
    if (next) {
      autoAuthAttempts.clear();
      const stored = await chrome.storage.local.get(['loggedDeals', 'loggedU7buyOrders', 'loggedGameboostOrders', 'autoAuthKnownDeals']);
      const known =
        stored.autoAuthKnownDeals && typeof stored.autoAuthKnownDeals === 'object'
          ? { ...stored.autoAuthKnownDeals }
          : {};
      const now = Date.now();
      for (const dealId of Object.keys(stored.loggedDeals || {})) {
        if (dealId && !known[dealId]) {
          known[dealId] = now;
        }
      }
      for (const oid of Object.keys(stored.loggedU7buyOrders || {})) {
        if (oid && !known[`u7buy:${oid}`]) {
          known[`u7buy:${oid}`] = now;
        }
      }
      for (const oid of Object.keys(stored.loggedGameboostOrders || {})) {
        if (oid && !known[`gameboost:${oid}`]) {
          known[`gameboost:${oid}`] = now;
        }
      }
      await chrome.storage.local.set({
        autoAuthEnabled: true,
        autoAuthEnabledAt: now,
        autoAuthKnownDeals: known
      });
    } else {
      await chrome.storage.local.set({ autoAuthEnabled: false });
    }
  }
  updateEpicWatchInterval();
  if (!options.fromManager) {
    callEpicManager('/api/auto-auth-state', {
      method: 'POST',
      body: { enabled: autoAuthEnabledCache }
    }).catch(() => {});
  }
  return { ok: true, enabled: autoAuthEnabledCache };
}

async function maybeAutoAuthenticateDeals(deals, tabId) {
  if (!Array.isArray(deals) || deals.length === 0) return;
  const stored = await chrome.storage.local.get([
    'autoAuthEnabled',
    'autoAuthEnabledAt',
    'autoAuthedDeals',
    'autoAuthKnownDeals'
  ]);
  autoAuthEnabledCache = Boolean(stored.autoAuthEnabled);
  if (!stored.autoAuthEnabled) return;
  const enabledAt = Number(stored.autoAuthEnabledAt) || Date.now();
  const done = stored.autoAuthedDeals && typeof stored.autoAuthedDeals === 'object' ? stored.autoAuthedDeals : {};
  const known = stored.autoAuthKnownDeals && typeof stored.autoAuthKnownDeals === 'object' ? stored.autoAuthKnownDeals : {};
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const now = Date.now();

  for (const deal of deals) {
    const dealId = deal?.id ? String(deal.id) : '';
    if (!dealId || done[dealId] || known[dealId] || autoAuthInFlight.has(dealId)) continue;
    if (deal?.hasRealTimestamp === false) continue;
    if (!AUTO_AUTH_STATUSES.has(String(deal.status || '').toUpperCase())) continue;
    const chatId = typeof deal.chatId === 'string' ? deal.chatId.trim() : '';
    const buyer = typeof deal.buyerUsername === 'string' ? deal.buyerUsername.trim() : '';
    if (!uuidRe.test(chatId) || !buyer || buyer.toLowerCase() === 'buyer') continue;

    const alreadyOpen = activeEpicBuyersList.some((active) => {
      if (!active) return false;
      if (active.dealId && String(active.dealId).toLowerCase() === dealId.toLowerCase()) return true;
      if (active.chatId && String(active.chatId).toLowerCase() === chatId.toLowerCase()) return true;
      const activeUser = String(active.buyerUsername || active.buyer || '').trim().toLowerCase();
      return Boolean(activeUser && activeUser === buyer.toLowerCase());
    });
    if (alreadyOpen) continue;

    const createdMs = Date.parse(deal.timestamp || '');
    if (!Number.isFinite(createdMs) || createdMs < enabledAt - AUTO_AUTH_BACKDATE_GRACE_MS) continue;

    const attempt = autoAuthAttempts.get(dealId) || { count: 0, lastAt: 0 };
    if (attempt.count >= AUTO_AUTH_MAX_ATTEMPTS || now - attempt.lastAt < AUTO_AUTH_RETRY_MS) continue;
    autoAuthAttempts.set(dealId, { count: attempt.count + 1, lastAt: now });

    autoAuthInFlight.add(dealId);
    autoAuthSerialChain = autoAuthSerialChain
      .then(async () => {
        try {
          await autoAuthenticateDeal(deal, chatId, buyer, tabId);
        } catch (err) {
          console.warn('[Playerok Bridge] Auto-authenticate failed:', err);
        } finally {
          autoAuthInFlight.delete(dealId);
        }
        await new Promise((r) => setTimeout(r, AUTO_AUTH_STAGGER_MS));
      })
      .catch(() => {
        autoAuthInFlight.delete(dealId);
      });
  }
}

async function autoAuthenticateDeal(deal, chatId, buyer, preferredTabId) {
  const tabs = await getCandidatePlayerokTabs(preferredTabId);
  let context = null;
  let usedTabId = null;
  for (const tab of tabs) {
    try {
      const ctx = await chrome.tabs.sendMessage(tab.id, {
        type: 'EXTRACT_EPIC_QUEUE_CONTEXT',
        chatId,
        dealId: String(deal.id),
        buyerUsernameHint: buyer
      });
      if (ctx && !ctx.error) {
        context = ctx;
        usedTabId = tab.id;
        break;
      }
    } catch {}
  }
  if (!context) return false;

  context.chatId = context.chatId || chatId;
  context.dealId = context.dealId || String(deal.id);
  if (!context.buyerUsername || String(context.buyerUsername).toLowerCase() === 'buyer') {
    context.buyerUsername = buyer;
  }

  const res = await queueBuyerInEpicManager(context, usedTabId);
  if (!res?.ok) return false;

  const { autoAuthedDeals = {} } = await chrome.storage.local.get('autoAuthedDeals');
  autoAuthedDeals[String(deal.id)] = Date.now();
  const keys = Object.keys(autoAuthedDeals);
  if (keys.length > AUTO_AUTH_MAX_REMEMBERED) {
    keys
      .sort((a, b) => autoAuthedDeals[a] - autoAuthedDeals[b])
      .slice(0, keys.length - AUTO_AUTH_MAX_REMEMBERED)
      .forEach((k) => delete autoAuthedDeals[k]);
  }
  await chrome.storage.local.set({ autoAuthedDeals });
  console.log('[Playerok Bridge] Auto-authenticate started for buyer', buyer);
  return true;
}

async function processDealsPayload(deals, tabId, forceSync) {
  if (!Array.isArray(deals)) {
    return { accepted: 0, alreadyLogged: 0, missingCostPreset: 0, skipped: 0, failed: 0, error: 'Invalid order batch' };
  }

  maybeAutoAuthenticateDeals(deals, tabId).catch(() => {});

  const { loggedDeals = {} } = await chrome.storage.local.get('loggedDeals');
  const result = { accepted: 0, repaired: 0, alreadyLogged: 0, missingCostPreset: 0, skipped: 0, failed: 0 };
  const batchIds = new Set();
  const pendingDeals = [];

  for (const deal of deals) {
    if (!deal.id) {
      result.failed += 1;
      console.error('[Playerok Bridge] Skipping malformed order without an ID');
      continue;
    }
    const isCompleteDeal =
      deal.status === 'REFUNDED' ||
      Boolean(deal.itemTitle && deal.itemTitle !== 'Playerok Order' && Number(deal.price) > 0);
    const hasValidChat =
      typeof deal.chatId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deal.chatId.trim());
    const hasValidBuyer = Boolean(
      typeof deal.buyerUsername === 'string' &&
      deal.buyerUsername.trim() &&
      deal.buyerUsername.trim().toLowerCase() !== 'buyer'
    );
    const cacheState = `${deal.status}:${isCompleteDeal ? 'complete' : 'partial'}:${hasValidChat ? 'chat' : 'nochat'}:${hasValidBuyer ? 'buyer' : 'nobuyer'}`;
    const lastLoggedState = loggedDeals[deal.id];
    const alreadyComplete = lastLoggedState === `${deal.status}:complete:chat:buyer`;
    const samePartial =
      lastLoggedState === cacheState ||
      (!isCompleteDeal && !hasValidChat && !hasValidBuyer && (lastLoggedState === `${deal.status}:partial` || lastLoggedState === deal.status));

    if ((!forceSync && (alreadyComplete || samePartial)) || batchIds.has(deal.id) || inFlightDealIds.has(deal.id)) {
      result.skipped += 1;
      continue;
    }

    batchIds.add(deal.id);
    inFlightDealIds.add(deal.id);
    pendingDeals.push({ deal, cacheState });
  }

  let nextDealIndex = 0;
  const workerCount = Math.min(MAX_CONCURRENT_WEBHOOKS, pendingDeals.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextDealIndex < pendingDeals.length) {
      const { deal, cacheState } = pendingDeals[nextDealIndex++];
      try {
        const res = await fetch(LEDGER_WEBHOOK_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-secret': WEBHOOK_SECRET
          },
          body: JSON.stringify({
            source: 'playerok',
            orderId: String(deal.id),
            status: deal.status,
            itemTitle: deal.itemTitle,
            price: deal.price,
            currency: deal.currency || 'RUB',
            buyerUsername: deal.buyerUsername,
            chatId: deal.chatId || null,
            timestamp: deal.timestamp
          })
        });

        if (!res.ok) {
          result.failed += 1;
          console.error('[Playerok Bridge] Webhook error:', res.status, await res.text());
          continue;
        }

        const webhookResult = await res.json();
        loggedDeals[deal.id] = cacheState;
        await persistLoggedDeals(loggedDeals);
        if (webhookResult.skipped) {
          result.skipped += 1;
        } else {
          result.accepted += 1;
          if (webhookResult.repaired) result.repaired += 1;
        }

        if (webhookResult.alreadyLogged) result.alreadyLogged += 1;
        if (webhookResult.costPresetMatched === false) result.missingCostPreset += 1;
        if (webhookResult.authLink && tabId) {
          chrome.tabs.sendMessage(tabId, {
            type: 'AUTH_LINK_READY',
            orderId: deal.id,
            authLink: webhookResult.authLink,
            itemTitle: deal.itemTitle
          }).catch((error) => {
            console.warn('[Playerok Bridge] Could not show the auth link notification:', error);
          });
        }
      } catch (error) {
        result.failed += 1;
        console.error('[Playerok Bridge] Fetch failed:', error);
      } finally {
        inFlightDealIds.delete(deal.id);
      }
    }
  });

  await Promise.all(workers);
  if (result.accepted > 0 || result.repaired > 0 || result.alreadyLogged > 0) {
    syncPlayerokCookiesToLedger(undefined, undefined, { auto: true }).catch(() => {});
  }
  return result;
}

function persistLoggedDeals(loggedDeals) {
  const write = storageWriteQueue.then(() => chrome.storage.local.set({ loggedDeals }));
  storageWriteQueue = write.catch((error) => {
    console.error('[Playerok Bridge] Could not save the order sync state:', error);
  });
  return write;
}

async function getLedgerBaseUrl() {
  const prodTabs = await chrome.tabs.query({
    url: ['https://ledger-one-gules.vercel.app/*']
  });
  if (prodTabs[0]?.url) {
    return new URL(prodTabs[0].url).origin;
  }
  const localTabs = await chrome.tabs.query({
    url: ['http://localhost/*', 'http://127.0.0.1/*']
  });
  const ledgerLocalTab = localTabs.find((tab) => /ledger/i.test(tab.title || ''));
  if (ledgerLocalTab?.url) {
    return new URL(ledgerLocalTab.url).origin;
  }
  return 'https://ledger-one-gules.vercel.app';
}

async function syncOffersToLedger(offers) {
  if (!Array.isArray(offers) || offers.length === 0) return { count: 0 };
  const baseUrl = await getLedgerBaseUrl();
  const targetUrl = `${baseUrl}/api/offers/batch`;

  const response = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    credentials: 'include',
    body: JSON.stringify({
      operations: offers.map((offer) => ({
        action: 'upsert',
        offer: { ...offer, syncStatus: 'SYNCED' }
      }))
    })
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Ledger error (HTTP ${response.status}): ${errorText.slice(0, 200)}`);
  }
  syncPlayerokCookiesToLedger(undefined, undefined, { auto: true }).catch(() => {});
  return { success: true, count: offers.length };
}

async function collectPlayerokCookieData() {
  const [graphqlCookies, rootCookies, authRefreshCookies] = await Promise.all([
    chrome.cookies.getAll({ url: 'https://playerok.com/graphql' }),
    chrome.cookies.getAll({ url: 'https://playerok.com/' }),
    chrome.cookies.getAll({ url: 'https://sapi.playerok.com/auth/v1/auth/refresh' })
  ]);

  const nowMs = Date.now();
  const mainByName = new Map();
  const authByName = new Map();

  for (const cookie of [...rootCookies, ...graphqlCookies]) {
    if (!cookie?.name || !cookie?.value) continue;
    if (cookie.expirationDate && cookie.expirationDate * 1000 <= nowMs) continue;
    mainByName.set(cookie.name, cookie.value);
  }

  for (const cookie of authRefreshCookies) {
    if (!cookie?.name || !cookie?.value) continue;
    if (cookie.expirationDate && cookie.expirationDate * 1000 <= nowMs) continue;
    authByName.set(cookie.name, cookie.value);
  }

  const mainEntries = Array.from(mainByName.entries()).sort(([a], [b]) => a.localeCompare(b));
  const authEntries = Array.from(authByName.entries()).sort(([a], [b]) => a.localeCompare(b));
  const cookieString = mainEntries.map(([name, value]) => `${name}=${value}`).join('; ');
  const authCookieString = authEntries.map(([name, value]) => `${name}=${value}`).join('; ');

  const uniqueNames = new Set([...mainByName.keys(), ...authByName.keys()]);
  const hasNonAnalyticsCookie = Array.from(uniqueNames).some((name) => !ANALYTICS_COOKIE_PATTERN.test(name));

  return {
    cookieString,
    authCookieString,
    combinedCacheKey: `${cookieString}\n${authCookieString}`,
    count: uniqueNames.size,
    hasNonAnalyticsCookie
  };
}

async function refreshPlayerokCookiesInBrowser(options = {}) {
  try {
    if (!options.forceRefresh) {
      const { lastAccessExpiresAt } = await chrome.storage.local.get('lastAccessExpiresAt');
      if (
        typeof lastAccessExpiresAt === 'number' &&
        Number.isFinite(lastAccessExpiresAt) &&
        lastAccessExpiresAt - Date.now() > 4 * 60 * 1000
      ) {
        return { ok: true, skipped: true };
      }
    }

    const playerokTabs = await chrome.tabs.query({
      url: ['https://playerok.com/*']
    });
    const candidates = [];
    const seenIds = new Set();

    if (typeof options.tabId === 'number') {
      const senderTab = playerokTabs.find((tab) => tab.id === options.tabId);
      if (senderTab?.id !== undefined) {
        seenIds.add(senderTab.id);
        candidates.push(senderTab);
      }
    }
    for (const tab of playerokTabs) {
      if (tab.id !== undefined && tab.active && !seenIds.has(tab.id)) {
        seenIds.add(tab.id);
        candidates.push(tab);
      }
    }
    for (const tab of playerokTabs) {
      if (tab.id !== undefined && !seenIds.has(tab.id)) {
        seenIds.add(tab.id);
        candidates.push(tab);
      }
    }

    for (const tab of candidates) {
      try {
        const res = await chrome.tabs.sendMessage(tab.id, {
          type: 'REFRESH_PLAYEROK_SESSION',
          requestId: crypto.randomUUID(),
          forceRefresh: options.forceRefresh === true
        });
        if (typeof res?.accessExpiresAt === 'number' && Number.isFinite(res.accessExpiresAt)) {
          await chrome.storage.local.set({ lastAccessExpiresAt: res.accessExpiresAt });
        }
        if (res && typeof res === 'object') {
          return res;
        }
      } catch {
        // Tab might not be ready yet; try the next Playerok tab.
      }
    }

    return { ok: false, reason: 'no_reachable_playerok_tab' };
  } catch {
    return { ok: false, reason: 'refresh_error' };
  }
}

async function runCookieSync(ordersQuery, ordersVariables, options = {}) {
  if (options.refreshFirst) {
    await refreshPlayerokCookiesInBrowser({
      forceRefresh: options.forceRefresh === true,
      tabId: options.tabId
    });
  }

  const {
    cookieString,
    authCookieString,
    combinedCacheKey,
    count,
    hasNonAnalyticsCookie
  } = await collectPlayerokCookieData();
  if (count === 0 || !cookieString) {
    if (options.auto) return { skipped: true };
    return { error: 'No Playerok cookies found in Chrome. Make sure you are logged in to Playerok.' };
  }

  if (options.auto && !hasNonAnalyticsCookie) {
    return { skipped: true };
  }

  const trimmedQuery = typeof ordersQuery === 'string' && ordersQuery.trim() ? ordersQuery.trim() : undefined;
  const trimmedVars =
    typeof ordersVariables === 'string' && ordersVariables.trim() ? ordersVariables.trim() : undefined;

  if (options.auto && !options.force && !trimmedQuery) {
    const { lastSyncedCookieString, lastSyncedCookieAt } = await chrome.storage.local.get([
      'lastSyncedCookieString',
      'lastSyncedCookieAt'
    ]);
    if (
      lastSyncedCookieString === combinedCacheKey &&
      typeof lastSyncedCookieAt === 'number' &&
      Date.now() - lastSyncedCookieAt < COOKIE_REFRESH_SKIP_MS
    ) {
      return {
        success: true,
        skipped: true,
        count,
        updatedAt: new Date(lastSyncedCookieAt).toISOString()
      };
    }
  }

  const baseUrl = await getLedgerBaseUrl();
  const targetUrl = `${baseUrl}/api/playerok/session`;

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({
      cookies: cookieString,
      authCookies: authCookieString || undefined,
      userAgent: navigator.userAgent,
      ordersQuery: trimmedQuery,
      ordersVariables: trimmedVars
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    return { error: `Ledger error (HTTP ${res.status}): ${errText.slice(0, 200)}` };
  }

  const data = await res.json();
  await chrome.storage.local.set({
    lastSyncedCookieString: combinedCacheKey,
    lastSyncedCookieAt: Date.now()
  });

  return {
    success: true,
    count,
    hasAuthCookies: Boolean(data.hasAuthCookies ?? authCookieString),
    hasOrdersQuery: Boolean(data.hasOrdersQuery ?? trimmedQuery),
    updatedAt: data.updatedAt
  };
}

async function syncPlayerokCookiesToLedger(ordersQuery, ordersVariables, options = {}) {
  const hasExplicitQuery = typeof ordersQuery === 'string' && ordersQuery.trim().length > 0;
  if (inFlightCookieSync) {
    if (!options.force && !options.forceRefresh && !hasExplicitQuery) {
      return inFlightCookieSync;
    }
    await inFlightCookieSync.catch(() => {});
  }

  const syncPromise = (async () => {
    try {
      return await runCookieSync(ordersQuery, ordersVariables, options);
    } catch (err) {
      return { error: err.message || 'Failed to sync cookies to Ledger.' };
    } finally {
      if (inFlightCookieSync === syncPromise) {
        inFlightCookieSync = null;
      }
    }
  })();

  inFlightCookieSync = syncPromise;
  return syncPromise;
}

async function syncChatsToLedger(mappings) {
  if (!Array.isArray(mappings) || mappings.length === 0) return { updated: 0 };
  const baseUrl = await getLedgerBaseUrl();
  const targetUrl = `${baseUrl}/api/playerok/chats`;

  const response = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({ mappings })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Ledger error (HTTP ${response.status}): ${errorText.slice(0, 200)}`);
  }
  return await response.json();
}

async function callEpicManager(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 4000);
  try {
    const resp = await fetch(`${EPIC_MANAGER_URL}${path}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Epic-Manager-Token': EPIC_MANAGER_TOKEN
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal
    });
    const data = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, data };
  } finally {
    clearTimeout(timeout);
  }
}

async function getCandidatePlayerokTabs(preferredTabId = null) {
  const tabs = await chrome.tabs.query({
    url: ['*://playerok.com/*', '*://*.playerok.com/*']
  });
  const ordered = [];
  const seen = new Set();
  const pushTab = (tab) => {
    if (tab && tab.id !== undefined && !seen.has(tab.id)) {
      seen.add(tab.id);
      ordered.push(tab);
    }
  };
  if (typeof preferredTabId === 'number') {
    pushTab(tabs.find((t) => t.id === preferredTabId));
  }
  tabs.filter((t) => t.active && /\/chats/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/chats/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active).forEach(pushTab);
  tabs.forEach(pushTab);
  return ordered;
}

async function getBestPlayerokTab(preferredTabId = null) {
  const tabs = await getCandidatePlayerokTabs(preferredTabId);
  return tabs[0] || null;
}

function updateEpicWatchInterval() {
  const shouldWatch =
    watchedChatsById.size > 0 ||
    activeEpicBuyersCount > 0 ||
    hasPendingEpicWork ||
    autoAuthEnabledCache;
  if (shouldWatch && !epicWatchTimer) {
    epicWatchTimer = setInterval(() => {
      syncEpicWatchAndPoll(false).catch(() => {});
    }, 1000);
  } else if (!shouldWatch && epicWatchTimer) {
    clearInterval(epicWatchTimer);
    epicWatchTimer = null;
  }
}

async function loadPlayerokChatMeta() {
  if (cachedChatMessagesQuery?.query || cachedSellerIdentity?.id || cachedSellerIdentity?.username) {
    return { chatMessagesQuery: cachedChatMessagesQuery, sellerIdentity: cachedSellerIdentity };
  }
  try {
    const stored = await chrome.storage.local.get(['pkChatMessagesQuery', 'pkSellerIdentity']);
    if (stored?.pkChatMessagesQuery?.query) {
      cachedChatMessagesQuery = stored.pkChatMessagesQuery;
    }
    if (stored?.pkSellerIdentity) {
      cachedSellerIdentity = {
        id: stored.pkSellerIdentity.id || null,
        username: stored.pkSellerIdentity.username || null
      };
    }
  } catch {}
  return { chatMessagesQuery: cachedChatMessagesQuery, sellerIdentity: cachedSellerIdentity };
}

async function savePlayerokChatMeta(chatMessagesQuery, sellerIdentity) {
  const toSet = {};
  if (chatMessagesQuery?.query) {
    cachedChatMessagesQuery = chatMessagesQuery;
    toSet.pkChatMessagesQuery = chatMessagesQuery;
  }
  if (sellerIdentity && (sellerIdentity.id || sellerIdentity.username)) {
    cachedSellerIdentity = {
      id: sellerIdentity.id || cachedSellerIdentity.id || null,
      username: sellerIdentity.username || cachedSellerIdentity.username || null
    };
    toSet.pkSellerIdentity = cachedSellerIdentity;
  }
  if (Object.keys(toSet).length > 0 && chrome.storage?.local) {
    await chrome.storage.local.set(toSet).catch(() => {});
  }
}

function bgReplaceUuidInVars(obj, targetUuid) {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((item) => bgReplaceUuidInVars(item, targetUuid));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if ((k === 'chatId' || k === 'id') && typeof v === 'string' && uuidRe.test(v.trim())) {
      out[k] = targetUuid;
    } else if (v && typeof v === 'object') {
      out[k] = bgReplaceUuidInVars(v, targetUuid);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function bgParseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

const BG_MUSTACHE_EVENT_RE = /^\{\{\s*[A-Za-z0-9_.\-]+\s*\}\}$/;
const BG_SYSTEM_EVENT_PREFIX_RE = /^(?:item|deal|order|chat|payment|review|feedback|problem|dispute|arbitrage|obtaining|system|notification|support)_[a-z][a-z_]+$/i;
const BG_SYSTEM_EVENT_CODES = new Set([
  'item_paid', 'item_sent', 'item_confirmed', 'item_completed', 'item_refunded',
  'item_canceled', 'item_cancelled', 'item_created', 'item_deleted',
  'deal_created', 'deal_paid', 'deal_sent', 'deal_confirmed', 'deal_completed',
  'deal_refunded', 'deal_canceled', 'deal_cancelled', 'deal_rolled_back',
  'deal_has_problem', 'deal_problem', 'deal_dispute',
  'order_paid', 'order_created', 'order_confirmed', 'order_completed',
  'order_refunded', 'order_canceled', 'order_cancelled',
  'problem_created', 'problem_resolved', 'review_created', 'feedback_created',
  'payment_success', 'payment_failed', 'arbitrage_started', 'arbitrage_resolved',
  'chat_created', 'support_joined', 'auto_response', 'system_message'
]);

function bgIsPlayerokSystemEventText(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (BG_MUSTACHE_EVENT_RE.test(trimmed)) return true;
  let unwrapped = trimmed;
  for (let i = 0; i < 4 && unwrapped.length >= 2 && unwrapped.startsWith('{') && unwrapped.endsWith('}'); i++) {
    unwrapped = unwrapped.slice(1, -1).trim();
  }
  const low = unwrapped.replace(/[.,!?:;]+$/, '').toLowerCase();
  return Boolean(low && (BG_SYSTEM_EVENT_CODES.has(low) || BG_SYSTEM_EVENT_PREFIX_RE.test(low)));
}

function extractMessagesFromGraphqlData(data, targetChatId, sellerIdentity) {
  const cleanId = String(targetChatId || '').trim().toLowerCase();
  const byId = new Map();
  const seen = new WeakSet();
  const sellerId = sellerIdentity?.id ? String(sellerIdentity.id) : null;
  const sellerUser = sellerIdentity?.username ? String(sellerIdentity.username).trim().toLowerCase() : null;

  function walk(node) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const rawText =
      typeof node.text === 'string'
        ? node.text
        : typeof node.message === 'string'
          ? node.message
          : typeof node.body === 'string'
            ? node.body
            : typeof node.content === 'string'
              ? node.content
              : '';
    const text = rawText.trim();
    const looksLikeMsg =
      Boolean(text) &&
      (node.__typename === 'ChatMessage' ||
        ((node.user || node.sender || node.author || node.userId || node.senderId || node.createdAt || node.created_at) &&
          node.__typename !== 'Item' &&
          node.__typename !== 'ItemDeal' &&
          !node.price &&
          !node.obtainingFields));

    if (looksLikeMsg) {
      const isSystemMsg =
        node.isSystem === true ||
        node.isAutoResponse === true ||
        /^(?:SYSTEM|SERVICE)$/i.test(String(node.type || '')) ||
        bgIsPlayerokSystemEventText(text);
      const msgChatId = String(node.chatId || node.chat?.id || targetChatId || '').trim().toLowerCase();
      if (!isSystemMsg && (!cleanId || !msgChatId || msgChatId === cleanId)) {
        const senderObj = node.user || node.sender || node.author || node.from || {};
        const senderId = senderObj?.id || node.userId || node.senderId || node.authorId || null;
        const senderUsername = senderObj?.username || senderObj?.name || node.senderUsername || null;
        const normSenderUser = senderUsername ? String(senderUsername).trim().toLowerCase() : null;
        const isSelf =
          BG_BOT_SELF_PREFIXES.some((prefix) => text.startsWith(prefix)) ||
          Boolean(sellerId && senderId && String(senderId) === sellerId) ||
          Boolean(sellerUser && normSenderUser && normSenderUser === sellerUser) ||
          node.isMy === true ||
          node.isOwn === true ||
          node.isFromMe === true;
        const createdAtMs = bgParseTimestampMs(node.createdAt || node.created_at || node.timestamp);
        const msgId = node.id ? String(node.id).trim() : `${cleanId}:${createdAtMs}:${text.slice(0, 64)}`;
        byId.set(msgId, {
          id: msgId,
          chatId: targetChatId,
          text,
          senderId: senderId ? String(senderId) : null,
          senderUsername: senderUsername ? String(senderUsername).trim() : null,
          isFromBuyer: !isSelf,
          createdAtMs
        });
      }
    }

    for (const child of Object.values(node)) {
      if (child && typeof child === 'object') walk(child);
    }
  }

  walk(data);
  return Array.from(byId.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
}

async function sendPlayerokMessageDirectlyFromBg(chatId, text) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId || !text) return { success: false };
  const mutation = `
    mutation createChatMessage($input: CreateChatMessageInput!) {
      createChatMessage(input: $input) {
        id
        text
        createdAt
        __typename
      }
    }
  `;
  try {
    const resp = await fetch('https://playerok.com/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: {
        accept: '*/*',
        'content-type': 'application/json',
        'apollo-require-preflight': 'true',
        'apollographql-client-name': 'web',
        'x-gql-op': 'createChatMessage',
        'x-gql-path': `/chats/${encodeURIComponent(cleanChatId)}`,
        'x-timezone-offset': String(new Date().getTimezoneOffset())
      },
      body: JSON.stringify({
        operationName: 'createChatMessage',
        variables: { input: { chatId: cleanChatId, text } },
        query: mutation
      })
    });
    if (!resp.ok) return { success: false };
    const result = await resp.json().catch(() => null);
    if (result?.errors?.length || !result?.data?.createChatMessage?.id) {
      return { success: false };
    }
    return { success: true, data: result.data.createChatMessage };
  } catch {
    return { success: false };
  }
}

async function pollPlayerokChatMessagesDirectlyFromBg(chatId) {
  const cleanId = String(chatId || '').trim();
  if (!cleanId) return { ok: false, messages: [] };
  const { chatMessagesQuery, sellerIdentity } = await loadPlayerokChatMeta();

  const requestDefs = [];
  if (chatMessagesQuery?.query) {
    requestDefs.push({
      operationName: chatMessagesQuery.operationName || undefined,
      query: chatMessagesQuery.query,
      variables: bgReplaceUuidInVars(chatMessagesQuery.variables || { chatId: cleanId }, cleanId)
    });
  }
  requestDefs.push(
    {
      query: `query chatMessages($filter: ChatMessageFilter, $pagination: Pagination) {
        chatMessages(filter: $filter, pagination: $pagination) {
          edges {
            node {
              id
              text
              createdAt
              user { id username }
            }
          }
        }
      }`,
      variables: { filter: { chatId: cleanId }, pagination: { first: 24 } }
    },
    {
      query: `query chatMessages($chatId: UUID!) {
        chat(id: $chatId) {
          id
          messages(first: 30) {
            edges {
              node {
                id
                text
                createdAt
                user { id username }
              }
            }
          }
        }
      }`,
      variables: { chatId: cleanId }
    },
    {
      query: `query chat($id: UUID!) {
        chat(id: $id) {
          id
          messages {
            id
            text
            createdAt
            user { id username }
          }
        }
      }`,
      variables: { id: cleanId }
    }
  );

  for (const reqDef of requestDefs) {
    try {
      const resp = await fetch('https://playerok.com/graphql', {
        method: 'POST',
        credentials: 'include',
        headers: {
          accept: '*/*',
          'content-type': 'application/json',
          'apollo-require-preflight': 'true',
          'apollographql-client-name': 'web',
          'x-timezone-offset': String(new Date().getTimezoneOffset())
        },
        body: JSON.stringify(reqDef)
      });
      if (!resp.ok) continue;
      const payload = await resp.json().catch(() => null);
      if (payload?.data && !payload?.errors?.length) {
        const messages = extractMessagesFromGraphqlData(payload.data, cleanId, sellerIdentity);
        return { ok: true, messages: messages.slice(-40) };
      }
    } catch {}
  }

  return { ok: false, messages: [] };
}

async function processLedgerRpcQueue(ledgerRpcs) {
  for (const rpc of ledgerRpcs) {
    if (!rpc?.id || !rpc?.path) continue;
    if (inFlightLedgerRpcIds.has(rpc.id)) continue;
    inFlightLedgerRpcIds.add(rpc.id);
    (async () => {
      try {
        const baseUrl = await getLedgerBaseUrl();
        const resp = await fetch(`${baseUrl}${rpc.path}`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-secret': WEBHOOK_SECRET
          },
          body: JSON.stringify(rpc.payload || {})
        });
        const data = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
        await callEpicManager('/api/ledger-rpc-result', {
          method: 'POST',
          body: { id: rpc.id, status: resp.status, data }
        }).catch(() => {});
      } catch (err) {
        await callEpicManager('/api/ledger-rpc-result', {
          method: 'POST',
          body: {
            id: rpc.id,
            status: 0,
            data: { error: err?.message || 'Extension Ledger fetch failed' }
          }
        }).catch(() => {});
      } finally {
        inFlightLedgerRpcIds.delete(rpc.id);
      }
    })();
  }
}

async function queueBuyerInEpicManager(context, tabId) {
  if (!context || (!context.buyerUsername && !context.chatId)) {
    return { ok: false, error: 'Missing buyer username or chat ID.' };
  }

  const validBuyer =
    typeof context.buyerUsername === 'string' &&
    context.buyerUsername.trim() &&
    context.buyerUsername.trim().toLowerCase() !== 'buyer'
      ? context.buyerUsername.trim()
      : null;

  const platform = String(context.platform || '').toLowerCase();
  if (platform === 'gameboost') {
    if (context.orderForWebhook) {
      processGameboostOrdersPayload([context.orderForWebhook], tabId, true, context.eurToUsdRate).catch(() => {});
    }
    if (context.chatId && (context.dealId || validBuyer || context.buyerExternalId)) {
      syncGameboostChatsToLedger([{
        ...(context.dealId ? { orderId: String(context.dealId) } : {}),
        chatId: context.chatId,
        ...(validBuyer ? { buyerUsername: validBuyer } : {}),
        ...(context.buyerExternalId ? { buyerExternalId: String(context.buyerExternalId) } : {})
      }]).catch(() => {});
    }
  } else if (platform === 'u7buy') {
    if (context.orderForWebhook) {
      processU7buyOrdersPayload([context.orderForWebhook], tabId, true).catch(() => {});
    }
    if (context.chatId && (context.dealId || validBuyer || context.buyerExternalId)) {
      syncU7buyChatsToLedger([{
        ...(context.dealId ? { orderId: String(context.dealId) } : {}),
        chatId: context.chatId,
        ...(validBuyer ? { buyerUsername: validBuyer } : {}),
        ...(context.buyerExternalId ? { buyerExternalId: String(context.buyerExternalId) } : {})
      }]).catch(() => {});
    }
  } else {
    if (context.dealForWebhook) {
      const enrichedDeal = {
        ...context.dealForWebhook,
        buyerUsername: context.dealForWebhook.buyerUsername || validBuyer,
        chatId: context.dealForWebhook.chatId || context.chatId || null
      };
      processDealsPayload([enrichedDeal], tabId, Boolean(validBuyer || context.chatId)).catch(() => {});
    }
    if (context.chatId && (context.dealId || validBuyer)) {
      syncChatsToLedger([{
        ...(context.dealId ? { dealId: context.dealId } : {}),
        chatId: context.chatId,
        ...(validBuyer ? { buyerUsername: validBuyer } : {})
      }]).catch(() => {});
    }
  }

  try {
    const res = await callEpicManager('/api/queue-buyer', {
      method: 'POST',
      timeoutMs: 6000,
      body: context
    });
    if (!res.ok || !res.data?.ok) {
      return { ok: false, error: res.data?.error || `Epic Manager error (HTTP ${res.status})` };
    }
    activeEpicBuyersCount = Math.max(1, activeEpicBuyersCount);
    updateEpicWatchInterval();
    syncEpicWatchAndPoll(true).catch(() => {});
    return res.data;
  } catch {
    return {
      ok: false,
      error: 'Start epic_manager.py first (cannot reach 127.0.0.1:48123).'
    };
  }
}

async function forwardLiveChatMessageToEpicManager(msg) {
  if (!msg?.chatId || !msg?.isFromBuyer || !msg?.text) return { ok: false, ignored: true };
  if (!watchedChatsById.has(String(msg.chatId).toLowerCase())) {
    const health = await callEpicManager('/api/health').catch(() => null);
    if (health?.ok && Array.isArray(health.data?.watchedChats)) {
      watchedChatsById.clear();
      for (const item of health.data.watchedChats) {
        if (item?.chatId) watchedChatsById.set(String(item.chatId).toLowerCase(), item);
      }
      activeEpicBuyersCount = Array.isArray(health.data?.activeBuyers) ? health.data.activeBuyers.length : activeEpicBuyersCount;
      updateEpicWatchInterval();
    }
  }

  const chatKey = String(msg.chatId).toLowerCase();
  const watch = watchedChatsById.get(chatKey);
  if (!watch) return { ok: false, ignored: true };

  const dedupKey = `${chatKey}:${msg.id || msg.text}`;
  if (forwardedLiveMessageIds.has(dedupKey)) return { ok: true, duplicate: true };
  forwardedLiveMessageIds.add(dedupKey);

  const res = await callEpicManager('/api/chat-message', {
    method: 'POST',
    body: {
      chatId: msg.chatId,
      buyer: msg.senderUsername || watch.buyer,
      messageId: msg.id,
      text: msg.text,
      createdAtMs: msg.createdAtMs,
      isFromBuyer: true
    }
  }).catch(() => null);

  return res?.data || { ok: false };
}

async function processOutboxQueue(outbox) {
  if (epicOutboxBusy || !Array.isArray(outbox) || outbox.length === 0) return;
  epicOutboxBusy = true;
  try {
    for (const outItem of outbox) {
      if (!outItem?.id || !outItem?.chatId || !outItem?.text) continue;
      if (inFlightOutboxIds.has(outItem.id) || deliveredOutboxIds.has(outItem.id)) continue;
      inFlightOutboxIds.add(outItem.id);
      try {
        const claimRes = await callEpicManager('/api/outbox-claim', {
          method: 'POST',
          timeoutMs: 2500,
          body: { id: outItem.id }
        }).catch(() => null);
        if (!claimRes?.ok || !claimRes?.data?.claimed) {
          continue;
        }

        const platform = String(outItem.platform || '').toLowerCase();
        const isGameboost = platform === 'gameboost';
        const isU7buy = platform === 'u7buy';
        const tabs = isGameboost
          ? await getCandidateGameboostTabs()
          : isU7buy
            ? await getCandidateU7buyTabs()
            : await getCandidatePlayerokTabs();
        const sendMsgType = isGameboost
          ? 'GAMEBOOST_SEND_SINGLE_MESSAGE'
          : isU7buy
            ? 'U7BUY_SEND_SINGLE_MESSAGE'
            : 'SEND_SINGLE_PLAYEROK_MESSAGE';
        let delivered = false;
        let ambiguousTimeout = false;
        const u7Meta = isU7buy ? await loadU7buyMeta() : null;
        for (const tab of tabs) {
          try {
            const sendRes = await chrome.tabs.sendMessage(tab.id, {
              type: sendMsgType,
              requestId: crypto.randomUUID(),
              chatId: outItem.chatId,
              text: outItem.text,
              ...(isU7buy && u7Meta ? {
                fallbackTalkjsToken: u7Meta.talkjsToken || undefined,
                fallbackSellerChatUid: u7Meta.sellerChatUid || undefined
              } : {})
            });
            if (sendRes?.success) {
              delivered = true;
              break;
            }
            const errMsg = String(sendRes?.error || '').toLowerCase();
            if (errMsg.includes('timed out')) {
              ambiguousTimeout = true;
              break;
            }
          } catch {}
        }
        if (!delivered && !ambiguousTimeout) {
          const directRes = isGameboost
            ? await sendGameboostMessageDirectlyFromBg(outItem.chatId, outItem.text)
            : isU7buy
              ? await sendU7buyMessageDirectlyFromBg(outItem.chatId, outItem.text)
              : await sendPlayerokMessageDirectlyFromBg(outItem.chatId, outItem.text);
          if (directRes?.success) delivered = true;
        }
        if (delivered) {
          deliveredOutboxIds.add(outItem.id);
          if (deliveredOutboxIds.size > DELIVERED_OUTBOX_MAX) {
            const oldest = deliveredOutboxIds.values().next().value;
            if (oldest !== undefined) deliveredOutboxIds.delete(oldest);
          }
          await callEpicManager('/api/outbox-ack', {
            method: 'POST',
            body: { id: outItem.id }
          }).catch(() => {});
        } else if (!ambiguousTimeout) {
          await callEpicManager('/api/outbox-fail', {
            method: 'POST',
            body: { id: outItem.id }
          }).catch(() => {});
        }
      } finally {
        inFlightOutboxIds.delete(outItem.id);
      }
    }
  } finally {
    epicOutboxBusy = false;
  }
}

async function pollWatchedChatsQueue(watchedSnapshot) {
  if (epicChatPollBusy || !Array.isArray(watchedSnapshot) || watchedSnapshot.length === 0) return;
  epicChatPollBusy = true;
  try {
    const [pkTabs, u7Tabs, gbTabs] = await Promise.all([
      getCandidatePlayerokTabs(),
      getCandidateU7buyTabs(),
      getCandidateGameboostTabs()
    ]);
    const primaryPkTab = pkTabs[0] || null;
    const primaryU7Tab = u7Tabs[0] || null;
    const primaryGbTab = gbTabs[0] || null;
    const u7Meta = watchedSnapshot.some((w) => String(w.platform || '').toLowerCase() === 'u7buy')
      ? await loadU7buyMeta()
      : null;
    for (const watch of watchedSnapshot) {
      if (watch.isWaiting === false) continue;
      try {
        const platform = String(watch.platform || '').toLowerCase();
        const isGameboost = platform === 'gameboost';
        const isU7buy = platform === 'u7buy';
        const primaryTab = isGameboost ? primaryGbTab : isU7buy ? primaryU7Tab : primaryPkTab;
        const pollMsgType = isGameboost
          ? 'GAMEBOOST_POLL_CHAT_MESSAGES'
          : isU7buy
            ? 'U7BUY_POLL_CHAT_MESSAGES'
            : 'POLL_PLAYEROK_CHAT_MESSAGES';
        let pollRes = null;
        if (primaryTab?.id !== undefined) {
          pollRes = await chrome.tabs.sendMessage(primaryTab.id, {
            type: pollMsgType,
            requestId: crypto.randomUUID(),
            chatId: watch.chatId,
            ...(isU7buy && u7Meta ? {
              fallbackTalkjsToken: u7Meta.talkjsToken || undefined,
              fallbackSellerChatUid: u7Meta.sellerChatUid || undefined
            } : {})
          }).catch(() => null);
        }
        if (!pollRes?.ok || !Array.isArray(pollRes.messages)) {
          pollRes = isGameboost
            ? await pollGameboostChatMessagesDirectlyFromBg(watch.chatId)
            : isU7buy
              ? await pollU7buyChatMessagesDirectlyFromBg(watch.chatId)
              : await pollPlayerokChatMessagesDirectlyFromBg(watch.chatId);
        }
        const messages = Array.isArray(pollRes?.messages) ? pollRes.messages : [];
        const waitSince = Number(watch.waitingSinceMs || 0);
        for (const m of messages) {
          if (!m?.isFromBuyer || !m?.text) continue;
          if (waitSince > 0 && Number(m.createdAtMs || 0) < waitSince - 5000) continue;
          const dedupKey = `${String(watch.chatId).toLowerCase()}:${m.id || m.text}`;
          if (forwardedLiveMessageIds.has(dedupKey)) continue;
          forwardedLiveMessageIds.add(dedupKey);
          await callEpicManager('/api/chat-message', {
            method: 'POST',
            body: {
              chatId: watch.chatId,
              buyer: m.senderUsername || watch.buyer,
              messageId: m.id,
              text: m.text,
              createdAtMs: m.createdAtMs,
              isFromBuyer: true
            }
          }).catch(() => {});
        }
      } catch {}
    }
  } finally {
    epicChatPollBusy = false;
  }
}

async function syncEpicWatchAndPoll(skipMessagePoll = false) {
  if (epicWatchBusy) return;
  epicWatchBusy = true;
  try {
    await ensureAutoAuthInitialized();
    const health = await callEpicManager('/api/health').catch(() => null);
    if (!health || !health.ok || !health.data?.ok) {
      watchedChatsById.clear();
      activeEpicBuyersCount = 0;
      activeEpicBuyersList = [];
      hasPendingEpicWork = false;
      publishEpicManagerStatus(false, []);
      updateEpicWatchInterval();
      return;
    }

    activeEpicBuyersList = Array.isArray(health.data.activeBuyers) ? health.data.activeBuyers : [];
    activeEpicBuyersCount = activeEpicBuyersList.length;
    publishEpicManagerStatus(true, activeEpicBuyersList);

    if (typeof health.data.pendingAutoAuth === 'boolean') {
      await setAutoAuthEnabled(health.data.pendingAutoAuth, { fromManager: true });
      await callEpicManager('/api/auto-auth-state', {
        method: 'POST',
        body: { enabled: autoAuthEnabledCache, ackPending: true }
      }).catch(() => {});
    } else if (
      typeof health.data.autoAuthEnabled === 'boolean' &&
      health.data.autoAuthEnabled !== autoAuthEnabledCache
    ) {
      callEpicManager('/api/auto-auth-state', {
        method: 'POST',
        body: { enabled: autoAuthEnabledCache }
      }).catch(() => {});
    }

    watchedChatsById.clear();
    for (const item of health.data.watchedChats || []) {
      if (item?.chatId) {
        watchedChatsById.set(String(item.chatId).toLowerCase(), item);
      }
    }

    const outbox = Array.isArray(health.data.outbox) ? health.data.outbox : [];
    const ledgerRpcs = Array.isArray(health.data.ledgerRpc) ? health.data.ledgerRpc : [];
    hasPendingEpicWork = ledgerRpcs.length > 0 || outbox.length > 0;
    updateEpicWatchInterval();

    if (ledgerRpcs.length > 0) {
      processLedgerRpcQueue(ledgerRpcs);
    }

    const nowMs = Date.now();
    const shouldPollChats = !skipMessagePoll && watchedChatsById.size > 0 && nowMs - lastEpicChatPollAt >= 4000;
    const shouldPollRecentDeals = !skipMessagePoll && autoAuthEnabledCache && nowMs - lastAutoAuthOrderPollAt >= 15000;
    if (outbox.length === 0 && !shouldPollChats && !shouldPollRecentDeals) {
      return;
    }

    if (outbox.length > 0) {
      processOutboxQueue(outbox).catch(() => {});
    }

    if (shouldPollRecentDeals) {
      lastAutoAuthOrderPollAt = nowMs;
      getCandidatePlayerokTabs()
        .then((tabs) => {
          const primaryTab = tabs[0] || null;
          if (primaryTab?.id !== undefined) {
            chrome.tabs.sendMessage(primaryTab.id, {
              type: 'POLL_RECENT_PLAYEROK_DEALS',
              requestId: crypto.randomUUID()
            }).catch(() => {});
          }
        })
        .catch(() => {});
      pollRecentU7buyOrdersWithFallback().catch(() => {});
      pollRecentGameboostOrdersWithFallback().catch(() => {});
    }

    if (shouldPollChats && !epicChatPollBusy) {
      lastEpicChatPollAt = nowMs;
      pollWatchedChatsQueue(Array.from(watchedChatsById.values())).catch(() => {});
    }
  } finally {
    epicWatchBusy = false;
  }
}

// ============================================================================
// Shared Marketplace Credential & Chat Parser (U7BUY & GameBoost BG)
// ============================================================================

const U7BUY_API_BASE = 'https://www.u7buy.com/prod-api';
const bgU7buyOrderChatMap = new Map();
const BG_EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/gi;
const BG_URL_RE = /https?:\/\/\S+/gi;
const BG_PRICE_RE = /(?<!\d)\d+(?:[.,]\d+)?\s*(?:\$|€|usd\b|eur\b|gbp\b|₽|руб\.?|rub\b)/gi;
const BG_OTP_ONLY_RE = /^\s*\d{6}\s*$/;
const BG_TIME_TOKEN_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const BG_DATE_TOKEN_RE = /^\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?$/;
const BG_IGNORED_EMAIL_DOMAINS = ['gameboost.com', 'u7buy.com', 'epicgames.com', 'playerok.com'];
const BG_ASCII_PRINTABLE_RE = /^[\x21-\x7E]+$/;
const BG_FILLER_WORDS = new Set([
  'hi', 'hello', 'hey', 'wait', 'sec', 'second', 'moment', 'min', 'minute', 'ok', 'okay',
  'yes', 'no', 'yep', 'nope', 'sure', 'thanks', 'thank', 'ty', 'thx', 'pls', 'please',
  'done', 'ready', 'sent', 'code', 'otp', '2fa', 'email', 'mail', 'login', 'account',
  'pass', 'password', 'pwd', 'new', 'old', 'wrong', 'invalid', 'incorrect', 'retry',
  'again', 'try', 'check', 'spam', 'inbox', 'epic', 'epicgames', 'fortnite', 'vbucks',
  'gameboost', 'u7buy', 'order', 'here', 'my', 'the', 'is', 'are', 'it', 'its', 'was',
  'for', 'to', 'and', 'or', 'now', 'changed', 'updated', 'reset', 'resend', 'didn',
  'didnt', 'not', 'got', 'get', 'received', 'receive', 'missing', 'forgot', 'remember',
  'sorry', 'oops', 'online', 'offline', 'today', 'yesterday', 'none', 'null', 'na', 'n/a',
  'привет', 'здравствуйте', 'секунду', 'подожди', 'ок', 'окей', 'да', 'нет', 'спасибо',
  'готово', 'отправил', 'код', 'почта', 'пароль', 'логин', 'майл', 'мыло'
]);
const BG_EMAIL_FIELD_RE = /(?:e-?mail|account|login|user(?:name)?|epic\s*(?:id|mail|email)|почт|логин)/i;
const BG_PASS_FIELD_RE = /(?:pass(?:word)?|pwd|парол|пасс)/i;
const BG_BACKUP_FIELD_RE = /(?:backup|recovery|2fa|two[- ]?factor|security|verification|secret|platform|console|method|server|region|note|remark|comment|phone|nickname|display)/i;
const BG_EMAIL_LABEL_LINE_RE = /^(?:new\s+|epic\s+|my\s+)?(?:e-?mail|mail|login|account|почт[аы]?|майл|логин)(?:\s*[:=\-–—→]|\s+is|\s+)\s*(.+)$/i;
const BG_PASS_LABEL_LINE_RE = /^(?:new\s+|epic\s+|my\s+|correct\s+|updated\s+)?(?:pass(?:word)?|pwd|парол[ьяи]?|пасс)(?:\s+(?:is|for\s+\S+))?(?:\s*[:=\-–—→]|\s+)\s*(.+)$/i;

function bgCleanCredToken(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^[("'«“‘\[`]+/, '').replace(/[)"'»”’\]`,;:.!?]+$/, '');
  return s.trim();
}

function bgIsValidCredEmail(value) {
  const clean = bgCleanCredToken(value).toLowerCase();
  if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(clean)) return false;
  const domain = clean.split('@')[1] || '';
  return !BG_IGNORED_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

function bgLooksLikeCredPassword(value, ignoredSet) {
  const clean = String(value || '').trim();
  if (clean.length < 4 || clean.length > 128) return false;
  if (/\s/.test(clean)) return false;
  if (!BG_ASCII_PRINTABLE_RE.test(clean)) return false;
  if (/^https?:\/\//i.test(clean)) return false;
  if (BG_OTP_ONLY_RE.test(clean)) return false;
  if (BG_TIME_TOKEN_RE.test(clean) || BG_DATE_TOKEN_RE.test(clean)) return false;
  if (clean.includes('@')) return false;
  const low = clean.toLowerCase();
  if (BG_FILLER_WORDS.has(low)) return false;
  if (ignoredSet && ignoredSet.has(low)) return false;
  return true;
}

function bgSplitEmailPassPair(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const match = text.match(/([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/);
  if (!match) return null;
  const email = match[1].trim();
  if (!bgIsValidCredEmail(email)) return null;
  const idx = text.indexOf(match[1]);
  const rest = text.slice(idx + match[1].length).replace(/^[\s:;|,/\\\-–—]+/, '').trim();
  const firstToken = rest.split(/\s+/)[0] || '';
  if (firstToken && bgLooksLikeCredPassword(firstToken, new Set())) {
    return { email, password: firstToken };
  }
  return { email, password: '' };
}

function bgParseMarketplaceCredentials(fieldEntries, freeTexts = []) {
  const checkoutCombos = [];
  const extraEmails = [];
  const extraPasswords = [];
  const invalidLogins = [];
  const seenCombo = new Set();
  const seenEmail = new Set();
  const seenPass = new Set();
  const seenInvalid = new Set();

  const pushCombo = (email, password) => {
    const e = bgCleanCredToken(email);
    const p = String(password || '').trim();
    if (!bgIsValidCredEmail(e) || !p) return;
    const key = `${e.toLowerCase()}\0${p}`;
    if (!seenCombo.has(key)) {
      seenCombo.add(key);
      checkoutCombos.push({ email: e, password: p });
    }
    if (!seenEmail.has(e.toLowerCase())) {
      seenEmail.add(e.toLowerCase());
      extraEmails.push(e);
    }
    if (!seenPass.has(p)) {
      seenPass.add(p);
      extraPasswords.push(p);
    }
  };
  const pushEmail = (email) => {
    const e = bgCleanCredToken(email);
    if (!bgIsValidCredEmail(e)) return;
    if (!seenEmail.has(e.toLowerCase())) {
      seenEmail.add(e.toLowerCase());
      extraEmails.push(e);
    }
  };
  const pushPass = (pass) => {
    const p = String(pass || '').trim();
    if (!p || /\s/.test(p) || p.length < 3 || p.length > 128) return;
    if (!seenPass.has(p)) {
      seenPass.add(p);
      extraPasswords.push(p);
    }
  };
  const pushInvalid = (val) => {
    const v = bgCleanCredToken(val);
    if (!v || v.length < 2 || v.length > 100) return;
    if (bgIsValidCredEmail(v)) return;
    const low = v.toLowerCase();
    if (BG_IGNORED_EMAIL_DOMAINS.some((d) => low.includes(`@${d}`))) return;
    if (!seenInvalid.has(low)) {
      seenInvalid.add(low);
      invalidLogins.push(v);
    }
  };

  const foundEmails = [];
  const foundPasswords = [];
  for (const entry of Array.isArray(fieldEntries) ? fieldEntries : []) {
    if (!entry) continue;
    const name = String(entry.key || '').trim();
    const rawVal = entry.val === null || entry.val === undefined ? '' : String(entry.val).trim();
    if (!rawVal) continue;
    if (BG_BACKUP_FIELD_RE.test(name) && !BG_PASS_FIELD_RE.test(name) && !BG_EMAIL_FIELD_RE.test(name)) {
      continue;
    }
    if (BG_EMAIL_FIELD_RE.test(name) && !BG_PASS_FIELD_RE.test(name)) {
      const pair = bgSplitEmailPassPair(rawVal);
      if (pair && pair.password) {
        pushCombo(pair.email, pair.password);
      } else if (bgIsValidCredEmail(rawVal)) {
        foundEmails.push(bgCleanCredToken(rawVal));
        pushEmail(rawVal);
      } else {
        const inner = (rawVal.match(BG_EMAIL_RE) || []).filter((m) => bgIsValidCredEmail(m));
        if (inner.length > 0) {
          for (const em of inner) {
            foundEmails.push(bgCleanCredToken(em));
            pushEmail(em);
          }
        } else {
          pushInvalid(rawVal);
        }
      }
      continue;
    }
    if (BG_PASS_FIELD_RE.test(name) && !BG_BACKUP_FIELD_RE.test(name)) {
      const firstLine = rawVal.split(/\r?\n/)[0].trim();
      if (firstLine) {
        foundPasswords.push(firstLine);
        pushPass(firstLine);
      }
      continue;
    }
    const pair = bgSplitEmailPassPair(rawVal);
    if (pair) {
      if (pair.password) pushCombo(pair.email, pair.password);
      else {
        foundEmails.push(pair.email);
        pushEmail(pair.email);
      }
    }
  }

  if (foundEmails.length > 0 && foundPasswords.length > 0) {
    const count = Math.min(foundEmails.length, foundPasswords.length);
    for (let i = 0; i < count; i++) pushCombo(foundEmails[i], foundPasswords[i]);
    if (foundEmails.length === 1 && foundPasswords.length > 1) {
      for (let i = 1; i < foundPasswords.length; i++) pushCombo(foundEmails[0], foundPasswords[i]);
    }
  }

  for (const block of Array.isArray(freeTexts) ? freeTexts : []) {
    if (typeof block !== 'string' || !block.trim()) continue;
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const lineEmails = [];
    const linePasswords = [];
    for (const line of lines) {
      const emMatch = line.match(BG_EMAIL_LABEL_LINE_RE);
      if (emMatch) {
        const val = emMatch[1].trim();
        const pair = bgSplitEmailPassPair(val);
        if (pair && pair.password) pushCombo(pair.email, pair.password);
        else if (bgIsValidCredEmail(val)) {
          lineEmails.push(bgCleanCredToken(val));
          pushEmail(val);
        } else {
          pushInvalid(val);
        }
        continue;
      }
      const pwMatch = line.match(BG_PASS_LABEL_LINE_RE);
      if (pwMatch) {
        const tok = pwMatch[1].trim().split(/\s+/)[0] || '';
        if (tok && bgLooksLikeCredPassword(tok, new Set())) {
          linePasswords.push(tok);
          pushPass(tok);
        }
        continue;
      }
      const pair = bgSplitEmailPassPair(line);
      if (pair) {
        if (pair.password) pushCombo(pair.email, pair.password);
        else {
          lineEmails.push(pair.email);
          pushEmail(pair.email);
        }
      }
    }
    if (lineEmails.length === 1 && linePasswords.length >= 1) {
      for (const pw of linePasswords) pushCombo(lineEmails[0], pw);
    } else if (lineEmails.length > 1 && lineEmails.length === linePasswords.length) {
      for (let i = 0; i < lineEmails.length; i++) pushCombo(lineEmails[i], linePasswords[i]);
    }
  }

  return { checkoutCombos, extraEmails, extraPasswords, invalidLogins };
}

function bgParseMarketplaceChatMessage(text, ignoredTokens) {
  const combos = [];
  const emails = [];
  const passwords = [];
  const invalidLogins = [];
  if (typeof text !== 'string' || !text.trim()) {
    return { combos, emails, passwords, invalidLogins };
  }
  const rawTrimmed = text.trim();
  if (BG_OTP_ONLY_RE.test(rawTrimmed)) {
    return { combos, emails, passwords, invalidLogins };
  }

  const ignoredSet = new Set();
  if (ignoredTokens) {
    for (const tok of ignoredTokens) {
      if (typeof tok === 'string' && tok.trim()) ignoredSet.add(tok.trim().toLowerCase());
    }
  }

  const cleaned = rawTrimmed.replace(BG_URL_RE, ' ').replace(BG_PRICE_RE, ' ');
  const seenCombo = new Set();
  const seenEmail = new Set();
  const seenPass = new Set();
  const seenInvalid = new Set();

  const pushCombo = (email, password) => {
    const e = bgCleanCredToken(email);
    const p = String(password || '').trim();
    if (!bgIsValidCredEmail(e) || !p) return;
    const key = `${e.toLowerCase()}\0${p}`;
    if (!seenCombo.has(key)) {
      seenCombo.add(key);
      combos.push({ email: e, password: p });
    }
    if (!seenEmail.has(e.toLowerCase())) {
      seenEmail.add(e.toLowerCase());
      emails.push(e);
    }
    if (!seenPass.has(p)) {
      seenPass.add(p);
      passwords.push(p);
    }
  };
  const pushEmail = (email) => {
    const e = bgCleanCredToken(email);
    if (!bgIsValidCredEmail(e)) return;
    if (!seenEmail.has(e.toLowerCase())) {
      seenEmail.add(e.toLowerCase());
      emails.push(e);
    }
  };
  const pushPass = (pass) => {
    const p = String(pass || '').trim();
    if (!bgLooksLikeCredPassword(p, ignoredSet)) return;
    if (!seenPass.has(p)) {
      seenPass.add(p);
      passwords.push(p);
    }
  };
  const pushInvalid = (val) => {
    const v = bgCleanCredToken(val);
    if (!v || v.length < 3 || v.length > 80 || /\s/.test(v)) return;
    if (bgIsValidCredEmail(v) || BG_FILLER_WORDS.has(v.toLowerCase())) return;
    if (!seenInvalid.has(v.toLowerCase())) {
      seenInvalid.add(v.toLowerCase());
      invalidLogins.push(v);
    }
  };

  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pendingEmails = [];
  const pendingPasses = [];

  for (const line of lines) {
    const inlinePw = line.match(/\b(?:pass(?:word)?|pwd|парол[ьяи]?|пасс)\s*[:=\-–—→]?\s*(\S+)/i);
    const emMatches = (line.match(BG_EMAIL_RE) || []).filter((m) => bgIsValidCredEmail(m));
    if (emMatches.length > 0 && inlinePw) {
      const pwCandidate = inlinePw[1].trim();
      if (bgLooksLikeCredPassword(pwCandidate, ignoredSet)) {
        pushCombo(emMatches[0], pwCandidate);
        continue;
      }
    }

    const emLabel = line.match(BG_EMAIL_LABEL_LINE_RE);
    if (emLabel) {
      const val = emLabel[1].trim();
      const pair = bgSplitEmailPassPair(val);
      if (pair && pair.password && bgLooksLikeCredPassword(pair.password, ignoredSet)) {
        pushCombo(pair.email, pair.password);
      } else if (pair) {
        pendingEmails.push(pair.email);
        pushEmail(pair.email);
      } else {
        const firstTok = val.split(/\s+/)[0] || '';
        if (firstTok) pushInvalid(firstTok);
      }
      continue;
    }

    const pwLabel = line.match(BG_PASS_LABEL_LINE_RE);
    if (pwLabel) {
      const tok = pwLabel[1].trim().split(/\s+/)[0] || '';
      if (tok && bgLooksLikeCredPassword(tok, ignoredSet)) {
        pendingPasses.push(tok);
        pushPass(tok);
      }
      continue;
    }

    if (emMatches.length > 0) {
      const pair = bgSplitEmailPassPair(line);
      if (pair && pair.password && bgLooksLikeCredPassword(pair.password, ignoredSet)) {
        pushCombo(pair.email, pair.password);
      } else {
        for (const em of emMatches) {
          pendingEmails.push(bgCleanCredToken(em));
          pushEmail(em);
        }
      }
      continue;
    }

    const tokens = line.split(/\s+/).filter(Boolean);
    if (tokens.length === 1 && bgLooksLikeCredPassword(tokens[0], ignoredSet) && !/^[a-z]{1,8}$/i.test(tokens[0])) {
      pendingPasses.push(tokens[0]);
      pushPass(tokens[0]);
    }
  }

  if (pendingEmails.length === 1 && pendingPasses.length >= 1) {
    for (const p of pendingPasses) pushCombo(pendingEmails[0], p);
  } else if (pendingEmails.length > 1 && pendingEmails.length === pendingPasses.length) {
    for (let i = 0; i < pendingEmails.length; i++) pushCombo(pendingEmails[i], pendingPasses[i]);
  }

  return { combos, emails, passwords, invalidLogins };
}

function bgExtractTalkjsChatCreds(rawList, sellerUid, chatId, ignoredTokens, parsedCreds, opts = {}) {
  const chatCombos = [];
  const seenMessageIds = [];
  const isU7buy = opts.isU7buy === true;
  const normMsgs = [];
  for (const m of Array.isArray(rawList) ? rawList : []) {
    if (!m || String(m.type || 'UserMessage') !== 'UserMessage') continue;
    if (isU7buy && m.custom && typeof m.custom === 'object' && m.custom.type === 'u7-chat-card') continue;
    const senderObj = m.sender && typeof m.sender === 'object' ? m.sender : null;
    const senderId = typeof m.senderId === 'string' && m.senderId.trim()
      ? m.senderId.trim()
      : typeof senderObj?.id === 'string' && senderObj.id.trim()
        ? senderObj.id.trim()
        : null;
    if (!senderId) continue;
    const text = bgFlattenTalkjsContent(m.content, m.plaintext);
    if (!text) continue;
    const isSelf =
      (sellerUid && senderId === String(sellerUid)) ||
      BG_BOT_SELF_PREFIXES.some((p) => text.startsWith(p));
    const rawCreated = Number(m.createdAt);
    const createdAtMs =
      Number.isFinite(rawCreated) && rawCreated > 0
        ? (rawCreated < 1e12 ? rawCreated * 1000 : rawCreated)
        : Date.now();
    normMsgs.push({
      id: String(m.id || `${chatId}:${createdAtMs}:${text.slice(0, 48)}`),
      text,
      isFromBuyer: !isSelf,
      createdAtMs
    });
  }
  normMsgs.sort((a, b) => a.createdAtMs - b.createdAtMs);
  for (const m of normMsgs) {
    if (m.id) seenMessageIds.push(m.id);
    if (!m.isFromBuyer) continue;
    const parsed = bgParseMarketplaceChatMessage(m.text, ignoredTokens);
    for (const c of parsed.combos) chatCombos.push(c);
    for (const e of parsed.emails) {
      if (!parsedCreds.extraEmails.includes(e)) parsedCreds.extraEmails.push(e);
    }
    for (const p of parsed.passwords) {
      if (!parsedCreds.extraPasswords.includes(p)) parsedCreds.extraPasswords.push(p);
    }
    for (const inv of parsed.invalidLogins) {
      if (!parsedCreds.invalidLogins.includes(inv)) parsedCreds.invalidLogins.push(inv);
    }
  }
  return { chatCombos, seenMessageIds };
}

// ============================================================================
// U7BUY Integration Helpers (Session, Orders, TalkJS WS Fallback, Offers)
// ============================================================================

async function getCandidateU7buyTabs(preferredTabId = null) {
  const tabs = await chrome.tabs.query({
    url: ['*://www.u7buy.com/*', '*://u7buy.com/*', '*://*.u7buy.com/*']
  });
  const ordered = [];
  const seen = new Set();
  const pushTab = (tab) => {
    if (tab && tab.id !== undefined && !seen.has(tab.id)) {
      seen.add(tab.id);
      ordered.push(tab);
    }
  };
  if (typeof preferredTabId === 'number') {
    pushTab(tabs.find((t) => t.id === preferredTabId));
  }
  tabs.filter((t) => t.active && /\/member\/sold-order\/details/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/member\/sold-order\/details/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active && /\/member\/sold-order/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/member\/sold-order/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active && /\/member\/supply-management/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/member\/supply-management/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active).forEach(pushTab);
  tabs.forEach(pushTab);
  return ordered;
}

function bgDecodeJwtExp(token) {
  const exp = Number(bgDecodeJwtPayload(token)?.exp);
  return Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : null;
}

function bgIsTalkjsTokenValid(meta) {
  const token = meta?.talkjsToken;
  if (!token || typeof token !== 'string' || !token.trim()) return false;
  const exp = Number(meta?.talkjsTokenExp) || bgDecodeJwtExp(token);
  if (!exp) return true;
  const expMs = exp < 1e12 ? exp * 1000 : exp;
  return expMs > Date.now() + 30000;
}

async function loadU7buyMeta() {
  if (cachedU7buyMeta) return { ...cachedU7buyMeta };
  try {
    const stored = await chrome.storage.local.get('u7buySessionMeta');
    cachedU7buyMeta = stored?.u7buySessionMeta && typeof stored.u7buySessionMeta === 'object'
      ? { ...stored.u7buySessionMeta }
      : {};
  } catch {
    cachedU7buyMeta = {};
  }
  return { ...cachedU7buyMeta };
}

async function saveU7buyMeta(patch) {
  const cur = await loadU7buyMeta();
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      next[k] = v;
    }
  }
  if (next.talkjsToken && !next.talkjsTokenExp) {
    const exp = bgDecodeJwtExp(next.talkjsToken);
    if (exp) next.talkjsTokenExp = exp;
  }
  cachedU7buyMeta = next;
  if (chrome.storage?.local) {
    await chrome.storage.local.set({ u7buySessionMeta: next }).catch(() => {});
  }
  return next;
}

async function collectU7buyCookieData() {
  const [wwwCookies, rootCookies] = await Promise.all([
    chrome.cookies.getAll({ url: 'https://www.u7buy.com/' }),
    chrome.cookies.getAll({ url: 'https://u7buy.com/' })
  ]);
  const nowMs = Date.now();
  const byName = new Map();
  for (const cookie of [...rootCookies, ...wwwCookies]) {
    if (!cookie?.name || !cookie?.value) continue;
    if (cookie.expirationDate && cookie.expirationDate * 1000 <= nowMs) continue;
    byName.set(cookie.name, cookie.value);
  }
  const entries = Array.from(byName.entries()).sort(([a], [b]) => a.localeCompare(b));
  const cookieString = entries.map(([k, v]) => `${k}=${v}`).join('; ');
  // The sign-in U7BUY really uses is inside this JSON cookie. The older accessToken cookie can stay behind
  // for weeks with a token U7BUY no longer accepts, so it only counts when the new one is missing.
  let config = null;
  try {
    const parsed = JSON.parse(decodeURIComponent(byName.get('u7CookieConfig') || '') || 'null');
    config = parsed?.state && typeof parsed.state === 'object' ? parsed.state : parsed;
    if (!config || typeof config !== 'object') config = null;
  } catch {}
  const rawAccess = config ? String(config.accessToken || '') : byName.get('accessToken') || '';
  let accessToken = rawAccess;
  if (!config) try { accessToken = decodeURIComponent(rawAccess); } catch {}
  accessToken = accessToken.replace(/^Bearer\s+/i, '').trim() || null;
  let refreshToken = config ? String(config.refreshToken || '') : byName.get('refreshToken') || '';
  if (!config) try { refreshToken = decodeURIComponent(refreshToken); } catch {}
  refreshToken = refreshToken.trim() || null;
  return {
    cookieString,
    accessToken,
    refreshToken,
    fromConfig: Boolean(config),
    signedOut: Boolean(config && !config.accessToken),
    count: byName.size
  };
}

const BG_U7_PAID_EVENT_RE =
  /completes the payment|accepts u7buy review|order processed|pending for delivery|delivering|delivered|to receive|completed|refund|buyer requests to cancel|buyer cancelled/i;

function bgHasU7buyPaidOrderEvent(events) {
  if (!Array.isArray(events)) return false;
  for (const item of events) {
    const text = typeof item === 'string'
      ? item
      : item && typeof item === 'object'
        ? String(item.content ?? item.title ?? item.desc ?? item.eventName ?? '')
        : '';
    if (text && BG_U7_PAID_EVENT_RE.test(text)) return true;
  }
  return false;
}

function bgIsUnpaidGhostU7buyOrder(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const rawStatusCode = raw.orderStatus ?? raw.status;
  const statusCode =
    rawStatusCode !== null && rawStatusCode !== undefined && String(rawStatusCode).trim() !== ''
      ? Number(rawStatusCode)
      : NaN;
  const statusName = String(raw.orderStatusName ?? raw.statusName ?? '').trim();
  if (statusCode === 0 || /\bto pay\b|\bunpaid\b|\bawaiting payment\b/i.test(statusName)) {
    return true;
  }
  if (Number.isFinite(statusCode) && statusCode >= 1 && statusCode <= 5) {
    return false;
  }
  if (statusCode === 6 || statusCode === 7 || /cancel|refund|void|closed/i.test(statusName)) {
    if (Array.isArray(raw.orderEventRecordList)) {
      return !bgHasU7buyPaidOrderEvent(raw.orderEventRecordList);
    }
    if ('placedTime' in raw && raw.placedTime !== undefined && raw.placedTime !== null) {
      return !(Number(raw.placedTime) > 0);
    }
    return true;
  }
  return false;
}

function bgAttachU7buyCachedChatId(order) {
  if (!order || typeof order !== 'object') return order;
  const id = String(order.orderId || order.id || '').replace(/^u7s/i, '').trim();
  const cached = id ? bgU7buyOrderChatMap.get(id) : null;
  if (cached && !order.chatId && !order.conversationId) {
    return { ...order, chatId: cached };
  }
  return order;
}

async function bgU7buyFetch(path, init = {}) {
  const [meta, cookieData] = await Promise.all([
    loadU7buyMeta(),
    collectU7buyCookieData()
  ]);
  if (cookieData.signedOut) {
    return { ok: false, status: 401, data: null, error: 'Sign in on u7buy.com first.', authError: true };
  }
  const accessToken =
    cookieData.accessToken ||
    (typeof meta.accessToken === 'string' ? meta.accessToken.replace(/^Bearer\s+/i, '').trim() : '') ||
    null;
  const clientId = meta.clientId || U7BUY_DEFAULT_CLIENT_ID;
  if (!accessToken && !cookieData.cookieString) {
    return { ok: false, status: 401, data: null, error: 'Sign in on u7buy.com first.', authError: true };
  }
  if (
    (cookieData.accessToken && cookieData.accessToken !== meta.accessToken) ||
    (cookieData.refreshToken && cookieData.refreshToken !== meta.refreshToken)
  ) {
    await saveU7buyMeta({
      accessToken: cookieData.accessToken || meta.accessToken,
      refreshToken: cookieData.refreshToken || meta.refreshToken
    }).catch(() => {});
  }

  const url = path.startsWith('http')
    ? path
    : `${U7BUY_API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Content-Language': 'en',
    'Content-Currency': 'USD',
    clientid: clientId,
    ...(init.headers || {})
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  if (init.body && !headers['Content-Type'] && !(init.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }

  let resp;
  try {
    resp = await fetch(url, {
      ...init,
      headers,
      credentials: 'include',
      cache: 'no-store'
    });
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err?.message || 'Network error reaching U7BUY', authError: false };
  }

  const text = await resp.text().catch(() => '');
  const trimmed = text.trim();
  if (trimmed.startsWith('<')) {
    return {
      ok: false,
      status: resp.status,
      data: null,
      error: `U7BUY returned HTML/Cloudflare response (HTTP ${resp.status}).`,
      authError: true
    };
  }
  let json = null;
  try {
    json = trimmed ? JSON.parse(trimmed) : null;
  } catch {
    return { ok: false, status: resp.status, data: null, error: `Non-JSON response (HTTP ${resp.status})`, authError: false };
  }
  const apiCode = json && json.code !== undefined ? Number(json.code) : undefined;
  // Lists come back with code 0 or none at all, which U7BUY's own site also takes as success.
  if (!resp.ok || (apiCode && Number.isFinite(apiCode) && apiCode !== 200)) {
    const errMsg = json?.msg || json?.message || `U7BUY API error (HTTP ${resp.status})`;
    const isAuth =
      resp.status === 401 ||
      resp.status === 403 ||
      apiCode === 401 ||
      apiCode === 403 ||
      /log ?in|token|unauth|expired|无效|过期|登录/i.test(String(errMsg));
    // U7BUY puts the token itself in this message, so it is never shown.
    const error = isAuth ? 'U7BUY no longer accepts this sign-in. Refresh the U7BUY page, sign in again if it asks, then press Sync U7BUY.' : errMsg;
    return { ok: false, status: resp.status, data: null, error, authError: isAuth };
  }
  return {
    ok: true,
    status: resp.status,
    data: Array.isArray(json?.rows) ? json : json && 'data' in json ? json.data : json,
    raw: json,
    error: null,
    authError: false
  };
}

async function bgEnsureU7buyMemberInfo() {
  const cur = await loadU7buyMeta();
  if (cur.sellerId && cur.sellerChatUid) return cur;
  const res = await bgU7buyFetch('/member/user/memberInfo', { method: 'GET' });
  if (res.ok && res.data && typeof res.data === 'object') {
    const sid = res.data.id || res.data.sellerId || res.data.memberId;
    const cid = res.data.chatUid || res.data.uid;
    return await saveU7buyMeta({
      sellerId: sid !== undefined && sid !== null ? String(sid).trim() : undefined,
      sellerChatUid: cid !== undefined && cid !== null ? String(cid).trim() : undefined
    });
  }
  return cur;
}

async function bgResolveU7buyConversationId(orderId, orderDetail, chatIdHint) {
  if (chatIdHint && String(chatIdHint).trim()) return String(chatIdHint).trim();
  const cleanId = String(orderId || '').replace(/^u7s/i, '').trim();
  if (cleanId && bgU7buyOrderChatMap.has(cleanId)) return bgU7buyOrderChatMap.get(cleanId);
  const buyerMemberId = orderDetail?.memberId;
  if (!cleanId || !buyerMemberId) return null;
  const convRes = await bgU7buyFetch('/member/chat/createConversation', {
    method: 'POST',
    body: JSON.stringify({
      orderId: cleanId,
      orderNumber: orderDetail.orderNo || `u7s${cleanId}`,
      productName: orderDetail.productName || 'U7Buy Order',
      uid: String(buyerMemberId),
      type: 2
    })
  });
  if (!convRes.ok) return null;
  const convId =
    typeof convRes.data === 'string'
      ? convRes.data.trim()
      : typeof convRes.data?.conversationId === 'string'
        ? convRes.data.conversationId.trim()
        : '';
  if (convId) bgU7buyOrderChatMap.set(cleanId, convId);
  return convId || null;
}

async function bgPollRecentU7buyOrders(forceSync = false) {
  try {
    await bgEnsureU7buyMemberInfo();
    const listRes = await bgU7buyFetch(
      `/api/order/seller/list?pageNum=1&pageSize=${forceSync ? 50 : 20}`,
      { method: 'GET' }
    );
    const listRows = Array.isArray(listRes.data?.rows) ? listRes.data.rows : [];
    let rows = [];
    if (forceSync) {
      const dispRes = await bgU7buyFetch('/api/order/seller/dispute/list?pageNum=1&pageSize=30', { method: 'GET' });
      const dispRows = Array.isArray(dispRes.data?.rows) ? dispRes.data.rows : [];
      const byId = new Map();
      for (const r of [...dispRows, ...listRows]) {
        if (bgIsUnpaidGhostU7buyOrder(r)) continue;
        const id = String(r?.orderId || r?.id || '').replace(/^u7s/i, '').trim();
        if (id && !byId.has(id)) byId.set(id, bgAttachU7buyCachedChatId(r));
      }
      rows = Array.from(byId.values());
    } else {
      rows = listRows.filter((o) => !bgIsUnpaidGhostU7buyOrder(o)).map(bgAttachU7buyCachedChatId);
    }
    if (rows.length > 0) {
      await processU7buyOrdersPayload(rows, null, forceSync);
    }
    return { ok: listRes.ok, ordersFound: rows.length, orders: rows, error: listRes.error || undefined };
  } catch (err) {
    return { ok: false, ordersFound: 0, error: err?.message || 'Background U7BUY poll failed.' };
  }
}

async function pollRecentU7buyOrdersWithFallback() {
  const tabs = await getCandidateU7buyTabs();
  for (const tab of tabs) {
    if (tab?.id === undefined) continue;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: 'U7BUY_POLL_RECENT_ORDERS',
        requestId: crypto.randomUUID()
      });
      if (res?.ok) return res;
    } catch {}
  }
  return await bgPollRecentU7buyOrders(false);
}

async function bgExtractU7buyOrderContext(rawOrderId, opts = {}) {
  const orderId = String(rawOrderId || '').replace(/^u7s/i, '').trim();
  if (!orderId) return { error: 'Missing U7BUY order ID.' };

  const meta = await bgEnsureU7buyMemberInfo();
  const detailRes = await bgU7buyFetch(`/api/order/seller/detail/${encodeURIComponent(orderId)}`, {
    method: 'GET'
  });
  if (!detailRes.ok || !detailRes.data) {
    return { error: detailRes.error || 'Could not load U7BUY order detail.' };
  }
  let detail = detailRes.data;
  const buyerUsername = String(detail.memberName || opts.buyerUsernameHint || '').trim() || orderId;
  const buyerExternalId = detail.memberId !== undefined && detail.memberId !== null ? String(detail.memberId).trim() : null;

  let parsedCreds = { checkoutCombos: [], extraEmails: [], extraPasswords: [], invalidLogins: [] };
  if (Number(detail.viewFlag) !== 2) {
    const deliveryRes = await bgU7buyFetch(
      `/api/order/seller/delivery/view?orderId=${encodeURIComponent(orderId)}`,
      { method: 'GET' }
    );
    if (deliveryRes.ok && deliveryRes.data) {
      const root =
        deliveryRes.data.data && typeof deliveryRes.data.data === 'object'
          ? deliveryRes.data.data
          : deliveryRes.data;
      const entries = (Array.isArray(root.deliveryParams) ? root.deliveryParams : [])
        .filter((p) => p && typeof p === 'object' && !(p.image && !p.value))
        .map((p) => ({
          key: p.name || p.typeName || p.label || '',
          val: p.value
        }));
      parsedCreds = bgParseMarketplaceCredentials(entries, [root.deliveryContent, root.deliveryInfo]);
    }
  }

  let deliveryStarted = false;
  let deliveryStartError = null;
  if (
    opts.startDelivery !== false &&
    Number(detail.orderStatus) === 2 &&
    Number(detail.deliveryFlag ?? 0) !== 1 &&
    Number(detail.payDisputeFlag ?? 0) !== 1 &&
    Number(detail.disputeFlag ?? 0) !== 1 &&
    Number(detail.cancelFlag ?? 0) !== 1
  ) {
    const startRes = await bgU7buyFetch('/api/order/seller/delivery/start', {
      method: 'POST',
      body: JSON.stringify({ orderId })
    });
    if (startRes.ok) {
      deliveryStarted = true;
      detail = { ...detail, orderStatus: 3, orderStatusName: 'Delivering' };
    } else {
      deliveryStartError = startRes.error || 'Could not start delivery.';
    }
  }

  const conversationId = await bgResolveU7buyConversationId(orderId, detail, opts.chatId);
  let chatCombos = [];
  let seenMessageIds = [];
  const effectiveSellerUid = meta.sellerChatUid ? String(meta.sellerChatUid).trim() : '';
  const ignoredTokens = [buyerUsername, effectiveSellerUid];

  if (bgIsTalkjsTokenValid(meta) && conversationId) {
    let rpc = null;
    try {
      rpc = await bgOpenTalkjsRpc(meta.talkjsToken, effectiveSellerUid, 10000);
      const histRes = await rpc.request(
        'GET',
        `/me/conversations/${encodeURIComponent(conversationId)}/messages`,
        { limit: 40 }
      );
      const rawMsgs = Array.isArray(histRes.data?.data)
        ? histRes.data.data
        : Array.isArray(histRes.data?.messages)
          ? histRes.data.messages
          : [];
      const extracted = bgExtractTalkjsChatCreds(
        rawMsgs,
        effectiveSellerUid,
        conversationId,
        ignoredTokens,
        parsedCreds,
        { isU7buy: true }
      );
      chatCombos = extracted.chatCombos;
      seenMessageIds = extracted.seenMessageIds;
    } catch {} finally {
      rpc?.close();
    }
  }

  return {
    platform: 'u7buy',
    buyerUsername,
    buyerExternalId,
    chatId: conversationId,
    dealId: orderId,
    deliveryStarted,
    deliveryStartError,
    checkoutCombos: parsedCreds.checkoutCombos,
    chatCombos,
    extraEmails: parsedCreds.extraEmails,
    extraPasswords: parsedCreds.extraPasswords,
    invalidLogins: parsedCreds.invalidLogins,
    seenMessageIds,
    orderForWebhook: {
      ...detail,
      orderId,
      chatId: conversationId
    }
  };
}

async function runU7buySessionSync(snapshotOverride, options = {}) {
  const curMeta = await loadU7buyMeta();
  let tabSnap = null;
  if (options.force || !bgIsTalkjsTokenValid(curMeta) || !curMeta.sellerChatUid) {
    const tabs = await getCandidateU7buyTabs(options.tabId);
    for (const tab of tabs) {
      try {
        const res = await chrome.tabs.sendMessage(tab.id, {
          type: 'U7BUY_GET_SESSION_SNAPSHOT'
        });
        if (res && typeof res === 'object' && (res.accessToken || res.talkjsToken)) {
          tabSnap = res;
          break;
        }
      } catch {}
    }
  }

  const cookieData = await collectU7buyCookieData();
  if (cookieData.signedOut) {
    if (options.auto) return { skipped: true };
    return { ok: false, error: 'Sign in on u7buy.com first.' };
  }
  const live = cookieData.fromConfig ? cookieData : null;
  const merged = await saveU7buyMeta({
    accessToken: live?.accessToken || snapshotOverride?.accessToken || tabSnap?.accessToken || cookieData.accessToken || curMeta.accessToken,
    refreshToken: live?.refreshToken || snapshotOverride?.refreshToken || tabSnap?.refreshToken || cookieData.refreshToken || curMeta.refreshToken,
    clientId: snapshotOverride?.clientId || tabSnap?.clientId || curMeta.clientId || U7BUY_DEFAULT_CLIENT_ID,
    sellerId: snapshotOverride?.sellerId || tabSnap?.sellerId || curMeta.sellerId,
    sellerChatUid: snapshotOverride?.sellerChatUid || tabSnap?.sellerChatUid || curMeta.sellerChatUid,
    talkjsToken: snapshotOverride?.talkjsToken || tabSnap?.talkjsToken || curMeta.talkjsToken,
    talkjsTokenExp: snapshotOverride?.talkjsTokenExp || tabSnap?.talkjsTokenExp || curMeta.talkjsTokenExp
  });

  if (!merged.accessToken && !merged.talkjsToken) {
    if (options.auto) return { skipped: true };
    return { ok: false, error: 'Sign in on u7buy.com first.' };
  }

  const syncKey = [
    merged.accessToken || '',
    cookieData.cookieString || '',
    merged.sellerId || '',
    merged.sellerChatUid || '',
    merged.talkjsToken || ''
  ].join('\n');

  if (options.auto && !options.force) {
    const { lastU7buySyncedKey, lastU7buySyncedAt } = await chrome.storage.local.get([
      'lastU7buySyncedKey',
      'lastU7buySyncedAt'
    ]);
    if (
      lastU7buySyncedKey === syncKey &&
      typeof lastU7buySyncedAt === 'number' &&
      Date.now() - lastU7buySyncedAt < COOKIE_REFRESH_SKIP_MS
    ) {
      return {
        ok: true,
        success: true,
        skipped: true,
        hasTalkjsToken: bgIsTalkjsTokenValid(merged),
        updatedAt: new Date(lastU7buySyncedAt).toISOString()
      };
    }
  }

  const baseUrl = await getLedgerBaseUrl();
  const res = await fetch(`${baseUrl}/api/u7buy/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({
      accessToken: merged.accessToken || undefined,
      refreshToken: merged.refreshToken || undefined,
      cookies: cookieData.cookieString || undefined,
      clientId: merged.clientId || U7BUY_DEFAULT_CLIENT_ID,
      sellerId: merged.sellerId || undefined,
      sellerChatUid: merged.sellerChatUid || undefined,
      talkjsToken: merged.talkjsToken || undefined,
      talkjsTokenExp: merged.talkjsTokenExp || undefined,
      userAgent: navigator.userAgent
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, error: `Ledger error (HTTP ${res.status}): ${errText.slice(0, 200)}` };
  }
  const data = await res.json().catch(() => ({}));
  await chrome.storage.local.set({
    lastU7buySyncedKey: syncKey,
    lastU7buySyncedAt: Date.now()
  });
  return {
    ok: true,
    success: true,
    hasTalkjsToken: Boolean(data.talkjsTokenValid ?? data.hasTalkjsToken ?? bgIsTalkjsTokenValid(merged)),
    sellerId: data.sellerId ?? merged.sellerId ?? null,
    sellerChatUid: data.sellerChatUid ?? merged.sellerChatUid ?? null,
    updatedAt: data.updatedAt
  };
}

async function syncU7buySessionToLedger(snapshotOverride, options = {}) {
  if (inFlightU7buySync && !options.force) {
    return inFlightU7buySync;
  }
  if (inFlightU7buySync) {
    await inFlightU7buySync.catch(() => {});
  }
  const p = (async () => {
    try {
      return await runU7buySessionSync(snapshotOverride, options);
    } catch (err) {
      return { ok: false, error: err?.message || 'U7BUY session sync failed.' };
    } finally {
      if (inFlightU7buySync === p) inFlightU7buySync = null;
    }
  })();
  inFlightU7buySync = p;
  return p;
}

async function syncU7buyChatsToLedger(mappings) {
  if (!Array.isArray(mappings) || mappings.length === 0) return { updated: 0 };
  const baseUrl = await getLedgerBaseUrl();
  const resp = await fetch(`${baseUrl}/api/u7buy/chats`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({ mappings })
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Ledger error (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
  }
  return await resp.json().catch(() => ({ ok: true }));
}

function bgParseU7buyTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    const num = Number(s);
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000;
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

async function maybeAutoAuthenticateU7buyOrders(orders, tabId) {
  if (!Array.isArray(orders) || orders.length === 0) return;
  const stored = await chrome.storage.local.get([
    'autoAuthEnabled',
    'autoAuthEnabledAt',
    'autoAuthedDeals',
    'autoAuthKnownDeals'
  ]);
  autoAuthEnabledCache = Boolean(stored.autoAuthEnabled);
  if (!stored.autoAuthEnabled) return;
  const enabledAt = Number(stored.autoAuthEnabledAt) || Date.now();
  const done = stored.autoAuthedDeals && typeof stored.autoAuthedDeals === 'object' ? stored.autoAuthedDeals : {};
  const known = stored.autoAuthKnownDeals && typeof stored.autoAuthKnownDeals === 'object' ? stored.autoAuthKnownDeals : {};
  const now = Date.now();

  for (const order of orders) {
    const orderId = String(order?.orderId || order?.id || '').replace(/^u7s/i, '').trim();
    if (!orderId) continue;
    const key = `u7buy:${orderId}`;
    if (done[key] || known[key] || autoAuthInFlight.has(key)) continue;
    const statusCode = Number(order?.orderStatus ?? order?.status);
    if (!U7BUY_ACTIVE_STATUS_CODES.has(statusCode)) continue;
    const buyer = String(order?.memberName || order?.buyerUsername || order?.buyerName || order?.memberId || orderId).trim();
    if (!buyer) continue;
    const orderChatId = String(order?.chatId || order?.conversationId || '').trim().toLowerCase();

    const alreadyOpen = activeEpicBuyersList.some((active) => {
      if (!active) return false;
      const aDeal = String(active.dealId || '').replace(/^u7s/i, '').trim().toLowerCase();
      if (aDeal && aDeal === orderId.toLowerCase()) return true;
      if (orderChatId && active.chatId && String(active.chatId).trim().toLowerCase() === orderChatId) return true;
      return false;
    });
    if (alreadyOpen) continue;

    const rawTs = Number(order?.placedTime) > 0
      ? order.placedTime
      : (Number(order?.payTime) > 0 ? order.payTime : (order?.orderTimestamp ?? order?.createTime ?? order?.timestamp));
    const createdMs = bgParseU7buyTimestampMs(rawTs);
    if (!Number.isFinite(createdMs) || createdMs < enabledAt - AUTO_AUTH_BACKDATE_GRACE_MS) continue;

    const attempt = autoAuthAttempts.get(key) || { count: 0, lastAt: 0 };
    if (attempt.count >= AUTO_AUTH_MAX_ATTEMPTS || now - attempt.lastAt < AUTO_AUTH_RETRY_MS) continue;
    autoAuthAttempts.set(key, { count: attempt.count + 1, lastAt: now });

    autoAuthInFlight.add(key);
    autoAuthSerialChain = autoAuthSerialChain
      .then(async () => {
        try {
          const [tabs, u7Meta] = await Promise.all([
            getCandidateU7buyTabs(tabId),
            loadU7buyMeta()
          ]);
          let context = null;
          let usedTabId = null;
          for (const tab of tabs) {
            try {
              const ctx = await chrome.tabs.sendMessage(tab.id, {
                type: 'U7BUY_EXTRACT_ORDER_CONTEXT',
                orderId,
                chatId: order?.chatId || order?.conversationId || undefined,
                buyerUsernameHint: buyer,
                startDelivery: true,
                fallbackTalkjsToken: u7Meta?.talkjsToken || undefined,
                fallbackSellerChatUid: u7Meta?.sellerChatUid || undefined
              });
              if (ctx && !ctx.error) {
                context = ctx;
                usedTabId = tab.id;
                break;
              }
            } catch {}
          }
          if (!context) {
            const bgCtx = await bgExtractU7buyOrderContext(orderId, {
              chatId: order?.chatId || order?.conversationId || undefined,
              buyerUsernameHint: buyer,
              startDelivery: true
            });
            if (bgCtx && !bgCtx.error) {
              context = bgCtx;
            }
          }
          if (!context || context.error) return;
          const res = await queueBuyerInEpicManager(context, usedTabId);
          if (!res?.ok) return;
          const curStored = await chrome.storage.local.get('autoAuthedDeals');
          const nextDone = curStored.autoAuthedDeals && typeof curStored.autoAuthedDeals === 'object'
            ? { ...curStored.autoAuthedDeals }
            : {};
          nextDone[key] = Date.now();
          const allKeys = Object.keys(nextDone);
          if (allKeys.length > AUTO_AUTH_MAX_REMEMBERED) {
            allKeys
              .sort((a, b) => nextDone[a] - nextDone[b])
              .slice(0, allKeys.length - AUTO_AUTH_MAX_REMEMBERED)
              .forEach((k) => delete nextDone[k]);
          }
          await chrome.storage.local.set({ autoAuthedDeals: nextDone });
          console.log('[U7BUY Bridge] Auto-authenticate started for buyer', context.buyerUsername || buyer);
        } catch (err) {
          console.warn('[U7BUY Bridge] Auto-authenticate failed:', err);
        } finally {
          autoAuthInFlight.delete(key);
        }
        await new Promise((r) => setTimeout(r, AUTO_AUTH_STAGGER_MS));
      })
      .catch(() => {
        autoAuthInFlight.delete(key);
      });
  }
}

async function processU7buyOrdersPayload(orders, tabId, forceSync) {
  if (!Array.isArray(orders) || orders.length === 0) {
    return { ok: true, created: 0, updated: 0, skipped: 0 };
  }
  maybeAutoAuthenticateU7buyOrders(orders, tabId).catch(() => {});

  const { loggedU7buyOrders = {} } = await chrome.storage.local.get('loggedU7buyOrders');
  const toSend = [];
  const nextCache = { ...loggedU7buyOrders };
  let skipped = 0;

  for (const order of orders) {
    const orderId = String(order?.orderId || order?.id || '').replace(/^u7s/i, '').trim();
    if (!orderId) {
      skipped += 1;
      continue;
    }
    const statusNum = Number(order?.orderStatus ?? order?.status);
    if (statusNum === 0 || (statusNum === 6 && 'placedTime' in order && !(Number(order.placedTime) > 0))) {
      skipped += 1;
      continue;
    }
    const status = String(order?.orderStatus ?? order?.status ?? '');
    const hasChat = Boolean(order?.chatId || order?.conversationId);
    const hasBuyer = Boolean(order?.memberName || order?.buyerUsername);
    const stateKey = `${status}:${hasChat ? 'chat' : 'nochat'}:${hasBuyer ? 'buyer' : 'nobuyer'}:${order?.toBeEarned ?? order?.subTotal ?? ''}`;
    if (!forceSync && (loggedU7buyOrders[orderId] === stateKey || inFlightU7buyOrderIds.has(orderId))) {
      skipped += 1;
      continue;
    }
    inFlightU7buyOrderIds.add(orderId);
    toSend.push({ order, orderId, stateKey });
  }

  if (toSend.length === 0) {
    return { ok: true, created: 0, updated: 0, skipped };
  }

  let created = 0;
  let updated = 0;
  const baseUrl = await getLedgerBaseUrl();

  try {
    for (let i = 0; i < toSend.length; i += 50) {
      const chunk = toSend.slice(i, i + 50);
      const resp = await fetch(`${baseUrl}/api/orders/u7buy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-secret': WEBHOOK_SECRET
        },
        body: JSON.stringify({ orders: chunk.map((c) => c.order) })
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        return { ok: false, error: `Ledger error (HTTP ${resp.status}): ${errText.slice(0, 200)}`, created, updated, skipped };
      }
      const data = await resp.json().catch(() => ({}));
      created += Number(data.created || 0);
      updated += Number(data.updated || 0);
      skipped += Number(data.skipped || 0);
      for (const c of chunk) {
        nextCache[c.orderId] = c.stateKey;
      }
    }
    await chrome.storage.local.set({ loggedU7buyOrders: nextCache });
    return { ok: true, created, updated, skipped };
  } finally {
    for (const c of toSend) inFlightU7buyOrderIds.delete(c.orderId);
  }
}

function bgFlattenTalkjsContent(content, fallbackPlaintext) {
  if (typeof fallbackPlaintext === 'string' && fallbackPlaintext.trim()) {
    return fallbackPlaintext.trim();
  }
  if (!Array.isArray(content)) return '';
  function walk(node) {
    if (typeof node === 'string') return node;
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node.children)) {
      return node.children.map(walk).join('');
    }
    if (node.type === 'mention' && typeof node.text === 'string') {
      return `@${node.text}`;
    }
    if (typeof node.text === 'string') return node.text;
    return '';
  }
  const blocks = [];
  for (const block of content) {
    const txt = walk(block).trim();
    if (txt) blocks.push(txt);
  }
  return blocks.join('\n').trim();
}

function bgOpenTalkjsRpc(token, sellerChatUid, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) {
      reject(new Error('Missing TalkJS token.'));
      return;
    }
    const uid = String(sellerChatUid || bgDecodeJwtPayload(cleanToken)?.sub || '').trim();
    const randId = String(Math.floor(100000000 + Math.random() * 900000000));
    const wsUrl = `${U7BUY_TALKJS_WS_HOST}/v1/${U7BUY_TALKJS_APP_ID}/realtime/${encodeURIComponent(uid)}?talkjs-client-build=standalone&talkjs-core=1.12.1&talkjs-client-id=${randId}&talkjs-time=${Date.now()}`;
    const ws = new WebSocket(wsUrl);
    let nextCallId = 1;
    let closed = false;
    const pending = new Map();

    const cleanup = (err) => {
      for (const [, w] of pending) {
        clearTimeout(w.timer);
        w.reject(err);
      }
      pending.clear();
    };

    const close = () => {
      if (closed) return;
      closed = true;
      cleanup(new Error('TalkJS WebSocket closed'));
      try { ws.close(); } catch {}
    };

    const request = (method, path, data = {}, headers = {}) => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('TalkJS WebSocket not open'));
      }
      const callId = nextCallId++;
      return new Promise((reqResolve, reqReject) => {
        const timer = setTimeout(() => {
          pending.delete(callId);
          reqReject(new Error(`TalkJS RPC timeout: ${method} ${path}`));
        }, timeoutMs);
        pending.set(callId, { resolve: reqResolve, reject: reqReject, timer });
        try {
          ws.send(JSON.stringify([callId, method, path, data, headers]));
        } catch (err) {
          pending.delete(callId);
          clearTimeout(timer);
          reqReject(err);
        }
      });
    };

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string' || !event.data.startsWith('[')) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (!Array.isArray(frame) || frame.length < 2) return;
      const [frameId, second, payload] = frame;
      if (second === 'PUBLISH') {
        if (!closed && ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify([frameId, 'ACK'])); } catch {}
        }
        return;
      }
      if (typeof frameId === 'number' && typeof second === 'number') {
        const waiter = pending.get(frameId);
        if (waiter) {
          pending.delete(frameId);
          clearTimeout(waiter.timer);
          waiter.resolve({ status: second, data: payload ?? null });
        }
      }
    });

    ws.addEventListener('close', () => {
      closed = true;
      cleanup(new Error('TalkJS WebSocket closed before response'));
    });

    const openTimer = setTimeout(() => {
      close();
      reject(new Error('Timed out connecting to TalkJS'));
    }, timeoutMs);

    ws.addEventListener('open', async () => {
      clearTimeout(openTimer);
      try {
        const authRes = await request('POST', '/session/renew', { token: cleanToken }, {});
        if (authRes.status < 200 || authRes.status >= 300) {
          throw new Error(`TalkJS auth failed (status ${authRes.status})`);
        }
        resolve({ request, close });
      } catch (err) {
        close();
        reject(err);
      }
    }, { once: true });

    ws.addEventListener('error', () => {
      clearTimeout(openTimer);
      close();
      reject(new Error('TalkJS WebSocket error'));
    }, { once: true });
  });
}

async function sendU7buyMessageDirectlyFromBg(chatId, text) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId || !text) return { success: false };
  const meta = await loadU7buyMeta();
  if (!bgIsTalkjsTokenValid(meta)) return { success: false, error: 'TalkJS token missing or expired.' };
  let rpc = null;
  try {
    rpc = await bgOpenTalkjsRpc(meta.talkjsToken, meta.sellerChatUid, 10000);
    const res = await rpc.request('POST', `/conversations/${encodeURIComponent(cleanChatId)}/messages`, {
      content: [{ type: 'text', children: [text] }],
      idempotencyKey: bgGenerateTalkjsIdempotencyKey()
    });
    if (res.status < 200 || res.status >= 300) {
      const errDetail = [
        res.data?.errorCode,
        res.data?.reasons ? JSON.stringify(res.data.reasons) : null
      ].filter(Boolean).join(': ');
      return { success: false, error: `TalkJS rejected message (status ${res.status}${errDetail ? ` - ${errDetail}` : ''})` };
    }
    return { success: true, messageId: res.data?.id || res.data?.message?.id || null };
  } catch (err) {
    return { success: false, error: err?.message || 'TalkJS send failed.' };
  } finally {
    rpc?.close();
  }
}

async function pollU7buyChatMessagesDirectlyFromBg(chatId) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId) return { ok: false, messages: [] };
  const meta = await loadU7buyMeta();
  if (!bgIsTalkjsTokenValid(meta)) return { ok: false, messages: [] };
  const sellerUid = meta.sellerChatUid
    ? String(meta.sellerChatUid)
    : (bgDecodeJwtPayload(meta.talkjsToken)?.sub ? String(bgDecodeJwtPayload(meta.talkjsToken).sub) : null);
  let rpc = null;
  try {
    rpc = await bgOpenTalkjsRpc(meta.talkjsToken, sellerUid, 9000);
    const res = await rpc.request('GET', `/me/conversations/${encodeURIComponent(cleanChatId)}/messages`, {
      limit: 40
    });
    if (res.status < 200 || res.status >= 300) return { ok: false, messages: [] };
    const rawList = Array.isArray(res.data?.data)
      ? res.data.data
      : Array.isArray(res.data?.messages)
        ? res.data.messages
        : [];
    const messages = [];
    for (const m of rawList) {
      if (!m || m.type !== 'UserMessage') continue;
      if (m.custom && typeof m.custom === 'object' && m.custom.type === 'u7-chat-card') continue;
      const senderObj = m.sender && typeof m.sender === 'object' ? m.sender : null;
      const senderId = typeof m.senderId === 'string' && m.senderId.trim()
        ? m.senderId.trim()
        : typeof senderObj?.id === 'string' && senderObj.id.trim()
          ? senderObj.id.trim()
          : null;
      if (!senderId) continue;
      const text = bgFlattenTalkjsContent(m.content, m.plaintext);
      if (!text) continue;
      const isSelf =
        (sellerUid && senderId === sellerUid) ||
        BG_BOT_SELF_PREFIXES.some((p) => text.startsWith(p));
      const rawCreated = Number(m.createdAt);
      const createdAtMs =
        Number.isFinite(rawCreated) && rawCreated > 0
          ? rawCreated < 1e12
            ? rawCreated * 1000
            : rawCreated
          : Date.now();
      messages.push({
        id: String(m.id || `${cleanChatId}:${createdAtMs}:${text.slice(0, 48)}`),
        chatId: cleanChatId,
        text,
        senderId,
        senderUsername: typeof senderObj?.name === 'string' ? senderObj.name.trim() : null,
        isFromBuyer: !isSelf,
        createdAtMs
      });
    }
    messages.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return { ok: true, messages: messages.slice(-40) };
  } catch {
    return { ok: false, messages: [] };
  } finally {
    rpc?.close();
  }
}

async function pushU7buyOffersBatchToLedger(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const operations = rows
    .map((row) => {
      const id = String(row?.offerId ?? row?.id ?? '').trim();
      if (!id) return null;
      const isOnSale = Number(row.onSale) === 1;
      const title = [row.entityName, row.areaName, row.faceValue, row.deliveryName]
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean)
        .join(' · ') || `U7BUY Offer ${id}`;
      const price = Number(row.priceUsd ?? 0);
      const rawPrice = Number(row.originalPrice ?? row.priceUsd ?? 0);
      const lowestPrice =
        row.lowestSellingPrice !== undefined && row.lowestSellingPrice !== null && String(row.lowestSellingPrice).trim() !== ''
          ? Number(row.lowestSellingPrice)
          : null;
      const inventory =
        row.inventory !== undefined && row.inventory !== null && String(row.inventory).trim() !== ''
          ? Math.max(0, Math.floor(Number(row.inventory)))
          : null;
      return {
        action: 'upsert',
        offer: {
          externalOfferId: `u7buy:${id}`,
          platform: 'u7buy',
          currency: 'USD',
          title,
          description: [row.businessName, row.deliveryName].filter(Boolean).join(' · ') || null,
          price: Number.isFinite(price) ? Number(price.toFixed(2)) : 0,
          rawPrice: Number.isFinite(rawPrice) ? Number(rawPrice.toFixed(2)) : 0,
          lowestPrice: lowestPrice !== null && Number.isFinite(lowestPrice) ? Number(lowestPrice.toFixed(2)) : null,
          inventory,
          skuId: row.skuId !== undefined && row.skuId !== null ? String(row.skuId) : null,
          spuId: row.spuId !== undefined && row.spuId !== null ? String(row.spuId) : null,
          deliveryType: typeof row.deliveryName === 'string' ? row.deliveryName : null,
          categoryId: typeof row.businessName === 'string' && row.businessName.trim() ? row.businessName.trim() : 'Top Up',
          gameId: typeof row.entityName === 'string' && row.entityName.trim() ? row.entityName.trim() : 'Fortnite',
          status: isOnSale ? 'APPROVED' : 'PAUSED',
          keepInSale: isOnSale,
          onSale: isOnSale,
          syncStatus: 'SYNCED'
        }
      };
    })
    .filter(Boolean);
  if (operations.length === 0) return;
  const baseUrl = await getLedgerBaseUrl();
  await fetch(`${baseUrl}/api/offers/batch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({ operations })
  }).catch(() => {});
}

async function handleU7buyOffersAction(action, payload) {
  if (!['detect', 'onSale', 'updateData'].includes(action)) {
    return { error: 'Unsupported U7BUY offer action.' };
  }
  const tabs = await getCandidateU7buyTabs();
  const preferredTab =
    tabs.find((t) => /\/member\/supply-management/i.test(t.url || '')) ||
    tabs[0];
  if (!preferredTab?.id) {
    return { error: 'Open u7buy.com (Supply Management) in a browser tab first.' };
  }
  try {
    const res = await chrome.tabs.sendMessage(preferredTab.id, {
      type: 'U7BUY_OFFERS_ACTION',
      requestId: crypto.randomUUID(),
      action,
      payload: payload && typeof payload === 'object' ? payload : {}
    });
    if (res?.ok && (action === 'onSale' || action === 'updateData')) {
      const detectRes = await chrome.tabs.sendMessage(preferredTab.id, {
        type: 'U7BUY_OFFERS_ACTION',
        requestId: crypto.randomUUID(),
        action: 'detect',
        payload: {}
      }).catch(() => null);
      if (Array.isArray(detectRes?.rows)) {
        await pushU7buyOffersBatchToLedger(detectRes.rows).catch(() => {});
      }
    }
    return res || { error: 'Empty U7BUY offers response.' };
  } catch {
    return { error: 'Reload the u7buy.com tab and try again.' };
  }
}

async function sendU7buyMessagesFromLedger(recipients, message) {
  if (!Array.isArray(recipients) || recipients.length === 0 || typeof message !== 'string' || !message.trim()) {
    return { error: 'Invalid U7BUY recipients or message.' };
  }
  const text = message.trim();
  const [tabs, u7Meta] = await Promise.all([
    getCandidateU7buyTabs(),
    loadU7buyMeta()
  ]);
  const primaryTab = tabs[0] || null;
  const results = [];
  let stopped = false;

  for (const recipient of recipients) {
    const buyerUsername = String(recipient?.buyerUsername || '').trim();
    const orderId = String(recipient?.orderId || '').replace(/^u7s/i, '').trim();
    let chatId = String(recipient?.chatId || '').trim();

    if (!chatId && orderId) {
      if (primaryTab?.id !== undefined) {
        const ctx = await chrome.tabs.sendMessage(primaryTab.id, {
          type: 'U7BUY_EXTRACT_ORDER_CONTEXT',
          orderId,
          buyerUsernameHint: buyerUsername,
          fallbackTalkjsToken: u7Meta?.talkjsToken || undefined,
          fallbackSellerChatUid: u7Meta?.sellerChatUid || undefined
        }).catch(() => null);
        if (ctx?.chatId) chatId = String(ctx.chatId).trim();
      }
      if (!chatId) {
        const bgCtx = await bgExtractU7buyOrderContext(orderId, {
          buyerUsernameHint: buyerUsername,
          startDelivery: false
        }).catch(() => null);
        if (bgCtx?.chatId) chatId = String(bgCtx.chatId).trim();
      }
    }

    if (!chatId) {
      results.push({
        buyerUsername: buyerUsername || orderId || 'unknown',
        status: 'not_found',
        detail: 'No U7BUY conversation ID found for this buyer/order.'
      });
      continue;
    }

    let sendRes = null;
    if (primaryTab?.id !== undefined) {
      sendRes = await chrome.tabs.sendMessage(primaryTab.id, {
        type: 'U7BUY_SEND_SINGLE_MESSAGE',
        requestId: crypto.randomUUID(),
        chatId,
        text,
        fallbackTalkjsToken: u7Meta?.talkjsToken || undefined,
        fallbackSellerChatUid: u7Meta?.sellerChatUid || undefined
      }).catch(() => null);
    }
    if (!sendRes?.success) {
      sendRes = await sendU7buyMessageDirectlyFromBg(chatId, text);
    }
    if (sendRes?.success) {
      results.push({
        buyerUsername: buyerUsername || orderId || 'unknown',
        status: 'sent',
        detail: sendRes.messageId ? `Sent (${sendRes.messageId})` : 'Sent via TalkJS'
      });
    } else {
      const errDetail = sendRes?.error || 'Could not send message via TalkJS.';
      results.push({
        buyerUsername: buyerUsername || orderId || 'unknown',
        status: 'failed',
        detail: errDetail
      });
      if (/auth|token|expired/i.test(errDetail)) {
        stopped = true;
        break;
      }
    }
  }
  return { results, stopped };
}

async function handleU7buySyncAll(senderTabId) {
  const sessionRes = await syncU7buySessionToLedger(undefined, { force: true, tabId: senderTabId });
  const tabs = await getCandidateU7buyTabs(senderTabId);
  const tab = tabs[0] || null;
  let ordersFound = 0;
  let ordersError = null;
  let syncedViaTab = false;
  if (tab?.id !== undefined) {
    const syncRes = await chrome.tabs.sendMessage(tab.id, {
      type: 'U7BUY_SYNC_ORDERS_NOW'
    }).catch(() => null);
    if (syncRes?.ordersFound) ordersFound = Number(syncRes.ordersFound) || 0;
    if (syncRes?.error) ordersError = syncRes.error;
    if (syncRes?.ok && Array.isArray(syncRes?.orders)) {
      syncedViaTab = true;
      if (syncRes.orders.length > 0) {
        await processU7buyOrdersPayload(syncRes.orders, tab.id, true);
      }
    }
  }
  if (!syncedViaTab) {
    const bgRes = await bgPollRecentU7buyOrders(true);
    if (bgRes?.ok) {
      ordersFound = Math.max(ordersFound, Number(bgRes.ordersFound || 0));
      ordersError = null;
    } else if (!ordersError && bgRes?.error) {
      ordersError = bgRes.error;
    }
  }
  return {
    ok: Boolean(sessionRes?.ok || ordersFound > 0),
    session: sessionRes,
    ordersFound,
    error: ordersError || (!sessionRes?.ok ? sessionRes?.error : undefined)
  };
}

// ============================================================================
// GameBoost Integration Helpers (Session, Orders, TalkJS WS Fallback, Offers)
// ============================================================================

async function getCandidateGameboostTabs(preferredTabId = null) {
  const tabs = await chrome.tabs.query({
    url: ['*://partner.gameboost.com/*']
  });
  const ordered = [];
  const seen = new Set();
  const pushTab = (tab) => {
    if (tab && tab.id !== undefined && !seen.has(tab.id)) {
      seen.add(tab.id);
      ordered.push(tab);
    }
  };
  if (typeof preferredTabId === 'number') {
    pushTab(tabs.find((t) => t.id === preferredTabId));
  }
  tabs.filter((t) => t.active && /\/currencies\/orders\/\d+/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/currencies\/orders\/\d+/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active && /\/top-ups\/orders/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/top-ups\/orders/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active && /\/top-ups\/offers/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => /\/top-ups\/offers/i.test(t.url || '')).forEach(pushTab);
  tabs.filter((t) => t.active).forEach(pushTab);
  tabs.forEach(pushTab);
  return ordered;
}

function bgDecodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const clean = token.replace(/^Bearer\s+/i, '').replace(/^u7buy_/i, '').trim();
  const parts = clean.split('.');
  if (parts.length < 2) return null;
  try {
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    const bin = atob(b64);
    let jsonStr = bin;
    if (typeof TextDecoder !== 'undefined') {
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      jsonStr = new TextDecoder('utf-8').decode(bytes);
    }
    const payload = JSON.parse(jsonStr);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

async function loadGameboostMeta() {
  if (cachedGameboostMeta) return { ...cachedGameboostMeta };
  try {
    const stored = await chrome.storage.local.get('gameboostSessionMeta');
    cachedGameboostMeta = stored?.gameboostSessionMeta && typeof stored.gameboostSessionMeta === 'object'
      ? { ...stored.gameboostSessionMeta }
      : {};
  } catch {
    cachedGameboostMeta = {};
  }
  return { ...cachedGameboostMeta };
}

async function saveGameboostMeta(patch) {
  const cur = await loadGameboostMeta();
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      next[k] = v;
    }
  }
  if (next.talkjsToken) {
    const payload = bgDecodeJwtPayload(next.talkjsToken);
    if (!next.talkjsTokenExp && Number.isFinite(Number(payload?.exp)) && Number(payload.exp) > 0) {
      next.talkjsTokenExp = Math.floor(Number(payload.exp));
    }
    if (!next.sellerChatUid && payload?.sub) {
      next.sellerChatUid = String(payload.sub).trim();
    }
  }
  cachedGameboostMeta = next;
  if (chrome.storage?.local) {
    await chrome.storage.local.set({ gameboostSessionMeta: next }).catch(() => {});
  }
  return next;
}

async function collectGameboostCookieData() {
  const [partnerCookies, rootCookies] = await Promise.all([
    chrome.cookies.getAll({ url: 'https://partner.gameboost.com/' }),
    chrome.cookies.getAll({ url: 'https://gameboost.com/' })
  ]);
  const nowMs = Date.now();
  const byName = new Map();
  for (const cookie of [...rootCookies, ...partnerCookies]) {
    if (!cookie?.name || !cookie?.value) continue;
    if (cookie.expirationDate && cookie.expirationDate * 1000 <= nowMs) continue;
    byName.set(cookie.name, cookie.value);
  }
  const entries = Array.from(byName.entries()).sort(([a], [b]) => a.localeCompare(b));
  const cookieString = entries.map(([k, v]) => `${k}=${v}`).join('; ');
  const hasNonAnalyticsCookie = Array.from(byName.keys()).some((name) => !ANALYTICS_COOKIE_PATTERN.test(name));
  return {
    cookieString,
    count: byName.size,
    hasNonAnalyticsCookie
  };
}

async function runGameboostSessionSync(snapshotOverride, options = {}) {
  const curMeta = await loadGameboostMeta();
  let tabSnap = null;
  if (options.force || !bgIsTalkjsTokenValid(curMeta) || !curMeta.sellerChatUid || !curMeta.inertiaVersion) {
    const tabs = await getCandidateGameboostTabs(options.tabId);
    for (const tab of tabs) {
      try {
        const res = await chrome.tabs.sendMessage(tab.id, {
          type: 'GAMEBOOST_GET_SESSION_SNAPSHOT'
        });
        if (res && typeof res === 'object' && (res.inertiaVersion || res.sellerId || res.talkjsToken)) {
          tabSnap = res;
          break;
        }
      } catch {}
    }
  }

  const cookieData = await collectGameboostCookieData();
  const merged = await saveGameboostMeta({
    inertiaVersion: snapshotOverride?.inertiaVersion || tabSnap?.inertiaVersion || curMeta.inertiaVersion,
    sellerId: snapshotOverride?.sellerId || tabSnap?.sellerId || curMeta.sellerId,
    sellerUsername: snapshotOverride?.sellerUsername || tabSnap?.sellerUsername || curMeta.sellerUsername,
    sellerChatUid: snapshotOverride?.sellerChatUid || tabSnap?.sellerChatUid || curMeta.sellerChatUid,
    talkjsToken: snapshotOverride?.talkjsToken || tabSnap?.talkjsToken || curMeta.talkjsToken,
    talkjsTokenExp: snapshotOverride?.talkjsTokenExp || tabSnap?.talkjsTokenExp || curMeta.talkjsTokenExp,
    eurToUsdRate: snapshotOverride?.eurToUsdRate || tabSnap?.eurToUsdRate || curMeta.eurToUsdRate
  });

  if ((!cookieData.cookieString || (options.auto && !cookieData.hasNonAnalyticsCookie)) && !merged.talkjsToken) {
    if (options.auto) return { skipped: true };
    return { ok: false, error: 'Sign in on partner.gameboost.com first.' };
  }

  const syncKey = [
    cookieData.cookieString || '',
    merged.inertiaVersion || '',
    merged.sellerId || '',
    merged.sellerChatUid || '',
    merged.talkjsToken || '',
    merged.eurToUsdRate || ''
  ].join('\n');

  if (options.auto && !options.force) {
    const { lastGameboostSyncedKey, lastGameboostSyncedAt } = await chrome.storage.local.get([
      'lastGameboostSyncedKey',
      'lastGameboostSyncedAt'
    ]);
    if (
      lastGameboostSyncedKey === syncKey &&
      typeof lastGameboostSyncedAt === 'number' &&
      Date.now() - lastGameboostSyncedAt < COOKIE_REFRESH_SKIP_MS
    ) {
      return {
        ok: true,
        success: true,
        skipped: true,
        hasTalkjsToken: bgIsTalkjsTokenValid(merged),
        updatedAt: new Date(lastGameboostSyncedAt).toISOString()
      };
    }
  }

  const baseUrl = await getLedgerBaseUrl();
  const res = await fetch(`${baseUrl}/api/gameboost/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({
      cookies: cookieData.cookieString || undefined,
      inertiaVersion: merged.inertiaVersion || undefined,
      sellerId: merged.sellerId || undefined,
      sellerUsername: merged.sellerUsername || undefined,
      sellerChatUid: merged.sellerChatUid || undefined,
      talkjsToken: merged.talkjsToken || undefined,
      talkjsTokenExp: merged.talkjsTokenExp || undefined,
      eurToUsdRate: merged.eurToUsdRate || undefined,
      userAgent: navigator.userAgent
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, error: `Ledger error (HTTP ${res.status}): ${errText.slice(0, 200)}` };
  }
  const data = await res.json().catch(() => ({}));
  await chrome.storage.local.set({
    lastGameboostSyncedKey: syncKey,
    lastGameboostSyncedAt: Date.now()
  });
  return {
    ok: true,
    success: true,
    hasTalkjsToken: Boolean(data.talkjsTokenValid ?? data.hasTalkjsToken ?? bgIsTalkjsTokenValid(merged)),
    sellerId: data.sellerId ?? merged.sellerId ?? null,
    sellerUsername: data.sellerUsername ?? merged.sellerUsername ?? null,
    sellerChatUid: data.sellerChatUid ?? merged.sellerChatUid ?? null,
    eurToUsdRate: data.eurToUsdRate ?? merged.eurToUsdRate ?? null,
    updatedAt: data.updatedAt
  };
}

async function syncGameboostSessionToLedger(snapshotOverride, options = {}) {
  if (inFlightGameboostSync && !options.force) {
    return inFlightGameboostSync;
  }
  if (inFlightGameboostSync) {
    await inFlightGameboostSync.catch(() => {});
  }
  const p = (async () => {
    try {
      return await runGameboostSessionSync(snapshotOverride, options);
    } catch (err) {
      return { ok: false, error: err?.message || 'GameBoost session sync failed.' };
    } finally {
      if (inFlightGameboostSync === p) inFlightGameboostSync = null;
    }
  })();
  inFlightGameboostSync = p;
  return p;
}

async function syncGameboostChatsToLedger(mappings) {
  if (!Array.isArray(mappings) || mappings.length === 0) return { updated: 0 };
  const baseUrl = await getLedgerBaseUrl();
  const resp = await fetch(`${baseUrl}/api/gameboost/chats`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({ mappings })
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Ledger error (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
  }
  return await resp.json().catch(() => ({ ok: true }));
}

function bgParseGameboostTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    const num = Number(s);
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000;
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

async function maybeAutoAuthenticateGameboostOrders(orders, tabId) {
  if (!Array.isArray(orders) || orders.length === 0) return;
  const stored = await chrome.storage.local.get([
    'autoAuthEnabled',
    'autoAuthEnabledAt',
    'autoAuthedDeals',
    'autoAuthKnownDeals'
  ]);
  autoAuthEnabledCache = Boolean(stored.autoAuthEnabled);
  if (!stored.autoAuthEnabled) return;
  const enabledAt = Number(stored.autoAuthEnabledAt) || Date.now();
  const done = stored.autoAuthedDeals && typeof stored.autoAuthedDeals === 'object' ? stored.autoAuthedDeals : {};
  const known = stored.autoAuthKnownDeals && typeof stored.autoAuthKnownDeals === 'object' ? stored.autoAuthKnownDeals : {};
  const now = Date.now();

  for (const order of orders) {
    const orderId = String(order?.id || order?.orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
    if (!orderId) continue;
    const key = `gameboost:${orderId}`;
    if (done[key] || known[key] || autoAuthInFlight.has(key)) continue;
    const statusStr = String(order?.status || '').trim().toLowerCase();
    if (!GB_ACTIVE_STATUSES.has(statusStr)) continue;
    const buyer = String(order?.buyer?.username || order?.buyerUsername || order?.buyer?.id || orderId).trim();
    if (!buyer) continue;
    const orderChatId = String(order?.conversation_id || order?.chatId || '').trim().toLowerCase();

    const alreadyOpen = activeEpicBuyersList.some((active) => {
      if (!active) return false;
      const aDeal = String(active.dealId || '').replace(/^gb:/i, '').replace(/^#/, '').trim().toLowerCase();
      if (aDeal && aDeal === orderId.toLowerCase()) return true;
      if (orderChatId && active.chatId && String(active.chatId).trim().toLowerCase() === orderChatId) return true;
      return false;
    });
    if (alreadyOpen) continue;

    const createdMs = bgParseGameboostTimestampMs(order?.sold_at ?? order?.created_at ?? order?.timestamp);
    if (!Number.isFinite(createdMs) || createdMs < enabledAt - AUTO_AUTH_BACKDATE_GRACE_MS) continue;

    const attempt = autoAuthAttempts.get(key) || { count: 0, lastAt: 0 };
    if (attempt.count >= AUTO_AUTH_MAX_ATTEMPTS || now - attempt.lastAt < AUTO_AUTH_RETRY_MS) continue;
    autoAuthAttempts.set(key, { count: attempt.count + 1, lastAt: now });

    autoAuthInFlight.add(key);
    autoAuthSerialChain = autoAuthSerialChain
      .then(async () => {
        try {
          const tabs = await getCandidateGameboostTabs(tabId);
          let context = null;
          let usedTabId = null;
          for (const tab of tabs) {
            try {
              const ctx = await chrome.tabs.sendMessage(tab.id, {
                type: 'GAMEBOOST_EXTRACT_ORDER_CONTEXT',
                orderId,
                chatId: order?.conversation_id || order?.chatId || undefined,
                buyerUsernameHint: buyer
              });
              if (ctx && !ctx.error) {
                context = ctx;
                usedTabId = tab.id;
                break;
              }
            } catch {}
          }
          if (!context) {
            const bgCtx = await bgExtractGameboostOrderContext(orderId, {
              chatId: order?.conversation_id || order?.chatId || undefined,
              buyerUsernameHint: buyer
            });
            if (bgCtx && !bgCtx.error) {
              context = bgCtx;
            }
          }
          if (!context || context.error) return;
          const res = await queueBuyerInEpicManager(context, usedTabId);
          if (!res?.ok) return;
          const curStored = await chrome.storage.local.get('autoAuthedDeals');
          const nextDone = curStored.autoAuthedDeals && typeof curStored.autoAuthedDeals === 'object'
            ? { ...curStored.autoAuthedDeals }
            : {};
          nextDone[key] = Date.now();
          const allKeys = Object.keys(nextDone);
          if (allKeys.length > AUTO_AUTH_MAX_REMEMBERED) {
            allKeys
              .sort((a, b) => nextDone[a] - nextDone[b])
              .slice(0, allKeys.length - AUTO_AUTH_MAX_REMEMBERED)
              .forEach((k) => delete nextDone[k]);
          }
          await chrome.storage.local.set({ autoAuthedDeals: nextDone });
          console.log('[GameBoost Bridge] Auto-authenticate started for buyer', context.buyerUsername || buyer);
        } catch (err) {
          console.warn('[GameBoost Bridge] Auto-authenticate failed:', err);
        } finally {
          autoAuthInFlight.delete(key);
        }
        await new Promise((r) => setTimeout(r, AUTO_AUTH_STAGGER_MS));
      })
      .catch(() => {
        autoAuthInFlight.delete(key);
      });
  }
}

async function processGameboostOrdersPayload(orders, tabId, forceSync, eurToUsdRate) {
  if (!Array.isArray(orders) || orders.length === 0) {
    return { ok: true, created: 0, updated: 0, skipped: 0 };
  }
  maybeAutoAuthenticateGameboostOrders(orders, tabId).catch(() => {});

  const { loggedGameboostOrders = {} } = await chrome.storage.local.get('loggedGameboostOrders');
  const toSend = [];
  const nextCache = { ...loggedGameboostOrders };
  let skipped = 0;

  for (const order of orders) {
    const orderId = String(order?.id || order?.orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
    if (!orderId) {
      skipped += 1;
      continue;
    }
    const status = String(order?.status ?? '');
    const hasChat = Boolean(order?.conversation_id || order?.chatId);
    const hasBuyer = Boolean(order?.buyer?.username || order?.buyerUsername);
    const priceKey =
      order?.display_seller_earnings?.value ??
      order?.seller_earnings?.value ??
      order?.display_price?.value ??
      order?.price?.value ??
      order?.price?.amount ??
      order?.price ??
      '';
    const stateKey = `${status}:${hasChat ? 'chat' : 'nochat'}:${hasBuyer ? 'buyer' : 'nobuyer'}:${priceKey}:net`;
    if (!forceSync && (loggedGameboostOrders[orderId] === stateKey || inFlightGameboostOrderIds.has(orderId))) {
      skipped += 1;
      continue;
    }
    inFlightGameboostOrderIds.add(orderId);
    toSend.push({ order, orderId, stateKey });
  }

  if (toSend.length === 0) {
    return { ok: true, created: 0, updated: 0, skipped };
  }

  let created = 0;
  let updated = 0;
  const baseUrl = await getLedgerBaseUrl();

  try {
    for (let i = 0; i < toSend.length; i += 50) {
      const chunk = toSend.slice(i, i + 50);
      const bodyPayload = { orders: chunk.map((c) => c.order) };
      if (Number(eurToUsdRate) > 0) bodyPayload.eurToUsdRate = Number(eurToUsdRate);
      const resp = await fetch(`${baseUrl}/api/orders/gameboost`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-secret': WEBHOOK_SECRET
        },
        body: JSON.stringify(bodyPayload)
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        return { ok: false, error: `Ledger error (HTTP ${resp.status}): ${errText.slice(0, 200)}`, created, updated, skipped };
      }
      const data = await resp.json().catch(() => ({}));
      created += Number(data.created || 0);
      updated += Number(data.updated || 0);
      skipped += Number(data.skipped || 0);
      for (const c of chunk) {
        nextCache[c.orderId] = c.stateKey;
      }
    }
    await chrome.storage.local.set({ loggedGameboostOrders: nextCache });
    return { ok: true, created, updated, skipped };
  } finally {
    for (const c of toSend) inFlightGameboostOrderIds.delete(c.orderId);
  }
}

function bgOpenGameboostTalkjsRpc(token, sellerChatUid, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) {
      reject(new Error('Missing GameBoost TalkJS token.'));
      return;
    }
    const uid = String(sellerChatUid || bgDecodeJwtPayload(cleanToken)?.sub || '').trim();
    const randId = String(Math.floor(100000000 + Math.random() * 900000000));
    const wsUrl = `${GB_TALKJS_WS_HOST}/v1/${GB_TALKJS_APP_ID}/realtime/${encodeURIComponent(uid)}?talkjs-client-build=jssdk-dev&talkjs-core=1.9.1&talkjs-client-id=${randId}&talkjs-time=${Date.now()}`;
    const ws = new WebSocket(wsUrl);
    let nextCallId = 1;
    let closed = false;
    const pending = new Map();

    const cleanup = (err) => {
      for (const [, w] of pending) {
        clearTimeout(w.timer);
        w.reject(err);
      }
      pending.clear();
    };

    const close = () => {
      if (closed) return;
      closed = true;
      cleanup(new Error('TalkJS WebSocket closed'));
      try { ws.close(); } catch {}
    };

    const request = (method, path, data = {}, headers = {}) => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('TalkJS WebSocket not open'));
      }
      const callId = nextCallId++;
      return new Promise((reqResolve, reqReject) => {
        const timer = setTimeout(() => {
          pending.delete(callId);
          reqReject(new Error(`TalkJS RPC timeout: ${method} ${path}`));
        }, timeoutMs);
        pending.set(callId, { resolve: reqResolve, reject: reqReject, timer });
        try {
          ws.send(JSON.stringify([callId, method, path, data, headers]));
        } catch (err) {
          pending.delete(callId);
          clearTimeout(timer);
          reqReject(err);
        }
      });
    };

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string' || !event.data.startsWith('[')) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (!Array.isArray(frame) || frame.length < 2) return;
      const [frameId, second, payload] = frame;
      if (second === 'PUBLISH') {
        if (!closed && ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify([frameId, 'ACK'])); } catch {}
        }
        return;
      }
      if (typeof frameId === 'number' && typeof second === 'number') {
        const waiter = pending.get(frameId);
        if (waiter) {
          pending.delete(frameId);
          clearTimeout(waiter.timer);
          waiter.resolve({ status: second, data: payload ?? null });
        }
      }
    });

    ws.addEventListener('close', () => {
      closed = true;
      cleanup(new Error('TalkJS WebSocket closed before response'));
    });

    const openTimer = setTimeout(() => {
      close();
      reject(new Error('Timed out connecting to GameBoost TalkJS'));
    }, timeoutMs);

    ws.addEventListener('open', async () => {
      clearTimeout(openTimer);
      try {
        const authRes = await request('POST', '/session/renew', { token: cleanToken }, {});
        if (authRes.status < 200 || authRes.status >= 300) {
          throw new Error(`GameBoost TalkJS auth failed (status ${authRes.status})`);
        }
        resolve({ request, close });
      } catch (err) {
        close();
        reject(err);
      }
    }, { once: true });

    ws.addEventListener('error', () => {
      clearTimeout(openTimer);
      close();
      reject(new Error('GameBoost TalkJS WebSocket error'));
    }, { once: true });
  });
}

async function sendGameboostMessageDirectlyFromBg(chatId, text) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId || !text) return { success: false };
  const meta = await bgRefreshGameboostMetaIfNeeded();
  if (!bgIsTalkjsTokenValid(meta)) return { success: false, error: 'GameBoost TalkJS token missing or expired.' };
  let rpc = null;
  try {
    rpc = await bgOpenGameboostTalkjsRpc(meta.talkjsToken, meta.sellerChatUid, 10000);
    const idempotencyKey = bgGenerateTalkjsIdempotencyKey();
    const res = await rpc.request('POST', `/conversations/${encodeURIComponent(cleanChatId)}/messages`, {
      content: [{ type: 'text', children: [text] }],
      idempotencyKey
    });
    if (res.status < 200 || res.status >= 300) {
      return { success: false, error: `TalkJS rejected message (status ${res.status})` };
    }
    return { success: true, messageId: res.data?.id || res.data?.message?.id || null };
  } catch (err) {
    return { success: false, error: err?.message || 'GameBoost TalkJS send failed.' };
  } finally {
    rpc?.close();
  }
}

async function pollGameboostChatMessagesDirectlyFromBg(chatId) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId) return { ok: false, messages: [] };
  const meta = await bgRefreshGameboostMetaIfNeeded();
  if (!bgIsTalkjsTokenValid(meta)) return { ok: false, messages: [] };
  const sellerUid = meta.sellerChatUid ? String(meta.sellerChatUid) : null;
  let rpc = null;
  try {
    rpc = await bgOpenGameboostTalkjsRpc(meta.talkjsToken, sellerUid, 9000);
    const res = await rpc.request('GET', `/me/conversations/${encodeURIComponent(cleanChatId)}/messages`, {
      limit: 40
    });
    if (res.status < 200 || res.status >= 300) return { ok: false, messages: [] };
    const rawList = Array.isArray(res.data?.data)
      ? res.data.data
      : Array.isArray(res.data?.messages)
        ? res.data.messages
        : [];
    const messages = [];
    for (const m of rawList) {
      if (!m || String(m.type || 'UserMessage') !== 'UserMessage') continue;
      const senderObj = m.sender && typeof m.sender === 'object' ? m.sender : null;
      const senderId = typeof m.senderId === 'string' && m.senderId.trim()
        ? m.senderId.trim()
        : typeof senderObj?.id === 'string' && senderObj.id.trim()
          ? senderObj.id.trim()
          : null;
      if (!senderId) continue;
      const text = bgFlattenTalkjsContent(m.content, m.plaintext);
      if (!text) continue;
      const isSelf =
        (sellerUid && senderId === sellerUid) ||
        BG_BOT_SELF_PREFIXES.some((p) => text.startsWith(p));
      const createdAtMs = Number(m.createdAt);
      messages.push({
        id: String(m.id || `${cleanChatId}:${createdAtMs || Date.now()}:${text.slice(0, 48)}`),
        chatId: cleanChatId,
        text,
        senderId,
        senderUsername: typeof senderObj?.name === 'string' ? senderObj.name.trim() : null,
        isFromBuyer: !isSelf,
        createdAtMs: Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : Date.now()
      });
    }
    messages.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return { ok: true, messages: messages.slice(-40) };
  } catch {
    return { ok: false, messages: [] };
  } finally {
    rpc?.close();
  }
}

function bgReadGameboostMoneyValue(moneyObj) {
  if (typeof moneyObj === 'number' && Number.isFinite(moneyObj)) return moneyObj;
  if (moneyObj && typeof moneyObj === 'object') {
    if (moneyObj.value !== undefined && moneyObj.value !== null && String(moneyObj.value).trim() !== '') {
      const v = Number(moneyObj.value);
      if (Number.isFinite(v)) return v;
    }
    if (moneyObj.amount !== undefined && moneyObj.amount !== null && String(moneyObj.amount).trim() !== '') {
      const a = Number(moneyObj.amount);
      if (Number.isFinite(a)) return a / 100;
    }
  }
  return 0;
}

async function pushGameboostOffersBatchToLedger(rows, eurToUsdRate) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const meta = await loadGameboostMeta();
  const rate =
    Number(eurToUsdRate) > 0
      ? Number(eurToUsdRate)
      : Number(meta.eurToUsdRate) > 0
        ? Number(meta.eurToUsdRate)
        : null;
  const operations = rows
    .map((row) => {
      const id = row?.id !== undefined && row?.id !== null ? String(row.id).trim() : '';
      if (!id) return null;
      const rawStatus = String(row.status || '').trim().toLowerCase();
      const isListed = rawStatus === 'listed';
      const dbStatus = isListed ? 'APPROVED' : rawStatus === 'archived' ? 'DELETED' : 'PAUSED';
      const eurPrice = bgReadGameboostMoneyValue(row.price);
      const dispUsd = bgReadGameboostMoneyValue(row.display_price);
      const usdPrice = dispUsd > 0 ? dispUsd : eurPrice > 0 && rate ? eurPrice * rate : eurPrice;
      const stockNum =
        row.stock !== undefined && row.stock !== null && String(row.stock).trim() !== ''
          ? Math.max(0, Math.floor(Number(row.stock)))
          : null;
      return {
        action: 'upsert',
        offer: {
          externalOfferId: `gb:${id}`,
          platform: 'gameboost',
          currency: 'USD',
          title: (typeof row.title === 'string' && row.title.trim()) || `GameBoost Offer #${id}`,
          description: typeof row.description === 'string' && row.description.trim() ? row.description.trim() : null,
          price: Number.isFinite(usdPrice) ? Number(usdPrice.toFixed(2)) : 0,
          rawPrice: Number.isFinite(eurPrice) ? Number(eurPrice.toFixed(6)) : 0,
          inventory: stockNum !== null && Number.isFinite(stockNum) ? stockNum : null,
          deliveryType: row.delivery_time?.format || row.delivery_method || null,
          categoryId: 'Top Up',
          gameId: row.game?.name?.trim() || 'Fortnite',
          status: dbStatus,
          keepInSale: isListed,
          onSale: isListed,
          syncStatus: 'SYNCED'
        }
      };
    })
    .filter(Boolean);
  if (operations.length === 0) return;
  const baseUrl = await getLedgerBaseUrl();
  await fetch(`${baseUrl}/api/offers/batch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-secret': WEBHOOK_SECRET
    },
    body: JSON.stringify({ operations })
  }).catch(() => {});
}

async function handleGameboostOffersAction(action, payload) {
  if (!['detect', 'list', 'unlist', 'edit'].includes(action)) {
    return { error: 'Unsupported GameBoost offer action.' };
  }
  const tabs = await getCandidateGameboostTabs();
  const preferredTab =
    tabs.find((t) => /\/top-ups\/offers/i.test(t.url || '')) ||
    tabs[0];
  if (!preferredTab?.id) {
    return { error: 'Open partner.gameboost.com in a browser tab first.' };
  }
  try {
    const res = await chrome.tabs.sendMessage(preferredTab.id, {
      type: 'GAMEBOOST_OFFERS_ACTION',
      requestId: crypto.randomUUID(),
      action,
      payload: payload && typeof payload === 'object' ? payload : {}
    });
    if (res?.ok && (action === 'list' || action === 'unlist' || action === 'edit')) {
      const detectRes = await chrome.tabs.sendMessage(preferredTab.id, {
        type: 'GAMEBOOST_OFFERS_ACTION',
        requestId: crypto.randomUUID(),
        action: 'detect',
        payload: {}
      }).catch(() => null);
      if (Array.isArray(detectRes?.rows)) {
        await pushGameboostOffersBatchToLedger(detectRes.rows, detectRes.eurToUsdRate).catch(() => {});
      }
    }
    return res || { error: 'Empty GameBoost offers response.' };
  } catch {
    return { error: 'Reload the partner.gameboost.com tab and try again.' };
  }
}

async function sendGameboostMessagesFromLedger(recipients, message) {
  if (!Array.isArray(recipients) || recipients.length === 0 || typeof message !== 'string' || !message.trim()) {
    return { error: 'Invalid GameBoost recipients or message.' };
  }
  const text = message.trim();
  const tabs = await getCandidateGameboostTabs();
  const primaryTab = tabs[0] || null;
  const results = [];
  let stopped = false;

  for (const recipient of recipients) {
    const buyerUsername = String(recipient?.buyerUsername || '').trim();
    const orderId = String(recipient?.orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
    let chatId = String(recipient?.chatId || '').trim();

    if (!chatId && orderId) {
      if (primaryTab?.id !== undefined) {
        const ctx = await chrome.tabs.sendMessage(primaryTab.id, {
          type: 'GAMEBOOST_EXTRACT_ORDER_CONTEXT',
          orderId,
          buyerUsernameHint: buyerUsername
        }).catch(() => null);
        if (ctx?.chatId) chatId = String(ctx.chatId).trim();
      }
      if (!chatId) {
        const bgCtx = await bgExtractGameboostOrderContext(orderId, {
          buyerUsernameHint: buyerUsername
        }).catch(() => null);
        if (bgCtx?.chatId) chatId = String(bgCtx.chatId).trim();
      }
    }

    if (!chatId) {
      results.push({
        buyerUsername: buyerUsername || orderId || 'unknown',
        status: 'not_found',
        detail: 'No GameBoost conversation ID found for this buyer/order.'
      });
      continue;
    }

    let sendRes = null;
    if (primaryTab?.id !== undefined) {
      sendRes = await chrome.tabs.sendMessage(primaryTab.id, {
        type: 'GAMEBOOST_SEND_SINGLE_MESSAGE',
        requestId: crypto.randomUUID(),
        chatId,
        text
      }).catch(() => null);
    }
    if (!sendRes?.success) {
      sendRes = await sendGameboostMessageDirectlyFromBg(chatId, text);
    }
    if (sendRes?.success) {
      results.push({
        buyerUsername: buyerUsername || orderId || 'unknown',
        status: 'sent',
        detail: sendRes.messageId ? `Sent (${sendRes.messageId})` : 'Sent via TalkJS'
      });
    } else {
      const errDetail = sendRes?.error || 'Could not send message via GameBoost TalkJS.';
      results.push({
        buyerUsername: buyerUsername || orderId || 'unknown',
        status: 'failed',
        detail: errDetail
      });
      if (/auth|token|expired/i.test(errDetail)) {
        stopped = true;
        break;
      }
    }
  }
  return { results, stopped };
}

async function handleGameboostSyncAll(senderTabId) {
  const sessionRes = await syncGameboostSessionToLedger(undefined, { force: true, tabId: senderTabId });
  const tabs = await getCandidateGameboostTabs(senderTabId);
  const tab = tabs[0] || null;
  let ordersFound = 0;
  let ordersError = null;
  let syncedViaTab = false;
  if (tab?.id !== undefined) {
    const syncRes = await chrome.tabs.sendMessage(tab.id, {
      type: 'GAMEBOOST_SYNC_ORDERS_NOW'
    }).catch(() => null);
    if (syncRes?.ordersFound) ordersFound = Number(syncRes.ordersFound) || 0;
    if (syncRes?.error) ordersError = syncRes.error;
    if (syncRes?.ok && Array.isArray(syncRes?.orders)) {
      syncedViaTab = true;
      if (syncRes.orders.length > 0) {
        await processGameboostOrdersPayload(syncRes.orders, tab.id, true, syncRes.eurToUsdRate);
      }
    }
  }
  if (!syncedViaTab) {
    const bgRes = await bgPollRecentGameboostOrders(true);
    if (bgRes?.ok) {
      ordersFound = Math.max(ordersFound, Number(bgRes.ordersFound || 0));
      ordersError = null;
    } else if (!ordersError && bgRes?.error) {
      ordersError = bgRes.error;
    }
  }
  return {
    ok: Boolean(sessionRes?.ok || ordersFound > 0),
    session: sessionRes,
    ordersFound,
    error: ordersError || (!sessionRes?.ok ? sessionRes?.error : undefined)
  };
}

function bgParseGameboostInertiaHtml(html) {
  if (!html || typeof html !== 'string') return null;
  const scriptMatch = html.match(/<script[^>]*data-page=["']app["'][^>]*>([\s\S]*?)<\/script>/i);
  if (scriptMatch?.[1]) {
    try {
      return JSON.parse(scriptMatch[1].trim());
    } catch {}
  }
  const divMatch = html.match(/<div[^>]*id=["']app["'][^>]*data-page=["']([^"']+)["']/i);
  if (divMatch?.[1]) {
    try {
      const unescaped = divMatch[1]
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      return JSON.parse(unescaped);
    } catch {}
  }
  return null;
}

async function bgPersistGameboostMetaFromPage(page) {
  if (!page || typeof page !== 'object') return;
  const props = page.props && typeof page.props === 'object' ? page.props : null;
  const authUser = props?.auth && typeof props.auth === 'object' ? props.auth.user : null;
  const rates = props?.exchange_rates && typeof props.exchange_rates === 'object' ? props.exchange_rates : null;
  const eurToUsd = Number(rates?.eur_to_usd);
  await saveGameboostMeta({
    inertiaVersion: typeof page.version === 'string' ? page.version : undefined,
    sellerId: authUser?.id !== undefined && authUser?.id !== null ? String(authUser.id).trim() : undefined,
    sellerUsername: typeof authUser?.username === 'string' ? authUser.username.trim() : undefined,
    sellerChatUid: authUser?.chat_id !== undefined && authUser?.chat_id !== null ? String(authUser.chat_id).trim() : undefined,
    talkjsToken: typeof authUser?.chat_token === 'string' ? authUser.chat_token.trim() : undefined,
    eurToUsdRate: Number.isFinite(eurToUsd) && eurToUsd > 0 ? eurToUsd : undefined
  }).catch(() => {});
}

async function bgGameboostInertiaGet(path, partialComponent, partialData) {
  const meta = await loadGameboostMeta();
  const url = path.startsWith('http')
    ? path
    : `https://partner.gameboost.com${path.startsWith('/') ? path : `/${path}`}`;
  const headers = {
    Accept: 'text/html, application/xhtml+xml',
    'X-Inertia': 'true',
    'X-Requested-With': 'XMLHttpRequest'
  };
  if (meta.inertiaVersion) {
    headers['X-Inertia-Version'] = meta.inertiaVersion;
  }
  const xsrfCookie = await chrome.cookies.get({
    url: 'https://partner.gameboost.com/',
    name: 'XSRF-TOKEN'
  }).catch(() => null);
  if (xsrfCookie?.value) {
    try {
      headers['X-XSRF-TOKEN'] = decodeURIComponent(xsrfCookie.value);
    } catch {
      headers['X-XSRF-TOKEN'] = xsrfCookie.value;
    }
  }
  if (partialComponent && partialData) {
    headers['X-Inertia-Partial-Component'] = partialComponent;
    headers['X-Inertia-Partial-Data'] = partialData;
  }

  let resp;
  try {
    resp = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers,
      cache: 'no-store'
    });
  } catch (err) {
    return { ok: false, error: err?.message || 'Network error reaching GameBoost.' };
  }

  if (resp.status === 409) {
    const redirectUrl = resp.headers?.get?.('X-Inertia-Location') || url;
    const htmlResp = await fetch(redirectUrl, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store'
    }).catch(() => null);
    if (!htmlResp || !htmlResp.ok) {
      return { ok: false, error: `GameBoost Inertia version mismatch (409). Open partner.gameboost.com and retry.` };
    }
    const html = await htmlResp.text().catch(() => '');
    const page = bgParseGameboostInertiaHtml(html);
    if (!page) {
      return { ok: false, error: 'Could not parse GameBoost HTML page after 409.' };
    }
    await bgPersistGameboostMetaFromPage(page);
    return { ok: true, page };
  }

  if (!resp.ok) {
    return {
      ok: false,
      error: resp.status === 401 || resp.status === 403
        ? `GameBoost returned HTTP ${resp.status}. Open partner.gameboost.com in a Chrome tab and retry.`
        : `GameBoost HTTP ${resp.status}`
    };
  }

  const text = await resp.text().catch(() => '');
  const trimmed = text.trim();
  if (trimmed.startsWith('<')) {
    const page = bgParseGameboostInertiaHtml(trimmed);
    if (!page) {
      return { ok: false, error: 'GameBoost returned HTML/Cloudflare page. Open partner.gameboost.com and retry.' };
    }
    await bgPersistGameboostMetaFromPage(page);
    return { ok: true, page };
  }

  let page = null;
  try {
    page = trimmed ? JSON.parse(trimmed) : null;
  } catch {
    return { ok: false, error: 'Invalid GameBoost Inertia JSON.' };
  }
  if (!page) {
    return { ok: false, error: 'Empty GameBoost Inertia response.' };
  }
  await bgPersistGameboostMetaFromPage(page);
  return { ok: true, page };
}

async function bgRefreshGameboostMetaIfNeeded() {
  let meta = await loadGameboostMeta();
  if (bgIsTalkjsTokenValid(meta) && meta.inertiaVersion && meta.sellerChatUid) {
    return meta;
  }
  await bgGameboostInertiaGet('/analytics').catch(() => null);
  meta = await loadGameboostMeta();
  if (bgIsTalkjsTokenValid(meta)) return meta;
  try {
    const htmlResp = await fetch('https://partner.gameboost.com/analytics', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store'
    });
    if (htmlResp.ok) {
      const html = await htmlResp.text().catch(() => '');
      const page = bgParseGameboostInertiaHtml(html);
      if (page) {
        await bgPersistGameboostMetaFromPage(page);
        meta = await loadGameboostMeta();
      }
    }
  } catch {}
  return meta;
}

async function bgPollRecentGameboostOrders(forceSync = false) {
  try {
    const cookieData = await collectGameboostCookieData();
    if (!cookieData.cookieString || !cookieData.hasNonAnalyticsCookie) {
      return { ok: false, ordersFound: 0, error: 'Sign in on partner.gameboost.com first.' };
    }
    const perPage = forceSync ? 50 : 20;
    const res = await bgGameboostInertiaGet(
      `/top-ups/orders?page=1&per_page=${perPage}&sort=-sold_at`,
      'dashboard/currencies/orders/index/page',
      'currencyOrders,exchange_rates'
    );
    if (!res.ok) {
      return { ok: false, ordersFound: 0, error: res.error };
    }
    const orders = Array.isArray(res.page?.props?.currencyOrders?.data)
      ? res.page.props.currencyOrders.data
      : [];
    const meta = await loadGameboostMeta();
    const rateRaw = Number(res.page?.props?.exchange_rates?.eur_to_usd);
    const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : meta.eurToUsdRate ?? null;
    if (orders.length > 0) {
      await processGameboostOrdersPayload(orders, null, forceSync, rate);
    }
    return { ok: true, ordersFound: orders.length, orders, eurToUsdRate: rate };
  } catch (err) {
    return { ok: false, ordersFound: 0, error: err?.message || 'Background GameBoost poll failed.' };
  }
}

async function pollRecentGameboostOrdersWithFallback() {
  const tabs = await getCandidateGameboostTabs();
  for (const tab of tabs) {
    if (tab?.id === undefined) continue;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: 'GAMEBOOST_POLL_RECENT_ORDERS',
        requestId: crypto.randomUUID()
      });
      if (res?.ok) return res;
    } catch {}
  }
  return await bgPollRecentGameboostOrders(false);
}

async function bgExtractGameboostOrderContext(rawOrderId, opts = {}) {
  const cleanId = String(rawOrderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
  if (!cleanId) return { error: 'Missing GameBoost order ID.' };

  const res = await bgGameboostInertiaGet(`/currencies/orders/${encodeURIComponent(cleanId)}`);
  const order = res.page?.props?.currencyOrder;
  if (!res.ok || !order) {
    return { error: res.error || 'Could not load GameBoost order detail.' };
  }

  let meta = await loadGameboostMeta();
  if (!bgIsTalkjsTokenValid(meta)) {
    meta = await bgRefreshGameboostMetaIfNeeded();
  }

  const buyerUsername = String(order.buyer?.username || opts.buyerUsernameHint || '').trim() || cleanId;
  const buyerExternalId = order.buyer?.id !== undefined && order.buyer?.id !== null ? String(order.buyer.id).trim() : null;
  const conversationId =
    order.conversation_id !== undefined && order.conversation_id !== null
      ? String(order.conversation_id).trim()
      : opts.chatId
        ? String(opts.chatId).trim()
        : null;

  const credEntries = order.credentials && typeof order.credentials === 'object'
    ? Object.entries(order.credentials).map(([key, val]) => ({ key, val }))
    : [];
  const parsedCreds = bgParseMarketplaceCredentials(credEntries, []);

  let chatCombos = [];
  let seenMessageIds = [];
  const sellerChatUid = meta.sellerChatUid ? String(meta.sellerChatUid).trim() : '';
  const sellerUsername = meta.sellerUsername ? String(meta.sellerUsername).trim() : '';
  const ignoredTokens = [buyerUsername, sellerUsername, sellerChatUid];

  if (bgIsTalkjsTokenValid(meta) && conversationId) {
    let rpc = null;
    try {
      rpc = await bgOpenGameboostTalkjsRpc(meta.talkjsToken, sellerChatUid, 10000);
      const histRes = await rpc.request(
        'GET',
        `/me/conversations/${encodeURIComponent(conversationId)}/messages`,
        { limit: 40 }
      );
      const rawList = Array.isArray(histRes.data?.data)
        ? histRes.data.data
        : Array.isArray(histRes.data?.messages)
          ? histRes.data.messages
          : [];
      const extracted = bgExtractTalkjsChatCreds(
        rawList,
        sellerChatUid,
        conversationId,
        ignoredTokens,
        parsedCreds,
        { isU7buy: false }
      );
      chatCombos = extracted.chatCombos;
      seenMessageIds = extracted.seenMessageIds;
    } catch {} finally {
      rpc?.close();
    }
  }

  const rateRaw = Number(res.page?.props?.exchange_rates?.eur_to_usd);
  const eurToUsdRate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : meta.eurToUsdRate ?? null;

  return {
    platform: 'gameboost',
    buyerUsername,
    buyerExternalId,
    chatId: conversationId,
    dealId: `gb:${cleanId}`,
    checkoutCombos: parsedCreds.checkoutCombos,
    chatCombos,
    extraEmails: parsedCreds.extraEmails,
    extraPasswords: parsedCreds.extraPasswords,
    invalidLogins: parsedCreds.invalidLogins,
    seenMessageIds,
    orderForWebhook: order,
    eurToUsdRate
  };
}

async function handleGameboostSyncOrder(orderId) {
  const cleanId = String(orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
  if (!cleanId) {
    return { ok: false, error: 'Missing GameBoost order ID.' };
  }
  const tabs = await getCandidateGameboostTabs();
  let lastError = null;
  for (const tab of tabs) {
    if (tab?.id === undefined) continue;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: 'GAMEBOOST_FETCH_ORDER_DETAIL',
        requestId: crypto.randomUUID(),
        orderId: cleanId
      });
      if (res?.ok && res.order) {
        syncGameboostSessionToLedger(undefined, { auto: true }).catch(() => {});
        return {
          ok: true,
          order: res.order,
          eurToUsdRate: res.eurToUsdRate ?? null
        };
      }
      if (res?.error) lastError = res.error;
    } catch {}
  }

  const fallback = await bgGameboostInertiaGet(`/currencies/orders/${encodeURIComponent(cleanId)}`);
  if (fallback.ok && fallback.page?.props?.currencyOrder) {
    const meta = await loadGameboostMeta();
    const rateRaw = Number(fallback.page.props?.exchange_rates?.eur_to_usd);
    syncGameboostSessionToLedger(undefined, { auto: true }).catch(() => {});
    return {
      ok: true,
      order: fallback.page.props.currencyOrder,
      eurToUsdRate: Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : meta.eurToUsdRate ?? null
    };
  }

  return {
    ok: false,
    error:
      fallback.error ||
      lastError ||
      (tabs.length > 0
        ? 'Reload your partner.gameboost.com tab and retry.'
        : 'Open partner.gameboost.com in a Chrome tab and retry.')
  };
}

async function handleGameboostSyncOrders() {
  const tabs = await getCandidateGameboostTabs();
  let lastError = null;
  for (const tab of tabs) {
    if (tab?.id === undefined) continue;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: 'GAMEBOOST_SYNC_ORDERS_NOW'
      });
      if (res?.ok && Array.isArray(res.orders)) {
        syncGameboostSessionToLedger(undefined, { auto: true }).catch(() => {});
        return {
          ok: true,
          orders: res.orders,
          ordersFound: res.orders.length,
          eurToUsdRate: res.eurToUsdRate ?? null
        };
      }
      if (res?.error) lastError = res.error;
    } catch {}
  }

  const fallback = await bgGameboostInertiaGet(
    '/top-ups/orders?page=1&per_page=50&sort=-sold_at',
    'dashboard/currencies/orders/index/page',
    'currencyOrders,exchange_rates'
  );
  if (fallback.ok) {
    const orders = Array.isArray(fallback.page?.props?.currencyOrders?.data)
      ? fallback.page.props.currencyOrders.data
      : [];
    const meta = await loadGameboostMeta();
    const rateRaw = Number(fallback.page?.props?.exchange_rates?.eur_to_usd);
    syncGameboostSessionToLedger(undefined, { auto: true }).catch(() => {});
    return {
      ok: true,
      orders,
      ordersFound: orders.length,
      eurToUsdRate: Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : meta.eurToUsdRate ?? null
    };
  }

  return {
    ok: false,
    error:
      fallback.error ||
      lastError ||
      (tabs.length > 0
        ? 'Reload your partner.gameboost.com tab and retry.'
        : 'Open partner.gameboost.com in a Chrome tab and retry.')
  };
}

async function handleGameboostCompleteSale(payload) {
  const cleanId = String(payload?.orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
  if (!cleanId) {
    return { ok: false, error: 'Missing GameBoost order ID.' };
  }
  const tabs = await getCandidateGameboostTabs();
  if (tabs.length === 0) {
    return {
      ok: false,
      error: 'Open partner.gameboost.com in a Chrome tab and retry.'
    };
  }
  let lastError = null;
  for (const tab of tabs) {
    if (tab?.id === undefined) continue;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: 'GAMEBOOST_COMPLETE_ORDER_SALE',
        requestId: crypto.randomUUID(),
        orderId: cleanId,
        proofBase64: payload?.proofBase64 || '',
        mimeType: payload?.mimeType || 'image/png',
        filename: payload?.filename || `proof-${cleanId}.png`
      });
      if (res && typeof res === 'object' && res.ok === true) {
        return res;
      }
      if (res?.error) lastError = res.error;
    } catch {}
  }
  return {
    ok: false,
    error: lastError || 'Reload your partner.gameboost.com tab and retry.'
  };
}


