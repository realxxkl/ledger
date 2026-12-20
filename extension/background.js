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
          dealId: b.dealId || null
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
  'Неверная почта. Пожалуйста',
  'Неверный пароль. Пожалуйста',
  'Код подтверждения (2FA) от Epic Games отправлен',
  'Отправил новый код подтверждения (2FA)',
  'Неверный или устаревший код.',
  'Пожалуйста, подождите немного — я обрабатываю ваше пополнение'
];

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
    if (!existing || existing.periodInMinutes !== 1) {
      chrome.alarms.create(EPIC_WATCH_ALARM, {
        periodInMinutes: 1
      });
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
  });
}

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureKeepaliveAlarm();
    if (chrome.storage?.local) {
      chrome.storage.local.get('autoAuthEnabled', (stored) => {
        autoAuthEnabledCache = Boolean(stored?.autoAuthEnabled);
        updateEpicWatchInterval();
        syncEpicWatchAndPoll(false).catch(() => {});
      });
    } else {
      syncEpicWatchAndPoll(false).catch(() => {});
    }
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
  });
}

if (chrome.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    const domain = String(changeInfo?.cookie?.domain || '')
      .replace(/^\.+/, '')
      .toLowerCase();
    if (domain !== 'playerok.com' && !domain.endsWith('.playerok.com')) return;
    if (changeInfo.removed && changeInfo.cause === 'overwrite') return;

    if (cookieChangeDebounceTimer) {
      clearTimeout(cookieChangeDebounceTimer);
    }
    cookieChangeDebounceTimer = setTimeout(() => {
      cookieChangeDebounceTimer = null;
      syncPlayerokCookiesToLedger(undefined, undefined, { auto: true }).catch(() => {});
    }, 2000);
  });
}

ensureKeepaliveAlarm();
if (chrome.storage?.local) {
  chrome.storage.local.get('autoAuthEnabled', (stored) => {
    autoAuthEnabledCache = Boolean(stored?.autoAuthEnabled);
    updateEpicWatchInterval();
    syncEpicWatchAndPoll(false).catch(() => {});
  });
} else {
  syncEpicWatchAndPoll(false).catch(() => {});
}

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
  autoAuthEnabledCache = next;
  if (chrome.storage?.local) {
    if (next) {
      autoAuthAttempts.clear();
      const stored = await chrome.storage.local.get(['loggedDeals', 'autoAuthKnownDeals']);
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
      variables: { filter: { chatId: cleanId }, pagination: { first: 30 } }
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

        const tabs = await getCandidatePlayerokTabs();
        let delivered = false;
        let ambiguousTimeout = false;
        for (const tab of tabs) {
          try {
            const sendRes = await chrome.tabs.sendMessage(tab.id, {
              type: 'SEND_SINGLE_PLAYEROK_MESSAGE',
              requestId: crypto.randomUUID(),
              chatId: outItem.chatId,
              text: outItem.text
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
          const directRes = await sendPlayerokMessageDirectlyFromBg(outItem.chatId, outItem.text);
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
    const tabs = await getCandidatePlayerokTabs();
    const primaryTab = tabs[0] || null;
    for (const watch of watchedSnapshot) {
      if (watch.isWaiting === false) continue;
      try {
        let pollRes = null;
        if (primaryTab?.id !== undefined) {
          pollRes = await chrome.tabs.sendMessage(primaryTab.id, {
            type: 'POLL_PLAYEROK_CHAT_MESSAGES',
            requestId: crypto.randomUUID(),
            chatId: watch.chatId
          }).catch(() => null);
        }
        if (!pollRes?.ok || !Array.isArray(pollRes.messages)) {
          pollRes = await pollPlayerokChatMessagesDirectlyFromBg(watch.chatId);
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
    }

    if (shouldPollChats && !epicChatPollBusy) {
      lastEpicChatPollAt = nowMs;
      pollWatchedChatsQueue(Array.from(watchedChatsById.values())).catch(() => {});
    }
  } finally {
    epicWatchBusy = false;
  }
}

