(function () {
  if (window.__GAMEBOOST_LEDGER_INJECTED__) return;
  window.__GAMEBOOST_LEDGER_INJECTED__ = true;

  const GB_TALKJS_APP_ID = 'MIukUCyw';
  const GB_TALKJS_WS_HOST = 'wss://realtime.talkjs.com';
  const GB_TALKJS_PUSH_ID_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

  function generateGbTalkjsIdempotencyKey(nowMs = Date.now()) {
    let n = Math.max(0, Math.floor(nowMs));
    const timeChars = new Array(8);
    for (let i = 7; i >= 0; i--) {
      timeChars[i] = GB_TALKJS_PUSH_ID_CHARS.charAt(n % 64);
      n = Math.floor(n / 64);
    }
    let id = timeChars.join('');
    for (let i = 0; i < 12; i++) {
      id += GB_TALKJS_PUSH_ID_CHARS.charAt(Math.floor(Math.random() * 64));
    }
    return id;
  }

  const GB_BOT_SELF_PREFIXES = [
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

  // === GAMEBOOST_PARSER_START ===
  const GB_EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/gi;
  const GB_URL_RE = /https?:\/\/\S+/gi;
  const GB_PRICE_RE = /(?<!\d)\d+(?:[.,]\d+)?\s*(?:\$|€|usd\b|eur\b|gbp\b|₽|руб\.?|rub\b)/gi;
  const GB_OTP_ONLY_RE = /^\s*\d{6}\s*$/;
  const GB_TIME_TOKEN_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
  const GB_DATE_TOKEN_RE = /^\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?$/;
  const GB_IGNORED_EMAIL_DOMAINS = ['gameboost.com', 'u7buy.com', 'epicgames.com', 'playerok.com'];
  const GB_ASCII_PRINTABLE_RE = /^[\x21-\x7E]+$/;
  const GB_FILLER_WORDS = new Set([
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
  const GB_EMAIL_KEY_RE = /(?:e-?mail|account|login|user(?:name)?|epic\s*(?:id|mail|email))/i;
  const GB_PASS_KEY_RE = /(?:pass(?:word)?|pwd)/i;
  const GB_BACKUP_KEY_RE = /(?:backup|recovery|2fa|two[- ]?factor|security|verification|secret|platform|console|method|server|region|note|remark|comment|phone|nickname|display)/i;
  const GB_EMAIL_LABEL_LINE_RE = /^(?:new\s+|epic\s+|my\s+)?(?:e-?mail|mail|login|account|почт[аы]?|майл|логин)(?:\s*[:=\-–—→]|\s+is|\s+)\s*(.+)$/i;
  const GB_PASS_LABEL_LINE_RE = /^(?:new\s+|epic\s+|my\s+|correct\s+|updated\s+)?(?:pass(?:word)?|pwd|парол[ьяи]?|пасс)(?:\s+(?:is|for\s+\S+))?(?:\s*[:=\-–—→]|\s+)\s*(.+)$/i;

  function decodeGameboostJwtPayload(token) {
    if (!token || typeof token !== 'string') return null;
    const clean = token.replace(/^Bearer\s+/i, '').trim();
    const parts = clean.split('.');
    if (parts.length < 2) return null;
    try {
      let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4 !== 0) b64 += '=';
      let jsonStr;
      if (typeof atob === 'function') {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        jsonStr = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8').decode(bytes) : bin;
      } else if (typeof Buffer !== 'undefined') {
        jsonStr = Buffer.from(b64, 'base64').toString('utf8');
      } else {
        return null;
      }
      const parsed = JSON.parse(jsonStr);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function flattenTalkjsContentText(content, fallbackPlaintext) {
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

  function gbCleanToken(raw) {
    let s = String(raw || '').trim();
    s = s.replace(/^[("'«“‘\[`]+/, '').replace(/[)"'»”’\]`,;:.!?]+$/, '');
    return s.trim();
  }

  function gbIsValidEmail(value) {
    const clean = gbCleanToken(value).toLowerCase();
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(clean)) return false;
    const domain = clean.split('@')[1] || '';
    return !GB_IGNORED_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
  }

  function gbLooksLikePassword(value, ignoredSet) {
    const clean = String(value || '').trim();
    if (clean.length < 4 || clean.length > 128) return false;
    if (/\s/.test(clean)) return false;
    if (!GB_ASCII_PRINTABLE_RE.test(clean)) return false;
    if (/^https?:\/\//i.test(clean)) return false;
    if (GB_OTP_ONLY_RE.test(clean)) return false;
    if (GB_TIME_TOKEN_RE.test(clean) || GB_DATE_TOKEN_RE.test(clean)) return false;
    if (clean.includes('@')) return false;
    const low = clean.toLowerCase();
    if (GB_FILLER_WORDS.has(low)) return false;
    if (ignoredSet && ignoredSet.has(low)) return false;
    return true;
  }

  function gbSplitEmailPassPair(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const match = text.match(/([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/);
    if (!match) return null;
    const email = match[1].trim();
    if (!gbIsValidEmail(email)) return null;
    const idx = text.indexOf(match[1]);
    const rest = text.slice(idx + match[1].length).replace(/^[\s:;|,/\\\-–—]+/, '').trim();
    const firstToken = rest.split(/\s+/)[0] || '';
    if (firstToken && gbLooksLikePassword(firstToken, new Set())) {
      return { email, password: firstToken };
    }
    return { email, password: '' };
  }

  function parseGameboostCredentialsObj(credentialsObj) {
    const checkoutCombos = [];
    const extraEmails = [];
    const extraPasswords = [];
    const invalidLogins = [];
    if (!credentialsObj || typeof credentialsObj !== 'object') {
      return { checkoutCombos, extraEmails, extraPasswords, invalidLogins };
    }

    const seenCombo = new Set();
    const seenEmail = new Set();
    const seenPass = new Set();
    const seenInvalid = new Set();

    const pushCombo = (email, password) => {
      const e = gbCleanToken(email);
      const p = String(password || '').trim();
      if (!gbIsValidEmail(e) || !p) return;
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
      const e = gbCleanToken(email);
      if (!gbIsValidEmail(e)) return;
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
      const v = gbCleanToken(val);
      if (!v || v.length < 2 || v.length > 100) return;
      if (gbIsValidEmail(v)) return;
      const low = v.toLowerCase();
      if (GB_IGNORED_EMAIL_DOMAINS.some((d) => low.includes(`@${d}`))) return;
      if (!seenInvalid.has(low)) {
        seenInvalid.add(low);
        invalidLogins.push(v);
      }
    };

    const foundEmails = [];
    const foundPasswords = [];

    for (const [rawKey, rawVal] of Object.entries(credentialsObj)) {
      if (rawVal === null || rawVal === undefined) continue;
      const key = String(rawKey).trim();
      const val = String(rawVal).trim();
      if (!val) continue;
      if (GB_BACKUP_KEY_RE.test(key) && !GB_PASS_KEY_RE.test(key) && !GB_EMAIL_KEY_RE.test(key)) {
        continue;
      }

      if (GB_EMAIL_KEY_RE.test(key) && !GB_PASS_KEY_RE.test(key)) {
        const pair = gbSplitEmailPassPair(val);
        if (pair && pair.password) {
          pushCombo(pair.email, pair.password);
        } else if (gbIsValidEmail(val)) {
          foundEmails.push(gbCleanToken(val));
          pushEmail(val);
        } else {
          const inner = (val.match(GB_EMAIL_RE) || []).filter((m) => gbIsValidEmail(m));
          if (inner.length > 0) {
            for (const em of inner) {
              foundEmails.push(gbCleanToken(em));
              pushEmail(em);
            }
          } else {
            pushInvalid(val);
          }
        }
        continue;
      }

      if (GB_PASS_KEY_RE.test(key) && !GB_BACKUP_KEY_RE.test(key)) {
        const firstLine = val.split(/\r?\n/)[0].trim();
        if (firstLine) {
          foundPasswords.push(firstLine);
          pushPass(firstLine);
        }
        continue;
      }

      const pair = gbSplitEmailPassPair(val);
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

    return { checkoutCombos, extraEmails, extraPasswords, invalidLogins };
  }

  function parseGameboostChatMessage(text, ignoredTokens) {
    const combos = [];
    const emails = [];
    const passwords = [];
    const invalidLogins = [];
    if (typeof text !== 'string' || !text.trim()) {
      return { combos, emails, passwords, invalidLogins };
    }

    const rawTrimmed = text.trim();
    if (GB_OTP_ONLY_RE.test(rawTrimmed)) {
      return { combos, emails, passwords, invalidLogins };
    }

    const ignoredSet = new Set();
    if (ignoredTokens) {
      for (const tok of ignoredTokens) {
        if (typeof tok === 'string' && tok.trim()) ignoredSet.add(tok.trim().toLowerCase());
      }
    }

    const cleaned = rawTrimmed.replace(GB_URL_RE, ' ').replace(GB_PRICE_RE, ' ');
    const seenCombo = new Set();
    const seenEmail = new Set();
    const seenPass = new Set();
    const seenInvalid = new Set();

    const pushCombo = (email, password) => {
      const e = gbCleanToken(email);
      const p = String(password || '').trim();
      if (!gbIsValidEmail(e) || !p) return;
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
      const e = gbCleanToken(email);
      if (!gbIsValidEmail(e)) return;
      if (!seenEmail.has(e.toLowerCase())) {
        seenEmail.add(e.toLowerCase());
        emails.push(e);
      }
    };
    const pushPass = (pass) => {
      const p = String(pass || '').trim();
      if (!gbLooksLikePassword(p, ignoredSet)) return;
      if (!seenPass.has(p)) {
        seenPass.add(p);
        passwords.push(p);
      }
    };
    const pushInvalid = (val) => {
      const v = gbCleanToken(val);
      if (!v || v.length < 3 || v.length > 80 || /\s/.test(v)) return;
      if (gbIsValidEmail(v) || GB_FILLER_WORDS.has(v.toLowerCase())) return;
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
      const emMatches = (line.match(GB_EMAIL_RE) || []).filter((m) => gbIsValidEmail(m));
      if (emMatches.length > 0 && inlinePw) {
        const pwCandidate = inlinePw[1].trim();
        if (gbLooksLikePassword(pwCandidate, ignoredSet)) {
          pushCombo(emMatches[0], pwCandidate);
          continue;
        }
      }

      const emLabel = line.match(GB_EMAIL_LABEL_LINE_RE);
      if (emLabel) {
        const val = emLabel[1].trim();
        const pair = gbSplitEmailPassPair(val);
        if (pair && pair.password && gbLooksLikePassword(pair.password, ignoredSet)) {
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

      const pwLabel = line.match(GB_PASS_LABEL_LINE_RE);
      if (pwLabel) {
        const tok = pwLabel[1].trim().split(/\s+/)[0] || '';
        if (tok && gbLooksLikePassword(tok, ignoredSet)) {
          pendingPasses.push(tok);
          pushPass(tok);
        }
        continue;
      }

      if (emMatches.length > 0) {
        const pair = gbSplitEmailPassPair(line);
        if (pair && pair.password && gbLooksLikePassword(pair.password, ignoredSet)) {
          pushCombo(pair.email, pair.password);
        } else {
          for (const em of emMatches) {
            pendingEmails.push(gbCleanToken(em));
            pushEmail(em);
          }
        }
        continue;
      }

      const tokens = line.split(/\s+/).filter(Boolean);
      if (tokens.length === 1 && gbLooksLikePassword(tokens[0], ignoredSet) && !/^[a-z]{1,8}$/i.test(tokens[0])) {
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
  // === GAMEBOOST_PARSER_END ===

  const state = {
    inertiaVersion: null,
    sellerId: null,
    sellerUsername: null,
    sellerChatUid: null,
    talkjsToken: null,
    talkjsTokenExp: null,
    eurToUsdRate: null,
    lastPublishedSessionKey: ''
  };

  function getXsrfToken() {
    try {
      const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]*)/);
      return m ? decodeURIComponent(m[1]).trim() : null;
    } catch {
      return null;
    }
  }

  function getSessionSnapshot() {
    return {
      inertiaVersion: state.inertiaVersion,
      sellerId: state.sellerId,
      sellerUsername: state.sellerUsername,
      sellerChatUid: state.sellerChatUid,
      talkjsToken: state.talkjsToken,
      talkjsTokenExp: state.talkjsTokenExp,
      eurToUsdRate: state.eurToUsdRate
    };
  }

  function emitSessionCaptured(force = false) {
    const snap = getSessionSnapshot();
    if (!snap.sellerId && !snap.talkjsToken && !snap.inertiaVersion) return;
    const key = [
      snap.inertiaVersion || '',
      snap.sellerId || '',
      snap.sellerChatUid || '',
      snap.talkjsToken || '',
      snap.eurToUsdRate || ''
    ].join('|');
    if (!force && key === state.lastPublishedSessionKey) return;
    state.lastPublishedSessionKey = key;
    window.postMessage({ source: 'GAMEBOOST_SESSION_CAPTURED', session: snap }, window.location.origin);
  }

  function recordTalkjsToken(token) {
    if (typeof token !== 'string') return false;
    const clean = token.trim();
    if (!clean || clean.split('.').length < 3) return false;
    const payload = decodeGameboostJwtPayload(clean);
    if (payload?.iss && payload.iss !== GB_TALKJS_APP_ID) return false;
    let changed = false;
    if (clean !== state.talkjsToken) {
      state.talkjsToken = clean;
      changed = true;
    }
    if (payload?.exp && Number.isFinite(Number(payload.exp))) {
      const exp = Math.floor(Number(payload.exp));
      if (exp !== state.talkjsTokenExp) {
        state.talkjsTokenExp = exp;
        changed = true;
      }
    }
    if (payload?.sub && !state.sellerChatUid) {
      state.sellerChatUid = String(payload.sub).trim();
      changed = true;
    }
    if (changed) emitSessionCaptured(true);
    return changed;
  }

  function ingestInertiaPageObject(pageObj) {
    if (!pageObj || typeof pageObj !== 'object') return;
    let changed = false;
    if (typeof pageObj.version === 'string' && pageObj.version.trim() && pageObj.version !== state.inertiaVersion) {
      state.inertiaVersion = pageObj.version.trim();
      changed = true;
    }
    const props = pageObj.props && typeof pageObj.props === 'object' ? pageObj.props : null;
    if (props) {
      const authUser = props.auth && typeof props.auth === 'object' ? props.auth.user : null;
      if (authUser && typeof authUser === 'object') {
        if (authUser.id !== undefined && authUser.id !== null && String(authUser.id) !== state.sellerId) {
          state.sellerId = String(authUser.id);
          changed = true;
        }
        if (typeof authUser.username === 'string' && authUser.username.trim() && authUser.username.trim() !== state.sellerUsername) {
          state.sellerUsername = authUser.username.trim();
          changed = true;
        }
        if (authUser.chat_id !== undefined && authUser.chat_id !== null && String(authUser.chat_id) !== state.sellerChatUid) {
          state.sellerChatUid = String(authUser.chat_id);
          changed = true;
        }
        if (typeof authUser.chat_token === 'string' && authUser.chat_token.trim()) {
          if (recordTalkjsToken(authUser.chat_token)) changed = true;
        }
      }
      const eurRate = Number(props.exchange_rates?.eur_to_usd);
      if (Number.isFinite(eurRate) && eurRate > 0 && eurRate !== state.eurToUsdRate) {
        state.eurToUsdRate = eurRate;
        changed = true;
      }

      if (Array.isArray(props.currencyOrders?.data) && props.currencyOrders.data.length > 0) {
        window.postMessage(
          {
            source: 'GAMEBOOST_ORDERS_CAPTURED',
            orders: props.currencyOrders.data,
            eurToUsdRate: state.eurToUsdRate,
            force: false
          },
          window.location.origin
        );
      } else if (props.currencyOrder && typeof props.currencyOrder === 'object' && props.currencyOrder.id) {
        window.postMessage(
          {
            source: 'GAMEBOOST_ORDERS_CAPTURED',
            orders: [props.currencyOrder],
            eurToUsdRate: state.eurToUsdRate,
            force: false
          },
          window.location.origin
        );
      }
    }
    if (changed) emitSessionCaptured(true);
  }

  function readInitialDataPage() {
    try {
      const script = document.querySelector('script[data-page="app"]');
      if (script && script.textContent) {
        const parsed = JSON.parse(script.textContent.trim());
        ingestInertiaPageObject(parsed);
        return true;
      }
      const el = document.getElementById('app');
      const rawAttr = el?.getAttribute?.('data-page');
      if (rawAttr) {
        const parsed = JSON.parse(rawAttr);
        ingestInertiaPageObject(parsed);
        return true;
      }
    } catch {}
    return false;
  }

  function isBotSelfText(text) {
    const t = String(text || '').trim();
    return Boolean(t && GB_BOT_SELF_PREFIXES.some((p) => t.startsWith(p)));
  }

  function normalizeTalkjsMessage(msg, fallbackConvId) {
    if (!msg || typeof msg !== 'object') return null;
    if (String(msg.type || 'UserMessage') !== 'UserMessage') return null;
    const senderObj = msg.sender && typeof msg.sender === 'object' ? msg.sender : null;
    const senderId =
      typeof msg.senderId === 'string' && msg.senderId.trim()
        ? msg.senderId.trim()
        : typeof senderObj?.id === 'string' && senderObj.id.trim()
          ? senderObj.id.trim()
          : null;
    if (!senderId) return null;
    const text = flattenTalkjsContentText(msg.content, msg.plaintext);
    if (!text) return null;
    const convId = String(msg.conversationId || msg.conversation?.id || fallbackConvId || '').trim();
    if (!convId) return null;
    const isSelf =
      (state.sellerChatUid && senderId === String(state.sellerChatUid)) ||
      isBotSelfText(text);
    const createdRaw = Number(msg.createdAt);
    return {
      id: String(msg.id || `${convId}:${createdRaw || Date.now()}:${text.slice(0, 48)}`),
      chatId: convId,
      text,
      senderId,
      senderUsername: typeof senderObj?.name === 'string' ? senderObj.name.trim() : null,
      isFromBuyer: !isSelf,
      createdAtMs: Number.isFinite(createdRaw) && createdRaw > 0 ? createdRaw : Date.now()
    };
  }

  const NativeWebSocket = window.WebSocket;
  const nativeFetch = window.fetch.bind(window);

  // Hook window.fetch for Inertia JSON responses
  window.fetch = function (input, init) {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    const isSameOrigin = !urlStr.startsWith('http') || urlStr.startsWith(window.location.origin);
    const promise = nativeFetch(input, init);
    if (isSameOrigin) {
      promise
        .then((res) => {
          if (res && res.ok && res.headers?.get?.('x-inertia') === 'true') {
            res
              .clone()
              .json()
              .then((json) => ingestInertiaPageObject(json))
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
    return promise;
  };

  // Hook XMLHttpRequest for Inertia responses (Axios/Inertia uses XHR)
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__gbUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', () => {
      try {
        if (this.status >= 200 && this.status < 300 && this.getResponseHeader('x-inertia') === 'true' && this.responseText) {
          const parsed = JSON.parse(this.responseText);
          ingestInertiaPageObject(parsed);
        }
      } catch {}
    });
    return origSend.apply(this, arguments);
  };

  // Hook WebSocket for TalkJS token renewals & live buyer messages
  function WrappedWebSocket(url, protocols) {
    const ws = protocols !== undefined
      ? new NativeWebSocket(url, protocols)
      : new NativeWebSocket(url);
    const urlStr = typeof url === 'string' ? url : String(url || '');
    if (urlStr.includes('realtime.talkjs.com')) {
      const origSendWs = ws.send.bind(ws);
      ws.send = function (data) {
        try {
          if (typeof data === 'string' && data.startsWith('[')) {
            const frame = JSON.parse(data);
            if (
              Array.isArray(frame) &&
              frame.length >= 4 &&
              frame[1] === 'POST' &&
              frame[2] === '/session/renew' &&
              typeof frame[3]?.token === 'string'
            ) {
              recordTalkjsToken(frame[3].token);
            }
          }
        } catch {}
        return origSendWs(data);
      };

      ws.addEventListener('message', (event) => {
        try {
          if (typeof event.data !== 'string' || !event.data.startsWith('[')) return;
          const frame = JSON.parse(event.data);
          if (!Array.isArray(frame) || frame.length < 3 || frame[1] !== 'PUBLISH') return;
          for (const ev of frame.slice(2)) {
            if (!ev || typeof ev !== 'object') continue;
            const msg = ev.type === 'message.created'
              ? ev.state
              : ev.message || ev.data?.message || null;
            if (!msg || typeof msg !== 'object') continue;
            const convFallback = ev.conversationId || ev.data?.conversationId || null;
            const norm = normalizeTalkjsMessage(msg, convFallback);
            if (norm && norm.isFromBuyer) {
              window.postMessage(
                { source: 'GAMEBOOST_LIVE_CHAT_MESSAGE', message: norm },
                window.location.origin
              );
            }
          }
        } catch {}
      });
    }
    return ws;
  }

  WrappedWebSocket.prototype = NativeWebSocket.prototype;
  Object.setPrototypeOf(WrappedWebSocket, NativeWebSocket);
  WrappedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
  WrappedWebSocket.OPEN = NativeWebSocket.OPEN;
  WrappedWebSocket.CLOSING = NativeWebSocket.CLOSING;
  WrappedWebSocket.CLOSED = NativeWebSocket.CLOSED;
  window.WebSocket = WrappedWebSocket;

  readInitialDataPage();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      readInitialDataPage();
      emitSessionCaptured(false);
    });
  }
  setTimeout(() => {
    readInitialDataPage();
    emitSessionCaptured(false);
  }, 1500);

  function parseInertiaHtmlPage(html) {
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

  async function gbInertiaGet(path, partialComponent, partialData) {
    const headers = {
      Accept: 'text/html, application/xhtml+xml',
      'X-Inertia': 'true',
      'X-Requested-With': 'XMLHttpRequest'
    };
    if (state.inertiaVersion) headers['X-Inertia-Version'] = state.inertiaVersion;
    const xsrf = getXsrfToken();
    if (xsrf) headers['X-XSRF-TOKEN'] = xsrf;
    if (partialComponent && partialData) {
      headers['X-Inertia-Partial-Component'] = partialComponent;
      headers['X-Inertia-Partial-Data'] = partialData;
    }
    let resp = await nativeFetch(path, {
      method: 'GET',
      credentials: 'same-origin',
      headers
    });
    if (resp.status === 409) {
      const htmlResp = await nativeFetch(path, { method: 'GET', credentials: 'same-origin' });
      const html = await htmlResp.text().catch(() => '');
      const page = parseInertiaHtmlPage(html);
      if (page) {
        ingestInertiaPageObject(page);
        return { ok: true, page };
      }
      return { ok: false, error: 'Inertia version mismatch (409).' };
    }
    if (!resp.ok) {
      return { ok: false, error: `GameBoost HTTP ${resp.status}` };
    }
    const rawText = await resp.text().catch(() => '');
    const trimmed = rawText.trim();
    if (trimmed.startsWith('<')) {
      const page = parseInertiaHtmlPage(trimmed);
      if (page) {
        ingestInertiaPageObject(page);
        return { ok: true, page };
      }
      return { ok: false, error: 'GameBoost returned HTML instead of Inertia JSON.' };
    }
    let page = null;
    try {
      page = trimmed ? JSON.parse(trimmed) : null;
    } catch {
      return { ok: false, error: 'Invalid GameBoost Inertia JSON' };
    }
    if (!page) return { ok: false, error: 'Invalid GameBoost Inertia JSON' };
    ingestInertiaPageObject(page);
    return { ok: true, page };
  }

  async function gbUploadDirectMedia(proofBase64, mimeType, filename) {
    const cleanMime = String(mimeType || 'image/png').trim() || 'image/png';
    const cleanName = String(filename || 'proof.png').trim() || 'proof.png';
    const rawB64 = String(proofBase64 || '').trim().replace(/^data:[^;]+;base64,/i, '');
    if (!rawB64) {
      return { ok: false, error: 'Missing proof screenshot data.' };
    }
    let binStr = '';
    try {
      binStr = atob(rawB64);
    } catch {
      return { ok: false, error: 'Invalid proof screenshot base64 payload.' };
    }
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }

    const jsonHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest'
    };
    const xsrf = getXsrfToken();
    if (xsrf) jsonHeaders['X-XSRF-TOKEN'] = xsrf;

    const initResp = await nativeFetch('/direct-uploads', {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders,
      body: JSON.stringify({
        purpose: 'temporary-media',
        file_name: cleanName,
        content_type: cleanMime,
        size: bytes.byteLength,
        width: null,
        height: null,
        disk: null,
        asset_type: null,
        game: null
      })
    });
    if (!initResp.ok) {
      const errTxt = await initResp.text().catch(() => '');
      return {
        ok: false,
        error: `GameBoost direct upload init failed (HTTP ${initResp.status})${errTxt ? `: ${errTxt.slice(0, 140)}` : ''}`
      };
    }
    const initData = await initResp.json().catch(() => null);
    const uuid = initData?.uuid ? String(initData.uuid).trim() : '';
    if (!uuid) {
      return { ok: false, error: 'GameBoost direct upload init returned no uuid.' };
    }

    let completeBody = {};
    if (Array.isArray(initData?.multipart?.parts) && initData.multipart.parts.length > 0) {
      const partSize = Number(initData.multipart.part_size) || 5 * 1024 * 1024;
      const completedParts = [];
      for (const part of initData.multipart.parts) {
        const partNumber = Number(part.part_number);
        const start = (partNumber - 1) * partSize;
        const slice = bytes.subarray(start, Math.min(start + partSize, bytes.byteLength));
        const putResp = await nativeFetch(part.url, {
          method: 'PUT',
          body: slice
        });
        if (!putResp.ok) {
          return {
            ok: false,
            error: `GameBoost multipart proof upload failed (part ${partNumber}, HTTP ${putResp.status}).`
          };
        }
        const etag = putResp.headers.get('etag') || '';
        completedParts.push({ part_number: partNumber, etag });
      }
      completeBody = { parts: completedParts };
    } else if (initData?.url) {
      const forbiddenHeaderRe = /^(host|content-length|origin|referer|user-agent|connection|sec-|proxy-)/i;
      const putHeaders = {};
      if (initData.headers && typeof initData.headers === 'object') {
        for (const [k, v] of Object.entries(initData.headers)) {
          if (forbiddenHeaderRe.test(k)) continue;
          if (v !== undefined && v !== null) putHeaders[k] = String(v);
        }
      }
      if (!Object.keys(putHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        putHeaders['Content-Type'] = cleanMime;
      }
      const putResp = await nativeFetch(initData.url, {
        method: 'PUT',
        headers: putHeaders,
        body: bytes
      });
      if (!putResp.ok) {
        return {
          ok: false,
          error: `GameBoost presigned proof upload failed (HTTP ${putResp.status}).`
        };
      }
    } else {
      return {
        ok: false,
        error: 'GameBoost direct upload returned neither presigned URL nor multipart parts.'
      };
    }

    const completeResp = await nativeFetch(`/direct-uploads/${encodeURIComponent(uuid)}/complete`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders,
      body: JSON.stringify(completeBody)
    });
    if (!completeResp.ok) {
      const errTxt = await completeResp.text().catch(() => '');
      return {
        ok: false,
        error: `GameBoost direct upload finalize failed (HTTP ${completeResp.status})${errTxt ? `: ${errTxt.slice(0, 140)}` : ''}`
      };
    }
    const completeData = await completeResp.json().catch(() => null);
    if (!completeData?.url) {
      return { ok: false, error: 'GameBoost direct upload finalize returned no media URL.' };
    }
    const ext = completeData.extension || cleanName.split('.').pop() || 'png';
    return {
      ok: true,
      media: {
        uuid: completeData.uuid || uuid,
        name: completeData.name || cleanName,
        extension: ext,
        size: completeData.size ?? bytes.byteLength,
        url: completeData.url,
        preview_url: completeData.preview_url || completeData.url,
        custom_properties:
          completeData.custom_properties && typeof completeData.custom_properties === 'object'
            ? completeData.custom_properties
            : {}
      }
    };
  }

  async function gbMutate(path, method, body) {
    const headers = {
      Accept: 'text/html, application/xhtml+xml',
      'Content-Type': 'application/json',
      'X-Inertia': 'true',
      'X-Requested-With': 'XMLHttpRequest'
    };
    if (state.inertiaVersion) headers['X-Inertia-Version'] = state.inertiaVersion;
    const xsrf = getXsrfToken();
    if (xsrf) headers['X-XSRF-TOKEN'] = xsrf;
    const resp = await nativeFetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: JSON.stringify(body || {})
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return { ok: false, error: txt.slice(0, 200) || `GameBoost HTTP ${resp.status}` };
    }
    const json = await resp.json().catch(() => null);
    if (json?.props?.errors && Object.keys(json.props.errors).length > 0) {
      const joined = Object.values(json.props.errors).flat().join('; ');
      return { ok: false, error: joined || 'Validation failed.' };
    }
    if (json) ingestInertiaPageObject(json);
    return { ok: true, page: json };
  }

  function openGbTalkjsRpc(token, sellerChatUid, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const cleanToken = String(token || '').trim();
      if (!cleanToken) {
        reject(new Error('Missing GameBoost TalkJS token.'));
        return;
      }
      const uid = String(sellerChatUid || decodeGameboostJwtPayload(cleanToken)?.sub || '').trim();
      const randId = String(Math.floor(100000000 + Math.random() * 900000000));
      const wsUrl = `${GB_TALKJS_WS_HOST}/v1/${GB_TALKJS_APP_ID}/realtime/${encodeURIComponent(uid)}?talkjs-client-build=jssdk-dev&talkjs-core=1.9.1&talkjs-client-id=${randId}&talkjs-time=${Date.now()}`;
      const ws = new NativeWebSocket(wsUrl);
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
        if (closed || ws.readyState !== NativeWebSocket.OPEN) {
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
          if (!closed && ws.readyState === NativeWebSocket.OPEN) {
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

  function postResult(source, requestId, payload) {
    window.postMessage({ source, requestId, payload }, window.location.origin);
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || typeof msg.source !== 'string') return;
    const requestId = msg.requestId;

    if (msg.source === 'GAMEBOOST_GET_SESSION_SNAPSHOT') {
      readInitialDataPage();
      if (!state.talkjsToken || !state.sellerId) {
        await gbInertiaGet('/analytics').catch(() => null);
      }
      postResult('GAMEBOOST_SESSION_SNAPSHOT_RESULT', requestId, {
        ok: true,
        ...getSessionSnapshot()
      });
      return;
    }

    if (msg.source === 'GAMEBOOST_SYNC_ORDERS_NOW') {
      try {
        const res = await gbInertiaGet(
          '/top-ups/orders?page=1&per_page=50&sort=-sold_at',
          'dashboard/currencies/orders/index/page',
          'currencyOrders,exchange_rates'
        );
        if (!res.ok) {
          postResult('GAMEBOOST_SYNC_ORDERS_RESULT', requestId, {
            ok: false,
            ordersFound: 0,
            error: res.error
          });
          return;
        }
        const orders = Array.isArray(res.page?.props?.currencyOrders?.data)
          ? res.page.props.currencyOrders.data
          : [];
        if (orders.length > 0) {
          window.postMessage(
            {
              source: 'GAMEBOOST_ORDERS_CAPTURED',
              orders,
              eurToUsdRate: state.eurToUsdRate,
              force: true
            },
            window.location.origin
          );
        }
        postResult('GAMEBOOST_SYNC_ORDERS_RESULT', requestId, {
          ok: true,
          ordersFound: orders.length,
          orders,
          eurToUsdRate: state.eurToUsdRate
        });
      } catch (err) {
        postResult('GAMEBOOST_SYNC_ORDERS_RESULT', requestId, {
          ok: false,
          ordersFound: 0,
          error: err?.message || 'Could not sync GameBoost orders.'
        });
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_POLL_RECENT_ORDERS') {
      try {
        const res = await gbInertiaGet(
          '/top-ups/orders?page=1&per_page=20&sort=-sold_at',
          'dashboard/currencies/orders/index/page',
          'currencyOrders,exchange_rates'
        );
        const orders = Array.isArray(res.page?.props?.currencyOrders?.data)
          ? res.page.props.currencyOrders.data
          : [];
        if (orders.length > 0) {
          window.postMessage(
            {
              source: 'GAMEBOOST_ORDERS_CAPTURED',
              orders,
              eurToUsdRate: state.eurToUsdRate,
              force: false
            },
            window.location.origin
          );
        }
        postResult('GAMEBOOST_POLL_RECENT_ORDERS_RESULT', requestId, {
          ok: res.ok,
          count: orders.length
        });
      } catch {
        postResult('GAMEBOOST_POLL_RECENT_ORDERS_RESULT', requestId, { ok: false, count: 0 });
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_EXTRACT_ORDER_CONTEXT') {
      try {
        const rawOrderId =
          msg.orderId ||
          (window.location.pathname.match(/\/currencies\/orders\/(\d+)/i)?.[1] ?? '');
        const cleanId = String(rawOrderId).replace(/^gb:/i, '').replace(/^#/, '').trim();
        if (!cleanId) {
          postResult('GAMEBOOST_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
            error: 'Missing GameBoost order ID.'
          });
          return;
        }
        const res = await gbInertiaGet(`/currencies/orders/${encodeURIComponent(cleanId)}`);
        const order = res.page?.props?.currencyOrder;
        if (!res.ok || !order) {
          postResult('GAMEBOOST_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
            error: res.error || 'Could not load GameBoost order detail.'
          });
          return;
        }

        const buyerUsername = String(order.buyer?.username || msg.buyerUsernameHint || '').trim() || cleanId;
        const conversationId =
          order.conversation_id !== undefined && order.conversation_id !== null
            ? String(order.conversation_id).trim()
            : msg.chatId
              ? String(msg.chatId).trim()
              : null;

        const parsedCreds = parseGameboostCredentialsObj(order.credentials || {});
        const chatCombos = [];
        const seenMessageIds = [];
        const ignoredTokens = [buyerUsername, state.sellerUsername || '', state.sellerChatUid || ''];

        if (state.talkjsToken && conversationId) {
          let rpc = null;
          try {
            rpc = await openGbTalkjsRpc(state.talkjsToken, state.sellerChatUid, 10000);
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
            const normMsgs = rawList
              .map((m) => normalizeTalkjsMessage(m, conversationId))
              .filter(Boolean)
              .sort((a, b) => a.createdAtMs - b.createdAtMs);
            for (const m of normMsgs) {
              if (m.id) seenMessageIds.push(m.id);
              if (!m.isFromBuyer) continue;
              const parsed = parseGameboostChatMessage(m.text, ignoredTokens);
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
          } catch {} finally {
            rpc?.close();
          }
        }

        postResult('GAMEBOOST_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
          platform: 'gameboost',
          buyerUsername,
          chatId: conversationId,
          dealId: `gb:${cleanId}`,
          checkoutCombos: parsedCreds.checkoutCombos,
          chatCombos,
          extraEmails: parsedCreds.extraEmails,
          extraPasswords: parsedCreds.extraPasswords,
          invalidLogins: parsedCreds.invalidLogins,
          seenMessageIds,
          orderForWebhook: order,
          eurToUsdRate: state.eurToUsdRate
        });
      } catch (err) {
        postResult('GAMEBOOST_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
          error: err?.message || 'Could not extract GameBoost order context.'
        });
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_POLL_CHAT_MESSAGES') {
      const chatId = String(msg.chatId || '').trim();
      if (!chatId || !state.talkjsToken) {
        postResult('GAMEBOOST_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: false, messages: [] });
        return;
      }
      let rpc = null;
      try {
        rpc = await openGbTalkjsRpc(state.talkjsToken, state.sellerChatUid, 9000);
        const histRes = await rpc.request(
          'GET',
          `/me/conversations/${encodeURIComponent(chatId)}/messages`,
          { limit: 40 }
        );
        if (histRes.status < 200 || histRes.status >= 300) {
          postResult('GAMEBOOST_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: false, messages: [] });
          return;
        }
        const rawList = Array.isArray(histRes.data?.data)
          ? histRes.data.data
          : Array.isArray(histRes.data?.messages)
            ? histRes.data.messages
            : [];
        const messages = rawList
          .map((m) => normalizeTalkjsMessage(m, chatId))
          .filter(Boolean)
          .sort((a, b) => a.createdAtMs - b.createdAtMs)
          .slice(-40);
        postResult('GAMEBOOST_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: true, messages });
      } catch {
        postResult('GAMEBOOST_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: false, messages: [] });
      } finally {
        rpc?.close();
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_SEND_SINGLE_MESSAGE') {
      const chatId = String(msg.chatId || '').trim();
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!chatId || !text || !state.talkjsToken) {
        postResult('GAMEBOOST_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: false,
          error: !state.talkjsToken ? 'No GameBoost TalkJS token captured yet.' : 'Missing chatId or text.'
        });
        return;
      }
      let rpc = null;
      try {
        rpc = await openGbTalkjsRpc(state.talkjsToken, state.sellerChatUid, 10000);
        const idempotencyKey = generateGbTalkjsIdempotencyKey();
        const sendRes = await rpc.request(
          'POST',
          `/conversations/${encodeURIComponent(chatId)}/messages`,
          {
            content: [{ type: 'text', children: [text] }],
            idempotencyKey
          }
        );
        if (sendRes.status < 200 || sendRes.status >= 300) {
          postResult('GAMEBOOST_SEND_SINGLE_MESSAGE_RESULT', requestId, {
            success: false,
            error: `TalkJS rejected message (status ${sendRes.status})`
          });
          return;
        }
        postResult('GAMEBOOST_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: true,
          messageId: sendRes.data?.id || sendRes.data?.message?.id || null
        });
      } catch (err) {
        postResult('GAMEBOOST_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: false,
          error: err?.message || 'GameBoost TalkJS send failed.'
        });
      } finally {
        rpc?.close();
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_OFFERS_ACTION') {
      const action = msg.action;
      const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      try {
        if (action === 'detect') {
          const res = await gbInertiaGet(
            '/top-ups/offers?page=1&per_page=100',
            'dashboard/currencies/offers/index/page',
            'currencyOffers,exchange_rates'
          );
          if (!res.ok) {
            postResult('GAMEBOOST_OFFERS_ACTION_RESULT', requestId, { error: res.error });
            return;
          }
          const rows = Array.isArray(res.page?.props?.currencyOffers?.data)
            ? res.page.props.currencyOffers.data
            : [];
          postResult('GAMEBOOST_OFFERS_ACTION_RESULT', requestId, {
            ok: true,
            rows,
            eurToUsdRate: state.eurToUsdRate
          });
          return;
        }
        if (action === 'list' || action === 'unlist') {
          const numericIds = (Array.isArray(payload.offerIds) ? payload.offerIds : [])
            .map((id) => Number(String(id).replace(/^gb:/i, '').trim()))
            .filter((n) => Number.isInteger(n) && n > 0);
          const path = action === 'list' ? '/currencies/offers/bulk-list' : '/currencies/offers/bulk-unlist';
          const body = action === 'list'
            ? { currencyOffers: numericIds, availability_confirmed: true }
            : { currencyOffers: numericIds };
          const res = await gbMutate(path, 'POST', body);
          postResult('GAMEBOOST_OFFERS_ACTION_RESULT', requestId, res.ok ? { ok: true } : { error: res.error });
          return;
        }
        if (action === 'edit') {
          const offerIdNum = Number(String(payload.offerId || '').replace(/^gb:/i, '').trim());
          const priceEur = Number(payload.priceEur);
          const stockNum = Math.max(0, Math.floor(Number(payload.stock ?? 0)));
          const res = await gbMutate('/currencies/offers/bulk-edit', 'POST', {
            currencyOffers: [offerIdNum],
            price: Number(priceEur.toFixed(6)),
            stock: stockNum
          });
          postResult('GAMEBOOST_OFFERS_ACTION_RESULT', requestId, res.ok ? { ok: true } : { error: res.error });
          return;
        }
        postResult('GAMEBOOST_OFFERS_ACTION_RESULT', requestId, { error: 'Unsupported GameBoost offer action.' });
      } catch (err) {
        postResult('GAMEBOOST_OFFERS_ACTION_RESULT', requestId, {
          error: err?.message || 'GameBoost offer action failed.'
        });
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_FETCH_ORDER_DETAIL') {
      try {
        const cleanId = String(msg.orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
        if (!cleanId) {
          postResult('GAMEBOOST_FETCH_ORDER_DETAIL_RESULT', requestId, {
            ok: false,
            error: 'Missing GameBoost order ID.'
          });
          return;
        }
        const res = await gbInertiaGet(`/currencies/orders/${encodeURIComponent(cleanId)}`);
        const order = res.page?.props?.currencyOrder;
        if (!res.ok || !order) {
          postResult('GAMEBOOST_FETCH_ORDER_DETAIL_RESULT', requestId, {
            ok: false,
            error: res.error || 'Could not load GameBoost order detail.'
          });
          return;
        }
        postResult('GAMEBOOST_FETCH_ORDER_DETAIL_RESULT', requestId, {
          ok: true,
          order,
          eurToUsdRate: state.eurToUsdRate
        });
      } catch (err) {
        postResult('GAMEBOOST_FETCH_ORDER_DETAIL_RESULT', requestId, {
          ok: false,
          error: err?.message || 'Could not load GameBoost order detail.'
        });
      }
      return;
    }

    if (msg.source === 'GAMEBOOST_COMPLETE_ORDER_SALE') {
      try {
        const cleanId = String(msg.orderId || '').replace(/^gb:/i, '').replace(/^#/, '').trim();
        if (!cleanId) {
          postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
            ok: false,
            error: 'Missing GameBoost order ID.'
          });
          return;
        }
        const detailRes = await gbInertiaGet(`/currencies/orders/${encodeURIComponent(cleanId)}`);
        const order = detailRes.page?.props?.currencyOrder;
        if (!detailRes.ok) {
          postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
            ok: false,
            error: detailRes.error || 'Could not load GameBoost order before completion.'
          });
          return;
        }
        const chatId =
          order?.conversation_id !== undefined && order?.conversation_id !== null
            ? String(order.conversation_id).trim() || null
            : null;
        const remoteStatus = String(order?.status || '').trim().toLowerCase();
        if (remoteStatus === 'delivered' || remoteStatus === 'completed') {
          postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
            ok: true,
            dealCompleted: true,
            alreadyCompleted: true,
            chatId
          });
          return;
        }
        if (!msg.proofBase64) {
          postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
            ok: false,
            error: 'GameBoost requires a proof screenshot to mark an order as delivered.'
          });
          return;
        }
        const uploadRes = await gbUploadDirectMedia(
          msg.proofBase64,
          msg.mimeType || 'image/png',
          msg.filename || `proof-${cleanId}.png`
        );
        if (!uploadRes.ok) {
          postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
            ok: false,
            error: uploadRes.error || 'Proof upload failed.'
          });
          return;
        }
        const media = uploadRes.media;
        const completeRes = await gbMutate(
          `/currencies/orders/${encodeURIComponent(cleanId)}/complete-sale`,
          'POST',
          {
            completion_proof: {
              [media.uuid]: {
                uuid: media.uuid,
                name: media.name,
                order: 0,
                custom_properties: media.custom_properties || {},
                preview_url: media.preview_url || media.url,
                original_url: media.url,
                extension: media.extension,
                size: media.size
              }
            }
          }
        );
        if (!completeRes.ok) {
          postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
            ok: false,
            error: completeRes.error || 'Mark delivered failed.'
          });
          return;
        }
        postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
          ok: true,
          dealCompleted: true,
          chatId
        });
      } catch (err) {
        postResult('GAMEBOOST_COMPLETE_ORDER_SALE_RESULT', requestId, {
          ok: false,
          error: err?.message || 'GameBoost completion failed.'
        });
      }
      return;
    }
  });
})();
