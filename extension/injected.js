(function () {
  const TARGET_STATUSES = new Set([
    'PAID',
    'IN_PROGRESS',
    'PENDING',
    'SENT',
    'CONFIRMED',
    'COMPLETED',
    'REFUNDED',
    'REFUND',
    'ROLLED_BACK',
    'ROLLEDBACK',
    'ROLLED-BACK',
    'CANCELLED',
    'CANCELED',
    'DISPUTED',
    'DISPUTE'
  ]);
  const MAX_SYNC_PAGES = 1000;
  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const originalFetch = window.fetch;
  let lastEmittedHash = '';
  let firstOrdersQuery = null;
  let firstItemsQuery = null;
  let syncing = false;
  let offersSyncing = false;
  let refundScanTimer = null;
  const discoveredOffersMap = new Map();

  // Live GraphQL-sourced maps: normalizedBuyerUsername -> Set of chatIds, dealId -> chat and buyer.
  const buyerChatMap = new Map();
  const buyerDisplayNameMap = new Map();
  const dealChatMap = new Map();
  const chatDealsByChatId = new Map();
  const richDealsById = new Map();
  const chatMessagesByChatId = new Map();
  const emittedLiveMessageKeys = new Set();
  const currentSellerIdentity = { id: null, username: null };

  const EPIC_QUEUE_EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/;
  const EPIC_QUEUE_EMAIL_GLOBAL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
  const EPIC_QUEUE_URL_RE = /https?:\/\/\S+/gi;
  const EPIC_QUEUE_IGNORED_DOMAINS = ['playerok.com', 'epicgames.com'];
  const EPIC_QUEUE_TIME_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
  const EPIC_QUEUE_DATE_RE = /^\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?$/;
  const EPIC_QUEUE_ASCII_RE = /^[\x21-\x7E]+$/;
  const EPIC_QUEUE_FILLER = new Set([
    'привет', 'здравствуйте', 'здравствуй', 'приветствую', 'здрасте', 'ку', 'хай',
    'секунду', 'сек', 'секундочку', 'подожди', 'подождите', 'жди', 'ждите', 'сейчас',
    'щас', 'ща', 'ок', 'окей', 'ok', 'okay', 'хорошо', 'ладно', 'да', 'нет', 'неа',
    'не', 'ага', 'угу', 'спасибо', 'спс', 'благодарю', 'готово', 'сделал', 'сделала',
    'отправил', 'отправила', 'минуту', 'минутку', 'мин', 'момент', 'код', 'почта',
    'пароль', 'майл', 'мыло', 'логин', 'зашел', 'зашёл', 'выслал', 'скинул', 'скинула',
    'пришел', 'пришёл', 'онлайн', 'офлайн', 'сегодня', 'вчера', 'заказ', 'сделка',
    'оплатил', 'оплатила', 'оплачен', 'поддержка', 'пожалуйста', 'данные', 'получение',
    'hello', 'hi', 'hey', 'wait', 'sec', 'moment', 'yes', 'no', 'thanks', 'thank',
    'done', 'ready', 'code', 'email', 'mail', 'pass', 'password', 'please', 'pls',
    'online', 'offline', 'playerok', 'fortnite', 'vbucks', 'epic', 'epicgames',
    'authenticate', 'login', 'order', 'today', 'yesterday'
  ]);
  const EPIC_QUEUE_NON_LOGIN_WORDS = new Set([
    'gmail', 'mail', 'yandex', 'rambler', 'outlook', 'icloud', 'yahoo', 'hotmail',
    'inbox', 'list', 'bk', 'check', 'sent', 'wrong', 'invalid', 'error', 'failed',
    'worked', 'working', 'problem', 'issue', 'help', 'forgot', 'remember', 'unknown',
    'empty', 'changed', 'updated', 'steam', 'xbox', 'psn', 'google', 'apple',
    'nintendo', 'account', 'reset', 'change', 'here', 'none', 'null'
  ]);
  const EPIC_QUEUE_PRODUCT_NOISE = new Set([
    'vbucks', 'v-bucks', 'vbuck', 'v-buck', 'fortnite', 'epicgames', 'playstation',
    'psn', 'xbox', 'nintendo', 'steam', 'playerok', 'battlepass', 'iphone', 'android',
    'google', 'apple', 'yandex', 'rambler', 'outlook', 'icloud', 'gmail', 'mail',
    'telegram', 'discord', 'support', 'admin', 'moderator', 'account', 'login',
    'password', 'email', 'authenticator', 'microsoft', 'windows', 'samsung',
    'xiaomi', 'huawei', 'redmi', 'poco', 'item_paid', 'deal_confirmed',
    'deal_completed', 'order_paid'
  ]);
  const EPIC_KNOWN_EMAIL_DOMAINS = new Set([
    'gmail.com', 'mail.ru', 'yandex.ru', 'ya.ru', 'icloud.com', 'outlook.com',
    'hotmail.com', 'live.com', 'rambler.ru', 'bk.ru', 'inbox.ru', 'list.ru',
    'yahoo.com', 'proton.me', 'protonmail.com'
  ]);
  const EPIC_KNOWN_TLDS_SRC = '(?:com|ru|net|org|ua|by|kz|me|io|co|uk|de|fr|pl|info|xyz|pro|gg|tv|su|biz|eu)';
  const EPIC_CYR_TO_LAT_DOMAIN_MAP = {
    'а': 'a', 'е': 'e', 'о': 'o', 'с': 'c', 'р': 'p', 'х': 'x', 'у': 'y', 'к': 'k', 'м': 'm', 'т': 't',
    'А': 'a', 'Е': 'e', 'О': 'o', 'С': 'c', 'Р': 'p', 'Х': 'x', 'У': 'y', 'К': 'k', 'М': 'm', 'Т': 't'
  };
  const EPIC_PASS_CONNECTORS = new Set([
    'мой', 'моя', 'новый', 'новая', 'вот', 'это', 'этот', 'эта', 'от', 'на', 'для',
    'поменял', 'поменяла', 'сменил', 'сменила', 'такой', 'теперь', 'правильный',
    'верный', 'другой', 'тоже', 'или', 'либо', 'попробуй', 'попробуйте', 'забыл',
    'забыла', 'сорри', 'сори', 'ой', 'акка', 'аккаунта', 'эпика', 'почты',
    'is', 'my', 'new', 'the', 'here', 'try', 'or', 'now', 'changed', 'to'
  ]);
  const EPIC_EMAIL_LABEL_WORDS_SRC = '(?:почт[аы]?|майл|мэйл|меил|мэил|мыло|е-?м[еэ]йл|и-?м[еэ]йл|e-?mail|mail|логин|лог|login)';
  const EPIC_PASS_LABEL_WORDS_SRC = '(?:парол[ьяи]?|пасс?ворд|pass(?:word)?|pwd|пасс+|пас|parol)';
  const EPIC_PASS_PREPOSITION_SRC = '(?:\\s+(?:от|для|for)\\s+(?:почт[аы]?|майл[а]?|акк(?:аунт)?[а]?|эпик[а]?|e-?mail|mail|epic))?';
  const EPIC_MUSTACHE_EVENT_RE = /^\{\{\s*[A-Za-z0-9_.\-]+\s*\}\}$/;
  const EPIC_SYSTEM_EVENT_PREFIX_RE = /^(?:item|deal|order|chat|payment|review|feedback|problem|dispute|arbitrage|obtaining|system|notification|support)_[a-z][a-z_]+$/i;
  const EPIC_SYSTEM_EVENT_CODES = new Set([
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
  const EPIC_BOT_SELF_MESSAGES = [
    'Неверная почта. Пожалуйста',
    'Неверный пароль. Пожалуйста',
    'Код подтверждения (2FA) от Epic Games отправлен',
    'Отправил новый код подтверждения (2FA)',
    'Неверный или устаревший код.',
    'Пожалуйста, подождите немного — я обрабатываю ваше пополнение'
  ];
  let capturedChatMessagesQuery = null;
  try {
    const savedChatQ = sessionStorage.getItem('__pk_chat_messages_query__');
    if (savedChatQ) capturedChatMessagesQuery = JSON.parse(savedChatQ);
  } catch (_) {}
  let capturedDealQuery = null;
  try {
    const savedDealQ = sessionStorage.getItem('__pk_deal_query__');
    if (savedDealQ) capturedDealQuery = JSON.parse(savedDealQ);
  } catch (_) {}

  try {
    const saved = localStorage.getItem('__pk_orders_query__');
    if (saved) {
      const p = JSON.parse(saved);
      if (p.operationName === 'user' || (p.query && /^\s*query\s+user\b/i.test(p.query))) {
        localStorage.removeItem('__pk_orders_query__');
        sessionStorage.removeItem('__pk_orders_query__');
      }
    }
  } catch (_) {}

  function normalizeUsername(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function isValidUuid(value) {
    return typeof value === 'string' && UUID_REGEX.test(value.trim());
  }

  function recordChatMapping(username, chatId, dealId = null) {
    if (!chatId) return;
    const cleanChatId = String(chatId).trim();
    if (!isValidUuid(cleanChatId)) return;
    const cleanUser = username ? String(username).trim() : '';
    const normUser = cleanUser ? normalizeUsername(cleanUser) : '';
    const validUser = cleanUser && normUser && normUser !== 'buyer' ? cleanUser : '';

    if (dealId && validUser) {
      const entry = {
        chatId: cleanChatId,
        buyerUsername: validUser
      };
      const rawId = String(dealId).trim();
      dealChatMap.set(rawId, entry);
      dealChatMap.set(rawId.toLowerCase(), entry);
    }
    if (validUser) {
      buyerDisplayNameMap.set(normUser, validUser);
      if (!buyerChatMap.has(normUser)) {
        buyerChatMap.set(normUser, new Set());
      }
      buyerChatMap.get(normUser).add(cleanChatId);
    }
  }

  function resolveNode(node, cache) {
    if (node?.__ref) return cache?.[node.__ref] || {};
    return node && typeof node === 'object' ? node : {};
  }

  function readDealAmount(value, cache = {}) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed || !/\d/.test(trimmed)) return NaN;
      const parsed = Number(trimmed.replace(/[^\d.-]/g, ''));
      return Number.isFinite(parsed) ? parsed : NaN;
    }
    const resolved = resolveNode(value, cache);
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
      if ('amount' in resolved) return readDealAmount(resolved.amount, cache);
      if ('value' in resolved) return readDealAmount(resolved.value, cache);
    }
    return NaN;
  }

  function mergeDealEntry(prev, next) {
    if (!prev) return next;
    const prevRealTitle = Boolean(prev.itemTitle && prev.itemTitle.toLowerCase() !== 'playerok order');
    const nextRealTitle = Boolean(next.itemTitle && next.itemTitle.toLowerCase() !== 'playerok order');
    const nextIsRefunded = next.status === 'REFUNDED';
    const prevIsRefunded = prev.status === 'REFUNDED';
    const nextChat = next.chatId && isValidUuid(next.chatId) ? next.chatId : null;
    const prevChat = prev.chatId && isValidUuid(prev.chatId) ? prev.chatId : null;

    return {
      ...prev,
      ...next,
      id: prev.id || next.id,
      status: nextIsRefunded ? 'REFUNDED' : (prevIsRefunded ? 'REFUNDED' : (next.status || prev.status)),
      itemTitle: nextRealTitle ? next.itemTitle : (prevRealTitle ? prev.itemTitle : (next.itemTitle || prev.itemTitle)),
      price: Number(next.price) > 0 ? next.price : prev.price,
      rawPrice: Number(next.rawPrice) > 0 ? next.rawPrice : prev.rawPrice,
      buyerUsername: next.buyerUsername || prev.buyerUsername || null,
      chatId: nextChat || prevChat || null,
      credentials: next.credentials || prev.credentials || null,
      timestamp: prev.timestamp || next.timestamp
    };
  }

  function extractObtainingFieldsFromDeal(deal, cache = {}) {
    const resolvedDeal = resolveNode(deal, cache);
    if (!resolvedDeal || typeof resolvedDeal !== 'object' || Array.isArray(resolvedDeal)) return [];

    const rawObtaining = [];
    const seenArrayRefs = new Set();
    const pushList = (arr) => {
      if (Array.isArray(arr) && !seenArrayRefs.has(arr)) {
        seenArrayRefs.add(arr);
        rawObtaining.push(...arr);
      }
    };

    pushList(resolvedDeal.obtainingFields);
    pushList(resolvedDeal.inputFields);
    if (Array.isArray(resolvedDeal.obtaining)) {
      pushList(resolvedDeal.obtaining);
    }
    for (const [key, value] of Object.entries(resolvedDeal)) {
      if (/^(?:obtainingFields|inputFields)(?:\(|$)/.test(key) && Array.isArray(value)) {
        pushList(value);
      }
    }
    if (deal && deal !== resolvedDeal) {
      pushList(deal.obtainingFields);
      pushList(deal.inputFields);
      for (const [key, value] of Object.entries(deal)) {
        if (/^(?:obtainingFields|inputFields)(?:\(|$)/.test(key) && Array.isArray(value)) {
          pushList(value);
        }
      }
    }

    const obtainingFields = [];
    const seenEntries = new Set();
    const addEntry = (lbl, val) => {
      if (val === undefined || val === null) return;
      const cleanVal = String(val).trim();
      if (!cleanVal) return;
      const cleanLbl = String(lbl || '').trim();
      const dedupKey = `${cleanLbl.toLowerCase()}\n${cleanVal}`;
      if (!seenEntries.has(dedupKey)) {
        seenEntries.add(dedupKey);
        obtainingFields.push({ label: cleanLbl, value: cleanVal });
      }
    };

    for (const rawField of rawObtaining) {
      if (typeof rawField === 'string') {
        addEntry('', rawField);
        continue;
      }
      if (!rawField || typeof rawField !== 'object') continue;
      const resolvedField = resolveNode(rawField, cache);
      const fieldMeta = resolveNode(
        resolvedField?.field || resolvedField?.dataField || rawField?.field || rawField?.dataField,
        cache
      );
      const val =
        resolvedField?.value ??
        resolvedField?.answer ??
        resolvedField?.text ??
        rawField?.value ??
        rawField?.answer;
      const lbl =
        resolvedField?.label ||
        resolvedField?.name ||
        resolvedField?.title ||
        fieldMeta?.label ||
        fieldMeta?.name ||
        fieldMeta?.title ||
        rawField?.label ||
        rawField?.name ||
        '';
      addEntry(lbl, val);
    }

    if (typeof resolvedDeal.commentFromBuyer === 'string' && resolvedDeal.commentFromBuyer.trim()) {
      addEntry('Комментарий', resolvedDeal.commentFromBuyer);
    }
    if (typeof resolvedDeal.obtaining === 'string' && resolvedDeal.obtaining.trim()) {
      addEntry('Комментарий', resolvedDeal.obtaining);
    }

    return obtainingFields;
  }

  function upsertRichDealById(richDeal) {
    const rawId = richDeal?.id ? String(richDeal.id).trim() : '';
    if (!rawId || rawId.startsWith('chat:')) return;
    const dealKey = rawId.toLowerCase();
    const prevRich = richDealsById.get(dealKey);
    const mergedFields = richDeal.obtainingFields?.length
      ? richDeal.obtainingFields
      : (prevRich?.obtainingFields || []);
    const nextChatId =
      richDeal.chatId && isValidUuid(String(richDeal.chatId))
        ? String(richDeal.chatId).trim()
        : (prevRich?.chatId || null);
    richDealsById.set(dealKey, {
      ...(prevRich || {}),
      ...richDeal,
      id: prevRich?.id || rawId,
      status: richDeal.status || prevRich?.status || 'IN_PROGRESS',
      createdAtMs: richDeal.createdAtMs || prevRich?.createdAtMs || Date.now(),
      obtainingFields: mergedFields,
      buyerUsername: richDeal.buyerUsername || prevRich?.buyerUsername || null,
      chatId: nextChatId,
      dealForWebhook: richDeal.dealForWebhook || prevRich?.dealForWebhook || null
    });
  }

  function upsertChatRichDeal(chatId, richDeal) {
    if (!chatId || !isValidUuid(String(chatId))) return;
    const chatKey = String(chatId).trim().toLowerCase();
    const existingDeals = chatDealsByChatId.get(chatKey) || [];
    const dealIdx = existingDeals.findIndex((d) => d.id.toLowerCase() === String(richDeal.id).toLowerCase());
    if (dealIdx >= 0) {
      const prevRich = existingDeals[dealIdx];
      existingDeals[dealIdx] = {
        ...prevRich,
        ...richDeal,
        status: richDeal.status || prevRich.status,
        createdAtMs: richDeal.createdAtMs || prevRich.createdAtMs,
        obtainingFields: richDeal.obtainingFields?.length ? richDeal.obtainingFields : prevRich.obtainingFields,
        buyerUsername: richDeal.buyerUsername || prevRich.buyerUsername,
        dealForWebhook: richDeal.dealForWebhook || prevRich.dealForWebhook
      };
    } else {
      existingDeals.push(richDeal);
    }
    chatDealsByChatId.set(chatKey, existingDeals);
  }

  function recordChatDealCredentials(deal, cache = {}, fallbackChatId = null) {
    if (!deal || typeof deal !== 'object' || Array.isArray(deal)) return;
    const hasObtainingShape =
      deal.__typename === 'ItemDeal' ||
      Array.isArray(deal.obtainingFields) ||
      Array.isArray(deal.inputFields) ||
      (typeof deal.commentFromBuyer === 'string' && deal.commentFromBuyer.trim().length > 0) ||
      Object.keys(deal).some((k) => /^(?:obtainingFields|inputFields)(?:\(|$)/.test(k) && Array.isArray(deal[k])) ||
      Boolean(deal.id && (deal.user || deal.chat));
    if (!hasObtainingShape) {
      return;
    }
    const obtainingFields = extractObtainingFieldsFromDeal(deal, cache);
    const user = resolveNode(deal.user, cache);
    const chat = resolveNode(deal.chat, cache);
    const buyerUsername = user?.username || null;
    const cleanDealId = deal.id ? String(deal.id).trim() : null;
    const dealKey = cleanDealId ? cleanDealId.toLowerCase() : null;
    const existingById = dealKey ? richDealsById.get(dealKey) : null;
    const mappedFromDeal = dealKey ? dealChatMap.get(dealKey)?.chatId : null;
    const rawChatId = chat?.id || deal.chatId || mappedFromDeal || existingById?.chatId || fallbackChatId || null;
    const chatId = rawChatId && isValidUuid(String(rawChatId)) ? String(rawChatId).trim() : null;

    if (cleanDealId && (obtainingFields.length > 0 || buyerUsername || chatId)) {
      upsertRichDealById({
        id: cleanDealId,
        status: String(deal.status || existingById?.status || 'IN_PROGRESS').toUpperCase(),
        buyerUsername,
        chatId,
        createdAtMs: Date.parse(deal.createdAt || '') || existingById?.createdAtMs || Date.now(),
        obtainingFields,
        dealForWebhook: null
      });
    }

    if (!chatId) return;
    if (buyerUsername && cleanDealId) {
      recordChatMapping(buyerUsername, chatId, cleanDealId);
    }
    if (!cleanDealId && obtainingFields.length === 0) return;

    upsertChatRichDeal(chatId, {
      id: cleanDealId || `chat:${chatId}`,
      status: String(deal.status || existingById?.status || 'IN_PROGRESS').toUpperCase(),
      buyerUsername,
      chatId,
      createdAtMs: Date.parse(deal.createdAt || '') || existingById?.createdAtMs || Date.now(),
      obtainingFields,
      dealForWebhook: null
    });
  }

  function toLedgerDeal(deal, cache = {}) {
    const status = String(deal.status || '').toUpperCase();
    if (
      (deal.__typename && deal.__typename !== 'ItemDeal') ||
      String(deal.direction || '').toUpperCase() !== 'OUT' ||
      !TARGET_STATUSES.has(status) ||
      !deal.id
    ) {
      return null;
    }

    const item = resolveNode(deal.item, cache);
    const user = resolveNode(deal.user, cache);
    const transaction = resolveNode(deal.transaction, cache);
    const chat = resolveNode(deal.chat, cache);

    let buyerUsername = user?.username ? String(user.username).trim() : null;
    if (buyerUsername && buyerUsername.toLowerCase() === 'buyer') {
      buyerUsername = null;
    }
    const cleanDealId = String(deal.id || '').trim().toLowerCase();
    const normUser = buyerUsername ? normalizeUsername(buyerUsername) : null;
    const mappedFromDeal = dealChatMap.get(cleanDealId)?.chatId;
    const mappedFromBuyer = normUser ? Array.from(buyerChatMap.get(normUser) || [])[0] : null;
    const rawChatId = chat?.id || deal.chatId || mappedFromDeal || mappedFromBuyer || null;
    const chatId = rawChatId && isValidUuid(String(rawChatId)) ? String(rawChatId).trim() : null;

    if (!buyerUsername) {
      const dealMappedUser = dealChatMap.get(cleanDealId)?.buyerUsername;
      if (dealMappedUser && dealMappedUser.toLowerCase() !== 'buyer') {
        buyerUsername = dealMappedUser;
      }
    }
    if (!buyerUsername && chatId) {
      const chatKey = chatId.toLowerCase();
      for (const d of (chatDealsByChatId.get(chatKey) || [])) {
        const cand = d?.buyerUsername ? String(d.buyerUsername).trim() : '';
        if (cand && cand.toLowerCase() !== 'buyer') {
          buyerUsername = cand;
          break;
        }
      }
      if (!buyerUsername) {
        for (const m of (chatMessagesByChatId.get(chatKey)?.values() || [])) {
          const cand = m?.isFromBuyer && m.senderUsername ? String(m.senderUsername).trim() : '';
          if (cand && cand.toLowerCase() !== 'buyer') {
            buyerUsername = cand;
            break;
          }
        }
      }
      if (!buyerUsername) {
        for (const [normKey, chatSet] of buyerChatMap.entries()) {
          if (chatSet && chatSet.has(chatId)) {
            buyerUsername = buyerDisplayNameMap.get(normKey) || normKey;
            break;
          }
        }
      }
    }

    if (chatId) {
      recordChatMapping(buyerUsername, chatId, deal.id);
    }

    const obtainingFields = extractObtainingFieldsFromDeal(deal, cache);
    const credentials = obtainingFields.map((f) => f.value).join(' : ');

    const parsedRawPrice = readDealAmount(item.rawPrice, cache);
    const parsedPrice = readDealAmount(item.price, cache);
    const rawPrice = Number.isFinite(parsedRawPrice) && parsedRawPrice > 0
      ? parsedRawPrice
      : (Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 0);
    const parsedTxValue = readDealAmount(transaction.value, cache);
    const netAmountRub = Number.isFinite(parsedTxValue) && parsedTxValue > 0
      ? parsedTxValue
      : (rawPrice > 0 ? Number((rawPrice * 0.9).toFixed(2)) : 0);

    const isRefunded =
      status === 'REFUNDED' ||
      status === 'REFUND' ||
      status === 'ROLLED_BACK' ||
      status === 'ROLLEDBACK' ||
      status === 'ROLLED-BACK' ||
      status === 'CANCELLED' ||
      status === 'CANCELED';

    const rawTitle = (typeof item.name === 'string' && item.name.trim())
      ? item.name.trim()
      : ((typeof item.title === 'string' && item.title.trim()) ? item.title.trim() : '');
    const hasRealTitle = Boolean(rawTitle && rawTitle.toLowerCase() !== 'playerok order');
    const hasPositivePrice = netAmountRub > 0 || rawPrice > 0;

    if (!isRefunded && !hasRealTitle && !hasPositivePrice) {
      return null;
    }

    const ledgerDeal = {
      id: String(deal.id),
      status: isRefunded ? 'REFUNDED' : (status === 'COMPLETED' ? 'CONFIRMED' : status),
      itemTitle: rawTitle || 'Playerok Order',
      price: isRefunded ? 0 : netAmountRub,
      currency: 'RUB',
      rawPrice: isRefunded ? 0 : rawPrice,
      buyerUsername,
      chatId,
      credentials: credentials || null,
      timestamp: deal.createdAt || transaction.createdAt || new Date().toISOString(),
      hasRealTimestamp: Boolean(deal.createdAt || transaction.createdAt)
    };

    const richPayload = {
      id: String(deal.id),
      status: ledgerDeal.status,
      buyerUsername,
      chatId,
      createdAtMs: Date.parse(ledgerDeal.timestamp) || Date.now(),
      obtainingFields,
      dealForWebhook: ledgerDeal
    };
    upsertRichDealById(richPayload);
    if (chatId) {
      upsertChatRichDeal(chatId, richPayload);
    }

    return ledgerDeal;
  }

  let lastEmittedChatMetaHash = '';
  function emitChatQueryMetadataToBridge() {
    try {
      if (!capturedChatMessagesQuery?.query && !currentSellerIdentity.id && !currentSellerIdentity.username) {
        return;
      }
      const nextPayload = {
        chatMessagesQuery: capturedChatMessagesQuery || null,
        sellerIdentity: {
          id: currentSellerIdentity.id || null,
          username: currentSellerIdentity.username || null
        }
      };
      const hash = JSON.stringify(nextPayload);
      if (hash === lastEmittedChatMetaHash) return;
      lastEmittedChatMetaHash = hash;
      window.postMessage({
        source: 'PLAYEROK_CHAT_META_SYNC',
        ...nextPayload
      }, window.location.origin);
    } catch {}
  }

  function refreshSellerIdentity(cache = {}) {
    try {
      const prevId = currentSellerIdentity.id;
      const prevUser = currentSellerIdentity.username;
      const sources = [cache];
      const apollo = window.__APOLLO_CLIENT__?.cache?.extract?.();
      if (apollo && typeof apollo === 'object') sources.push(apollo);
      const nextProps = window.__NEXT_DATA__?.props?.pageProps;
      for (const candidate of [nextProps?.currentUser, nextProps?.user, nextProps?.me]) {
        if (candidate && candidate.id) {
          currentSellerIdentity.id = String(candidate.id);
          if (candidate.username) currentSellerIdentity.username = String(candidate.username);
        }
      }
      for (const src of sources) {
        if (!src || typeof src !== 'object') continue;
        for (const node of Object.values(src)) {
          if (node && typeof node === 'object' && node.__typename === 'User' && node.isMe === true) {
            if (node.id) currentSellerIdentity.id = String(node.id);
            if (node.username) currentSellerIdentity.username = String(node.username);
          }
        }
      }
      if (currentSellerIdentity.id !== prevId || currentSellerIdentity.username !== prevUser) {
        emitChatQueryMetadataToBridge();
      }
    } catch {}
  }

  function parseTimestampMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw > 1e12 ? raw : raw * 1000;
    }
    if (typeof raw === 'string' && raw.trim()) {
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) {
        return num > 1e12 ? num : num * 1000;
      }
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return Date.now();
  }

  function recordExtractedChatMessage(msgObj, cache = {}, emitLive = false) {
    const rawText = typeof msgObj?.text === 'string'
      ? msgObj.text
      : typeof msgObj?.message === 'string'
        ? msgObj.message
        : typeof msgObj?.body === 'string'
          ? msgObj.body
          : typeof msgObj?.content === 'string'
            ? msgObj.content
            : '';
    const text = rawText.trim();
    if (!text) return;

    const chatRef = resolveNode(msgObj.chat, cache);
    const dealRef = resolveNode(msgObj.deal, cache);
    const dealChatRef = resolveNode(dealRef?.chat, cache);
    const rawChatId = msgObj.chatId || chatRef?.id || msgObj._inheritedChatId || dealChatRef?.id || null;
    if (!rawChatId || !isValidUuid(String(rawChatId))) return;
    const chatId = String(rawChatId).trim();
    const chatKey = chatId.toLowerCase();

    const sender = resolveNode(msgObj.user || msgObj.sender || msgObj.author || msgObj.from, cache);
    const senderId = sender?.id || msgObj.userId || msgObj.senderId || msgObj.authorId || null;
    const senderUsername = sender?.username || sender?.name || msgObj.senderUsername || null;
    const isSystemFlagged =
      msgObj?.isSystem === true ||
      msgObj?.isAutoResponse === true ||
      /^(?:SYSTEM|SERVICE)$/i.test(String(msgObj?.type || ''));

    if (!isSystemFlagged && senderUsername && !isFromSelfIdentity(senderId, senderUsername, msgObj, text)) {
      recordChatMapping(senderUsername, chatId);
    }

    if (isSystemFlagged || isPlayerokSystemEventTokenJs(text)) {
      return;
    }

    const isSelf = isFromSelfIdentity(senderId, senderUsername, msgObj, text);
    const isFromBuyer = !isSelf;
    const createdAtMs = parseTimestampMs(msgObj.createdAt || msgObj.created_at || msgObj.timestamp);
    const msgId = msgObj.id ? String(msgObj.id).trim() : `${chatKey}:${createdAtMs}:${text.slice(0, 64)}`;

    if (!chatMessagesByChatId.has(chatKey)) {
      chatMessagesByChatId.set(chatKey, new Map());
    }
    const msgMap = chatMessagesByChatId.get(chatKey);
    const normalizedMsg = {
      id: msgId,
      chatId,
      text,
      senderId: senderId ? String(senderId) : null,
      senderUsername: senderUsername ? String(senderUsername).trim() : null,
      isFromBuyer,
      createdAtMs
    };
    msgMap.set(msgId, normalizedMsg);

    if (emitLive && isFromBuyer) {
      const liveKey = `${chatKey}:${msgId}`;
      const isRecent = Date.now() - createdAtMs <= 180000;
      if (isRecent && !emittedLiveMessageKeys.has(liveKey)) {
        emittedLiveMessageKeys.add(liveKey);
        window.postMessage({
          source: 'PLAYEROK_LIVE_CHAT_MESSAGE',
          message: normalizedMsg
        }, '*');
      }
    }
  }

  function isFromSelfIdentity(senderId, senderUsername, msgObj, text) {
    if (EPIC_BOT_SELF_MESSAGES.some((prefix) => text.startsWith(prefix))) {
      return true;
    }
    if (currentSellerIdentity.id && senderId) {
      return String(senderId) === String(currentSellerIdentity.id);
    }
    if (currentSellerIdentity.username && senderUsername) {
      return normalizeUsername(senderUsername) === normalizeUsername(currentSellerIdentity.username);
    }
    if (typeof msgObj?.isMy === 'boolean') return msgObj.isMy;
    if (typeof msgObj?.isOwn === 'boolean') return msgObj.isOwn;
    if (typeof msgObj?.isFromMe === 'boolean') return msgObj.isFromMe;
    return false;
  }

  function extractChatMessagesFromPayload(payload, cache = {}, options = {}) {
    if (!payload || typeof payload !== 'object') return;
    refreshSellerIdentity(cache);
    const emitLive = options.emitLive === true;
    const allowFallbackForRoot = options.allowFallbackForRoot !== false;
    const urlChatMatch = typeof window.location?.pathname === 'string'
      ? window.location.pathname.match(/^\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
      : null;
    const fallbackChatId = allowFallbackForRoot
      ? (options.fallbackChatId || (urlChatMatch ? urlChatMatch[1] : null))
      : null;
    const seen = new WeakSet();

    function walk(node, inheritedChatId) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (const item of node) walk(item, inheritedChatId);
        return;
      }

      let nextChatId = inheritedChatId;
      if ((node.__typename === 'Chat' || (node.messages && node.id)) && isValidUuid(String(node.id || ''))) {
        nextChatId = String(node.id).trim();
      } else if (typeof node.chatId === 'string' && isValidUuid(node.chatId)) {
        nextChatId = node.chatId.trim();
      } else {
        const cRef = resolveNode(node.chat, cache);
        if (cRef?.id && isValidUuid(String(cRef.id))) {
          nextChatId = String(cRef.id).trim();
        }
      }

      const looksLikeMsg =
        node.__typename === 'ChatMessage' ||
        ((typeof node.text === 'string' || typeof node.message === 'string' || typeof node.body === 'string' || typeof node.content === 'string') &&
          (node.user || node.sender || node.author || node.userId || node.senderId || node.createdAt || node.created_at) &&
          node.__typename !== 'Item' &&
          node.__typename !== 'ItemDeal' &&
          !node.price &&
          !node.obtainingFields);

      if (looksLikeMsg) {
        recordExtractedChatMessage(
          nextChatId ? { ...node, _inheritedChatId: nextChatId } : node,
          cache,
          emitLive
        );
      }

      for (const child of Object.values(node)) {
        if (child && typeof child === 'object') {
          walk(child, nextChatId);
        }
      }
    }

    walk(payload, fallbackChatId);
  }

  // Deep scan any GraphQL response or cache object for ItemDeal and Chat nodes
  function extractDealsAndChats(value, cache = {}, options = {}) {
    refreshSellerIdentity(cache);
    extractChatMessagesFromPayload(value, cache, options);
    const dealsById = new Map();
    const seenObjects = new WeakSet();
    const allowFallbackForRoot = options.allowFallbackForRoot !== false;
    const fallbackChatId = allowFallbackForRoot ? (options.fallbackChatId || null) : null;

    function visit(node) {
      if (!node || typeof node !== 'object' || seenObjects.has(node)) return;
      seenObjects.add(node);

      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }

      // 1. Check if node is an ItemDeal (or has deal + chat structure)
      if (node.__typename === 'ItemDeal' || (node.id && node.direction && node.status)) {
        const user = resolveNode(node.user, cache);
        const chat = resolveNode(node.chat, cache);
        if (chat?.id && user?.username) {
          recordChatMapping(user.username, chat.id, node.id);
        }
      }

      // 2. Check if node is a Chat object with participants/users or deals
      if (node.__typename === 'Chat' || (node.id && (Array.isArray(node.participants) || Array.isArray(node.users)))) {
        const participants = node.participants || node.users || [];
        participants.forEach((p) => {
          const resolvedP = resolveNode(p, cache);
          if (resolvedP?.username) {
            recordChatMapping(resolvedP.username, node.id);
          }
        });
      }

      // 3. Check if node is a ChatMessage with a chatId and deal
      if (node.__typename === 'ChatMessage' && node.deal) {
        const resolvedDeal = resolveNode(node.deal, cache);
        const resolvedChat = resolveNode(resolvedDeal?.chat, cache);
        const resolvedUser = resolveNode(resolvedDeal?.user, cache);
        if (resolvedChat?.id && resolvedUser?.username) {
          recordChatMapping(resolvedUser.username, resolvedChat.id, resolvedDeal.id);
        }
      }

      recordChatDealCredentials(node, cache, fallbackChatId);

      const deal = toLedgerDeal(node, cache);
      if (deal) {
        const dealKey = String(deal.id).trim().toLowerCase();
        dealsById.set(dealKey, mergeDealEntry(dealsById.get(dealKey), deal));
      }

      Object.values(node).forEach(visit);
    }

    visit(value);
    return Array.from(dealsById.values());
  }

  function emitDeals(deals, forceEmit = false) {
    if (deals.length === 0) return;
    const currentHash = deals
      .map((deal) => `${deal.id}:${deal.status}:${deal.itemTitle || ''}:${deal.price || 0}:${deal.credentials}:${deal.chatId || ''}`)
      .sort()
      .join('|');

    if (!forceEmit && currentHash === lastEmittedHash) return;
    lastEmittedHash = currentHash;
    console.log(`[Playerok Bridge] Parsed ${deals.length} order(s) and ${buyerChatMap.size} buyer chat mapping(s) from GraphQL.`);
    window.postMessage({
      source: 'PLAYEROK_BRIDGE_INTERCEPT',
      payload: deals,
      force: forceEmit
    }, '*');
  }

  function extractFromApolloCache(forceEmit = false) {
    const cache = window.__APOLLO_CLIENT__?.cache?.extract?.();
    if (!cache) return 0;

    const deals = extractDealsAndChats(cache, cache, { allowFallbackForRoot: false });
    const urlChatMatch = typeof window.location?.pathname === 'string'
      ? window.location.pathname.match(/^\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
      : null;
    if (urlChatMatch?.[1] && typeof extractApolloDataForChat === 'function') {
      extractApolloDataForChat(urlChatMatch[1]);
    }
    emitDeals(deals, forceEmit);
    return deals.length;
  }

  function extractDealsFromNextData(forceEmit = false) {
    let nextData = window.__NEXT_DATA__;
    if (!nextData) {
      try {
        const scriptEl = document.getElementById('__NEXT_DATA__');
        if (scriptEl?.textContent) nextData = JSON.parse(scriptEl.textContent);
      } catch {
        // Ignore malformed __NEXT_DATA__ script.
      }
    }

    const nextApolloState =
      nextData?.props?.pageProps?.initialApolloState ||
      nextData?.props?.pageProps?.apolloState ||
      window.__APOLLO_STATE__ ||
      null;

    const mergedById = new Map();
    if (nextApolloState && typeof nextApolloState === 'object') {
      for (const deal of extractDealsAndChats(nextApolloState, nextApolloState)) {
        const key = String(deal.id).trim().toLowerCase();
        mergedById.set(key, mergeDealEntry(mergedById.get(key), deal));
      }
    }
    if (nextData?.props?.pageProps) {
      for (const deal of extractDealsAndChats(nextData.props.pageProps, nextApolloState || {})) {
        const key = String(deal.id).trim().toLowerCase();
        mergedById.set(key, mergeDealEntry(mergedById.get(key), deal));
      }
    }

    const deals = Array.from(mergedById.values());
    emitDeals(deals, forceEmit);
    return deals.length;
  }

  function isRefundedOrdersPage() {
    try {
      const url = new URL(window.location.href);
      return /^\/profile\/[^/]+\/sales\/?$/.test(url.pathname) &&
        url.searchParams.get('status') === 'rolled-back';
    } catch {
      return false;
    }
  }

  function extractRefundedDealsFromPage(forceEmit = false) {
    if (!isRefundedOrdersPage()) return 0;

    const seenIds = new Set();
    const deals = [];
    for (const link of document.querySelectorAll('a[href*="/deal/"]')) {
      try {
        const path = new URL(link.href, window.location.href).pathname;
        const match = path.match(/^\/deal\/([^/]+)\/?$/);
        if (!match || seenIds.has(match[1])) continue;
        seenIds.add(match[1]);
        deals.push({
          id: match[1],
          status: 'REFUNDED',
          itemTitle: '',
          price: 0,
          currency: 'RUB',
          buyerUsername: null,
          chatId: dealChatMap.get(match[1])?.chatId || null,
          timestamp: new Date().toISOString(),
          hasRealTimestamp: false
        });
      } catch {}
    }

    emitDeals(deals, forceEmit);
    return deals.length;
  }

  let lastBackgroundRefundScan = 0;
  async function scanRefundedDealsInBackground() {
    const now = Date.now();
    if (now - lastBackgroundRefundScan < 15000) return;
    lastBackgroundRefundScan = now;

    try {
      const url = new URL(window.location.href);
      let targetPath = null;
      if (/^\/profile\/[^/]+\/sales\/?$/.test(url.pathname)) {
        targetPath = `${url.pathname}?status=rolled-back`;
      } else {
        const salesLink = document.querySelector('a[href*="/sales"]');
        if (salesLink?.href) {
          const u = new URL(salesLink.href, window.location.href);
          targetPath = `${u.pathname}?status=rolled-back`;
        }
      }
      if (!targetPath) return;

      const resp = await originalFetch.call(window, targetPath, {
        headers: { accept: 'text/html' },
        credentials: 'include'
      });
      if (!resp.ok) return;
      const html = await resp.text();
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');

      const seenIds = new Set();
      const deals = [];
      for (const link of doc.querySelectorAll('a[href*="/deal/"]')) {
        const path = new URL(link.href, window.location.href).pathname;
        const match = path.match(/^\/deal\/([^/]+)\/?$/);
        if (!match || seenIds.has(match[1])) continue;
        seenIds.add(match[1]);
        deals.push({
          id: match[1],
          status: 'REFUNDED',
          itemTitle: '',
          price: 0,
          currency: 'RUB',
          buyerUsername: null,
          chatId: dealChatMap.get(match[1])?.chatId || null,
          timestamp: new Date().toISOString(),
          hasRealTimestamp: false
        });
      }
      if (deals.length > 0) {
        emitDeals(deals, true);
      }
    } catch (_) {}
  }

  function observeRefundedOrdersPage() {
    scanRefundedDealsInBackground();
    if (typeof MutationObserver === 'undefined' || !document.documentElement) return;

    const observer = new MutationObserver(() => {
      if (refundScanTimer !== null) clearTimeout(refundScanTimer);
      refundScanTimer = setTimeout(() => {
        refundScanTimer = null;
        if (isRefundedOrdersPage()) {
          extractRefundedDealsFromPage(false);
        } else {
          scanRefundedDealsInBackground();
        }
      }, 500);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function getRequestUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return input?.url || '';
  }

  function isGraphqlRequest(input) {
    try {
      const url = new URL(getRequestUrl(input), window.location.href);
      const pageHost = window.location.hostname.toLowerCase();
      const requestHost = url.hostname.toLowerCase();
      const isPlayerokHost = (host) => host === 'playerok.com' || host.endsWith('.playerok.com');
      return isPlayerokHost(pageHost) &&
        isPlayerokHost(requestHost) &&
        url.pathname.toLowerCase().includes('/graphql');
    } catch {
      return false;
    }
  }

  function extractPayloadFromArgs(input, init) {
    try {
      if (init && init.body) {
        if (typeof init.body === 'string') return JSON.parse(init.body);
      }
      if (input && typeof input === 'object' && input.body) {
        if (typeof input.body === 'string') return JSON.parse(input.body);
      }
      const urlStr = typeof input === 'string' ? input : (input?.url || '');
      if (urlStr) {
        const url = new URL(urlStr, window.location.href);
        if (url.searchParams.has('query')) {
          const variables = url.searchParams.get('variables');
          return {
            query: url.searchParams.get('query'),
            operationName: url.searchParams.get('operationName'),
            variables: variables ? JSON.parse(variables) : {}
          };
        }
      }
    } catch (_) {}
    return null;
  }

  function deduplicateGraphQLFragments(queryStr) {
    if (typeof queryStr !== 'string') return queryStr;
    let inString = false;
    let stringChar = '';
    let depth = 0;
    let blockStart = 0;
    const blocks = [];

    for (let i = 0; i < queryStr.length; i++) {
      const ch = queryStr[i];
      if (inString) {
        if (ch === '\\') {
          i++;
        } else if (ch === stringChar) {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        stringChar = ch;
        continue;
      }

      if (ch === '#') {
        while (i < queryStr.length && queryStr[i] !== '\n') i++;
        continue;
      }

      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const block = queryStr.slice(blockStart, i + 1).trim();
          blocks.push(block);
          blockStart = i + 1;
        }
      }
    }

    if (blockStart < queryStr.length) {
      const remainder = queryStr.slice(blockStart).trim();
      if (remainder) blocks.push(remainder);
    }

    const seenFragments = new Set();
    const finalBlocks = [];

    for (const block of blocks) {
      const fragMatch = block.match(/^fragment\s+([A-Za-z0-9_]+)\s+on\b/i);
      if (fragMatch) {
        const fragName = fragMatch[1];
        if (seenFragments.has(fragName)) {
          continue;
        }
        seenFragments.add(fragName);
      }
      finalBlocks.push(block);
    }

    return finalBlocks.join('\n\n');
  }

  function extractOperationName(queryStr) {
    if (typeof queryStr !== 'string') return null;
    const match = queryStr.match(/\b(?:query|mutation)\s+([A-Za-z0-9_]+)/i);
    return match ? match[1] : null;
  }

  function isGenuineDealsQuery(queryStr, operationName) {
    if (!queryStr || typeof queryStr !== 'string') return false;
    const op = String(operationName || '').toLowerCase();
    if (op.includes('user') || op.includes('profileuser') || op.includes('item') || op.includes('balance') || op.includes('chat')) {
      return false;
    }
    const hasDealsSelection =
      /\bdeals\s*[({\[]/i.test(queryStr) ||
      /\bdeal\s*\(/i.test(queryStr) ||
      /getProfileSales/i.test(queryStr) ||
      /profileLegacySales/i.test(queryStr) ||
      /profileDeals/i.test(queryStr);

    const hasDealFields =
      queryStr.includes('ItemDeal') ||
      (queryStr.includes('edges') && queryStr.includes('node')) ||
      (queryStr.includes('direction') && queryStr.includes('status'));

    return Boolean(hasDealsSelection && hasDealFields);
  }

  function checkAndCaptureChatMessagesQuery(payload) {
    if (!payload) return;
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rawQueryStr = typeof item.query === 'string' ? item.query : '';
      if (!rawQueryStr || /^\s*mutation\b/i.test(rawQueryStr)) continue;
      const hasChatMessages =
        /\bchatMessages\b/.test(rawQueryStr) ||
        (/\bchat\s*\(/.test(rawQueryStr) && /\bmessages\b/.test(rawQueryStr));
      if (!hasChatMessages) continue;
      const opName = item.operationName || extractOperationName(rawQueryStr) || '';
      const queryStr = deduplicateGraphQLFragments(rawQueryStr);
      capturedChatMessagesQuery = {
        query: queryStr,
        variables: item.variables || {},
        operationName: opName || extractOperationName(queryStr) || null
      };
      try {
        sessionStorage.setItem('__pk_chat_messages_query__', JSON.stringify(capturedChatMessagesQuery));
      } catch (_) {}
      emitChatQueryMetadataToBridge();
    }
  }

  function checkAndCaptureDealQuery(payload) {
    if (!payload) return;
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rawQueryStr = typeof item.query === 'string' ? item.query : '';
      if (!rawQueryStr || /^\s*mutation\b/i.test(rawQueryStr)) continue;
      if (!/\b(?:deal|itemDeal)\s*\(/i.test(rawQueryStr)) continue;
      const hasObtainingWords = /obtainingFields|inputFields|commentFromBuyer/i.test(rawQueryStr);
      if (capturedDealQuery?.hasObtainingWords && !hasObtainingWords) continue;

      const opName = item.operationName || extractOperationName(rawQueryStr) || '';
      const queryStr = deduplicateGraphQLFragments(rawQueryStr);
      capturedDealQuery = {
        query: queryStr,
        variables: item.variables || {},
        operationName: opName || extractOperationName(queryStr) || null,
        hasObtainingWords
      };
      try {
        sessionStorage.setItem('__pk_deal_query__', JSON.stringify(capturedDealQuery));
      } catch (_) {}
    }
  }

  function getChatIdFromGraphqlVariables(payload) {
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const vars = item.variables;
      if (!vars || typeof vars !== 'object') continue;
      const candidates = [vars.chatId, vars.filter?.chatId, vars.input?.chatId];
      const op = String(item.operationName || '').toLowerCase();
      const q = String(item.query || '');
      if (op.includes('chat') || /\bchat\s*\(/.test(q)) {
        candidates.push(vars.id);
      }
      for (const c of candidates) {
        if (typeof c === 'string' && isValidUuid(c)) return c.trim();
      }
    }
    return null;
  }

  function checkAndCaptureOrdersQuery(payload) {
    if (!payload) return;
    checkAndCaptureChatMessagesQuery(payload);
    checkAndCaptureDealQuery(payload);
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rawQueryStr = typeof item.query === 'string' ? item.query : '';
      if (!rawQueryStr) continue;

      const opName = item.operationName || extractOperationName(rawQueryStr) || '';
      if (!isGenuineDealsQuery(rawQueryStr, opName)) continue;

      const queryStr = deduplicateGraphQLFragments(rawQueryStr);
      const queryData = JSON.stringify({
        query: queryStr,
        variables: item.variables || {},
        operationName: opName || extractOperationName(queryStr) || null
      });
      try {
        sessionStorage.setItem('__pk_orders_query__', queryData);
        localStorage.setItem('__pk_orders_query__', queryData);
        window.__PLAYEROK_ORDERS_QUERY__ = queryStr;
        window.__PLAYEROK_ORDERS_VARIABLES__ = item.variables || {};
      } catch (_) {}
    }
  }

  function scanApolloClientForOrdersQuery() {
    try {
      const client = window.__APOLLO_CLIENT__;
      if (!client) return null;
      const queries = client.queryManager?.queries;
      if (queries) {
        const list = queries.values ? Array.from(queries.values()) : (Array.isArray(queries) ? queries : Object.values(queries));
        for (const q of list) {
          const doc = q?.document;
          const queryStr = doc?.loc?.source?.body || '';
          const opName = doc?.definitions?.[0]?.name?.value || extractOperationName(queryStr) || '';

          if (isGenuineDealsQuery(queryStr, opName)) {
            const cleanQuery = deduplicateGraphQLFragments(queryStr);
            const data = {
              query: cleanQuery,
              variables: q.variables || {},
              operationName: opName || extractOperationName(cleanQuery) || null
            };
            const serialized = JSON.stringify(data);
            try {
              sessionStorage.setItem('__pk_orders_query__', serialized);
              localStorage.setItem('__pk_orders_query__', serialized);
            } catch (_) {}
            return data;
          }
        }
      }
    } catch (_) {}
    return null;
  }

  async function captureRequest(input, init) {
    const payload = extractPayloadFromArgs(input, init);
    const urlStr = typeof input === 'string' ? input : (input?.url || window.location.href);
    const url = new URL(urlStr, window.location.href);

    if (payload) {
      checkAndCaptureOrdersQuery(payload);
      return {
        url: url.href,
        method: init?.method?.toUpperCase?.() || 'POST',
        headers: init?.headers ? (init.headers instanceof Headers ? Array.from(init.headers.entries()) : Object.entries(init.headers)) : [],
        credentials: init?.credentials || 'include',
        payload
      };
    }

    try {
      const request = new Request(input, init);
      let p = null;
      if (request.method.toUpperCase() === 'GET') {
        const variables = url.searchParams.get('variables');
        p = {
          query: url.searchParams.get('query'),
          operationName: url.searchParams.get('operationName'),
          variables: variables ? JSON.parse(variables) : {}
        };
      } else {
        const body = await request.clone().text();
        p = body ? JSON.parse(body) : null;
      }
      if (p) checkAndCaptureOrdersQuery(p);
      return {
        url: url.href,
        method: request.method.toUpperCase(),
        headers: Array.from(request.headers.entries()),
        credentials: request.credentials,
        payload: p
      };
    } catch {
      return null;
    }
  }

  function findOrderConnection(value) {
    const seen = new WeakSet();

    function visit(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return null;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      }

      const pageInfo = node.pageInfo;
      const rows = node.edges || node.nodes || node.items;
      if (
        pageInfo &&
        Array.isArray(rows) &&
        extractDealsAndChats(rows).length > 0
      ) {
        const lastEdge = rows[rows.length - 1];
        return {
          hasNextPage: pageInfo.hasNextPage === true || pageInfo.hasMore === true,
          cursor: pageInfo.endCursor || pageInfo.nextCursor || lastEdge?.cursor || null
        };
      }

      for (const child of Object.values(node)) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    }

    return visit(value);
  }

  function isPlayerokItem(value) {
    return Boolean(
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof value.id === 'string' &&
      (typeof value.name === 'string' || typeof value.title === 'string') &&
      (value.__typename === 'Item' || value.price !== undefined)
    );
  }

  function findItemsConnection(value) {
    const seen = new WeakSet();

    function visit(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return null;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      }

      const rows = node.edges || node.nodes || node.items || node.products || node.goods;
      if (Array.isArray(rows) && rows.length > 0) {
        const items = rows.map((row) => row?.node || row?.item || row).filter(isPlayerokItem);
        if (items.length > 0) {
          const pageInfo = node.pageInfo || {};
          const lastEdge = rows[rows.length - 1];
          return {
            items,
            hasNextPage: pageInfo.hasNextPage === true || pageInfo.hasMore === true,
            cursor: pageInfo.endCursor || pageInfo.nextCursor || lastEdge?.cursor || null
          };
        }
      }

      for (const child of Object.values(node)) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    }

    return visit(value);
  }

  function getItemsCursorPath(payload) {
    const variables = payload?.variables;
    if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return null;

    const query = String(payload.query || '');
    const header = query.match(/\b(?:query|mutation|subscription)\b[\s\S]*?\(([^)]*)\)/);
    const declared = header
      ? Array.from(header[1].matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*:/g), (match) => match[1])
      : [];
    const topLevel = [...declared, ...Object.keys(variables)]
      .find((name) => /after|cursor/i.test(name) && Object.hasOwn(variables, name));
    if (topLevel) return [topLevel];

    function findNested(value, prefix = []) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      for (const [key, child] of Object.entries(value)) {
        const path = [...prefix, key];
        if (/^(after|cursor)$/i.test(key)) return path;
        const nested = findNested(child, path);
        if (nested) return nested;
      }
      return null;
    }

    const nestedPath = findNested(variables);
    if (nestedPath) return nestedPath;
    if (
      variables.pagination &&
      typeof variables.pagination === 'object' &&
      !Array.isArray(variables.pagination)
    ) {
      return ['pagination', 'after'];
    }
    return null;
  }

  function removePlayerokStatusFilter(variables) {
    const seen = new WeakSet();
    const statusKeys = ['status', 'statuses', 'statusTypeId', 'statusTypeIds'];

    function visit(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return false;
      seen.add(node);
      if (Array.isArray(node)) return node.some(visit);

      const filter = node.filter;
      if (filter && typeof filter === 'object' && !Array.isArray(filter) && Object.hasOwn(filter, 'userId')) {
        const statusKey = statusKeys.find((key) => Object.hasOwn(filter, key));
        if (statusKey) {
          delete filter[statusKey];
          return true;
        }
      }

      return Object.values(node).some(visit);
    }

    return visit(variables);
  }

  function addPlayerokCatalogIds(query) {
    if (typeof query !== 'string') return query;
    return query.replace(
      /\b(game|category)(\s*\{)(\s*)([A-Za-z_][A-Za-z0-9_]*)/g,
      (match, field, opening, whitespace, firstSelection) =>
        firstSelection === 'id'
          ? match
          : `${field}${opening}${whitespace}id\n${whitespace}${firstSelection}`
    );
  }

  function buildAllStatusItemsQuery(request) {
    const payload = JSON.parse(JSON.stringify(request.batchPayload || request.payload));
    const isBatch = Array.isArray(payload);
    const operation = isBatch ? payload[request.payloadIndex] : payload;
    if (!operation?.variables || !removePlayerokStatusFilter(operation.variables)) {
      throw new Error('Playerok did not expose a removable seller status filter; off-sale listings cannot be verified safely.');
    }
    operation.query = addPlayerokCatalogIds(operation.query);

    return {
      ...request,
      payload: isBatch ? request.payload : operation,
      batchPayload: isBatch ? payload : null
    };
  }

  function observeItemsResponse(data, request) {
    if (!request) return;
    const requestItems = Array.isArray(request.payload) ? request.payload : [request.payload];
    const responseItems = Array.isArray(data) ? data : [data];

    responseItems.forEach((responseItem, index) => {
      const requestPayload = requestItems[index];
      const connection = findItemsConnection(responseItem?.data ?? responseItem);
      if (!connection) return;

      const cursorPath = getItemsCursorPath(requestPayload);
      if (!firstItemsQuery || (cursorPath && cursorPath.reduce((value, key) => value?.[key], requestPayload?.variables) == null)) {
        firstItemsQuery = {
          request: {
            ...request,
            payload: requestPayload,
            batchPayload: Array.isArray(request.payload) ? request.payload : null,
            payloadIndex: index
          },
          connection,
          cursorPath
        };
      }
    });
  }

  function mapPlayerokOffer(item, cache = {}, key = '') {
    const rawId = item.id || item.itemId || item.externalOfferId || (typeof key === 'string' && key.startsWith('Item:') ? key.slice(5) : null);
    if (!rawId) return null;
    const id = String(rawId).trim();
    if (!/^[0-9a-zA-Z-]{8,64}$/.test(id)) {
      return null;
    }

    const title = String(item.name || item.title || '').trim();
    if (!title) return null;

    const readAmount = (value) => {
      if (typeof value === 'number') return value;
      if (typeof value === 'string') {
        const parsed = Number(value.replace(/[^\d.-]/g, ''));
        return Number.isFinite(parsed) ? parsed : NaN;
      }
      const resolved = resolveNode(value, cache);
      if (resolved && typeof resolved === 'object') {
        if (typeof resolved.amount === 'number') return resolved.amount;
        if (typeof resolved.amount === 'string') return Number(resolved.amount);
        if (typeof resolved.value === 'number') return resolved.value;
        if (typeof resolved.value === 'string') return Number(resolved.value);
      }
      return NaN;
    };

    const parsedPrice = readAmount(item.price);
    const parsedRaw = readAmount(item.rawPrice ?? item.price);
    const price = Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 0;
    const rawPrice = Number.isFinite(parsedRaw) && parsedRaw >= 0 ? parsedRaw : price;

    const categoryObj = resolveNode(item.category || item.gameCategory, cache);
    const categoryId = String(categoryObj?.id || categoryObj?.slug || item.categoryId || item.gameCategoryId || 'default');

    const gameObj = resolveNode(item.game || item.gameCategory?.game, cache);
    const gameId = String(gameObj?.id || gameObj?.slug || item.gameId || 'default');

    const rawStatus = String(item.status || item.moderationStatus || '').toUpperCase();
    const inactiveStatuses = new Set(['PAUSED', 'DISCONTINUED', 'OFF_SALE', 'NOT_FOR_SALE', 'INACTIVE', 'COMPLETED', 'REMOVED']);
    const activeStatuses = new Set(['APPROVED', 'ACTIVE', 'PUBLISHED', 'ON_SALE', 'READY']);
    const status = ['APPROVED', 'PENDING', 'PAUSED', 'DELETED'].includes(rawStatus)
      ? rawStatus
      : inactiveStatuses.has(rawStatus)
        ? 'PAUSED'
        : activeStatuses.has(rawStatus)
          ? 'APPROVED'
          : 'PENDING';

    const explicitOnSale = [
      item.isOnSale,
      item.onSale,
      item.isActive,
      item.isPublished,
      typeof item.isDiscontinued === 'boolean' ? !item.isDiscontinued : undefined,
      item.discontinuedAt != null ? false : undefined
    ].find((value) => typeof value === 'boolean');

    const onSale = typeof explicitOnSale === 'boolean'
      ? explicitOnSale
      : activeStatuses.has(rawStatus) || (rawStatus === 'PENDING' && Boolean(item.isOnSale));

    const keepInSale = status === 'DELETED'
      ? false
      : typeof item.keepInSale === 'boolean'
        ? item.keepInSale
        : onSale;

    const attachments = [
      item.attachment,
      ...(Array.isArray(item.attachments) ? item.attachments : [])
    ].map((attachment) => resolveNode(attachment, cache)).filter(Boolean);

    const rawImageUrl = attachments.find((attachment) => typeof attachment?.url === 'string')?.url ||
      attachments.find((attachment) => typeof attachment?.src === 'string')?.src ||
      item.imageUrl || item.image || item.photo || null;

    let imageUrl = null;
    if (typeof rawImageUrl === 'string') {
      try {
        const parsedImageUrl = new URL(rawImageUrl, window.location.origin);
        if (parsedImageUrl.protocol === 'https:') imageUrl = parsedImageUrl.href;
      } catch (error) {
        console.warn('[Playerok Bridge] Ignoring an invalid offer image URL:', error);
      }
    }

    return {
      externalOfferId: id,
      title,
      description: typeof item.description === 'string' ? item.description : null,
      imageUrl,
      price,
      rawPrice,
      categoryId,
      gameId,
      status,
      keepInSale,
      onSale
    };
  }

  function extractAllPlayerokItems() {
    const offers = new Map();

    // 1. Check Apollo Client Cache
    const apolloCache = window.__APOLLO_CLIENT__?.cache?.extract?.();
    if (apolloCache && typeof apolloCache === 'object') {
      for (const [key, rawNode] of Object.entries(apolloCache)) {
        if (!rawNode || typeof rawNode !== 'object') continue;
        if (rawNode.__typename === 'Item' || key.startsWith('Item:')) {
          const item = resolveNode(rawNode, apolloCache);
          const offer = mapPlayerokOffer(item, apolloCache, key);
          if (offer) offers.set(offer.externalOfferId, offer);
        }
      }
    }

    // 2. Check Next.js initial props/Apollo state
    let nextData = window.__NEXT_DATA__;
    if (!nextData) {
      try {
        const scriptEl = document.getElementById('__NEXT_DATA__');
        if (scriptEl?.textContent) nextData = JSON.parse(scriptEl.textContent);
      } catch (error) {
        console.warn('[Playerok Bridge] Could not parse __NEXT_DATA__ script:', error);
      }
    }

    const nextApolloState =
      nextData?.props?.pageProps?.initialApolloState ||
      nextData?.props?.pageProps?.apolloState ||
      window.__APOLLO_STATE__;
    if (nextApolloState && typeof nextApolloState === 'object') {
      for (const [key, rawNode] of Object.entries(nextApolloState)) {
        if (!rawNode || typeof rawNode !== 'object') continue;
        if (rawNode.__typename === 'Item' || key.startsWith('Item:')) {
          const item = resolveNode(rawNode, nextApolloState);
          const offer = mapPlayerokOffer(item, nextApolloState, key);
          if (offer) offers.set(offer.externalOfferId, offer);
        }
      }
    }

    // 3. Scan Next.js pageProps deeply for Item objects
    if (nextData?.props?.pageProps) {
      const seen = new WeakSet();
      function walk(node) {
        if (!node || typeof node !== 'object' || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        if (node.__typename === 'Item' || (node.id && (node.name || node.title) && (node.price !== undefined || node.rawPrice !== undefined))) {
          const offer = mapPlayerokOffer(node, {});
          if (offer) offers.set(offer.externalOfferId, offer);
        }
        for (const child of Object.values(node)) {
          walk(child);
        }
      }
      walk(nextData.props.pageProps);
    }

    return Array.from(offers.values());
  }

  function scanNextRscStream() {
    try {
      const nextF = window.self?.__next_f || window.__next_f;
      if (Array.isArray(nextF)) {
        for (const entry of nextF) {
          if (!Array.isArray(entry) || typeof entry[1] !== 'string') continue;
          scanRscString(entry[1]);
        }
      }
    } catch (e) {
      console.warn('[Playerok Bridge] Error scanning __next_f:', e);
    }
  }

  function scanRscString(str) {
    if (!str || typeof str !== 'string') return;
    const regex = /\{[^{}]*?"id":"([0-9a-zA-Z-]+)"[^{}]*?"(?:name|title)":"([^"]+)"[^{}]*?\}/g;
    let match;
    while ((match = regex.exec(str)) !== null) {
      try {
        const parsed = JSON.parse(match[0]);
        const offer = mapPlayerokOffer(parsed);
        if (offer) discoveredOffersMap.set(offer.externalOfferId, offer);
      } catch {}
    }
  }

  try {
    if (window.self?.__next_f && Array.isArray(window.self.__next_f)) {
      const origPush = window.self.__next_f.push.bind(window.self.__next_f);
      window.self.__next_f.push = function (...items) {
        for (const item of items) {
          if (Array.isArray(item) && typeof item[1] === 'string') {
            scanRscString(item[1]);
          }
        }
        return origPush(...items);
      };
    }
  } catch {}

  function extractItemFromFiber(el) {
    if (!el) return null;
    const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    let fiber = el[fiberKey];
    let depth = 0;
    while (fiber && depth < 25) {
      const candidate = findItemInObject(fiber.memoizedProps) || findItemInObject(fiber.memoizedState);
      if (candidate) return candidate;
      fiber = fiber.return;
      depth++;
    }
    return null;
  }

  function findItemInObject(obj, maxDepth = 3) {
    if (!obj || typeof obj !== 'object' || maxDepth <= 0) return null;
    if (obj.id && (obj.name || obj.title) && (obj.price !== undefined || obj.rawPrice !== undefined)) {
      return obj;
    }
    if (obj.item && typeof obj.item === 'object' && obj.item.id) return obj.item;
    if (obj.product && typeof obj.product === 'object' && obj.product.id) return obj.product;
    if (obj.offer && typeof obj.offer === 'object' && obj.offer.id) return obj.offer;
    if (obj.lot && typeof obj.lot === 'object' && obj.lot.id) return obj.lot;

    for (const key of Object.keys(obj)) {
      if (key === 'children' || key.startsWith('__')) continue;
      const res = findItemInObject(obj[key], maxDepth - 1);
      if (res) return res;
    }
    return null;
  }

  function isSellerProfilePage() {
    const path = window.location.pathname.toLowerCase();
    if (path.includes('/deal/') || path.includes('/chats') || path.includes('/order') || path.includes('/item/')) {
      return false;
    }
    const hasSellerTabs = Array.from(document.querySelectorAll('button, a, div[role="tab"], span')).some((el) => {
      const t = el.textContent?.trim()?.toLowerCase();
      return t === 'мои товары' || t === 'активные' || t === 'завершённые';
    });
    return hasSellerTabs || path.startsWith('/profile');
  }

  function scrapeOffersFromDom() {
    if (!isSellerProfilePage()) return [];

    const scraped = [];
    const seenIds = new Set();

    // 1. Collect all UUIDs present on the page HTML for matching short slugs to full UUIDs
    const allHtml = document.documentElement.innerHTML;
    const pageUuids = Array.from(
      allHtml.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi),
      (m) => m[0].toLowerCase()
    );
    const uniqueUuids = Array.from(new Set(pageUuids));

    // 2. Check tab status on profile: active vs completed / off-sale
    let pageOnSale = true;
    let pageTabStatus = 'APPROVED';
    const subtabs = Array.from(document.querySelectorAll('button, a, div[role="tab"]'));
    for (const tab of subtabs) {
      const txt = (tab.textContent || '').trim().toLowerCase();
      const isActive = tab.getAttribute('aria-selected') === 'true' ||
        (tab.className || '').toLowerCase().includes('active') ||
        (tab.className || '').toLowerCase().includes('selected');
      if (isActive && (txt.includes('заверш') || txt.includes('архив') || txt.includes('неактив'))) {
        pageTabStatus = 'PAUSED';
        pageOnSale = false;
        break;
      }
    }

    // 3. Find candidate product card links - ONLY strictly matching hexadecimal product slugs
    // E.g. /products/f3e4f58b1e8d-3200-v-bucks-bystro-i-deshevo
    // This rejects tab names like "completed", "active", "edit", etc.
    const allLinks = Array.from(document.querySelectorAll('a[href*="/products/"], a[href*="/item/"]'));
    const junkWords = new Set(['активные', 'завершённые', 'мои товары', 'покупки', 'продажи', 'отзывы', 'подробнее', 'default']);

    for (const link of allLinks) {
      const href = link.getAttribute('href') || link.href || '';
      // Only match hexadecimal slugs (min 8 hex characters)
      const match = href.match(/\/products\/([0-9a-f]{8,32}|[0-9a-f-]{36})(?:-[^/?#]*)?/i) ||
                    href.match(/\/item\/([0-9a-f]{8,32}|[0-9a-f-]{36})/i);
      if (!match) continue;

      // Ignore links inside header, nav, or footer
      if (link.closest('header, nav, footer, [class*="footer"], [class*="header"]')) continue;

      const slugIdPart = match[1].toLowerCase();

      // Find the card container
      const cardContainer = link.closest('[class*="card"], [class*="item"], [class*="lot"], article, div') || link;

      // Try React Fiber extraction first
      let fiberItem = extractItemFromFiber(link) || extractItemFromFiber(cardContainer);

      let resolvedId = slugIdPart;
      if (fiberItem && fiberItem.id && /^[0-9a-zA-Z-]{8,64}$/.test(String(fiberItem.id))) {
        resolvedId = String(fiberItem.id);
      } else {
        // Resolve short 12-char hex slug to full 36-char UUID from page if available
        const fullUuid = uniqueUuids.find((u) => u.endsWith(slugIdPart) || u.replace(/-/g, '').endsWith(slugIdPart));
        if (fullUuid) resolvedId = fullUuid;
      }

      if (!resolvedId || seenIds.has(resolvedId)) continue;
      seenIds.add(resolvedId);

      // Extract title: fiber -> text nodes inside card
      let title = fiberItem?.name || fiberItem?.title;
      if (!title) {
        const textNodes = [];
        const walker = document.createTreeWalker(cardContainer, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const t = walker.currentNode.textContent.trim();
          const tLower = t.toLowerCase();
          if (
            t &&
            t.length >= 3 &&
            !t.includes('₽') &&
            !t.includes('дн.') &&
            !t.includes('ч.') &&
            !t.includes('мин.') &&
            !junkWords.has(tLower) &&
            isNaN(Number(t))
          ) {
            textNodes.push(t);
          }
        }
        title = textNodes.find((t) => t.length >= 5) || textNodes[0] || '';
      }

      // If title is still junk, clean from slug
      if (!title || junkWords.has(String(title).toLowerCase())) {
        const fullMatch = href.match(/\/products\/[0-9a-f-]+-([^/?#]+)/i);
        if (fullMatch && fullMatch[1]) {
          title = decodeURIComponent(fullMatch[1]).replace(/-/g, ' ');
        } else {
          continue; // Skip if no valid title can be identified
        }
      }

      // Extract price (RUB)
      let price = fiberItem?.price;
      if (price === undefined || isNaN(Number(price))) {
        const priceEl = Array.from(cardContainer.querySelectorAll('*')).find((el) => {
          return el.children.length === 0 && el.textContent && el.textContent.includes('₽');
        });
        if (priceEl) {
          const raw = priceEl.textContent.replace(/[^\d]/g, '');
          price = raw ? Number(raw) : 0;
        } else {
          price = 0;
        }
      } else {
        price = Number(price);
      }

      // Extract image URL
      let imageUrl = fiberItem?.imageUrl || fiberItem?.image || fiberItem?.photo;
      if (!imageUrl) {
        const img = cardContainer.querySelector('img');
        if (img) imageUrl = img.src || img.getAttribute('src');
      }

      let parsedImageUrl = null;
      if (typeof imageUrl === 'string') {
        try {
          const u = new URL(imageUrl, window.location.origin);
          if (u.protocol === 'https:') parsedImageUrl = u.href;
        } catch {}
      }

      // Check card text for off-sale indicators
      const cardText = (cardContainer.textContent || '').toLowerCase();
      const cardIsOffSale = !pageOnSale ||
        cardText.includes('снято с продажи') ||
        cardText.includes('неактивен') ||
        cardText.includes('завершено');

      const offer = {
        externalOfferId: String(resolvedId),
        title: String(title).trim(),
        description: fiberItem?.description || null,
        imageUrl: parsedImageUrl,
        price: Number.isFinite(price) && price >= 0 ? price : 0,
        rawPrice: Number.isFinite(price) && price >= 0 ? price : 0,
        categoryId: String(fiberItem?.categoryId || 'default'),
        gameId: String(fiberItem?.gameId || 'default'),
        status: cardIsOffSale ? 'PAUSED' : 'APPROVED',
        keepInSale: !cardIsOffSale,
        onSale: !cardIsOffSale
      };

      scraped.push(offer);
      discoveredOffersMap.set(offer.externalOfferId, offer);
    }

    console.log(`[Playerok Bridge] scrapeOffersFromDom: found ${scraped.length} valid offer card(s)`);
    return scraped;
  }

  // Fetch only the signed-in user's own items directly via GraphQL (all statuses).
  async function fetchOwnOffersViaGql() {
    // 1. Find current user's own ID from Apollo cache (isMe: true)
    let myUserId = null;
    const apolloCache = window.__APOLLO_CLIENT__?.cache?.extract?.() || {};
    for (const [, node] of Object.entries(apolloCache)) {
      if (node && typeof node === 'object' && node.__typename === 'User' && node.isMe === true) {
        const uid = node.id || node.userId;
        if (uid) { myUserId = String(uid); break; }
      }
    }
    // Fallback: __NEXT_DATA__ currentUser
    if (!myUserId) {
      const nd = window.__NEXT_DATA__?.props?.pageProps;
      myUserId = nd?.currentUser?.id || nd?.user?.id || nd?.me?.id || null;
      if (myUserId) myUserId = String(myUserId);
    }
    // Fallback: scan Apollo cache for User nodes that have a username matching the page URL
    if (!myUserId) {
      const urlUsername = window.location.pathname.match(/^\/([^/]+)/)?.[1];
      if (urlUsername) {
        for (const [, node] of Object.entries(apolloCache)) {
          if (node && typeof node === 'object' && node.__typename === 'User') {
            if ((node.username || '').toLowerCase() === urlUsername.toLowerCase() && node.id) {
              myUserId = String(node.id);
              break;
            }
          }
        }
      }
    }
    if (!myUserId) {
      console.warn('[Playerok Bridge] fetchOwnOffersViaGql: could not determine own user ID');
      return [];
    }

    // 2. Query Playerok GraphQL for all items by this user (no status filter = all statuses)
    const graphqlUrl = window.location.origin + '/graphql';
    const query = `query myItems($userId: ID!, $after: String) {
  items(filter: { userId: $userId }, pagination: { first: 48, after: $after }) {
    edges {
      node {
        id
        name
        description
        status
        isPublished
        price { amount }
        rawPrice { amount }
        attachment { url }
        category { id slug }
        game { id slug }
      }
      cursor
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

    const offers = new Map();
    let after = null;
    let pages = 0;
    const maxPages = 20;

    while (pages < maxPages) {
      let respData;
      try {
        const resp = await originalFetch.call(window, graphqlUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': '*/*',
            'apollographql-client-name': 'web'
          },
          credentials: 'include',
          body: JSON.stringify({ query, variables: { userId: myUserId, after } })
        });
        if (!resp.ok) {
          console.warn('[Playerok Bridge] fetchOwnOffersViaGql: HTTP', resp.status);
          break;
        }
        respData = await resp.json();
      } catch (err) {
        console.warn('[Playerok Bridge] fetchOwnOffersViaGql fetch error:', err);
        break;
      }

      const connection = respData?.data?.items;
      if (!connection) {
        console.warn('[Playerok Bridge] fetchOwnOffersViaGql: unexpected response structure', respData);
        break;
      }

      for (const edge of (connection.edges || [])) {
        const node = edge?.node;
        if (!node) continue;
        // Map GraphQL node to flat item shape that mapPlayerokOffer understands
        const flat = {
          id: node.id,
          name: node.name,
          description: node.description || null,
          status: node.status,
          isPublished: node.isPublished,
          price: node.price?.amount,
          rawPrice: node.rawPrice?.amount,
          attachment: node.attachment,
          categoryId: node.category?.id || node.category?.slug || 'default',
          gameId: node.game?.id || node.game?.slug || 'default'
        };
        const offer = mapPlayerokOffer(flat);
        if (offer) offers.set(offer.externalOfferId, offer);
      }

      pages++;
      if (!connection.pageInfo?.hasNextPage) break;
      after = connection.pageInfo.endCursor;
      if (!after) break;
    }

    console.log(`[Playerok Bridge] fetchOwnOffersViaGql: found ${offers.size} own offer(s) for userId=${myUserId}`);
    return Array.from(offers.values());
  }

  async function scanPaginatedPlayerokOffers() {
    if (!firstItemsQuery) return { offers: [] };
    const offers = new Map();
    const allStatusQuery = buildAllStatusItemsQuery(firstItemsQuery.request);
    const firstRequest = buildNextRequest({
      ...allStatusQuery,
      cursorPath: firstItemsQuery.cursorPath
    }, null);
    const firstResponse = await originalFetch.call(window, firstRequest.url, firstRequest.init);
    if (!firstResponse.ok) return { offers: [] };
    const firstData = await firstResponse.json();
    const firstPageData = Array.isArray(firstData) ? firstData[firstItemsQuery.request.payloadIndex] : firstData;
    const firstConnection = findItemsConnection(firstPageData?.data ?? firstPageData);
    if (!firstConnection) return { offers: [] };

    let page = { ...firstItemsQuery, request: allStatusQuery, connection: firstConnection };
    let cursor = page.connection.cursor;
    let pagesFetched = 0;
    const seenCursors = new Set();
    const pageLimit = 100;

    while (page) {
      for (const item of page.connection.items) {
        const offer = mapPlayerokOffer(item);
        if (offer) offers.set(offer.externalOfferId, offer);
      }
      pagesFetched += 1;
      if (!page.connection.hasNextPage) break;
      if (!page.cursorPath || !cursor || seenCursors.has(cursor)) break;
      if (pagesFetched >= pageLimit) break;
      seenCursors.add(cursor);

      const nextRequest = buildNextRequest({
        ...page.request,
        cursorPath: page.cursorPath
      }, cursor);
      const response = await originalFetch.call(window, nextRequest.url, nextRequest.init);
      if (!response.ok) break;
      const data = await response.json();
      const pageData = Array.isArray(data) ? data[page.request.payloadIndex] : data;
      const connection = findItemsConnection(pageData?.data ?? pageData);
      if (!connection) break;
      page = { ...page, connection };
      cursor = connection.cursor;
    }

    return { offers: Array.from(offers.values()), pagesFetched };
  }

  async function detectPlayerokOffers() {
    if (offersSyncing) return { error: 'An offer scan is already running.' };

    if (!isSellerProfilePage()) {
      return {
        error: 'Offers can only be scanned on your seller profile page (Мои товары), not on a deal or chat page.'
      };
    }

    offersSyncing = true;
    discoveredOffersMap.clear();
    try {
      scanNextRscStream();

      const cachedOffers = extractAllPlayerokItems();
      for (const off of cachedOffers) discoveredOffersMap.set(off.externalOfferId, off);

      // Scrape visible cards from the profile grid
      const domOffers = scrapeOffersFromDom();
      for (const off of domOffers) discoveredOffersMap.set(off.externalOfferId, off);

      // Try direct GraphQL query for own offers as supplement
      try {
        const ownOffers = await fetchOwnOffersViaGql();
        for (const off of ownOffers) discoveredOffersMap.set(off.externalOfferId, off);
      } catch (err) {
        console.warn('[Playerok Bridge] fetchOwnOffersViaGql failed, falling back to cache:', err);
      }

      if (firstItemsQuery?.connection?.hasNextPage) {
        try {
          const paginated = await scanPaginatedPlayerokOffers();
          if (Array.isArray(paginated?.offers)) {
            for (const off of paginated.offers) discoveredOffersMap.set(off.externalOfferId, off);
          }
        } catch (err) {
          console.warn('[Playerok Bridge] Paginated scan error, falling back to cached offers:', err);
        }
      }

      const detectedOffers = Array.from(discoveredOffersMap.values());

      if (detectedOffers.length === 0) {
        return {
          error: 'No offers found. Open your Playerok seller profile page (Мои товары), wait for it to load, then try again.'
        };
      }

      console.log(`[Playerok Bridge] Successfully detected ${detectedOffers.length} offer(s):`, detectedOffers);
      return { offers: detectedOffers, pagesFetched: 1 };
    } catch (error) {
      console.error('[Playerok Bridge] Could not scan Playerok offers:', error);
      return { error: error instanceof Error ? error.message : 'Playerok offer scan failed.' };
    } finally {
      offersSyncing = false;
    }
  }

  async function setPlayerokOfferSaleStatus(action, itemId) {
    if (!['republish', 'discontinue'].includes(action)) {
      return { error: 'Unsupported Playerok offer action.' };
    }
    if (
      typeof itemId !== 'string' ||
      !/^[0-9a-zA-Z-]{8,64}$/.test(itemId)
    ) {
      return { error: 'Invalid Playerok offer ID.' };
    }

    let resolvedItemId = itemId;
    if (resolvedItemId.length < 36) {
      for (const [id] of discoveredOffersMap.entries()) {
        if (id.toLowerCase().endsWith(itemId.toLowerCase()) || id.toLowerCase() === itemId.toLowerCase()) {
          resolvedItemId = id;
          break;
        }
      }
    }

    try {
      const response = await originalFetch.call(
        window,
        `${window.location.origin}/rest-api/public/item/${encodeURIComponent(resolvedItemId)}/${action}`,
        {
          method: 'POST',
          headers: {
            accept: '*/*',
            'cache-control': 'no-cache',
            pragma: 'no-cache'
          },
          credentials: 'include'
        }
      );
      if (!response.ok) {
        const rawText = await response.text().catch(() => '');
        let parsedMessage = '';
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText);
            if (typeof parsed?.message === 'string' && parsed.message.trim()) {
              parsedMessage = parsed.message.trim();
            }
          } catch {
            // Preserve trimmed text fallback when error body is not JSON.
          }
        }
        const detail = parsedMessage || rawText.trim().slice(0, 300);
        const retryHeader = response.headers.get('retry-after');
        const retryAfterMs = retryHeader && /^\d+(?:\.\d+)?$/.test(retryHeader.trim())
          ? Math.min(30000, Math.max(1000, Math.round(Number(retryHeader.trim()) * 1000)))
          : null;
        return {
          error: response.status === 429
            ? 'Playerok rate limit reached (HTTP 429).'
            : `Playerok rejected the request (HTTP ${response.status})${detail ? `: ${detail}` : '.'}`,
          status: response.status,
          rateLimited: response.status === 429,
          retryAfterMs
        };
      }
      return { success: true, itemId, onSale: action === 'republish' };
    } catch (error) {
      console.error('[Playerok Bridge] Could not change Playerok offer status:', error);
      return { error: error instanceof Error ? error.message : 'Playerok offer status could not be changed.' };
    }
  }

  function getCursorVariable(payload) {
    const variables = payload?.variables;
    if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return null;

    const query = String(payload.query || '');
    const header = query.match(/\b(?:query|mutation|subscription)\b[\s\S]*?\(([^)]*)\)/);
    const declared = header
      ? Array.from(header[1].matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*:/g), (match) => match[1])
      : [];
    const names = [...declared, ...Object.keys(variables)]
      .filter((name, index, all) => all.indexOf(name) === index);
    return names.find((name) => /after|cursor/i.test(name) && Object.hasOwn(variables, name)) || null;
  }

  function observeOrdersResponse(data, request) {
    const deals = extractDealsAndChats(data?.data ?? data);
    emitDeals(deals);

    if (!request) return;
    const responseItems = Array.isArray(data) ? data : [data];
    const requestItems = Array.isArray(request.payload) ? request.payload : [request.payload];

    responseItems.forEach((responseItem, index) => {
      const requestPayload = requestItems[index];
      if (!requestPayload || Array.isArray(requestPayload)) return;

      // Always capture query if deals or orders related
      checkAndCaptureOrdersQuery(requestPayload);

      const connection = findOrderConnection(responseItem?.data ?? responseItem);
      const cursorVariable = getCursorVariable(requestPayload);
      const requestForPage = {
        ...request,
        payload: requestPayload,
        batchPayload: Array.isArray(request.payload) ? request.payload : null,
        payloadIndex: index
      };

      if (!firstOrdersQuery || (connection && cursorVariable && requestPayload.variables?.[cursorVariable] == null)) {
        firstOrdersQuery = {
          request: requestForPage,
          connection,
          cursorVariable,
          initialOrderCount: (deals || []).length
        };
      }
    });
  }

  function buildNextRequest(request, cursor) {
    const payload = JSON.parse(JSON.stringify(request.batchPayload || request.payload));
    const operation = Array.isArray(payload) ? payload[request.payloadIndex] : payload;
    operation.variables = operation.variables || {};
    const cursorPath = request.cursorPath || (request.cursorVariable ? [request.cursorVariable] : null);
    if (!cursorPath?.length) {
      if (cursor !== null) throw new Error('GraphQL cursor variable could not be located.');
    } else {
      let target = operation.variables;
      for (const key of cursorPath.slice(0, -1)) {
        if (!target[key] || typeof target[key] !== 'object') target[key] = {};
        target = target[key];
      }
      target[cursorPath[cursorPath.length - 1]] = cursor;
    }
    let url = request.url;

    if (request.method === 'GET') {
      const nextUrl = new URL(url);
      nextUrl.searchParams.set('variables', JSON.stringify(operation.variables));
      if (typeof operation.query === 'string') nextUrl.searchParams.set('query', operation.query);
      url = nextUrl.href;
    }

    return {
      url,
      init: {
        method: request.method,
        headers: new Headers(request.headers),
        credentials: request.credentials,
        ...(request.method === 'GET' ? {} : { body: JSON.stringify(payload) })
      }
    };
  }

  async function syncAllPages(initialOrderCount) {
    if (syncing) return;
    syncing = true;
    let pagesFetched = firstOrdersQuery ? 1 : 0;
    let ordersFound = Math.max(initialOrderCount, firstOrdersQuery?.initialOrderCount || 0);
    let complete = true;
    let reason = '';
    const fetchedDeals = [];
    const seenOrderIds = new Set();

    try {
      let page = firstOrdersQuery;
      let cursor = page?.connection?.cursor;
      const seenCursors = new Set();

      if (!page) {
        complete = false;
        reason = 'No Playerok order GraphQL response captured yet.';
      } else if (!page.connection) {
        complete = false;
        reason = 'GraphQL order response missing pagination metadata.';
      } else if (!page.connection?.hasNextPage) {
        complete = true;
        reason = 'No next page available.';
      } else if (!page.cursorVariable || !cursor) {
        complete = false;
        reason = 'GraphQL cursor could not be read.';
      }

      while (complete && page?.connection?.hasNextPage && cursor) {
        if (seenCursors.has(cursor)) {
          complete = false;
          reason = 'Repeated pagination cursor detected.';
          break;
        }
        if (pagesFetched >= MAX_SYNC_PAGES) {
          complete = false;
          reason = `Reached safety limit of ${MAX_SYNC_PAGES} pages.`;
          break;
        }
        seenCursors.add(cursor);

        await new Promise((resolve) => setTimeout(resolve, 150));
        const nextRequest = buildNextRequest({
          ...page.request,
          cursorVariable: page.cursorVariable
        }, cursor);
        const response = await originalFetch.call(window, nextRequest.url, nextRequest.init);
        if (!response.ok) {
          complete = false;
          reason = `GraphQL HTTP error ${response.status}.`;
          break;
        }

        const data = await response.json();
        const pageData = Array.isArray(data) ? data[page.request.payloadIndex] : data;
        const deals = extractDealsAndChats(pageData?.data ?? pageData);
        for (const deal of deals) {
          if (!seenOrderIds.has(deal.id)) {
            seenOrderIds.add(deal.id);
            fetchedDeals.push(deal);
            ordersFound += 1;
          }
        }
        pagesFetched += 1;

        const connection = findOrderConnection(pageData?.data ?? pageData);
        page = { ...page, connection };
        cursor = connection?.cursor;
      }
    } catch (error) {
      complete = false;
      reason = 'Pagination request failed.';
      console.error('[Playerok Bridge] Pagination error:', error);
    } finally {
      syncing = false;
      emitDeals(fetchedDeals, true);
      if (!firstOrdersQuery && initialOrderCount > 0 && !complete) {
        complete = true;
        reason = `Synced ${initialOrderCount} order(s) from page data.`;
      }
      window.postMessage({
        source: 'PLAYEROK_SYNC_COMPLETE',
        payload: { pagesFetched, ordersFound, complete, reason }
      }, '*');
    }
  }

  function getCurrentDealIdFromUrl() {
    try {
      const match = window.location.pathname.match(/^\/deal\/([0-9a-f-]{8,64})\/?$/i);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  function extractBalancedJsonAt(text, startIdx) {
    if (!text || text[startIdx] !== '{') return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    const limit = Math.min(text.length, startIdx + 250000);
    for (let i = startIdx; i < limit; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          return text.slice(startIdx, i + 1);
        }
      }
    }
    return null;
  }

  function extractDealsFromNextF(targetDealId = null) {
    const mergedById = new Map();
    const stringsToScan = [];
    const targetLower = targetDealId ? String(targetDealId).trim().toLowerCase() : null;

    try {
      const nextF = window.self?.__next_f || window.__next_f;
      if (Array.isArray(nextF)) {
        for (const entry of nextF) {
          if (Array.isArray(entry) && typeof entry[1] === 'string') {
            stringsToScan.push(entry[1]);
          }
        }
      }
    } catch {
      // Ignore inaccessible __next_f array.
    }

    try {
      for (const script of document.querySelectorAll('script')) {
        const txt = script.textContent;
        if (!txt || !txt.includes('__next_f.push')) continue;
        for (const m of txt.matchAll(/__next_f\.push\(\s*\[\s*\d+\s*,\s*("(?:\\.|[^"\\])*")\s*\]\s*\)/g)) {
          try {
            const decoded = JSON.parse(m[1]);
            if (typeof decoded === 'string') stringsToScan.push(decoded);
          } catch {
            // Skip malformed RSC literal.
          }
        }
      }
    } catch {
      // Ignore script tag scan failure.
    }

    const needle = targetLower || '"itemdeal"';
    for (const chunk of stringsToScan) {
      const lower = chunk.toLowerCase();
      let searchFrom = 0;
      while (searchFrom < lower.length) {
        const idx = lower.indexOf(needle, searchFrom);
        if (idx === -1) break;
        searchFrom = idx + needle.length;

        const candidateStarts = [];
        let balance = 0;
        const minPos = Math.max(0, idx - 60000);
        for (let pos = idx; pos >= minPos && candidateStarts.length < 3; pos--) {
          const ch = chunk[pos];
          if (ch === '}') {
            balance += 1;
          } else if (ch === '{') {
            if (balance === 0) {
              candidateStarts.push(pos);
            } else {
              balance -= 1;
            }
          }
        }

        for (const startPos of candidateStarts) {
          const jsonSlice = extractBalancedJsonAt(chunk, startPos);
          if (!jsonSlice) continue;
          try {
            const parsed = JSON.parse(jsonSlice);
            for (const deal of extractDealsAndChats(parsed)) {
              if (targetLower && String(deal.id).trim().toLowerCase() !== targetLower) continue;
              const key = String(deal.id).trim().toLowerCase();
              mergedById.set(key, mergeDealEntry(mergedById.get(key), deal));
            }
          } catch {
            // Slice may contain RSC tokens; try outer brace candidate.
          }
        }
      }
    }

    return Array.from(mergedById.values());
  }

  function hasCompleteDealDetails(deal) {
    if (!deal) return false;
    if (deal.status === 'REFUNDED') return true;
    const hasTitle = Boolean(deal.itemTitle && deal.itemTitle.toLowerCase() !== 'playerok order');
    const hasPrice = Number(deal.price) > 0;
    const hasChat = Boolean(deal.chatId && isValidUuid(deal.chatId));
    return hasTitle && hasPrice && hasChat;
  }

  async function fetchCurrentDealViaGql(dealId) {
    const graphqlUrl = window.location.origin + '/graphql';
    const queries = [
      `query deal($id: UUID!) {
        deal(id: $id) {
          id
          direction
          status
          createdAt
          item {
            __typename
            ... on MyItem { id name price rawPrice }
            ... on ForeignItem { id name price rawPrice }
          }
          user { id username }
          chat { id }
          transaction { id value createdAt }
        }
      }`,
      `query deal($id: UUID!) {
        deal(id: $id) {
          id
          direction
          status
          createdAt
          item { id name price rawPrice }
          user { id username }
          chat { id }
          transaction { id value createdAt }
        }
      }`,
      `query deal($id: ID!) {
        deal(id: $id) {
          id
          direction
          status
          createdAt
          item {
            __typename
            ... on MyItem { id name price rawPrice }
            ... on ForeignItem { id name price rawPrice }
          }
          user { id username }
          chat { id }
          transaction { id value createdAt }
        }
      }`,
      `query deal($id: ID!) {
        deal(id: $id) {
          id
          direction
          status
          createdAt
          item { id name price rawPrice }
          user { id username }
          chat { id }
          transaction { id value createdAt }
        }
      }`
    ];

    let bestDeal = null;
    const headers = {
      accept: '*/*',
      'content-type': 'application/json',
      'apollo-require-preflight': 'true',
      'apollographql-client-name': 'web',
      'x-gql-op': 'deal',
      'x-gql-path': '/deal/[id]',
      'x-timezone-offset': String(new Date().getTimezoneOffset())
    };

    for (const query of queries) {
      try {
        const resp = await originalFetch.call(window, graphqlUrl, {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({
            operationName: 'deal',
            variables: { id: dealId },
            query
          })
        });
        const payload = await resp.json().catch(() => null);
        const rawDeal = payload?.data?.deal;
        if (rawDeal && rawDeal.id) {
          const converted = toLedgerDeal(rawDeal, {});
          if (converted) {
            bestDeal = mergeDealEntry(bestDeal, converted);
            if (hasCompleteDealDetails(bestDeal)) return bestDeal;
          }
        }
      } catch {
        // Try next query variant.
      }
    }

    return bestDeal;
  }

  function parseRussianRubAmount(rawText) {
    if (typeof rawText !== 'string') return NaN;
    const compact = rawText.replace(/[\s\u00a0\u202f]+/g, '').replace(/[^\d,.-]/g, '');
    if (!compact || !/\d/.test(compact)) return NaN;
    const normalized =
      compact.includes(',') && (!compact.includes('.') || compact.lastIndexOf(',') > compact.lastIndexOf('.'))
        ? compact.replace(/\./g, '').replace(',', '.')
        : compact.replace(/,/g, '');
    const parsed = Number(normalized);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
  }

  function scrapeCurrentDealFromDom(dealId) {
    try {
      const cleanDealKey = String(dealId).trim().toLowerCase();
      let chatId = dealChatMap.get(cleanDealKey)?.chatId || null;

      if (!chatId) {
        for (const link of document.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]')) {
          if (link.closest('header, nav, footer')) continue;
          const href = link.getAttribute('href') || link.href || '';
          const m = href.match(/\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          if (m && isValidUuid(m[1])) {
            chatId = m[1];
            break;
          }
        }
      }

      if (!chatId) {
        const htmlText = document.documentElement?.innerHTML || '';
        const chatJsonMatch =
          htmlText.match(/"chat"\s*:\s*\{\s*"id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i) ||
          htmlText.match(/\\"chat\\"\s*:\s*\{\s*\\"id\\"\s*:\s*\\"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\"/i);
        if (chatJsonMatch && isValidUuid(chatJsonMatch[1])) {
          chatId = chatJsonMatch[1];
        }
      }

      let buyerUsername = dealChatMap.get(cleanDealKey)?.buyerUsername || null;
      if (!buyerUsername) {
        const ignoredNames = new Set(['профиль', 'чаты', 'продажи', 'покупки', 'отзывы', 'чат']);
        for (const link of document.querySelectorAll('a[href*="/profile/"], a[href*="/user/"]')) {
          if (link.closest('header, nav, footer')) continue;
          const href = link.getAttribute('href') || link.href || '';
          const m = href.match(/\/(?:user|profile)\/([^/?#]+)/i);
          const slugCandidate = m?.[1] && !/^[0-9a-f-]{8,}$/i.test(m[1]) ? decodeURIComponent(m[1]).trim() : '';
          const textCandidate = (link.textContent || '').trim();
          const chosen =
            (textCandidate && !ignoredNames.has(textCandidate.toLowerCase()) ? textCandidate : '') ||
            (slugCandidate && !ignoredNames.has(slugCandidate.toLowerCase()) ? slugCandidate : '');
          if (chosen) {
            buyerUsername = chosen;
            break;
          }
        }
      }

      if (chatId) {
        recordChatMapping(buyerUsername, chatId, dealId);
      }

      const bodyText = document.body?.innerText || '';
      let netAmountRub = 0;
      const saleMatch = bodyText.match(/Продажа\s*([\d\s\u00a0\u202f.,]+)\s*₽/i);
      if (saleMatch) {
        const parsed = parseRussianRubAmount(saleMatch[1]);
        if (Number.isFinite(parsed)) netAmountRub = parsed;
      }
      if (netAmountRub <= 0) {
        for (const el of document.querySelectorAll('*')) {
          if (el.children.length > 0 || el.closest('header, nav, footer, #pk-sync-bar')) continue;
          const txt = el.textContent || '';
          if (!txt.includes('₽')) continue;
          const parsed = parseRussianRubAmount(txt);
          if (Number.isFinite(parsed)) {
            netAmountRub = Number((parsed * 0.9).toFixed(2));
            break;
          }
        }
      }

      let itemTitle = '';
      for (const link of document.querySelectorAll('a[href*="/products/"], a[href*="/item/"]')) {
        if (link.closest('header, nav, footer')) continue;
        const fiberItem = extractItemFromFiber(link);
        if (fiberItem?.name || fiberItem?.title) {
          itemTitle = String(fiberItem.name || fiberItem.title).trim();
          break;
        }
        const imgAlt = link.querySelector('img')?.getAttribute('alt')?.trim();
        const textNodes = [];
        const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const t = walker.currentNode.textContent.trim();
          if (t && t.length >= 3 && !t.includes('₽') && isNaN(Number(t))) {
            textNodes.push(t);
          }
        }
        itemTitle = textNodes.find((t) => t.length >= 5) || textNodes[0] || imgAlt || '';
        if (!itemTitle) {
          const href = link.getAttribute('href') || '';
          const slugMatch = href.match(/\/products\/[0-9a-f-]+-([^/?#]+)/i);
          if (slugMatch?.[1]) {
            itemTitle = decodeURIComponent(slugMatch[1]).replace(/-/g, ' ').trim();
          }
        }
        if (itemTitle) break;
      }

      const lowerBody = bodyText.toLowerCase();
      let status = 'IN_PROGRESS';
      if (lowerBody.includes('возврат') || lowerBody.includes('отменен')) {
        status = 'REFUNDED';
      } else if (lowerBody.includes('завершено') || lowerBody.includes('завершенная продажа') || lowerBody.includes('подтвердил получение')) {
        status = 'CONFIRMED';
      } else if (lowerBody.includes('выполнен') || lowerBody.includes('отправлен')) {
        status = 'SENT';
      }

      const hasRealTitle = Boolean(itemTitle && itemTitle.toLowerCase() !== 'playerok order');
      const isRefunded = status === 'REFUNDED';
      if (!isRefunded && !hasRealTitle && netAmountRub <= 0) {
        return null;
      }

      return {
        id: String(dealId),
        status,
        itemTitle: itemTitle || 'Playerok Order',
        price: isRefunded ? 0 : netAmountRub,
        currency: 'RUB',
        rawPrice: 0,
        buyerUsername: buyerUsername || null,
        chatId: chatId || null,
        credentials: null,
        timestamp: new Date().toISOString(),
        hasRealTimestamp: false
      };
    } catch {
      return null;
    }
  }

  async function syncCurrentDealPage(dealId, forceEmit = true) {
    if (syncing || !dealId) return;
    syncing = true;
    const cleanTarget = String(dealId).trim().toLowerCase();
    let mergedDeal = null;

    try {
      const mergeMatches = (list) => {
        for (const d of list || []) {
          if (String(d.id || '').trim().toLowerCase() === cleanTarget) {
            mergedDeal = mergeDealEntry(mergedDeal, d);
          }
        }
      };

      const apolloCache = window.__APOLLO_CLIENT__?.cache?.extract?.();
      if (apolloCache) {
        mergeMatches(extractDealsAndChats(apolloCache, apolloCache));
      }

      let nextData = window.__NEXT_DATA__;
      if (!nextData) {
        try {
          const scriptEl = document.getElementById('__NEXT_DATA__');
          if (scriptEl?.textContent) nextData = JSON.parse(scriptEl.textContent);
        } catch {
          // Ignore malformed __NEXT_DATA__ script.
        }
      }
      const nextApolloState =
        nextData?.props?.pageProps?.initialApolloState ||
        nextData?.props?.pageProps?.apolloState ||
        window.__APOLLO_STATE__ ||
        null;
      if (nextApolloState && typeof nextApolloState === 'object') {
        mergeMatches(extractDealsAndChats(nextApolloState, nextApolloState));
      }
      if (nextData?.props?.pageProps) {
        mergeMatches(extractDealsAndChats(nextData.props.pageProps, nextApolloState || {}));
      }

      mergeMatches(extractDealsFromNextF(dealId));

      if (!hasCompleteDealDetails(mergedDeal)) {
        const gqlDeal = await fetchCurrentDealViaGql(dealId);
        if (gqlDeal) {
          mergedDeal = mergeDealEntry(mergedDeal, gqlDeal);
        }
      }

      if (!hasCompleteDealDetails(mergedDeal)) {
        const domDeal = scrapeCurrentDealFromDom(dealId);
        if (domDeal) {
          mergedDeal = mergeDealEntry(mergedDeal, domDeal);
        }
      }

      if (mergedDeal) {
        emitDeals([mergedDeal], forceEmit);
      }

      if (forceEmit) {
        window.postMessage({
          source: 'PLAYEROK_SYNC_COMPLETE',
          payload: mergedDeal
            ? {
                pagesFetched: 1,
                ordersFound: 1,
                complete: true,
                reason: 'Synced deal from current page.'
              }
            : {
                pagesFetched: 0,
                ordersFound: 0,
                complete: false,
                reason: 'Could not read deal details from this page.'
              }
        }, '*');
      }
    } finally {
      syncing = false;
    }
  }

  // --- DIRECT GRAPHQL MESSAGE MUTATION ---
  async function sendPlayerokMessageViaGql(chatId, messageText) {
    const graphqlUrl = window.location.origin + '/graphql';
    const cleanChatId = String(chatId).trim();

    // Clean mutation without $file: Upload scalar which breaks standard JSON serialization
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

    const headers = {
      'accept': '*/*',
      'apollo-require-preflight': 'true',
      'apollographql-client-name': 'web',
      'content-type': 'application/json',
      'x-gql-op': 'createChatMessage',
      'x-gql-path': `/chats/${encodeURIComponent(cleanChatId)}`,
      'x-timezone-offset': String(new Date().getTimezoneOffset())
    };

    const bodyPayload = {
      operationName: 'createChatMessage',
      variables: {
        input: {
          chatId: cleanChatId,
          text: messageText
        }
      },
      query: mutation
    };

    try {
      console.log(`[Playerok Bridge] Sending message to chatId=${cleanChatId}...`);
      const response = await originalFetch.call(window, graphqlUrl, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify(bodyPayload)
      });

      if (!response.ok) {
        let errDetail = `HTTP ${response.status}`;
        try {
          const rawText = await response.text();
          console.error('[Playerok Bridge] sendPlayerokMessageViaGql HTTP error raw:', response.status, rawText);
          try {
            const parsed = JSON.parse(rawText);
            if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
              errDetail = parsed.errors.map((e) => e.message).join('; ');
            } else if (parsed?.message) {
              errDetail = parsed.message;
            }
          } catch {}
        } catch {}

        return {
          success: false,
          uncertain: response.status >= 500,
          error: errDetail
        };
      }

      const result = await response.json();
      if (result.errors && result.errors.length > 0) {
        const msg = result.errors.map((e) => e.message).join('; ');
        console.error('[Playerok Bridge] sendPlayerokMessageViaGql GraphQL error:', msg);
        return {
          success: false,
          uncertain: true,
          error: msg || 'GraphQL error returned.'
        };
      }

      const created = result.data?.createChatMessage;
      if (!created?.id) {
        return {
          success: false,
          uncertain: true,
          error: 'No message ID returned by Playerok.'
        };
      }

      console.log(`[Playerok Bridge] Message sent successfully (id=${created.id})`);
      return { success: true, data: created };
    } catch (error) {
      console.error('[Playerok Bridge] sendPlayerokMessageViaGql exception:', error);
      return {
        success: false,
        uncertain: true,
        error: error.message || 'Network request failed.'
      };
    }
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Handle batch sending inside MAIN world using GraphQL-parsed buyerChatMap
  async function handleBatchSend(recipients, messageText) {
    // Refresh mappings from Apollo cache right before sending
    extractFromApolloCache(false);

    const results = [];
    let stopped = false;

    for (const recipient of recipients) {
      const { buyerUsername, orderId } = recipient;
      const norm = normalizeUsername(buyerUsername);
      const cleanOrderId = String(orderId || '').trim();
      const dealMapping = dealChatMap.get(cleanOrderId) || dealChatMap.get(cleanOrderId.toLowerCase());
      let chatId = null;

      if (dealMapping) {
        if (normalizeUsername(dealMapping.buyerUsername) !== norm) {
          results.push({
            buyerUsername,
            status: 'ambiguous',
            detail: 'The selected order maps to a different buyer in Playerok data.'
          });
          continue;
        }
        chatId = dealMapping.chatId;
      } else {
        const chatIds = buyerChatMap.get(norm) ? Array.from(buyerChatMap.get(norm)) : [];
        if (chatIds.length > 1) {
          results.push({
            buyerUsername,
            status: 'ambiguous',
            detail: `Multiple chat IDs (${chatIds.length}) found for this username.`
          });
          continue;
        }
        chatId = chatIds[0] || null;
      }

      if (!chatId) {
        results.push({
          buyerUsername,
          status: 'not_found',
          detail: 'No matching chat found in loaded Playerok data. Open or reload Playerok Chats, then try again.'
        });
        continue;
      }

      const res = await sendPlayerokMessageViaGql(chatId, messageText);

      if (!res.success) {
        results.push({
          buyerUsername,
          status: res.uncertain ? 'uncertain' : 'failed',
          detail: res.uncertain
            ? `The request outcome is uncertain (${res.error}). Inspect the chat before retrying.`
            : `Playerok rejected the message: ${res.error}`
        });
        stopped = true;
        break;
      }

      results.push({
        buyerUsername,
        status: 'sent',
        detail: 'Playerok confirmed the message was created.'
      });

      await delay(1200);
    }

    return { results, stopped };
  }

  window.addEventListener('message', async (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== 'PLAYEROK_EXEC_GQL_BATCH'
    ) return;
    const { recipients, messageText, requestId } = event.data;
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
      typeof messageText !== 'string' ||
      !messageText.trim() ||
      messageText.length > 2000
    ) {
      return;
    }

    const usernames = recipients.map((recipient) => normalizeUsername(recipient.buyerUsername));
    const orderIds = recipients.map((recipient) => recipient.orderId.trim());
    if (new Set(usernames).size !== recipients.length || new Set(orderIds).size !== recipients.length) {
      window.postMessage({
        source: 'PLAYEROK_EXEC_GQL_BATCH_RESPONSE',
        requestId,
        payload: { error: 'The batch contains duplicate buyers or orders.' }
      }, window.location.origin);
      return;
    }

    let payload;
    try {
      payload = await handleBatchSend(recipients, messageText);
    } catch (error) {
      console.error('[Playerok Bridge] Could not process the selected message batch:', error);
      payload = { error: 'Could not process the selected message batch.' };
    }
    window.postMessage({
      source: 'PLAYEROK_EXEC_GQL_BATCH_RESPONSE',
      requestId,
      payload
    }, window.location.origin);
  });

  function scanUnknownPayloadForOffers(data) {
    if (!data || typeof data !== 'object') return;
    const seen = new WeakSet();
    function walk(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (node.__typename === 'Item' || (node.id && (node.name || node.title) && (node.price !== undefined || node.rawPrice !== undefined))) {
        const offer = mapPlayerokOffer(node);
        if (offer) discoveredOffersMap.set(offer.externalOfferId, offer);
      }
      for (const child of Object.values(node)) {
        walk(child);
      }
    }
    walk(data);
  }

  window.fetch = function (...args) {
    const input = args[0];
    const init = args[1];
    const urlStr = getRequestUrl(input);

    if (isGraphqlRequest(input)) {
      const synchronousPayload = extractPayloadFromArgs(input, init);
      if (synchronousPayload) {
        checkAndCaptureOrdersQuery(synchronousPayload);
      }
      const requestPromise = captureRequest(input, init).catch(() => null);
      return originalFetch.apply(this, args).then((response) => {
        Promise.all([requestPromise, response.clone().json()])
          .then(([request, data]) => {
            const actualRequest = request || (synchronousPayload ? { url: urlStr, method: 'POST', payload: synchronousPayload } : null);
            const reqChatId = getChatIdFromGraphqlVariables(actualRequest?.payload);
            observeOrdersResponse(data, actualRequest);
            observeItemsResponse(data, actualRequest);
            scanUnknownPayloadForOffers(data);
            extractDealsAndChats(data?.data ?? data, {}, {
              emitLive: true,
              ...(reqChatId ? { fallbackChatId: reqChatId } : {})
            });
          })
          .catch(() => {});
        return response;
      });
    }

    return originalFetch.apply(this, args).then((response) => {
      try {
        const contentType = response.headers.get('content-type') || '';
        if (
          contentType.includes('application/json') ||
          urlStr.includes('/rest-api/') ||
          urlStr.includes('/chat/') ||
          urlStr.includes('api.playerok.com') ||
          urlStr.includes('/_next/') ||
          urlStr.includes('/items') ||
          urlStr.includes('/products')
        ) {
          response.clone().json().then((data) => {
            scanUnknownPayloadForOffers(data);
            extractDealsAndChats(data, {}, { emitLive: true });
          }).catch(() => {});
        }
      } catch {}
      return response;
    });
  };

  const OriginalXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function () {
    const xhr = new OriginalXHR();
    xhr.addEventListener('load', function () {
      try {
        const text = xhr.responseText;
        if (text && (text.startsWith('{') || text.startsWith('['))) {
          const data = JSON.parse(text);
          scanUnknownPayloadForOffers(data);
          extractDealsAndChats(data, {}, { emitLive: true });
        }
      } catch {}
    });
    return xhr;
  };
  window.XMLHttpRequest.prototype = OriginalXHR.prototype;

  window.addEventListener('message', async (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.source !== 'PLAYEROK_LEDGER_OFFERS_ACTION'
    ) return;

    const { requestId, action, itemId } = event.data;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(requestId) ||
      !['detect', 'republish', 'discontinue'].includes(action) ||
      (action !== 'detect' &&
        (typeof itemId !== 'string' ||
          !/^[0-9a-zA-Z-]{8,64}$/.test(itemId)))
    ) {
      return;
    }

    const payload = action === 'detect'
      ? await detectPlayerokOffers()
      : await setPlayerokOfferSaleStatus(action, itemId);
    window.postMessage({
      source: 'PLAYEROK_LEDGER_OFFERS_RESULT',
      requestId,
      payload
    }, window.location.origin);
  });

  window.addEventListener('message', async (event) => {
    if (event.source !== window || event.data?.source !== 'PLAYEROK_WIDGET_OFFERS_SCAN') return;
    const payload = await detectPlayerokOffers();
    window.postMessage({
      source: 'PLAYEROK_WIDGET_OFFERS_RESULT',
      payload
    }, '*');
  });

  const OriginalWebSocket = window.WebSocket;
  window.WebSocket = function (url, protocols) {
    const socket = protocols ? new OriginalWebSocket(url, protocols) : new OriginalWebSocket(url);
    if (typeof url === 'string' && (url.includes('graphql') || url.includes('playerok.com'))) {
      socket.addEventListener('message', (event) => {
        try {
          const lines = String(event.data || '').split('\n').filter((line) => line.trim().startsWith('{'));
          for (const line of lines) {
            const parsed = JSON.parse(line);
            let wsDeals = [];
            if (parsed?.payload?.data) {
              wsDeals = extractDealsAndChats(parsed.payload.data, {}, { emitLive: true });
            } else if (parsed?.push?.pub?.data) {
              wsDeals = extractDealsAndChats(parsed.push.pub.data, {}, { emitLive: true });
            } else if (parsed?.result || parsed?.data) {
              wsDeals = extractDealsAndChats(parsed.result || parsed.data, {}, { emitLive: true });
            }
            if (wsDeals.length > 0) {
              emitDeals(wsDeals, false);
            }
          }
        } catch {}
        setTimeout(() => extractFromApolloCache(false), 150);
      });
    }
    return socket;
  };
  window.WebSocket.prototype = OriginalWebSocket.prototype;

  function scrapeChatsFromDom() {
    const chatLinks = Array.from(document.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]'));
    for (const link of chatLinks) {
      const href = link.getAttribute('href') || link.href || '';
      const match = href.match(/\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (!match) continue;
      const chatId = match[1];
      if (!isValidUuid(chatId)) continue;

      const textNodes = [];
      const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const t = walker.currentNode.textContent.trim();
        if (t && t.length >= 2 && !t.includes(':') && !t.includes('₽') && isNaN(Number(t))) {
          textNodes.push(t);
        }
      }
      const username = textNodes[0];
      if (username) {
        recordChatMapping(username, chatId);
      }
    }

    // Also scrape deal page if currently viewing an active or completed sale/deal
    try {
      const currentDealId = getCurrentDealIdFromUrl();
      if (currentDealId) {
        const cleanCurrentDealId = currentDealId.toLowerCase();
        let dealChatId = null;
        let buyerUsername = null;

        for (const link of document.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]')) {
          if (link.closest('header, nav, footer')) continue;
          const href = link.getAttribute('href') || link.href || '';
          const m = href.match(/\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          if (m && isValidUuid(m[1])) {
            dealChatId = m[1];
            break;
          }
        }

        for (const link of document.querySelectorAll('a[href*="/user/"], a[href*="/profile/"]')) {
          if (link.closest('header, nav, footer')) continue;
          const href = link.getAttribute('href') || link.href || '';
          const m = href.match(/\/(?:user|profile)\/([^/?#]+)/i);
          const textCandidate = (link.textContent || '').trim();
          const slugCandidate = m?.[1] && !/^[0-9a-f-]{8,}$/i.test(m[1]) ? decodeURIComponent(m[1]).trim() : '';
          buyerUsername = textCandidate || slugCandidate || null;
          if (buyerUsername) break;
        }

        if (dealChatId) {
          recordChatMapping(buyerUsername, dealChatId, cleanCurrentDealId);
        }
      }
    } catch {
      // Ignore deal DOM chat scrape error.
    }
  }

  function getExportableChatMappings() {
    scrapeChatsFromDom();
    const mappings = [];
    for (const [normUser, chatSet] of buyerChatMap.entries()) {
      const displayBuyer = buyerDisplayNameMap.get(normUser) || normUser;
      for (const chatId of chatSet) {
        mappings.push({ buyerUsername: displayBuyer, chatId });
      }
    }
    for (const [dealId, info] of dealChatMap.entries()) {
      mappings.push({ dealId, chatId: info.chatId, buyerUsername: info.buyerUsername });
    }
    return mappings;
  }

  function emitChatMappings() {
    const mappings = getExportableChatMappings();
    if (mappings.length > 0) {
      window.postMessage({
        source: 'PLAYEROK_CHATS_SYNC',
        mappings
      }, '*');
    }
  }

  window.addEventListener('load', () => {
    setTimeout(() => {
      extractFromApolloCache(false);
      extractDealsFromNextData(false);
      extractRefundedDealsFromPage(false);
      observeRefundedOrdersPage();
      emitChatMappings();
      const currentDealId = getCurrentDealIdFromUrl();
      if (currentDealId) {
        void syncCurrentDealPage(currentDealId, false);
      }
    }, 800);
  }, { once: true });

  function cleanEmailTokenJs(rawEmail) {
    return stripBalancedWrappersJs(String(rawEmail || '').trim()).replace(/[.,;:!?)\]»>]+$/, '');
  }

  function stripBalancedWrappersJs(raw) {
    let s = String(raw || '').trim();
    const pairs = [['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'], ['«', '»'], ['“', '”'], ['‘', '’'], ['"', '"'], ["'", "'"], ['`', '`']];
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (const [open, close] of pairs) {
        if (s.length >= 2 && s.startsWith(open) && s.endsWith(close)) {
          s = s.slice(open.length, s.length - close.length).trim();
          changed = true;
        }
      }
      const strippedQuotes = s.replace(/^[`'"«»“”‘’]+|[`'"«»“”‘’]+$/g, '').trim();
      if (strippedQuotes !== s) {
        s = strippedQuotes;
        changed = true;
      }
      if (!changed) break;
    }
    return s;
  }

  function isPlayerokSystemEventTokenJs(raw) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (EPIC_MUSTACHE_EVENT_RE.test(trimmed)) return true;
    const unwrapped = stripBalancedWrappersJs(trimmed).replace(/[.,!?:;]+$/, '');
    if (!unwrapped) return false;
    const low = unwrapped.toLowerCase();
    if (EPIC_SYSTEM_EVENT_CODES.has(low)) return true;
    if (EPIC_SYSTEM_EVENT_PREFIX_RE.test(low)) return true;
    return false;
  }

  function isValidBuyerEmailJs(rawEmail) {
    const em = cleanEmailTokenJs(rawEmail);
    if (!em || !new RegExp(`^${EPIC_QUEUE_EMAIL_RE.source}$`, 'i').test(em)) return false;
    const atIdx = em.lastIndexOf('@');
    if (atIdx <= 0) return false;
    const local = em.slice(0, atIdx).toLowerCase();
    const domain = em.slice(atIdx + 1).toLowerCase();
    if (local === 'noreply' || local === 'no-reply') return false;
    for (const blocked of EPIC_QUEUE_IGNORED_DOMAINS) {
      if (domain === blocked || domain.endsWith('.' + blocked)) return false;
    }
    return true;
  }

  function findFirstBuyerEmailInText(str) {
    if (typeof str !== 'string' || !str) return null;
    const re = new RegExp(EPIC_QUEUE_EMAIL_GLOBAL_RE.source, 'gi');
    let m;
    while ((m = re.exec(str)) !== null) {
      const cleaned = cleanEmailTokenJs(m[0]);
      if (isValidBuyerEmailJs(cleaned)) {
        return { email: cleaned, index: m.index, end: m.index + cleaned.length };
      }
    }
    return null;
  }

  function buildIgnoredTokenSet(ignoredTokens) {
    const set = new Set();
    if (!ignoredTokens) return set;
    for (const tok of ignoredTokens) {
      const clean = String(tok || '').trim().toLowerCase();
      if (clean) set.add(clean);
    }
    return set;
  }

  function isUsableLabeledPasswordJs(cand, ignoredSet = null) {
    if (isPlayerokSystemEventTokenJs(cand)) return false;
    const c = stripBalancedWrappersJs(cand);
    if (c.length < 4 || c.length > 96 || /\s/.test(c)) return false;
    if (new RegExp(`^${EPIC_QUEUE_EMAIL_RE.source}$`, 'i').test(c)) return false;
    if (/^https?:\/\//i.test(c) || isValidUuid(c)) return false;
    if (EPIC_QUEUE_TIME_RE.test(c) || EPIC_QUEUE_DATE_RE.test(c)) return false;
    if (/[₽$€]/.test(c) || /^\d+(?:[.,]\d+)?(?:руб\.?|rub|usd)$/i.test(c)) return false;
    if (!EPIC_QUEUE_ASCII_RE.test(c)) return false;
    const low = c.toLowerCase().replace(/[.,!?:;]+$/, '');
    if (EPIC_QUEUE_FILLER.has(low) || EPIC_QUEUE_NON_LOGIN_WORDS.has(low)) return false;
    if (ignoredSet && ignoredSet.has(low)) return false;
    return true;
  }

  function isCleanPasswordTokenJs(token, strictStandalone = false, ignoredTokens = null) {
    if (typeof token !== 'string') return false;
    if (isPlayerokSystemEventTokenJs(token)) return false;
    const t = stripBalancedWrappersJs(token);
    const minLen = strictStandalone ? 6 : 5;
    if (t.length < minLen || t.length > 96 || /\s/.test(t)) return false;
    if (t.includes('@') && EPIC_QUEUE_EMAIL_RE.test(t)) return false;
    if (/^\d{6}$/.test(t) || /^\d+$/.test(t)) return false;
    if (/^https?:\/\//i.test(t) || isValidUuid(t)) return false;
    if (EPIC_QUEUE_TIME_RE.test(t) || EPIC_QUEUE_DATE_RE.test(t)) return false;
    if (/[₽$€]/.test(t) || /^\d+(?:[.,]\d+)?(?:руб\.?|rub|usd)$/i.test(t)) return false;
    const lowClean = t.toLowerCase().replace(/[.,!?:;]+$/, '');
    if (EPIC_QUEUE_FILLER.has(lowClean) || EPIC_QUEUE_PRODUCT_NOISE.has(lowClean)) return false;
    const ignoredSet = ignoredTokens instanceof Set ? ignoredTokens : buildIgnoredTokenSet(ignoredTokens);
    if (ignoredSet.has(t.toLowerCase()) || ignoredSet.has(lowClean)) return false;
    if (!EPIC_QUEUE_ASCII_RE.test(t)) return false;
    if (strictStandalone) {
      const hasLetter = /[A-Za-z]/.test(t);
      const hasDigit = /[0-9]/.test(t);
      const hasSymbol = /[^A-Za-z0-9]/.test(t);
      const hasMixedCase = /[a-z]/.test(t) && /[A-Z]/.test(t);
      if (!(hasLetter && (hasDigit || hasSymbol || hasMixedCase))) return false;
    }
    return true;
  }

  function extractInvalidLoginCandidateJs(rawRest, labelWord, hasExplicitSep, ignoredSet = null) {
    const trimmed = String(rawRest || '').trim();
    if (!trimmed) return null;
    const words = trimmed.split(/\s+/);
    if (!hasExplicitSep && words.length > 2) return null;
    const tok = stripBalancedWrappersJs(words[0]).replace(/[.,;:!?)]+$/, '');
    if (words.length > 3 && !/[@\d]/.test(tok)) return null;
    if (tok.length < 3 || tok.length > 96) return null;
    if (isValidBuyerEmailJs(tok)) return null;
    if (/@(?:.*\.)?(?:playerok\.com|epicgames\.com)$/i.test(tok) || /^(?:noreply|no-reply)@/i.test(tok)) return null;
    if (!/^[A-Za-z0-9._%+\-@]+$/.test(tok) || !/[A-Za-z]/.test(tok)) return null;
    if (/^https?:\/\//i.test(tok) || isValidUuid(tok)) return null;
    if (EPIC_QUEUE_TIME_RE.test(tok) || EPIC_QUEUE_DATE_RE.test(tok)) return null;
    const low = tok.toLowerCase();
    if (EPIC_QUEUE_FILLER.has(low) || EPIC_QUEUE_NON_LOGIN_WORDS.has(low)) return null;
    if (!hasExplicitSep && ignoredSet && ignoredSet.has(low)) return null;
    if (!hasExplicitSep && /^(?:e-?mail|mail|login)$/i.test(labelWord || '') && !/[\d@._\-]/.test(tok)) {
      return null;
    }
    return tok;
  }

  function normalizeAndSplitCredentialEntriesJs(rawLines) {
    const entries = [];
    const anyLabelSrc = `(?:${EPIC_EMAIL_LABEL_WORDS_SRC}|${EPIC_PASS_LABEL_WORDS_SRC})`;
    const splitExplicitRe = new RegExp(
      `(\\S)([\\s;,|]+|\\/\\s*)(${anyLabelSrc}${EPIC_PASS_PREPOSITION_SRC}\\s*(?:[:=\\-–—−―→]|->))`,
      'gi'
    );
    const splitSpaceRe = new RegExp(
      `(\\S)([\\s;,|]+)(${anyLabelSrc})(?=\\s+\\S)`,
      'gi'
    );
    const cyrDomainRe = /([A-Za-z0-9._%+\-]+)@([A-Za-z0-9аеосрхукмтАЕОСРХУКМТ.\-]+\.[A-Za-zаеосрхукмтАЕОСРХУКМТ]{2,})/g;
    const commaTldRe = new RegExp(
      `@([A-Za-z0-9\\-]+),(${EPIC_KNOWN_TLDS_SRC})(?=$|[\\s,;:.!?()\\[\\]<>"'])`,
      'gi'
    );
    const spacedDotTldRe = new RegExp(
      `@([A-Za-z0-9\\-]+)[ \\t]*\\.[ \\t]*(${EPIC_KNOWN_TLDS_SRC})(?=$|[\\s,;:.!?()\\[\\]<>"'])`,
      'gi'
    );
    const gluedPassRe = /(^|.)((?:парол[ьяи]?|пасс+|пас))(?=[A-Za-z0-9!@#$%^&*_])/gi;
    const gluedEmailRe = /(^|.)((?:почт[аы]?|майл|мэйл|меил|мэил|мыло|логин))(?=[A-Za-z0-9_])/gi;
    const isLabelPreposition = (prefix) => /(?:^|\s)(?:от|для|for|from)$/i.test(prefix);
    const isPureLabelWord = (prefix) => {
      const m = prefix.match(/([^\s/:;=,\-]+)\s*$/);
      if (!m) return false;
      return new RegExp(`^${anyLabelSrc}$`, 'i').test(m[1]);
    };

    for (let chunkIdx = 0; chunkIdx < rawLines.length; chunkIdx++) {
      const chunk = rawLines[chunkIdx];
      if (typeof chunk !== 'string' || !chunk.trim()) continue;
      const cleaned = chunk
        .replace(EPIC_QUEUE_URL_RE, ' ')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ');
      for (const rawLn of cleaned.split(/[\r\n]+/)) {
        let ln = rawLn
          .replace(/\s+\d{1,2}:\d{2}(?::\d{2})?$/, '')
          .replace(/^(?:[-•*–—>→]+|\d+[.)])\s+(?=\S)/, '')
          .trim();
        if (!ln || isPlayerokSystemEventTokenJs(ln)) continue;
        ln = ln.replace(cyrDomainRe, (full, local, dom) => {
          const mapped = dom.replace(/[аеосрхукмтАЕОСРХУКМТ]/g, (ch) => EPIC_CYR_TO_LAT_DOMAIN_MAP[ch] || ch);
          return EPIC_KNOWN_EMAIL_DOMAINS.has(mapped.toLowerCase()) ? `${local}@${mapped}` : full;
        });
        ln = ln.replace(commaTldRe, '@$1.$2');
        ln = ln.replace(spacedDotTldRe, '@$1.$2');
        ln = ln.replace(
          /\b([A-Za-z0-9._%+\-]+)([ \t]*)@([ \t]*)([A-Za-z0-9.\-]+\.[A-Za-z]{2,})\b/g,
          (full, local, sp1, sp2, domain) => {
            if ((sp1 || sp2) && /^(?:e-?mail|mail|login)$/i.test(local)) return full;
            return `${local}@${domain}`;
          }
        );
        ln = ln.replace(gluedPassRe, (m, prev, label) => {
          if (prev && /[а-яёА-ЯЁ]/.test(prev)) return m;
          return prev && /\S/.test(prev) ? `${prev}\n${label}: ` : `${label}: `;
        });
        ln = ln.replace(gluedEmailRe, (m, prev, label) => {
          if (prev && /[а-яёА-ЯЁ]/.test(prev)) return m;
          return prev && /\S/.test(prev) ? `${prev}\n${label}: ` : `${label}: `;
        });
        ln = ln.replace(splitExplicitRe, (m, prev, sep, labelPart, offset, str) => {
          const before = str.slice(0, offset + 1);
          if (isLabelPreposition(before)) return m;
          if (sep.startsWith('/') && isPureLabelWord(before)) return m;
          return `${prev}\n${labelPart}`;
        });
        ln = ln.replace(splitSpaceRe, (m, prev, _sep, labelPart, offset, str) => {
          const before = str.slice(0, offset + 1);
          if (isLabelPreposition(before)) return m;
          return `${prev}\n${labelPart}`;
        });
        for (const subLn of ln.split('\n')) {
          const trimmed = subLn.trim();
          if (trimmed) entries.push({ text: trimmed, chunkIdx });
        }
      }
    }
    return entries;
  }

  function normalizeAndSplitCredentialLinesJs(rawLines) {
    return normalizeAndSplitCredentialEntriesJs(rawLines).map((e) => e.text);
  }

  function extractPasswordTokensFromSentenceJs(line, permissive = false, ignoredSet = null) {
    if (typeof line !== 'string' || !/\s/.test(line)) return [];
    const hasCyrillic = /[а-яё]/i.test(line);
    const hasHint = /(?:^|[\s:.,!?])(?:парол|пас+|новый|новая|правильн|верн|поменял|сменил|попробуй|вот|или|либо|другой|acc|pass(?:word)?|pwd|new|correct|fixed|try|or|here)(?=$|[\s:.,!?])/i.test(line);
    if (!hasCyrillic && !hasHint) return [];

    const hasNegative = /(?:^|\s)(?:не|нет|not|no|never|dont|don't)(?=$|\s|[:.,!?])/i.test(line);
    const out = [];
    for (const rawTok of line.split(/\s+/)) {
      let tok = stripBalancedWrappersJs(rawTok).replace(/[,;]+$/, '');
      if (!tok) continue;
      if (tok.endsWith('.') && !tok.slice(0, -1).includes('.')) {
        tok = tok.slice(0, -1);
      }
      if (!tok || tok.includes('@') || /^https?:\/\//i.test(tok) || isValidUuid(tok)) continue;
      const strictOk = isCleanPasswordTokenJs(tok, true, ignoredSet);
      const permissiveOk =
        permissive &&
        hasHint &&
        !hasNegative &&
        isCleanPasswordTokenJs(tok, false, ignoredSet) &&
        !EPIC_PASS_CONNECTORS.has(tok.toLowerCase());
      if (strictOk || permissiveOk) {
        if (!out.includes(tok)) out.push(tok);
      }
    }
    return out;
  }

  function parseCredentialsFromOrderedLines(rawLines, options = {}) {
    const combos = [];
    const extraEmails = [];
    const extraPasswords = [];
    const invalidLogins = [];
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      return { combos, extraEmails, extraPasswords, invalidLogins };
    }

    const permissive = options.permissive === true;
    const newestFirst = options.newestFirst === true;
    const ignoredSet = buildIgnoredTokenSet(options.ignoredTokens);
    const labelOnlyPassRe = new RegExp(
      `^(?:${EPIC_PASS_LABEL_WORDS_SRC})${EPIC_PASS_PREPOSITION_SRC}\\s*(?:[:=\\-–—−―→]|->)?\\s*$`,
      'i'
    );
    const labelOnlyEmailRe = new RegExp(
      `^(?:${EPIC_EMAIL_LABEL_WORDS_SRC})\\s*(?:[:=\\-–—−―→]|->)?\\s*$`,
      'i'
    );
    const passLabelRe = new RegExp(
      `^(${EPIC_PASS_LABEL_WORDS_SRC})(${EPIC_PASS_PREPOSITION_SRC})(?:\\s*([:=\\-–—−―→]|->)\\s*|\\s+)(.+)$`,
      'i'
    );
    const emailLabelRe = new RegExp(
      `^(${EPIC_EMAIL_LABEL_WORDS_SRC})(?:\\s*([:=\\-–—−―→]|->)\\s*|\\s+)(.+)$`,
      'i'
    );
    const inlinePassAfterEmailRe = new RegExp(
      `(?:^|[\\s:;|\\-,/])(${EPIC_PASS_LABEL_WORDS_SRC})${EPIC_PASS_PREPOSITION_SRC}(?:\\s*([:=\\-–—−―→]|->)\\s*|\\s+)(\\S+)`,
      'i'
    );

    const isAcceptedPassCandidate = (labelWord, hasExplicitSep, rawRest, candTok) => {
      if (!isUsableLabeledPasswordJs(candTok, ignoredSet)) return false;
      const cleanTok = stripBalancedWrappersJs(candTok);
      const isEngLabel = /^(?:pass(?:word)?|pwd|parol)$/i.test(labelWord || '');
      if (!hasExplicitSep) {
        const restWords = String(rawRest || '').trim().split(/\s+/);
        if (isEngLabel) {
          const hasDigit = /[0-9]/.test(cleanTok);
          const hasSymbol = /[^A-Za-z0-9]/.test(cleanTok);
          const hasMixedCase = /[a-z]/.test(cleanTok) && /[A-Z]/.test(cleanTok);
          if (!(hasDigit || hasSymbol || hasMixedCase)) return false;
        } else if (/^[a-z]{4,}$/.test(cleanTok) && restWords.length > 1) {
          return false;
        }
      }
      return true;
    };

    const entries = normalizeAndSplitCredentialEntriesJs(rawLines);
    const taggedCombos = [];
    const taggedEmails = [];
    const taggedPasswords = [];
    const taggedInvalid = [];

    const pushCombo = (email, password, chunkIdx) => {
      taggedCombos.push({ email, password: stripBalancedWrappersJs(password), chunkIdx });
    };
    const pushEmail = (email, chunkIdx) => {
      taggedEmails.push({ value: email, chunkIdx });
    };
    const pushPassword = (password, chunkIdx) => {
      taggedPasswords.push({ value: stripBalancedWrappersJs(password), chunkIdx });
    };
    const pushInvalid = (login, chunkIdx) => {
      taggedInvalid.push({ value: login, chunkIdx });
    };

    const collectAltPasswordsAfterSlice = (textSlice, chunkIdx, pairedEmail = null) => {
      if (!textSlice) return;
      const tokens = textSlice.trim().split(/\s+/);
      let expectAlt = false;
      for (const rawT of tokens) {
        const lowRaw = rawT.toLowerCase().replace(/[,;:.!?]+$/, '');
        if (/^(?:или|либо|or|\/)$/i.test(lowRaw)) {
          expectAlt = true;
          continue;
        }
        if (expectAlt) {
          expectAlt = false;
          const cleanAlt = stripBalancedWrappersJs(rawT).replace(/[,;]+$/, '');
          if (isCleanPasswordTokenJs(cleanAlt, true, ignoredSet) || (permissive && isCleanPasswordTokenJs(cleanAlt, false, ignoredSet))) {
            if (pairedEmail) {
              pushCombo(pairedEmail, cleanAlt, chunkIdx);
            } else {
              if (newestFirst && lastEmail) pushCombo(lastEmail, cleanAlt, chunkIdx);
              pushPassword(cleanAlt, chunkIdx);
            }
          }
        }
      }
    };

    let pendingEmail = null;
    let lastEmail = null;
    let pendingPassword = null;
    let expectNextLine = null;

    const handleEmailMatch = (lineText, emailHit, chunkIdx) => {
      const em = emailHit.email;
      pushEmail(em, chunkIdx);
      lastEmail = em;
      const afterRaw = lineText.slice(emailHit.end);
      const pwInline = afterRaw.match(inlinePassAfterEmailRe);
      if (pwInline && isAcceptedPassCandidate(pwInline[1], Boolean(pwInline[2]), pwInline[3], pwInline[3])) {
        const pwClean = stripBalancedWrappersJs(pwInline[3]);
        pushCombo(em, pwClean, chunkIdx);
        pendingEmail = null;
        pendingPassword = null;
        const afterMatchEnd = (pwInline.index || 0) + pwInline[0].length;
        collectAltPasswordsAfterSlice(afterRaw.slice(afterMatchEnd), chunkIdx, em);
        return;
      }
      const delimM = afterRaw.match(/^[\s:;|\-,/–—−=→>]+(\S+)/);
      if (delimM && isCleanPasswordTokenJs(delimM[1], false, ignoredSet)) {
        const pwClean = stripBalancedWrappersJs(delimM[1]);
        pushCombo(em, pwClean, chunkIdx);
        pendingEmail = null;
        pendingPassword = null;
        collectAltPasswordsAfterSlice(afterRaw.slice(delimM[0].length), chunkIdx, em);
        return;
      }
      if (pendingPassword) {
        pushCombo(em, pendingPassword, chunkIdx);
        pendingPassword = null;
        pendingEmail = null;
        return;
      }
      pendingEmail = em;
    };

    for (const entry of entries) {
      const line = entry.text;
      const chunkIdx = entry.chunkIdx;
      const startsNewLabel =
        labelOnlyPassRe.test(line) ||
        labelOnlyEmailRe.test(line) ||
        passLabelRe.test(line) ||
        emailLabelRe.test(line);
      if (expectNextLine && startsNewLabel) {
        expectNextLine = null;
      }

      if (expectNextLine === 'password') {
        expectNextLine = null;
        if (isUsableLabeledPasswordJs(line, ignoredSet) && !/\s/.test(line)) {
          const cand = stripBalancedWrappersJs(line);
          if (pendingEmail) {
            pushCombo(pendingEmail, cand, chunkIdx);
            pendingEmail = null;
            pendingPassword = null;
          } else {
            pushPassword(cand, chunkIdx);
            pendingPassword = cand;
          }
          continue;
        }
      }

      if (expectNextLine === 'email') {
        expectNextLine = null;
        const emailHit = findFirstBuyerEmailInText(line);
        if (emailHit) {
          handleEmailMatch(line, emailHit, chunkIdx);
          continue;
        }
        const badLogin = extractInvalidLoginCandidateJs(line, 'логин', true, ignoredSet);
        if (badLogin) {
          pushInvalid(badLogin, chunkIdx);
          continue;
        }
      }

      if (labelOnlyPassRe.test(line)) {
        expectNextLine = 'password';
        continue;
      }

      if (labelOnlyEmailRe.test(line)) {
        expectNextLine = 'email';
        continue;
      }

      const passMatch = line.match(passLabelRe);
      if (passMatch) {
        const passLabelWord = passMatch[1];
        const passSep = passMatch[3] || '';
        const passRest = passMatch[4].trim();
        const firstTok = line.split(/\s+/)[0] || '';
        const isHyphenEmailToken = (!passSep || passSep === '-') && !/\s/.test(firstTok) && isValidBuyerEmailJs(firstTok);
        if (!isHyphenEmailToken) {
          const rawTok0 = passRest.split(/\s+/)[0] || '';
          const cand = stripBalancedWrappersJs(rawTok0);
          if (isAcceptedPassCandidate(passLabelWord, Boolean(passSep), passRest, cand)) {
            const pairedEm = pendingEmail;
            if (pairedEm) {
              pushCombo(pairedEm, cand, chunkIdx);
              pendingEmail = null;
              pendingPassword = null;
            } else {
              if (newestFirst && lastEmail) pushCombo(lastEmail, cand, chunkIdx);
              pushPassword(cand, chunkIdx);
              pendingPassword = cand;
            }
            collectAltPasswordsAfterSlice(passRest.slice(rawTok0.length), chunkIdx, pairedEm);
          } else {
            let skippedConnector = false;
            let hasNegative = false;
            let hasHintConnector = false;
            const kept = [];
            for (const rawT of passRest.split(/\s+/)) {
              let tClean = stripBalancedWrappersJs(rawT).replace(/[,;]+$/, '');
              if (tClean.endsWith('.') && !tClean.slice(0, -1).includes('.')) {
                tClean = tClean.slice(0, -1);
              }
              const tLow = tClean.replace(/[!?]+$/, '').toLowerCase();
              if (/^(?:не|нет|not|no|never|dont|don't)$/i.test(tLow)) {
                hasNegative = true;
                skippedConnector = true;
                continue;
              }
              if (EPIC_PASS_CONNECTORS.has(tLow) || EPIC_QUEUE_FILLER.has(tLow) || /^[а-яё]+$/i.test(tClean)) {
                if (/^(?:новый|новая|правильный|верный|теперь|поменял|сменил|другой|или|либо|попробуй|вот|pass|new|correct|try|or)$/i.test(tLow)) {
                  hasHintConnector = true;
                }
                skippedConnector = true;
                continue;
              }
              if (tClean) kept.push(tClean);
            }
            if (skippedConnector && !hasNegative && kept.length > 0) {
              const isEngLabel = /^(?:pass(?:word)?|pwd|parol)$/i.test(passLabelWord || '');
              const pairedEm = pendingEmail;
              let pairedAny = false;
              for (const tok of kept) {
                const strictReq = !(permissive || (kept.length === 1 && !isEngLabel && (hasHintConnector || Boolean(passSep))));
                if (isCleanPasswordTokenJs(tok, strictReq, ignoredSet)) {
                  if (pairedEm) {
                    pushCombo(pairedEm, tok, chunkIdx);
                    pairedAny = true;
                  } else {
                    if (newestFirst && lastEmail) pushCombo(lastEmail, tok, chunkIdx);
                    pushPassword(tok, chunkIdx);
                    if (!pendingPassword) pendingPassword = tok;
                  }
                }
              }
              if (pairedAny) {
                pendingEmail = null;
                pendingPassword = null;
              }
            }
          }
          continue;
        }
      }

      const emailLabelMatch = line.match(emailLabelRe);
      if (emailLabelMatch) {
        const emailLabelWord = emailLabelMatch[1];
        const hasExplicitSep = Boolean(emailLabelMatch[2]);
        const sub = emailLabelMatch[3];
        const emailHit = findFirstBuyerEmailInText(sub);
        if (emailHit) {
          handleEmailMatch(sub, emailHit, chunkIdx);
          continue;
        }
        const badLogin = extractInvalidLoginCandidateJs(sub, emailLabelWord, hasExplicitSep, ignoredSet);
        if (badLogin) {
          pushInvalid(badLogin, chunkIdx);
          continue;
        }
        if (hasExplicitSep) {
          continue;
        }
      }

      const emailHit = findFirstBuyerEmailInText(line);
      if (emailHit) {
        handleEmailMatch(line, emailHit, chunkIdx);
        continue;
      }

      if (pendingEmail && isCleanPasswordTokenJs(line, false, ignoredSet)) {
        pushCombo(pendingEmail, stripBalancedWrappersJs(line), chunkIdx);
        pendingEmail = null;
        pendingPassword = null;
        continue;
      }

      if (isCleanPasswordTokenJs(line, !permissive, ignoredSet)) {
        const cleanTok = stripBalancedWrappersJs(line);
        if (newestFirst && lastEmail) pushCombo(lastEmail, cleanTok, chunkIdx);
        pushPassword(cleanTok, chunkIdx);
        continue;
      }

      if (/\s/.test(line)) {
        const sentTokens = extractPasswordTokensFromSentenceJs(line, permissive, ignoredSet);
        for (const sTok of sentTokens) {
          if (pendingEmail) {
            pushCombo(pendingEmail, sTok, chunkIdx);
            pendingEmail = null;
            pendingPassword = null;
          } else {
            if (newestFirst && lastEmail) pushCombo(lastEmail, sTok, chunkIdx);
            pushPassword(sTok, chunkIdx);
          }
        }
      }
    }

    if (newestFirst) {
      taggedCombos.sort((a, b) => b.chunkIdx - a.chunkIdx);
      taggedEmails.sort((a, b) => b.chunkIdx - a.chunkIdx);
      taggedPasswords.sort((a, b) => b.chunkIdx - a.chunkIdx);
      taggedInvalid.sort((a, b) => b.chunkIdx - a.chunkIdx);
    }

    for (const c of taggedCombos) combos.push({ email: c.email, password: c.password });
    for (const e of taggedEmails) extraEmails.push(e.value);
    for (const p of taggedPasswords) extraPasswords.push(p.value);
    for (const inv of taggedInvalid) invalidLogins.push(inv.value);

    return { combos, extraEmails, extraPasswords, invalidLogins };
  }

  function parseCredentialsTextList(text, options = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      return { combos: [], extraEmails: [], extraPasswords: [], invalidLogins: [] };
    }
    return parseCredentialsFromOrderedLines([text], options);
  }

  function parseObtainingFieldsToCombos(obtainingFields, options = {}) {
    if (!Array.isArray(obtainingFields) || obtainingFields.length === 0) {
      return { combos: [], emails: [], passwords: [], invalidLogins: [] };
    }
    const combos = [];
    const emails = [];
    const passwords = [];
    const invalidLogins = [];
    let emailCandidate = null;
    let passwordCandidate = null;
    const ignoredSet = buildIgnoredTokenSet(options.ignoredTokens);
    const emailFieldRe = new RegExp(EPIC_EMAIL_LABEL_WORDS_SRC, 'i');
    const passFieldRe = new RegExp(EPIC_PASS_LABEL_WORDS_SRC, 'i');

    for (const f of obtainingFields) {
      const label = String(f?.label || '').toLowerCase();
      const val = String(f?.value || '').trim();
      if (!val) continue;

      const parsed = parseCredentialsTextList(val, options);
      const emailHit = findFirstBuyerEmailInText(val);
      const isEmailField = emailFieldRe.test(label);
      const isPassField = passFieldRe.test(label);
      const hasEffectiveEmail = Boolean(emailHit) || parsed.extraEmails.length > 0 || parsed.combos.length > 0;

      for (const c of parsed.combos) combos.push(c);
      for (const e of parsed.extraEmails) emails.push(e);
      if (!isEmailField || hasEffectiveEmail || isPassField || passFieldRe.test(val)) {
        for (const p of parsed.extraPasswords) {
          if (!passwords.includes(p)) passwords.push(p);
        }
      }
      for (const inv of (parsed.invalidLogins || [])) invalidLogins.push(inv);

      if (isEmailField) {
        if (emailHit) {
          emailCandidate = emailHit.email;
        } else if (parsed.extraEmails.length > 0) {
          emailCandidate = parsed.extraEmails[0];
        } else {
          const bad = extractInvalidLoginCandidateJs(val, label, true, ignoredSet);
          if (bad && !invalidLogins.includes(bad)) invalidLogins.push(bad);
        }
      } else if (isPassField && val && !emailHit) {
        passwordCandidate = val;
        if (!passwords.includes(val)) passwords.push(val);
      } else if (!emailHit && parsed.combos.length === 0 && isCleanPasswordTokenJs(val, false, options.ignoredTokens)) {
        if (!passwordCandidate) passwordCandidate = val;
      } else if (emailHit && !emailCandidate) {
        emailCandidate = emailHit.email;
      }
    }

    if (emailCandidate && passwordCandidate) {
      combos.unshift({ email: emailCandidate, password: passwordCandidate });
    }
    return { combos, emails, passwords, invalidLogins };
  }

  function extractApolloDataForChat(targetChatId) {
    if (!targetChatId || !isValidUuid(targetChatId)) return;
    const cleanId = String(targetChatId).trim();
    const cleanLower = cleanId.toLowerCase();

    const sources = [];
    try {
      const apollo = window.__APOLLO_CLIENT__?.cache?.extract?.();
      if (apollo && typeof apollo === 'object') sources.push(apollo);
    } catch {}
    try {
      const nextApollo =
        window.__NEXT_DATA__?.props?.pageProps?.initialApolloState ||
        window.__NEXT_DATA__?.props?.pageProps?.apolloState ||
        window.__APOLLO_STATE__;
      if (nextApollo && typeof nextApollo === 'object') sources.push(nextApollo);
    } catch {}

    for (const cache of sources) {
      const relevant = [];
      const rootQuery = cache.ROOT_QUERY;
      if (rootQuery && typeof rootQuery === 'object') {
        for (const [k, v] of Object.entries(rootQuery)) {
          if (k.toLowerCase().includes(cleanLower) && v && typeof v === 'object') {
            relevant.push(v);
          }
        }
      }
      for (const [key, node] of Object.entries(cache)) {
        if (!node || typeof node !== 'object') continue;
        if (key.toLowerCase() === `chat:${cleanLower}`) {
          relevant.push(node);
          continue;
        }
        const nodeChatId = node.chatId || node.chat?.id || null;
        const nodeChatRef = node.chat?.__ref ? String(node.chat.__ref).toLowerCase() : '';
        if (
          (nodeChatId && String(nodeChatId).trim().toLowerCase() === cleanLower) ||
          nodeChatRef === `chat:${cleanLower}`
        ) {
          relevant.push(node);
        }
      }

      if (relevant.length > 0) {
        const visitedRefs = new Set();
        const expandRefs = (obj, depth = 0) => {
          if (!obj || typeof obj !== 'object' || depth > 8) return obj;
          if (obj.__ref) {
            if (visitedRefs.has(obj.__ref)) return cache[obj.__ref] || obj;
            visitedRefs.add(obj.__ref);
            const target = cache[obj.__ref];
            return target ? expandRefs(target, depth + 1) : obj;
          }
          if (Array.isArray(obj)) {
            return obj.map((item) => expandRefs(item, depth + 1));
          }
          const copy = {};
          for (const [k, v] of Object.entries(obj)) {
            copy[k] = v && typeof v === 'object' ? expandRefs(v, depth + 1) : v;
          }
          return copy;
        };
        const expanded = relevant.map((r) => expandRefs(r, 0));
        extractDealsAndChats(expanded, cache, { emitLive: false, fallbackChatId: cleanId });
      }
    }
  }

  function findActiveChatPaneInMain() {
    const vh = window.innerHeight || 900;
    const vw = window.innerWidth || 1400;
    const chatUuidRe = /^\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

    const sidebarLinks = Array.from(document.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]')).filter((a) => {
      try {
        const p = new URL(a.href, window.location.href).pathname;
        if (!chatUuidRe.test(p)) return false;
        const r = a.getBoundingClientRect();
        return r.width > 40 && r.height > 20 && r.left < vw * 0.55;
      } catch {
        return false;
      }
    });

    const distinctSidebarIds = new Set(
      sidebarLinks
        .map((a) => new URL(a.href, window.location.href).pathname.match(chatUuidRe)?.[1]?.toLowerCase())
        .filter(Boolean)
    );

    let sidebarEl = null;
    if (distinctSidebarIds.size >= 2 && sidebarLinks.length >= 2) {
      let cur = sidebarLinks[0].parentElement;
      while (cur && cur !== document.body) {
        const rect = cur.getBoundingClientRect();
        const covered = new Set(
          Array.from(cur.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]'))
            .map((a) => {
              try {
                return new URL(a.href, window.location.href).pathname.match(chatUuidRe)?.[1]?.toLowerCase();
              } catch {
                return null;
              }
            })
            .filter(Boolean)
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
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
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
        const distinctLinks = new Set(
          Array.from(cur.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]'))
            .map((a) => {
              try {
                return new URL(a.href, window.location.href).pathname.match(chatUuidRe)?.[1]?.toLowerCase();
              } catch {
                return null;
              }
            })
            .filter(Boolean)
        );
        const containsNav = Boolean(cur.querySelector('nav'));
        if (distinctLinks.size >= 2 || (containsNav && r.width > vw * 0.85)) {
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

    return document.querySelector('main') || document.body;
  }

  function extractChatDataFromFiber(rootEl, targetChatId) {
    if (!rootEl) return;
    const key = Object.keys(rootEl).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!key) return;
    let fiber = rootEl[key];
    const seenObjs = new WeakSet();
    const walkObj = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 5 || seenObjs.has(obj)) return;
      seenObjs.add(obj);
      if (Array.isArray(obj)) {
        for (const item of obj.slice(0, 60)) {
          walkObj(item, depth + 1);
        }
        return;
      }
      if (obj.__typename === 'ItemDeal' || Array.isArray(obj.obtainingFields)) {
        recordChatDealCredentials(obj, {}, targetChatId || null);
      }
      if (
        obj.__typename === 'ChatMessage' ||
        ((typeof obj.text === 'string' || typeof obj.message === 'string') && (obj.user || obj.sender || obj.createdAt))
      ) {
        recordExtractedChatMessage(
          targetChatId ? { ...obj, _inheritedChatId: obj.chatId || obj.chat?.id || targetChatId } : obj,
          {},
          false
        );
      }
      if (Array.isArray(obj.messages) || Array.isArray(obj.edges)) {
        walkObj(obj.messages || obj.edges, depth + 1);
      }
      let propCount = 0;
      for (const [k, v] of Object.entries(obj)) {
        if (propCount++ > 25) break;
        if (k === 'children' || k.startsWith('_') || k === 'stateNode') continue;
        if (v && typeof v === 'object') walkObj(v, depth + 1);
      }
    };

    let up = 0;
    while (fiber && up < 18) {
      walkObj(fiber.memoizedProps, 0);
      let st = fiber.memoizedState;
      let stCount = 0;
      while (st && stCount < 15) {
        walkObj(st.memoizedState, 0);
        st = st.next;
        stCount += 1;
      }
      fiber = fiber.return;
      up += 1;
    }
  }

  const UI_BUTTON_NOISE_RE = /^(?:скрыть|показать|скопировать|скопировано|authenticate|включить уведомления|выполните заказ|отправить|назад|подробнее|закрыть)$/i;

  function isItemDataSubtree(el) {
    if (!el) return false;
    const raw = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 2500) return false;
    return /^(?:🔒\s*)?данные\s+товара(?=$|[\s:.,!?()\-])/i.test(raw) && !/📦\s*получение|данные\s+для\s+получения/i.test(raw);
  }

  function extractNodeLinesWithInputs(container, options = {}) {
    const out = [];
    if (!container) return out;
    const isComposerCheck = typeof options.isComposerEl === 'function' ? options.isComposerEl : () => false;
    const extraSkipEl = options.skipContainer || null;
    const blockTags = new Set([
      'DIV', 'P', 'SECTION', 'ARTICLE', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BUTTON', 'LABEL'
    ]);
    let inlineBuf = '';

    const pushLine = (raw) => {
      for (const ln of String(raw || '').split(/[\r\n]+/)) {
        const clean = ln.trim();
        if (!clean || UI_BUTTON_NOISE_RE.test(clean)) continue;
        if (EPIC_BOT_SELF_MESSAGES.some((prefix) => clean.startsWith(prefix))) continue;
        out.push(clean);
      }
    };

    const flushInline = () => {
      if (inlineBuf.trim()) {
        pushLine(inlineBuf);
      }
      inlineBuf = '';
    };

    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const parts = String(node.textContent || '').split(/\r?\n/);
        for (let i = 0; i < parts.length; i++) {
          const seg = parts[i].replace(/[ \t\u00A0]+/g, ' ').trim();
          if (seg) {
            inlineBuf = inlineBuf ? `${inlineBuf} ${seg}` : seg;
          }
          if (i < parts.length - 1) {
            flushInline();
          }
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (extraSkipEl && typeof extraSkipEl === 'function' && extraSkipEl(el)) return;
      const id = el.id || '';
      const tag = (el.tagName || '').toUpperCase();
      if (
        id === 'pk-auth-btn-wrap' ||
        id === 'pk-sync-bar' ||
        tag === 'HEADER' ||
        tag === 'NAV' ||
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'SVG' ||
        tag === 'TIME' ||
        isComposerCheck(el)
      ) {
        return;
      }
      if (tag === 'SPAN' && (!el.children || el.children.length === 0)) {
        const rawSpanTxt = (el.textContent || '').trim();
        if (EPIC_QUEUE_TIME_RE.test(rawSpanTxt)) return;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(el);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return;
        } catch {}
      }
      if (el !== container && isItemDataSubtree(el)) {
        return;
      }
      if (tag === 'BR') {
        flushInline();
        return;
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        flushInline();
        if ((el.type || '').toLowerCase() !== 'hidden' && el.value) {
          pushLine(el.value);
        }
        return;
      }

      const isStandaloneLabelSpan =
        tag === 'SPAN' &&
        /^(?:получение|данные\s+для\s+получения|почт[аы]?|майл|мыло|парол[ья]|пасс?|e-?mail|mail|логин|лог|password|pass|pwd|login)\s*:?$/i.test(
          (el.textContent || '').trim()
        );
      const isBlock = blockTags.has(tag) || isStandaloneLabelSpan;
      if (isBlock) flushInline();
      for (const child of el.childNodes || []) {
        walk(child);
      }
      if (isBlock) flushInline();
    };

    walk(container);
    flushInline();
    return out;
  }

  function extractActiveChatDomData(chatId, buyerUsername) {
    const checkoutLines = [];
    const chatLines = [];
    const pane = findActiveChatPaneInMain();
    if (!pane) return { checkoutLines, chatLines };

    extractChatDataFromFiber(pane, chatId);

    const paneRect = pane.getBoundingClientRect();
    const vh = window.innerHeight || 900;
    const isComposerEl = (el) => {
      if (!el || typeof el.closest !== 'function') return false;
      const composer = el.closest('textarea, [contenteditable="true"], [data-testid*="composer" i], [class*="composer" i]');
      if (composer) return true;
      if ((el.tagName || '').toUpperCase() === 'INPUT') {
        const ph = (el.getAttribute('placeholder') || '').toLowerCase();
        const r = el.getBoundingClientRect();
        if (ph.includes('сообщен') || ph.includes('message') || (r.height >= 20 && r.top >= vh * 0.72)) {
          return true;
        }
      }
      return false;
    };

    const isInHeaderBand = (el) => {
      if (!el || el.closest('header, nav, #pk-auth-btn-wrap, #pk-sync-bar, script, style') || isComposerEl(el)) {
        return true;
      }
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return true;
      const inTopStrip = r.top < paneRect.top + 86 && !el.closest('[data-testid*="message" i], [class*="message" i]');
      return inTopStrip;
    };

    const isInsideItemDataBlock = (el) => {
      let cur = el;
      let steps = 0;
      while (cur && cur !== pane && steps < 6) {
        if (isItemDataSubtree(cur)) return true;
        cur = cur.parentElement;
        steps += 1;
      }
      return false;
    };

    for (const mailLink of pane.querySelectorAll('a[href^="mailto:"]')) {
      if (isInHeaderBand(mailLink) || isInsideItemDataBlock(mailLink)) continue;
      const addr = decodeURIComponent(mailLink.getAttribute('href').slice(7).split('?')[0] || '').trim();
      if (isValidBuyerEmailJs(addr)) {
        if (mailLink.closest('[href*="/deal/"]') || /получение|данные\s+для\s+получения|почт/i.test(mailLink.parentElement?.innerText || '')) {
          checkoutLines.push(addr);
        } else {
          chatLines.push(addr);
        }
      }
    }

    const dealContainers = [];
    const seenCheckoutLines = new Set();
    const pushCheckoutLine = (ln) => {
      const clean = String(ln || '').trim();
      if (!clean || UI_BUTTON_NOISE_RE.test(clean)) return;
      if (!seenCheckoutLines.has(clean)) {
        seenCheckoutLines.add(clean);
        checkoutLines.push(clean);
      }
    };

    // 1. Heading-anchored detection for PlayerOK "Получение" / "Данные для получения" block
    for (const el of pane.querySelectorAll('div, section, article, span, p, h1, h2, h3, h4')) {
      if (isInHeaderBand(el) || isInsideItemDataBlock(el)) continue;
      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 48) continue;
      if (!/^(?:📦\s*)?(?:получение|данные\s+для\s+получения)(?=$|[\s:.,!?()\-])/i.test(txt)) continue;
      if (/данные\s+товара/i.test(txt)) continue;

      let bestCard = null;
      let cur = el.parentElement;
      while (cur && cur !== pane && cur !== document.body) {
        const cr = cur.getBoundingClientRect();
        const cTxt = (cur.innerText || cur.textContent || '');
        if (/данные\s+товара/i.test(cTxt) && cur.querySelectorAll('div, section').length > 4) {
          break;
        }
        if (cr.height >= 40 && cr.height <= paneRect.height * 0.78 && /почт|парол|e-?mail|password/i.test(cTxt)) {
          bestCard = cur;
        }
        if (bestCard && /парол|password/i.test(cTxt) && findFirstBuyerEmailInText(cTxt)) {
          break;
        }
        cur = cur.parentElement;
      }

      if (!bestCard && el.parentElement && el.parentElement.nextElementSibling) {
        const sib = el.parentElement.nextElementSibling;
        const sr = sib.getBoundingClientRect();
        if (sr.height >= 30 && sr.height <= paneRect.height * 0.65 && !isItemDataSubtree(sib)) {
          bestCard = sib;
        }
      }

      if (bestCard && !dealContainers.some((c) => c === bestCard || c.contains(bestCard))) {
        dealContainers.push(bestCard);
        for (const ln of extractNodeLinesWithInputs(bestCard, { isComposerEl })) {
          pushCheckoutLine(ln);
        }
      }
    }

    const isFlushRightBubble = (el) => {
      if (paneRect.width <= 360) return false;
      const r = el.getBoundingClientRect();
      return (
        r.width < paneRect.width * 0.58 &&
        (r.left - paneRect.left) > paneRect.width * 0.42 &&
        (paneRect.right - r.right) < paneRect.width * 0.16
      );
    };

    // 2. Smallest card container matching Почта/Email + credential value or Пароль (without colon requirement)
    const boxCandidates = [];
    for (const el of pane.querySelectorAll('a[href*="/deal/"], [class*="deal" i], [class*="order" i], div, section, article')) {
      if (isInHeaderBand(el) || isInsideItemDataBlock(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 30 || r.height > paneRect.height * 0.72) continue;
      const txt = el.innerText || el.textContent || '';
      if (!txt || txt.length > 1800) continue;
      if (/^(?:🔒\s*)?данные\s+товара(?=$|[\s:.,!?()\-])/i.test(txt.trim())) continue;
      if (isFlushRightBubble(el) && !/получение|данные\s+для\s+получения/i.test(txt)) continue;
      const hasMailLabel = /получение|данные\s+для\s+получения|почт[аы]?|майл|мыло|e-?mail|логин|лог/i.test(txt);
      const hasCreds = Boolean(findFirstBuyerEmailInText(txt)) || /парол[ьяи]?|пасс?|password/i.test(txt);
      if (hasMailLabel && hasCreds) {
        boxCandidates.push({ el, area: r.width * r.height });
      }
    }
    boxCandidates.sort((a, b) => a.area - b.area);
    for (const item of boxCandidates) {
      if (dealContainers.some((c) => c.contains(item.el) || item.el.contains(c))) continue;
      dealContainers.push(item.el);
      for (const ln of extractNodeLinesWithInputs(item.el, { isComposerEl })) {
        pushCheckoutLine(ln);
      }
    }

    const bubbleCandidates = Array.from(
      pane.querySelectorAll('[data-testid*="message" i], [class*="message" i], [class*="bubble" i], [class*="text" i], p, span, div')
    ).filter((el) => {
      if (isInHeaderBand(el) || isInsideItemDataBlock(el)) return false;
      if (dealContainers.some((c) => c.contains(el) || el.contains(c))) return false;
      if (el.children.length > 4 && !/message|bubble/i.test(String(el.className || ''))) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 12 || r.height > paneRect.height * 0.7) return false;
      return !isFlushRightBubble(el);
    });

    const seenLineTexts = new Set();
    const buyerLow = buyerUsername ? buyerUsername.trim().toLowerCase() : '';
    const sellerLow = currentSellerIdentity.username ? currentSellerIdentity.username.trim().toLowerCase() : '';

    const pushChatChunk = (rawChunk) => {
      if (!rawChunk) return;
      if (EPIC_BOT_SELF_MESSAGES.some((prefix) => rawChunk.trim().startsWith(prefix))) return;
      for (const line of String(rawChunk).split(/[\r\n]+/)) {
        const clean = line.trim();
        if (!clean || UI_BUTTON_NOISE_RE.test(clean)) continue;
        if (isPlayerokSystemEventTokenJs(clean)) continue;
        if (EPIC_BOT_SELF_MESSAGES.some((prefix) => clean.startsWith(prefix))) continue;
        if (EPIC_QUEUE_TIME_RE.test(clean) || EPIC_QUEUE_DATE_RE.test(clean)) continue;
        if (buyerLow && clean.toLowerCase() === buyerLow) continue;
        if (sellerLow && clean.toLowerCase() === sellerLow) continue;
        if (!seenLineTexts.has(clean)) {
          seenLineTexts.add(clean);
          chatLines.push(clean);
        }
      }
    };

    // 3. Safety net: scan leaf elements & inputs for visible buyer emails anywhere in pane
    for (const el of pane.querySelectorAll('a[href^="mailto:"], input, textarea, button, p, span, div')) {
      if (isInHeaderBand(el) || isInsideItemDataBlock(el)) continue;
      if (dealContainers.some((c) => c.contains(el))) continue;
      const tag = (el.tagName || '').toUpperCase();
      const rawVal = (tag === 'INPUT' || tag === 'TEXTAREA')
        ? ((el.type || '').toLowerCase() !== 'hidden' ? (el.value || '') : '')
        : (el.children.length <= 2 ? (el.innerText || el.textContent || '') : '');
      if (!rawVal || rawVal.length > 260) continue;
      if (!findFirstBuyerEmailInText(rawVal)) continue;

      let card = el;
      let cur = el.parentElement;
      for (let depth = 0; depth < 3 && cur && cur !== pane; depth++) {
        const cr = cur.getBoundingClientRect();
        if (cr.height > 0 && cr.height <= 420 && !isItemDataSubtree(cur)) {
          card = cur;
        }
        cur = cur.parentElement;
      }
      const cardText = card.innerText || card.textContent || '';
      const extracted = extractNodeLinesWithInputs(card, { isComposerEl });
      if (/получение|данные\s+для\s+получения|почт[аы]?|парол[ья]|e-?mail|password/i.test(cardText)) {
        for (const ln of extracted) pushCheckoutLine(ln);
      } else if (!isFlushRightBubble(card)) {
        for (const ln of extracted) pushChatChunk(ln);
      }
    }

    const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent || isInHeaderBand(parent) || isInsideItemDataBlock(parent)) continue;
      if (dealContainers.some((c) => c.contains(parent))) continue;
      const r = parent.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (isFlushRightBubble(parent)) continue;
      pushChatChunk(node.textContent || '');
    }

    for (const el of bubbleCandidates) {
      const bubbleLines = extractNodeLinesWithInputs(el, {
        isComposerEl,
        skipContainer: (node) =>
          dealContainers.some((c) => c === node || c.contains(node)) ||
          isItemDataSubtree(node) ||
          isInHeaderBand(node) ||
          (node !== el && isFlushRightBubble(node))
      });
      for (const ln of bubbleLines) {
        pushChatChunk(ln);
      }
    }

    return { checkoutLines, chatLines };
  }

  function resolveCurrentChatContextIds(options = {}) {
    const path = window.location.pathname || '';
    const chatMatch = path.match(/^\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    const urlDealId = getCurrentDealIdFromUrl();
    const hintedChatId = options.chatIdHint && isValidUuid(options.chatIdHint) ? options.chatIdHint.trim() : null;
    const hintedDealId = options.dealIdHint && isValidUuid(options.dealIdHint) ? options.dealIdHint.trim() : null;
    const isExternalHint = Boolean(
      (hintedDealId && (!urlDealId || urlDealId.toLowerCase() !== hintedDealId.toLowerCase())) ||
      (hintedChatId && (!chatMatch?.[1] || chatMatch[1].toLowerCase() !== hintedChatId.toLowerCase()))
    );

    let chatId = hintedChatId || (chatMatch ? chatMatch[1] : null);
    let dealId = hintedDealId || (isExternalHint ? null : urlDealId);
    let buyerUsername = options.buyerUsernameHint ? String(options.buyerUsernameHint).trim() : null;

    if (!dealId && !isExternalHint) {
      const scopeRoot = findActiveChatPaneInMain() || document;
      for (const link of scopeRoot.querySelectorAll('a[href*="/deal/"]')) {
        if (link.closest('nav, footer')) continue;
        const href = link.getAttribute('href') || link.href || '';
        const dm = href.match(/\/deal\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        if (dm && isValidUuid(dm[1])) {
          dealId = dm[1];
          break;
        }
      }
    }

    if (dealId && !chatId) {
      const mapped = dealChatMap.get(dealId) || dealChatMap.get(dealId.toLowerCase());
      const richById = richDealsById.get(dealId.toLowerCase());
      if (mapped?.chatId) chatId = mapped.chatId;
      else if (richById?.chatId) chatId = richById.chatId;
      if (mapped?.buyerUsername && !buyerUsername) buyerUsername = mapped.buyerUsername;
      else if (richById?.buyerUsername && !buyerUsername) buyerUsername = richById.buyerUsername;
    }

    if (dealId && !buyerUsername) {
      const richById = richDealsById.get(dealId.toLowerCase());
      if (richById?.buyerUsername) buyerUsername = richById.buyerUsername;
    }

    if (!chatId && !isExternalHint) {
      for (const link of document.querySelectorAll('a[href*="/chats/"], a[href*="/chat/"]')) {
        if (link.closest('nav, footer')) continue;
        const href = link.getAttribute('href') || link.href || '';
        const m = href.match(/\/chats?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        if (m && isValidUuid(m[1])) {
          chatId = m[1];
          break;
        }
      }
    }

    if (chatId) {
      const deals = chatDealsByChatId.get(chatId.toLowerCase()) || [];
      const sortedDeals = [...deals].sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      const latestDeal = sortedDeals.find((d) => !['REFUNDED', 'CONFIRMED', 'COMPLETED'].includes(d.status)) || sortedDeals[0];
      if (latestDeal) {
        if (!dealId) dealId = latestDeal.id;
        if (!buyerUsername) buyerUsername = latestDeal.buyerUsername;
      }
      if (!buyerUsername) {
        for (const msg of (chatMessagesByChatId.get(chatId.toLowerCase())?.values() || [])) {
          if (msg.isFromBuyer && msg.senderUsername) {
            buyerUsername = msg.senderUsername;
            break;
          }
        }
      }
      if (!buyerUsername && !isExternalHint) {
        const activeLink = document.querySelector(`a[href*="${chatId}"]`);
        if (activeLink) {
          const t = (activeLink.innerText || '').trim().split('\n')[0]?.trim();
          if (t && t.length >= 2) buyerUsername = t;
        }
      }
    }

    return { chatId, dealId, buyerUsername };
  }

  function replaceUuidInVars(obj, targetUuid) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map((item) => replaceUuidInVars(item, targetUuid));
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if ((k === 'chatId' || k === 'id' || k === 'dealId') && typeof v === 'string' && isValidUuid(v)) {
        out[k] = targetUuid;
      } else if (v && typeof v === 'object') {
        out[k] = replaceUuidInVars(v, targetUuid);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function extractObtainingFieldsFromHtmlDoc(doc) {
    if (!doc) return [];
    const root = doc.body || doc.documentElement;
    if (!root) return [];

    const isItemDataBlock = (el) => {
      const txt = (el?.textContent || '').trim();
      return /^(?:🔒\s*)?данные\s+товара(?=$|[\s:.,!?()\-])/i.test(txt);
    };

    const rawLines = [];
    const pushRaw = (text) => {
      for (const ln of String(text || '').split(/[\r\n]+/)) {
        const clean = ln.trim();
        if (clean && !/^(?:скрыть|показать|скопировать|скопировано)$/i.test(clean)) {
          rawLines.push(clean);
        }
      }
    };

    const containers = [];
    for (const el of root.querySelectorAll('div, section, article')) {
      if (isItemDataBlock(el)) continue;
      if (containers.some((c) => c.contains(el))) continue;
      const txt = (el.textContent || '').trim();
      if (txt.length < 10 || txt.length > 2500) continue;
      if (/данные\s+товара/i.test(txt)) continue;
      const hasMailLabel = /получение|данные\s+для\s+получения|почт[аы]?|e-?mail/i.test(txt);
      const hasCreds = Boolean(findFirstBuyerEmailInText(txt)) || /парол[ья]|password/i.test(txt);
      if (hasMailLabel && hasCreds) {
        containers.push(el);
        pushRaw(txt);
        for (const inp of el.querySelectorAll('input, textarea')) {
          if ((inp.type || '').toLowerCase() !== 'hidden' && inp.value) {
            pushRaw(inp.value);
          }
        }
      }
    }

    if (rawLines.length === 0) return [];
    const parsed = parseCredentialsFromOrderedLines(rawLines, { permissive: false });
    const fields = [];
    for (const c of parsed.combos) {
      fields.push({ label: 'Почта', value: c.email });
      fields.push({ label: 'Пароль', value: c.password });
    }
    if (fields.length === 0) {
      for (const e of parsed.extraEmails) fields.push({ label: 'Почта', value: e });
      for (const p of parsed.extraPasswords) fields.push({ label: 'Пароль', value: p });
    }
    return fields;
  }

  async function fetchDealObtainingViaGql(dealId, fallbackChatId = null) {
    if (!dealId || !isValidUuid(dealId)) return null;
    const cleanDealId = String(dealId).trim();
    const dealKey = cleanDealId.toLowerCase();
    const cleanFallbackChat = fallbackChatId && isValidUuid(String(fallbackChatId)) ? String(fallbackChatId).trim() : null;

    const requestDefs = [];
    if (capturedDealQuery?.query) {
      const mappedVars = replaceUuidInVars(capturedDealQuery.variables || { id: cleanDealId }, cleanDealId);
      if (!mappedVars.id && !mappedVars.dealId) {
        mappedVars.id = cleanDealId;
      }
      requestDefs.push({
        operationName: capturedDealQuery.operationName || undefined,
        query: capturedDealQuery.query,
        variables: mappedVars
      });
    }
    requestDefs.push(
      {
        operationName: 'deal',
        query: `query deal($id: UUID!) {
          deal(id: $id) {
            id
            status
            commentFromBuyer
            obtainingFields { id label value type inputType }
            user { id username }
            chat { id }
          }
        }`,
        variables: { id: cleanDealId }
      },
      {
        operationName: 'deal',
        query: `query deal($id: UUID!) {
          deal(id: $id) {
            id
            status
            obtainingFields { id label value }
            user { id username }
            chat { id }
          }
        }`,
        variables: { id: cleanDealId }
      },
      {
        operationName: 'deal',
        query: `query deal($id: UUID!) {
          deal(id: $id) {
            id
            status
            inputFields { id label value }
            user { id username }
            chat { id }
          }
        }`,
        variables: { id: cleanDealId }
      },
      {
        operationName: 'deal',
        query: `query deal($id: UUID!) {
          deal(id: $id) {
            id
            status
            obtainingFields { value field { label name } }
            user { id username }
            chat { id }
          }
        }`,
        variables: { id: cleanDealId }
      },
      {
        operationName: 'deal',
        query: `query deal($id: ID!) {
          deal(id: $id) {
            id
            status
            obtainingFields { id label value }
            user { id username }
            chat { id }
          }
        }`,
        variables: { id: cleanDealId }
      }
    );

    const headers = {
      accept: '*/*',
      'content-type': 'application/json',
      'apollo-require-preflight': 'true',
      'apollographql-client-name': 'web',
      'x-gql-op': 'deal',
      'x-gql-path': '/deal/[id]',
      'x-timezone-offset': String(new Date().getTimezoneOffset())
    };

    for (const reqDef of requestDefs) {
      try {
        const resp = await originalFetch.call(window, window.location.origin + '/graphql', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify(reqDef)
        }).catch(() => null);
        if (resp && resp.ok) {
          const payload = await resp.json().catch(() => null);
          if (payload?.data) {
            extractDealsAndChats(payload.data, {}, { emitLive: false, fallbackChatId: cleanFallbackChat });
            const cur = richDealsById.get(dealKey);
            if (cur?.obtainingFields?.length > 0) {
              return cur;
            }
          }
        }
      } catch {}
    }

    // SSR HTML fallback: GET /deal/<dealId> (extract __NEXT_DATA__, __next_f payloads, or Obtaining HTML block)
    try {
      const htmlResp = await originalFetch.call(
        window,
        `${window.location.origin}/deal/${encodeURIComponent(cleanDealId)}`,
        {
          method: 'GET',
          credentials: 'include',
          headers: { accept: 'text/html' }
        }
      ).catch(() => null);

      if (htmlResp && htmlResp.ok) {
        const html = await htmlResp.text().catch(() => '');
        if (html) {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          try {
            const nextScript = doc.getElementById('__NEXT_DATA__');
            if (nextScript?.textContent) {
              const nextData = JSON.parse(nextScript.textContent);
              const nextApolloState =
                nextData?.props?.pageProps?.initialApolloState ||
                nextData?.props?.pageProps?.apolloState ||
                {};
              if (nextApolloState && typeof nextApolloState === 'object') {
                extractDealsAndChats(nextApolloState, nextApolloState, { emitLive: false, fallbackChatId: cleanFallbackChat });
              }
              if (nextData?.props?.pageProps) {
                extractDealsAndChats(nextData.props.pageProps, nextApolloState, { emitLive: false, fallbackChatId: cleanFallbackChat });
              }
            }
          } catch {}

          try {
            const stringsToScan = [];
            for (const script of doc.querySelectorAll('script')) {
              const txt = script.textContent;
              if (!txt || !txt.includes('__next_f.push')) continue;
              for (const m of txt.matchAll(/__next_f\.push\(\s*\[\s*\d+\s*,\s*("(?:\\.|[^"\\])*")\s*\]\s*\)/g)) {
                try {
                  const decoded = JSON.parse(m[1]);
                  if (typeof decoded === 'string') stringsToScan.push(decoded);
                } catch {}
              }
            }
            for (const chunk of stringsToScan) {
              const lower = chunk.toLowerCase();
              let searchFrom = 0;
              while (searchFrom < lower.length) {
                const idx = lower.indexOf(dealKey, searchFrom);
                if (idx === -1) break;
                searchFrom = idx + dealKey.length;
                const minPos = Math.max(0, idx - 60000);
                let balance = 0;
                const starts = [];
                for (let pos = idx; pos >= minPos && starts.length < 3; pos--) {
                  const ch = chunk[pos];
                  if (ch === '}') balance += 1;
                  else if (ch === '{') {
                    if (balance === 0) starts.push(pos);
                    else balance -= 1;
                  }
                }
                for (const sp of starts) {
                  const jsonSlice = extractBalancedJsonAt(chunk, sp);
                  if (!jsonSlice) continue;
                  try {
                    const parsed = JSON.parse(jsonSlice);
                    extractDealsAndChats(parsed, {}, { emitLive: false, fallbackChatId: cleanFallbackChat });
                  } catch {}
                }
              }
            }
          } catch {}

          if (!(richDealsById.get(dealKey)?.obtainingFields?.length > 0)) {
            const htmlFields = extractObtainingFieldsFromHtmlDoc(doc);
            if (htmlFields.length > 0) {
              const prevDeal = richDealsById.get(dealKey);
              const richPayload = {
                id: prevDeal?.id || cleanDealId,
                status: prevDeal?.status || 'IN_PROGRESS',
                buyerUsername: prevDeal?.buyerUsername || null,
                chatId: cleanFallbackChat || prevDeal?.chatId || null,
                createdAtMs: prevDeal?.createdAtMs || Date.now(),
                obtainingFields: htmlFields,
                dealForWebhook: prevDeal?.dealForWebhook || null
              };
              upsertRichDealById(richPayload);
              if (richPayload.chatId) {
                upsertChatRichDeal(richPayload.chatId, richPayload);
              }
            }
          }
        }
      }
    } catch {}

    return richDealsById.get(dealKey) || null;
  }

  async function pollPlayerokChatMessagesForChat(chatId) {
    if (!chatId || !isValidUuid(chatId)) {
      return { ok: false, error: 'Invalid chat ID' };
    }
    const cleanId = String(chatId).trim();
    const chatKey = cleanId.toLowerCase();

    extractApolloDataForChat(cleanId);

    try {
      const requestDefs = [];
      if (capturedChatMessagesQuery?.query) {
        requestDefs.push({
          operationName: capturedChatMessagesQuery.operationName || undefined,
          query: capturedChatMessagesQuery.query,
          variables: replaceUuidInVars(capturedChatMessagesQuery.variables || { chatId: cleanId }, cleanId)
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
                  deal { id status obtainingFields { id label value } user { id username } }
                }
              }
            }
          }`,
          variables: { filter: { chatId: cleanId }, pagination: { first: 30 } }
        },
        {
          query: `query chatMessages($filter: ChatMessageFilter, $pagination: Pagination) {
            chatMessages(filter: $filter, pagination: $pagination) {
              edges {
                node {
                  id
                  text
                  createdAt
                  user { id username }
                  deal { id status inputFields { id label value } user { id username } }
                }
              }
            }
          }`,
          variables: { filter: { chatId: cleanId }, pagination: { first: 30 } }
        },
        {
          query: `query chat($id: UUID!) {
            chat(id: $id) {
              id
              deals {
                id
                status
                commentFromBuyer
                obtainingFields { id label value }
                user { id username }
              }
              messages {
                id
                text
                createdAt
                user { id username }
              }
            }
          }`,
          variables: { id: cleanId }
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
        const resp = await originalFetch.call(window, window.location.origin + '/graphql', {
          method: 'POST',
          credentials: 'include',
          headers: {
            accept: '*/*',
            'content-type': 'application/json',
            'apollo-require-preflight': 'true',
            'apollographql-client-name': 'web'
          },
          body: JSON.stringify(reqDef)
        }).catch(() => null);
        if (resp && resp.ok) {
          const payload = await resp.json().catch(() => null);
          if (payload?.data) {
            extractDealsAndChats(payload.data, {}, { emitLive: false, fallbackChatId: cleanId });
            if (!payload?.errors?.length) {
              break;
            }
          }
        }
      }
    } catch {}

    extractFromApolloCache(false);
    extractApolloDataForChat(cleanId);
    const list = Array.from(chatMessagesByChatId.get(chatKey)?.values() || []).sort(
      (a, b) => a.createdAtMs - b.createdAtMs
    );
    return { ok: true, chatId: cleanId, messages: list.slice(-40) };
  }

  function resolveTargetRichDeal(chatId, dealId) {
    const chatKey = chatId ? chatId.toLowerCase() : null;
    const deals = chatKey ? [...(chatDealsByChatId.get(chatKey) || [])] : [];
    deals.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

    const chatMatched =
      (dealId && deals.find((d) => d.id.toLowerCase() === dealId.toLowerCase())) ||
      deals.find((d) => !['REFUNDED', 'CONFIRMED', 'COMPLETED'].includes(d.status)) ||
      deals[0] ||
      null;
    const effectiveId = dealId || chatMatched?.id || null;
    const idMatched = effectiveId ? richDealsById.get(String(effectiveId).trim().toLowerCase()) || null : null;

    if (chatMatched && idMatched) {
      const mergedFields = [];
      const seenF = new Set();
      for (const f of [...(idMatched.obtainingFields || []), ...(chatMatched.obtainingFields || [])]) {
        const k = `${String(f.label || '').toLowerCase()}\n${f.value}`;
        if (!seenF.has(k)) {
          seenF.add(k);
          mergedFields.push(f);
        }
      }
      return {
        ...chatMatched,
        ...idMatched,
        id: idMatched.id || chatMatched.id,
        buyerUsername: idMatched.buyerUsername || chatMatched.buyerUsername,
        obtainingFields: mergedFields,
        dealForWebhook: idMatched.dealForWebhook || chatMatched.dealForWebhook
      };
    }
    return idMatched || chatMatched || null;
  }

  async function extractEpicQueueContext(options = {}) {
    extractFromApolloCache(false);
    extractDealsFromNextData(false);
    scrapeChatsFromDom();

    let ctxIds = resolveCurrentChatContextIds(options);
    if (ctxIds.chatId) {
      extractApolloDataForChat(ctxIds.chatId);
    }

    const pathLower = (window.location.pathname || '').toLowerCase();
    const urlDealId = getCurrentDealIdFromUrl();
    const hintedChat = options.chatIdHint && isValidUuid(options.chatIdHint) ? options.chatIdHint.trim().toLowerCase() : null;
    const hintedDeal = options.dealIdHint && isValidUuid(options.dealIdHint) ? options.dealIdHint.trim().toLowerCase() : null;
    const isExplicitExternal = Boolean(
      (hintedChat && !pathLower.includes(hintedChat)) ||
      (hintedDeal && (!urlDealId || urlDealId.toLowerCase() !== hintedDeal))
    );
    const onChatOrDealPage = !isExplicitExternal && Boolean(
      (ctxIds.chatId && pathLower.includes(ctxIds.chatId.toLowerCase())) ||
      urlDealId
    );
    let domData = onChatOrDealPage
      ? extractActiveChatDomData(ctxIds.chatId, ctxIds.buyerUsername || '')
      : { checkoutLines: [], chatLines: [] };
    ctxIds = resolveCurrentChatContextIds(options);

    let targetDeal = resolveTargetRichDeal(ctxIds.chatId, ctxIds.dealId);
    const hasInitialObtaining = () => {
      const resolvedB = targetDeal?.buyerUsername || ctxIds.buyerUsername || '';
      const opts = { ignoredTokens: [resolvedB, currentSellerIdentity.username].filter(Boolean) };
      if (targetDeal?.obtainingFields?.length) {
        const r = parseObtainingFieldsToCombos(targetDeal.obtainingFields, opts);
        if (r.combos.length > 0 || r.emails.length > 0) return true;
      }
      if (domData.checkoutLines.length > 0) {
        const r = parseCredentialsFromOrderedLines(domData.checkoutLines, opts);
        if (r.combos.length > 0 || r.extraEmails.length > 0) return true;
      }
      return false;
    };

    let fetchedDealId = null;
    if (!hasInitialObtaining() && (ctxIds.dealId || targetDeal?.id)) {
      const reqDealId = ctxIds.dealId || targetDeal?.id;
      fetchedDealId = String(reqDealId).toLowerCase();
      await Promise.race([
        fetchDealObtainingViaGql(reqDealId, ctxIds.chatId).catch(() => null),
        delay(3000)
      ]);
      ctxIds = resolveCurrentChatContextIds(options);
      targetDeal = resolveTargetRichDeal(ctxIds.chatId, ctxIds.dealId);
    }

    if (ctxIds.chatId) {
      const preMap = chatMessagesByChatId.get(ctxIds.chatId.toLowerCase());
      const buyerMsgCount = preMap
        ? Array.from(preMap.values()).filter((m) => m.isFromBuyer).length
        : 0;
      if (!hasInitialObtaining() || buyerMsgCount < 2) {
        await Promise.race([
          pollPlayerokChatMessagesForChat(ctxIds.chatId).catch(() => null),
          delay(2500)
        ]);
        ctxIds = resolveCurrentChatContextIds(options);
        targetDeal = resolveTargetRichDeal(ctxIds.chatId, ctxIds.dealId);
        const postDealId = ctxIds.dealId || targetDeal?.id || null;
        if (!hasInitialObtaining() && postDealId && String(postDealId).toLowerCase() !== fetchedDealId) {
          await Promise.race([
            fetchDealObtainingViaGql(postDealId, ctxIds.chatId).catch(() => null),
            delay(2500)
          ]);
          ctxIds = resolveCurrentChatContextIds(options);
          targetDeal = resolveTargetRichDeal(ctxIds.chatId, ctxIds.dealId);
        }
      }
    }

    const { chatId, dealId, buyerUsername } = ctxIds;
    const chatKey = chatId ? chatId.toLowerCase() : null;
    const resolvedBuyer = targetDeal?.buyerUsername || buyerUsername || 'Buyer';
    const ignoredTokens = [resolvedBuyer, currentSellerIdentity.username].filter(Boolean);
    const parseOpts = { ignoredTokens };

    if (onChatOrDealPage) {
      domData = extractActiveChatDomData(chatId, resolvedBuyer);
    }

    const checkoutCombos = [];
    const extraEmails = [];
    const extraPasswords = [];
    const invalidLogins = [];
    const chatCombos = [];

    if (targetDeal?.obtainingFields?.length) {
      const fromCheckout = parseObtainingFieldsToCombos(targetDeal.obtainingFields, parseOpts);
      checkoutCombos.push(...fromCheckout.combos);
      extraEmails.push(...fromCheckout.emails);
      extraPasswords.push(...fromCheckout.passwords);
      invalidLogins.push(...(fromCheckout.invalidLogins || []));
    }

    if (domData.checkoutLines.length > 0) {
      const fromDomCheckout = parseCredentialsFromOrderedLines(domData.checkoutLines, parseOpts);
      checkoutCombos.push(...fromDomCheckout.combos);
      extraEmails.push(...fromDomCheckout.extraEmails);
      extraPasswords.push(...fromDomCheckout.extraPasswords);
      invalidLogins.push(...(fromDomCheckout.invalidLogins || []));
    }

    const msgMap = chatKey ? chatMessagesByChatId.get(chatKey) : null;
    const messages = msgMap ? Array.from(msgMap.values()).sort((a, b) => a.createdAtMs - b.createdAtMs) : [];
    const seenMessageIds = [];
    let latestMessageAtMs = 0;
    const buyerOrderedLines = [];

    for (const msg of messages) {
      if (msg.id) seenMessageIds.push(msg.id);
      if (msg.createdAtMs > latestMessageAtMs) latestMessageAtMs = msg.createdAtMs;
      if (msg.isFromBuyer && msg.text) {
        buyerOrderedLines.push(msg.text);
      }
    }

    if (buyerOrderedLines.length > 0) {
      const fromApiChat = parseCredentialsFromOrderedLines(buyerOrderedLines, { ...parseOpts, newestFirst: true });
      chatCombos.push(...fromApiChat.combos);
      extraEmails.push(...fromApiChat.extraEmails);
      extraPasswords.push(...fromApiChat.extraPasswords);
      invalidLogins.push(...(fromApiChat.invalidLogins || []));
    }

    if (domData.chatLines.length > 0) {
      const fromDomChat = parseCredentialsFromOrderedLines(domData.chatLines, parseOpts);
      chatCombos.push(...fromDomChat.combos);
      extraEmails.push(...fromDomChat.extraEmails);
      extraPasswords.push(...fromDomChat.extraPasswords);
      invalidLogins.push(...(fromDomChat.invalidLogins || []));
    }

    if (!chatId && !buyerUsername) {
      return { error: 'Open a Playerok buyer chat (/chats/...) or deal page first.' };
    }

    const dedupCombos = (list) => {
      const seen = new Set();
      const out = [];
      for (const c of list) {
        if (!c?.email || !c?.password) continue;
        const k = `${c.email.toLowerCase()}\n${c.password}`;
        if (!seen.has(k)) {
          seen.add(k);
          out.push(c);
        }
      }
      return out;
    };

    const dedupStrings = (list, lowerKey = false) => {
      const seen = new Set();
      const out = [];
      for (const s of list) {
        if (!s) continue;
        const k = lowerKey ? s.toLowerCase() : s;
        if (!seen.has(k)) {
          seen.add(k);
          out.push(s);
        }
      }
      return out;
    };

    const finalCheckoutCombos = dedupCombos(checkoutCombos);
    const finalChatCombos = dedupCombos(chatCombos);
    const finalExtraEmails = dedupStrings(extraEmails, true);
    const finalExtraPasswords = dedupStrings(extraPasswords, false);
    const finalInvalidLogins = dedupStrings(invalidLogins, true);

    console.log('[Playerok Bridge] Epic queue context:', {
      chatId,
      dealId: targetDeal?.id || dealId || null,
      buyer: resolvedBuyer,
      obtainingFieldCount: targetDeal?.obtainingFields?.length || 0,
      domCheckoutLines: domData.checkoutLines.length,
      checkoutCombos: finalCheckoutCombos.length,
      chatCombos: finalChatCombos.length,
      extraEmails: finalExtraEmails.length,
      extraPasswords: finalExtraPasswords.length,
      invalidLogins: finalInvalidLogins.length
    });

    const validResolvedBuyer =
      resolvedBuyer && String(resolvedBuyer).trim().toLowerCase() !== 'buyer'
        ? String(resolvedBuyer).trim()
        : null;
    const enrichedDealForWebhook = targetDeal?.dealForWebhook
      ? {
          ...targetDeal.dealForWebhook,
          buyerUsername: targetDeal.dealForWebhook.buyerUsername || validResolvedBuyer,
          chatId: targetDeal.dealForWebhook.chatId || chatId || null
        }
      : null;

    return {
      buyerUsername: resolvedBuyer,
      chatId,
      dealId: targetDeal?.id || dealId || null,
      dealForWebhook: enrichedDealForWebhook,
      checkoutCombos: finalCheckoutCombos,
      chatCombos: finalChatCombos,
      extraEmails: finalExtraEmails,
      extraPasswords: finalExtraPasswords,
      invalidLogins: finalInvalidLogins,
      seenMessageIds,
      latestMessageAtMs
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;

    if (event.data?.source === 'PLAYEROK_EXTRACT_EPIC_QUEUE_CONTEXT') {
      if (event.origin !== window.location.origin) return;
      const requestId = event.data.requestId;
      if (typeof requestId !== 'string' || !requestId.trim()) return;
      extractEpicQueueContext({
        chatIdHint: event.data.chatId,
        dealIdHint: event.data.dealId,
        buyerUsernameHint: event.data.buyerUsernameHint
      })
        .catch((err) => ({ error: err?.message || 'Failed to read chat context.' }))
        .then((payload) => {
          window.postMessage({
            source: 'PLAYEROK_EPIC_QUEUE_CONTEXT_RESULT',
            requestId,
            payload
          }, window.location.origin);
        });
      return;
    }

    if (event.data?.source === 'PLAYEROK_POLL_RECENT_DEALS') {
      if (event.origin !== window.location.origin) return;
      const requestId = event.data.requestId;
      if (typeof requestId !== 'string' || !requestId.trim()) return;
      (async () => {
        let pageReq = firstOrdersQuery?.request || null;
        if (!pageReq) {
          let payload = null;
          try {
            const saved = localStorage.getItem('__pk_orders_query__') || sessionStorage.getItem('__pk_orders_query__');
            if (saved) {
              const parsed = JSON.parse(saved);
              if (parsed?.query && !parsed.query.includes('profileLegacyUser')) {
                payload = parsed;
              }
            }
          } catch {}
          if (!payload) {
            payload = scanApolloClientForOrdersQuery();
          }
          if (payload?.query) {
            pageReq = {
              url: window.location.origin + '/graphql',
              method: 'POST',
              headers: {
                accept: '*/*',
                'content-type': 'application/json',
                'apollo-require-preflight': 'true',
                'apollographql-client-name': 'web'
              },
              credentials: 'include',
              payload,
              batchPayload: null,
              payloadIndex: 0,
              cursorPath: null,
              cursorVariable: getCursorVariable(payload)
            };
          }
        }
        if (!pageReq) return { ok: false, count: 0 };
        const cursorVar = pageReq.cursorVariable || getCursorVariable(pageReq.payload);
        const nextReq = buildNextRequest({ ...pageReq, cursorVariable: cursorVar }, null);
        try {
          if (nextReq.method === 'POST' && typeof nextReq.init?.body === 'string') {
            const b = JSON.parse(nextReq.init.body);
            const op = Array.isArray(b) ? b[pageReq.payloadIndex || 0] : b;
            if (op?.variables?.pagination && typeof op.variables.pagination === 'object') {
              if ('after' in op.variables.pagination) op.variables.pagination.after = null;
              if ('cursor' in op.variables.pagination) op.variables.pagination.cursor = null;
              nextReq.init.body = JSON.stringify(b);
            }
          }
        } catch {}
        const resp = await originalFetch.call(window, nextReq.url, nextReq.init);
        if (!resp.ok) return { ok: false, count: 0, status: resp.status };
        const data = await resp.json().catch(() => null);
        const pageData = Array.isArray(data) ? data[pageReq.payloadIndex || 0] : data;
        const deals = extractDealsAndChats(pageData?.data ?? pageData);
        if (deals.length > 0) emitDeals(deals, false);
        return { ok: true, count: deals.length };
      })()
        .catch((err) => ({ ok: false, count: 0, error: err?.message || 'Poll failed' }))
        .then((payload) => {
          window.postMessage({
            source: 'PLAYEROK_POLL_RECENT_DEALS_RESULT',
            requestId,
            payload
          }, window.location.origin);
        });
      return;
    }

    if (event.data?.source === 'PLAYEROK_POLL_CHAT_MESSAGES') {
      if (event.origin !== window.location.origin) return;
      const { requestId, chatId } = event.data;
      if (typeof requestId !== 'string' || !requestId.trim()) return;
      pollPlayerokChatMessagesForChat(chatId)
        .catch((err) => ({ ok: false, error: err?.message || 'Chat poll failed' }))
        .then((payload) => {
          window.postMessage({
            source: 'PLAYEROK_POLL_CHAT_MESSAGES_RESULT',
            requestId,
            payload
          }, window.location.origin);
        });
      return;
    }

    if (event.data?.source === 'PLAYEROK_SEND_SINGLE_MESSAGE') {
      if (event.origin !== window.location.origin) return;
      const { requestId, chatId, text } = event.data;
      if (typeof requestId !== 'string' || !requestId.trim() || !chatId || !text) return;
      sendPlayerokMessageViaGql(chatId, text)
        .catch((err) => ({ success: false, error: err?.message || 'Send failed' }))
        .then((payload) => {
          window.postMessage({
            source: 'PLAYEROK_SEND_SINGLE_MESSAGE_RESULT',
            requestId,
            payload
          }, window.location.origin);
        });
      return;
    }

    if (event.data?.source === 'PLAYEROK_REFRESH_AUTH_REQUEST') {
      if (event.origin !== window.location.origin) return;
      const requestId = event.data.requestId;
      if (typeof requestId !== 'string' || !requestId.trim()) return;
      const forceRefresh = event.data.forceRefresh === true;

      const runRefresh = async () => {
        const nowMs = Date.now();
        if (!forceRefresh) {
          try {
            const rawStore = localStorage.getItem('auth-access-refresh');
            if (rawStore) {
              const parsed = JSON.parse(rawStore);
              if (
                typeof parsed?.accessExpiresAt === 'number' &&
                Number.isFinite(parsed.accessExpiresAt) &&
                parsed.accessExpiresAt - nowMs > 4 * 60 * 1000
              ) {
                return {
                  ok: true,
                  status: 204,
                  alreadyFresh: true,
                  accessExpiresAt: parsed.accessExpiresAt,
                  refreshExpiresAt:
                    typeof parsed?.refreshExpiresAt === 'number' && Number.isFinite(parsed.refreshExpiresAt)
                      ? parsed.refreshExpiresAt
                      : null
                };
              }
            }
          } catch {}
        }

        const resp = await originalFetch.call(window, 'https://sapi.playerok.com/auth/v1/auth/refresh', {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store'
        });

        const serverDate = resp.headers.get('Date');
        const parsedDate = serverDate ? Date.parse(serverDate) : NaN;
        const clockNow = Date.now();
        const clockOffset = Number.isFinite(parsedDate) ? clockNow - parsedDate : 0;
        const parseExpiryHeader = (headerName) => {
          const raw = resp.headers.get(headerName);
          if (!raw) return null;
          const seconds = Number(raw);
          return Number.isFinite(seconds) && seconds > 0 ? 1000 * seconds + clockOffset : null;
        };
        const accessExpiresAt = parseExpiryHeader('X-Auth-Access-Expires-At');
        const refreshExpiresAt = parseExpiryHeader('X-Auth-Refresh-Expires-At');
        const xAuthRefresh = resp.headers.get('X-Auth-Refresh') || null;

        if (resp.status === 204 && accessExpiresAt !== null && accessExpiresAt > clockNow + 60000) {
          try {
            const rawStore = localStorage.getItem('auth-access-refresh');
            const currentStore = rawStore ? JSON.parse(rawStore) : null;
            const prevGen =
              typeof currentStore?.generation === 'number' && Number.isInteger(currentStore.generation)
                ? currentStore.generation
                : 0;
            localStorage.setItem(
              'auth-access-refresh',
              JSON.stringify({
                generation: prevGen + 1,
                accessExpiresAt,
                refreshExpiresAt
              })
            );
          } catch {}
        }

        return {
          ok: resp.status === 204,
          status: resp.status,
          xAuthRefresh,
          accessExpiresAt,
          refreshExpiresAt
        };
      };

      const lockedRefresh = () =>
        navigator.locks?.request
          ? navigator.locks.request('auth-refresh', runRefresh)
          : runRefresh();

      lockedRefresh()
        .catch((err) => ({ ok: false, error: err?.message || 'Refresh failed' }))
        .then((payload) => {
          window.postMessage(
            {
              source: 'PLAYEROK_REFRESH_AUTH_RESULT',
              requestId,
              payload
            },
            window.location.origin
          );
        });
      return;
    }

    if (event.data?.source === 'PLAYEROK_REQUEST_SESSION_DATA') {
      emitChatMappings();
      let queryPayload = firstOrdersQuery?.request?.payload || null;
      if (!queryPayload) {
        try {
          const saved = localStorage.getItem('__pk_orders_query__') || sessionStorage.getItem('__pk_orders_query__');
          if (saved) queryPayload = JSON.parse(saved);
        } catch (_) {}
      }
      if (!queryPayload) {
        queryPayload = scanApolloClientForOrdersQuery();
      }
      window.postMessage({
        source: 'PLAYEROK_SESSION_DATA_RESPONSE',
        ordersQuery: queryPayload?.query || null,
        ordersVariables: queryPayload?.variables ? JSON.stringify(queryPayload.variables) : null,
      }, '*');
      return;
    }

    if (event.data?.source === 'PLAYEROK_FORCE_SYNC') {
      emitChatMappings();
      const currentDealId = getCurrentDealIdFromUrl();
      if (currentDealId) {
        void syncCurrentDealPage(currentDealId, true);
        return;
      }
      scanRefundedDealsInBackground();
      const apolloCount = extractFromApolloCache(true);
      const nextCount = extractDealsFromNextData(true);
      const orderCount = Math.max(apolloCount, nextCount);
      const refundedOrderCount = extractRefundedDealsFromPage(true);
      if (isRefundedOrdersPage()) {
        window.postMessage({
          source: 'PLAYEROK_SYNC_COMPLETE',
          payload: {
            pagesFetched: 0,
            ordersFound: refundedOrderCount,
            complete: true,
            reason: `Found ${refundedOrderCount} refunded order(s).`
          }
        }, '*');
      } else {
        void syncAllPages(orderCount);
      }
    }
  });
})();