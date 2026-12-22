(function () {
  const REQUEST_SOURCE = 'LEDGER_PLAYEROK_PRESENCE_REQUEST';
  const RESPONSE_SOURCE = 'LEDGER_PLAYEROK_PRESENCE_RESULT';
  const MESSAGE_REQUEST_SOURCE = 'LEDGER_PLAYEROK_SEND_MESSAGES_REQUEST';
  const MESSAGE_RESPONSE_SOURCE = 'LEDGER_PLAYEROK_SEND_MESSAGES_RESULT';
  const OFFERS_REQUEST_SOURCE = 'LEDGER_PLAYEROK_OFFERS_REQUEST';
  const OFFERS_RESPONSE_SOURCE = 'LEDGER_PLAYEROK_OFFERS_RESULT';
  const COOKIES_SYNC_REQUEST_SOURCE = 'LEDGER_PLAYEROK_SYNC_COOKIES_REQUEST';
  const COOKIES_SYNC_RESPONSE_SOURCE = 'LEDGER_PLAYEROK_SYNC_COOKIES_RESULT';
  const U7BUY_SYNC_SESSION_REQUEST_SOURCE = 'LEDGER_U7BUY_SYNC_SESSION_REQUEST';
  const U7BUY_SYNC_SESSION_RESPONSE_SOURCE = 'LEDGER_U7BUY_SYNC_SESSION_RESULT';
  const U7BUY_OFFERS_REQUEST_SOURCE = 'LEDGER_U7BUY_OFFERS_REQUEST';
  const U7BUY_OFFERS_RESPONSE_SOURCE = 'LEDGER_U7BUY_OFFERS_RESULT';
  const U7BUY_SEND_MESSAGES_REQUEST_SOURCE = 'LEDGER_U7BUY_SEND_MESSAGES_REQUEST';
  const U7BUY_SEND_MESSAGES_RESPONSE_SOURCE = 'LEDGER_U7BUY_SEND_MESSAGES_RESULT';
  const GAMEBOOST_SYNC_SESSION_REQUEST_SOURCE = 'LEDGER_GAMEBOOST_SYNC_SESSION_REQUEST';
  const GAMEBOOST_SYNC_SESSION_RESPONSE_SOURCE = 'LEDGER_GAMEBOOST_SYNC_SESSION_RESULT';
  const GAMEBOOST_OFFERS_REQUEST_SOURCE = 'LEDGER_GAMEBOOST_OFFERS_REQUEST';
  const GAMEBOOST_OFFERS_RESPONSE_SOURCE = 'LEDGER_GAMEBOOST_OFFERS_RESULT';
  const GAMEBOOST_SEND_MESSAGES_REQUEST_SOURCE = 'LEDGER_GAMEBOOST_SEND_MESSAGES_REQUEST';
  const GAMEBOOST_SEND_MESSAGES_RESPONSE_SOURCE = 'LEDGER_GAMEBOOST_SEND_MESSAGES_RESULT';

  document.documentElement.dataset.playerokBridge = '1';
  document.documentElement.dataset.gameboostOrderRelay = '1';

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, buyerUsernames } = event.data;
    if (
      typeof requestId !== 'string' ||
      !Array.isArray(buyerUsernames) ||
      buyerUsernames.length === 0 ||
      buyerUsernames.length > 50 ||
      buyerUsernames.some((username) => typeof username !== 'string' || !username.trim())
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_PLAYEROK_PRESENCE_SCAN',
      buyerUsernames
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the Playerok extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The Playerok extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== MESSAGE_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, recipients, message } = event.data;
    if (
      typeof requestId !== 'string' ||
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
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_PLAYEROK_SEND_MESSAGES',
      recipients,
      message
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: MESSAGE_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the Playerok extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The Playerok extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== OFFERS_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, action, itemId } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !['detect', 'republish', 'discontinue'].includes(action) ||
      (action !== 'detect' &&
        (typeof itemId !== 'string' || !/^[0-9a-zA-Z-]{8,64}$/.test(itemId)))
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_PLAYEROK_OFFERS_ACTION',
      action,
      itemId
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: OFFERS_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the Playerok extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The Playerok extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== COOKIES_SYNC_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, refreshFirst } = event.data;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_PLAYEROK_SYNC_COOKIES',
      refreshFirst: refreshFirst !== false
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: COOKIES_SYNC_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the Playerok extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The Playerok extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== U7BUY_SYNC_SESSION_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId } = event.data;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_U7BUY_SYNC_SESSION'
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: U7BUY_SYNC_SESSION_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== U7BUY_OFFERS_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, action, payload } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !['detect', 'onSale', 'updateData'].includes(action)
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_U7BUY_OFFERS_ACTION',
      action,
      payload: payload && typeof payload === 'object' ? payload : {}
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: U7BUY_OFFERS_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== U7BUY_SEND_MESSAGES_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, recipients, message } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !Array.isArray(recipients) ||
      recipients.length === 0 ||
      recipients.length > 20 ||
      recipients.some((recipient) =>
        !recipient ||
        typeof recipient.buyerUsername !== 'string' ||
        !recipient.buyerUsername.trim()
      ) ||
      typeof message !== 'string' ||
      !message.trim() ||
      message.length > 2000
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_U7BUY_SEND_MESSAGES',
      recipients,
      message
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: U7BUY_SEND_MESSAGES_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== GAMEBOOST_SYNC_SESSION_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId } = event.data;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_GAMEBOOST_SYNC_SESSION'
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: GAMEBOOST_SYNC_SESSION_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== GAMEBOOST_OFFERS_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, action, payload } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !['detect', 'list', 'unlist', 'edit'].includes(action)
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_GAMEBOOST_OFFERS_ACTION',
      action,
      payload: payload && typeof payload === 'object' ? payload : {}
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: GAMEBOOST_OFFERS_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== GAMEBOOST_SEND_MESSAGES_REQUEST_SOURCE
    ) {
      return;
    }

    const { requestId, recipients, message } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !Array.isArray(recipients) ||
      recipients.length === 0 ||
      recipients.length > 20 ||
      recipients.some((recipient) =>
        !recipient ||
        typeof recipient.buyerUsername !== 'string' ||
        !recipient.buyerUsername.trim()
      ) ||
      typeof message !== 'string' ||
      !message.trim() ||
      message.length > 2000
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_GAMEBOOST_SEND_MESSAGES',
      recipients,
      message
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: GAMEBOOST_SEND_MESSAGES_RESPONSE_SOURCE,
        requestId,
        payload: error
          ? { error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== 'LEDGER_GAMEBOOST_SYNC_ORDER_REQUEST'
    ) {
      return;
    }

    const { requestId, orderId } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      typeof orderId !== 'string' ||
      !orderId.trim()
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_GAMEBOOST_SYNC_ORDER',
      orderId: orderId.trim()
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: 'LEDGER_GAMEBOOST_SYNC_ORDER_RESULT',
        requestId,
        payload: error
          ? { ok: false, error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { ok: false, error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== 'LEDGER_GAMEBOOST_SYNC_ORDERS_REQUEST'
    ) {
      return;
    }

    const { requestId } = event.data;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_GAMEBOOST_SYNC_ORDERS'
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: 'LEDGER_GAMEBOOST_SYNC_ORDERS_RESULT',
        requestId,
        payload: error
          ? { ok: false, error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { ok: false, error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== 'LEDGER_GAMEBOOST_COMPLETE_SALE_REQUEST'
    ) {
      return;
    }

    const { requestId, payload } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !payload ||
      typeof payload !== 'object'
    ) {
      return;
    }

    chrome.runtime.sendMessage({
      type: 'LEDGER_GAMEBOOST_COMPLETE_SALE',
      payload
    }, (response) => {
      const error = chrome.runtime.lastError;
      window.postMessage({
        source: 'LEDGER_GAMEBOOST_COMPLETE_SALE_RESULT',
        requestId,
        payload: error
          ? { ok: false, error: 'Could not reach the extension. Check that it is enabled and reloaded.' }
          : response || { ok: false, error: 'The extension returned no result.' }
      }, window.location.origin);
    });
  });
})();
