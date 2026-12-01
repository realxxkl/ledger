const LEDGER_WEBHOOK_URL = 'https://ledger-one-gules.vercel.app/api/orders/playerok';
const WEBHOOK_SECRET = '62c1194930525e81e4a1daddfb5a89971a6cfafcc70ff12b6b507c40713748f3'; // Must match WEBHOOK_SECRET in .env.local
const MAX_CONCURRENT_WEBHOOKS = 4;
const inFlightDealIds = new Set();
let storageWriteQueue = Promise.resolve();
let activeMessageBatch = false;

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
    syncPlayerokCookiesToLedger(message.ordersQuery, message.ordersVariables)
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

async function processDealsPayload(deals, tabId, forceSync) {
  if (!Array.isArray(deals)) {
    return { accepted: 0, alreadyLogged: 0, missingCostPreset: 0, skipped: 0, failed: 0, error: 'Invalid order batch' };
  }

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
    const cacheState = `${deal.status}:${isCompleteDeal ? 'complete' : 'partial'}:${hasValidChat ? 'chat' : 'nochat'}`;
    const lastLoggedState = loggedDeals[deal.id];
    const alreadyComplete = lastLoggedState === `${deal.status}:complete:chat`;
    const samePartial =
      lastLoggedState === cacheState ||
      (!isCompleteDeal && !hasValidChat && (lastLoggedState === `${deal.status}:partial` || lastLoggedState === deal.status));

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
  return result;
}

function persistLoggedDeals(loggedDeals) {
  const write = storageWriteQueue.then(() => chrome.storage.local.set({ loggedDeals }));
  storageWriteQueue = write.catch((error) => {
    console.error('[Playerok Bridge] Could not save the order sync state:', error);
  });
  return write;
}

async function syncOffersToLedger(offers) {
  if (!Array.isArray(offers) || offers.length === 0) return { count: 0 };
  const ledgerTabs = await chrome.tabs.query({
    url: ['http://localhost/*', 'http://127.0.0.1/*', 'https://ledger-one-gules.vercel.app/*']
  });
  const baseUrl = ledgerTabs[0]?.url ? new URL(ledgerTabs[0].url).origin : 'https://ledger-one-gules.vercel.app';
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
  return { success: true, count: offers.length };
}

async function syncPlayerokCookiesToLedger(ordersQuery, ordersVariables) {
  try {
    const cookies = await chrome.cookies.getAll({ domain: 'playerok.com' });
    if (!cookies || cookies.length === 0) {
      return { error: 'No Playerok cookies found in Chrome. Make sure you are logged in to Playerok.' };
    }

    const cookieString = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const ledgerTabs = await chrome.tabs.query({
      url: ['http://localhost/*', 'http://127.0.0.1/*', 'https://ledger-one-gules.vercel.app/*']
    });
    const baseUrl = ledgerTabs[0]?.url ? new URL(ledgerTabs[0].url).origin : 'https://ledger-one-gules.vercel.app';
    const targetUrl = `${baseUrl}/api/playerok/session`;

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-secret': WEBHOOK_SECRET
      },
      body: JSON.stringify({
        cookies: cookieString,
        ordersQuery: typeof ordersQuery === 'string' && ordersQuery.trim() ? ordersQuery.trim() : undefined,
        ordersVariables: typeof ordersVariables === 'string' && ordersVariables.trim() ? ordersVariables.trim() : undefined
      })
    });

    if (!res.ok) {
      const errText = await res.text();
      return { error: `Ledger error (HTTP ${res.status}): ${errText.slice(0, 200)}` };
    }

    const data = await res.json();
    return {
      success: true,
      count: cookies.length,
      hasOrdersQuery: Boolean(ordersQuery && ordersQuery.trim()),
      updatedAt: data.updatedAt
    };
  } catch (err) {
    return { error: err.message || 'Failed to sync cookies to Ledger.' };
  }
}

async function syncChatsToLedger(mappings) {
  if (!Array.isArray(mappings) || mappings.length === 0) return { updated: 0 };
  const ledgerTabs = await chrome.tabs.query({
    url: ['http://localhost/*', 'http://127.0.0.1/*', 'https://ledger-one-gules.vercel.app/*']
  });
  const baseUrl = ledgerTabs[0]?.url ? new URL(ledgerTabs[0].url).origin : 'https://ledger-one-gules.vercel.app';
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

