(function () {
  if (window.__U7BUY_LEDGER_INJECTED__) return;
  window.__U7BUY_LEDGER_INJECTED__ = true;

  const U7BUY_API_BASE = 'https://www.u7buy.com/prod-api';
  const U7BUY_DEFAULT_CLIENT_ID = '94f670c954182e9c30535fa9cad35983';
  const U7BUY_TALKJS_APP_ID = 'U87CBGdq';
  const TALKJS_WS_HOST = 'wss://realtime.talkjs.com';
  const TALKJS_PUSH_ID_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

  function generateTalkjsIdempotencyKey(nowMs = Date.now()) {
    let n = Math.max(0, Math.floor(nowMs));
    const timeChars = new Array(8);
    for (let i = 7; i >= 0; i--) {
      timeChars[i] = TALKJS_PUSH_ID_CHARS.charAt(n % 64);
      n = Math.floor(n / 64);
    }
    let id = timeChars.join('');
    for (let i = 0; i < 12; i++) {
      id += TALKJS_PUSH_ID_CHARS.charAt(Math.floor(Math.random() * 64));
    }
    return id;
  }

  const U7BUY_BOT_SELF_PREFIXES = [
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

  // === U7BUY_PARSER_START ===
  const U7_EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/gi;
  const U7_URL_RE = /https?:\/\/\S+/gi;
  const U7_PRICE_RE = /(?<!\d)\d+(?:[.,]\d+)?\s*(?:\$|usd\b|eur\b|gbp\b|₽|руб\.?|rub\b)/gi;
  const U7_OTP_ONLY_RE = /^\s*\d{6}\s*$/;
  const U7_TIME_TOKEN_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
  const U7_DATE_TOKEN_RE = /^\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?$/;
  const U7_IGNORED_EMAIL_DOMAINS = ['u7buy.com', 'epicgames.com', 'playerok.com'];
  const U7_ASCII_PRINTABLE_RE = /^[\x21-\x7E]+$/;
  const U7_FILLER_WORDS = new Set([
    'hi', 'hello', 'hey', 'wait', 'sec', 'second', 'moment', 'min', 'minute', 'ok', 'okay',
    'yes', 'no', 'yep', 'nope', 'sure', 'thanks', 'thank', 'ty', 'thx', 'pls', 'please',
    'done', 'ready', 'sent', 'code', 'otp', '2fa', 'email', 'mail', 'login', 'account',
    'pass', 'password', 'pwd', 'new', 'old', 'wrong', 'invalid', 'incorrect', 'retry',
    'again', 'try', 'check', 'spam', 'inbox', 'epic', 'epicgames', 'fortnite', 'vbucks',
    'u7buy', 'order', 'here', 'my', 'the', 'is', 'are', 'it', 'its', 'was', 'for', 'to',
    'and', 'or', 'now', 'changed', 'updated', 'reset', 'resend', 'didn', 'didnt', 'not',
    'got', 'get', 'received', 'receive', 'missing', 'forgot', 'remember', 'sorry', 'oops',
    'online', 'offline', 'today', 'yesterday', 'none', 'null', 'na', 'n/a',
    'привет', 'здравствуйте', 'секунду', 'подожди', 'ок', 'окей', 'да', 'нет', 'спасибо',
    'готово', 'отправил', 'код', 'почта', 'пароль', 'логин', 'майл', 'мыло'
  ]);
  const U7_EMAIL_FIELD_RE = /(?:e-?mail|account|login|user(?:name)?|epic\s*(?:id|mail|email)|почт|логин)/i;
  const U7_PASS_FIELD_RE = /(?:pass(?:word)?|pwd|парол|пасс)/i;
  const U7_BACKUP_FIELD_RE = /(?:backup|recovery|2fa|two[- ]?factor|security\s*code|verification\s*code|secret|platform|console|method|server|region|note|remark|comment|phone|nickname|display\s*name|character)/i;
  const U7_EMAIL_LABEL_LINE_RE = /^(?:new\s+|epic\s+|my\s+)?(?:e-?mail|mail|login|account|почт[аы]?|майл|логин)(?:\s*[:=\-–—→]|\s+is|\s+)\s*(.+)$/i;
  const U7_PASS_LABEL_LINE_RE = /^(?:new\s+|epic\s+|my\s+|correct\s+|updated\s+)?(?:pass(?:word)?|pwd|парол[ьяи]?|пасс)(?:\s+(?:is|for\s+\S+))?(?:\s*[:=\-–—→]|\s+)\s*(.+)$/i;

  function decodeTalkjsJwtPayload(token) {
    if (!token || typeof token !== 'string') return null;
    const clean = token.replace(/^Bearer\s+/i, '').replace(/^u7buy_/i, '').trim();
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
        jsonStr = typeof TextDecoder !== 'undefined'
          ? new TextDecoder('utf-8').decode(bytes)
          : bin;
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

  const U7_PAID_EVENT_RE =
    /completes the payment|accepts u7buy review|order processed|pending for delivery|delivering|delivered|to receive|completed|refund|buyer requests to cancel|buyer cancelled/i;

  function hasU7buyPaidOrderEvent(events) {
    if (!Array.isArray(events)) return false;
    for (const item of events) {
      const text = typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? String(item.content ?? item.title ?? item.desc ?? item.eventName ?? '')
          : '';
      if (text && U7_PAID_EVENT_RE.test(text)) return true;
    }
    return false;
  }

  function isUnpaidGhostU7buyOrder(raw) {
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
        return !hasU7buyPaidOrderEvent(raw.orderEventRecordList);
      }
      if ('placedTime' in raw && raw.placedTime !== undefined && raw.placedTime !== null) {
        return !(Number(raw.placedTime) > 0);
      }
      return true;
    }
    return false;
  }

  function u7CleanToken(raw) {
    let s = String(raw || '').trim();
    s = s.replace(/^[("'«“‘\[`]+/, '').replace(/[)"'»”’\]`,;:.!?]+$/, '');
    return s.trim();
  }

  function u7IsValidEmail(value) {
    const clean = u7CleanToken(value).toLowerCase();
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(clean)) return false;
    const domain = clean.split('@')[1] || '';
    return !U7_IGNORED_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
  }

  function u7LooksLikePassword(value, ignoredSet) {
    const clean = String(value || '').trim();
    if (clean.length < 4 || clean.length > 128) return false;
    if (/\s/.test(clean)) return false;
    if (!U7_ASCII_PRINTABLE_RE.test(clean)) return false;
    if (/^https?:\/\//i.test(clean)) return false;
    if (U7_OTP_ONLY_RE.test(clean)) return false;
    if (U7_TIME_TOKEN_RE.test(clean) || U7_DATE_TOKEN_RE.test(clean)) return false;
    if (clean.includes('@')) return false;
    const low = clean.toLowerCase();
    if (U7_FILLER_WORDS.has(low)) return false;
    if (ignoredSet && ignoredSet.has(low)) return false;
    return true;
  }

  function u7SplitEmailPassPair(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const match = text.match(/([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/);
    if (!match) return null;
    const email = match[1].trim();
    if (!u7IsValidEmail(email)) return null;
    const idx = text.indexOf(match[1]);
    const rest = text.slice(idx + match[1].length).replace(/^[\s:;|,/\\\-–—]+/, '').trim();
    const firstToken = rest.split(/\s+/)[0] || '';
    if (firstToken && u7LooksLikePassword(firstToken, new Set())) {
      return { email, password: firstToken };
    }
    return { email, password: '' };
  }

  function parseU7buyDeliveryParamsToCombos(deliveryViewData) {
    const checkoutCombos = [];
    const extraEmails = [];
    const extraPasswords = [];
    const invalidLogins = [];
    const seenCombo = new Set();
    const seenEmail = new Set();
    const seenPass = new Set();
    const seenInvalid = new Set();

    const pushCombo = (email, password) => {
      const e = u7CleanToken(email);
      const p = String(password || '').trim();
      if (!u7IsValidEmail(e) || !p) return;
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
      const e = u7CleanToken(email);
      if (!u7IsValidEmail(e)) return;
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
      const v = u7CleanToken(val);
      if (!v || v.length < 2 || v.length > 100) return;
      if (u7IsValidEmail(v)) return;
      const low = v.toLowerCase();
      if (U7_IGNORED_EMAIL_DOMAINS.some((d) => low.includes(`@${d}`))) return;
      if (!seenInvalid.has(low)) {
        seenInvalid.add(low);
        invalidLogins.push(v);
      }
    };

    const root = deliveryViewData && typeof deliveryViewData === 'object'
      ? (deliveryViewData.data && typeof deliveryViewData.data === 'object' ? deliveryViewData.data : deliveryViewData)
      : {};

    const params = Array.isArray(root.deliveryParams) ? root.deliveryParams : [];
    const paramEmails = [];
    const paramPasswords = [];

    for (const item of params) {
      if (!item || typeof item !== 'object') continue;
      if (item.image && !item.value) continue;
      const name = String(item.name || item.typeName || item.label || '').trim();
      const rawVal = item.value === null || item.value === undefined ? '' : String(item.value).trim();
      if (!rawVal) continue;
      if (U7_BACKUP_FIELD_RE.test(name) && !U7_PASS_FIELD_RE.test(name) && !U7_EMAIL_FIELD_RE.test(name)) {
        continue;
      }

      if (U7_EMAIL_FIELD_RE.test(name) && !U7_PASS_FIELD_RE.test(name)) {
        const pair = u7SplitEmailPassPair(rawVal);
        if (pair && pair.password) {
          pushCombo(pair.email, pair.password);
        } else if (u7IsValidEmail(rawVal)) {
          paramEmails.push(u7CleanToken(rawVal));
          pushEmail(rawVal);
        } else {
          const innerMatches = rawVal.match(U7_EMAIL_RE) || [];
          const validInner = innerMatches.filter((m) => u7IsValidEmail(m));
          if (validInner.length > 0) {
            for (const em of validInner) {
              paramEmails.push(u7CleanToken(em));
              pushEmail(em);
            }
          } else {
            pushInvalid(rawVal);
          }
        }
        continue;
      }

      if (U7_PASS_FIELD_RE.test(name) && !U7_BACKUP_FIELD_RE.test(name)) {
        const firstLine = rawVal.split(/\r?\n/)[0].trim();
        if (firstLine) {
          paramPasswords.push(firstLine);
          pushPass(firstLine);
        }
        continue;
      }

      // Unlabeled field: check if it contains email[:pass]
      const pair = u7SplitEmailPassPair(rawVal);
      if (pair) {
        if (pair.password) pushCombo(pair.email, pair.password);
        else {
          paramEmails.push(pair.email);
          pushEmail(pair.email);
        }
      }
    }

    if (paramEmails.length > 0 && paramPasswords.length > 0) {
      const count = Math.min(paramEmails.length, paramPasswords.length);
      for (let i = 0; i < count; i++) {
        pushCombo(paramEmails[i], paramPasswords[i]);
      }
      if (paramEmails.length === 1 && paramPasswords.length > 1) {
        for (let i = 1; i < paramPasswords.length; i++) {
          pushCombo(paramEmails[0], paramPasswords[i]);
        }
      }
    }

    const freeTexts = [root.deliveryContent, root.deliveryInfo]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.trim());

    for (const block of freeTexts) {
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const lineEmails = [];
      const linePasswords = [];
      for (const line of lines) {
        const emMatch = line.match(U7_EMAIL_LABEL_LINE_RE);
        if (emMatch) {
          const val = emMatch[1].trim();
          const pair = u7SplitEmailPassPair(val);
          if (pair && pair.password) pushCombo(pair.email, pair.password);
          else if (u7IsValidEmail(val)) {
            lineEmails.push(u7CleanToken(val));
            pushEmail(val);
          } else {
            pushInvalid(val);
          }
          continue;
        }
        const pwMatch = line.match(U7_PASS_LABEL_LINE_RE);
        if (pwMatch) {
          const tok = pwMatch[1].trim().split(/\s+/)[0] || '';
          if (tok && u7LooksLikePassword(tok, new Set())) {
            linePasswords.push(tok);
            pushPass(tok);
          }
          continue;
        }
        const pair = u7SplitEmailPassPair(line);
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

    return {
      checkoutCombos,
      extraEmails,
      extraPasswords,
      invalidLogins
    };
  }

  function parseU7buyChatMessage(text, ignoredTokens) {
    const combos = [];
    const emails = [];
    const passwords = [];
    const invalidLogins = [];
    if (typeof text !== 'string' || !text.trim()) {
      return { combos, emails, passwords, invalidLogins };
    }

    const rawTrimmed = text.trim();
    if (U7_OTP_ONLY_RE.test(rawTrimmed)) {
      return { combos, emails, passwords, invalidLogins };
    }

    const ignoredSet = new Set();
    if (ignoredTokens) {
      for (const tok of ignoredTokens) {
        if (typeof tok === 'string' && tok.trim()) {
          ignoredSet.add(tok.trim().toLowerCase());
        }
      }
    }

    const cleaned = rawTrimmed.replace(U7_URL_RE, ' ').replace(U7_PRICE_RE, ' ');
    const seenCombo = new Set();
    const seenEmail = new Set();
    const seenPass = new Set();
    const seenInvalid = new Set();

    const pushCombo = (email, password) => {
      const e = u7CleanToken(email);
      const p = String(password || '').trim();
      if (!u7IsValidEmail(e) || !p) return;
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
      const e = u7CleanToken(email);
      if (!u7IsValidEmail(e)) return;
      if (!seenEmail.has(e.toLowerCase())) {
        seenEmail.add(e.toLowerCase());
        emails.push(e);
      }
    };

    const pushPass = (pass) => {
      const p = String(pass || '').trim();
      if (!u7LooksLikePassword(p, ignoredSet)) return;
      if (!seenPass.has(p)) {
        seenPass.add(p);
        passwords.push(p);
      }
    };

    const pushInvalid = (val) => {
      const v = u7CleanToken(val);
      if (!v || v.length < 3 || v.length > 80 || /\s/.test(v)) return;
      if (u7IsValidEmail(v) || U7_FILLER_WORDS.has(v.toLowerCase())) return;
      if (!seenInvalid.has(v.toLowerCase())) {
        seenInvalid.add(v.toLowerCase());
        invalidLogins.push(v);
      }
    };

    const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const pendingEmails = [];
    const pendingPasses = [];

    for (const line of lines) {
      // Split inline "email: a@b.com password: xyz" onto separate checks
      const inlinePw = line.match(/\b(?:pass(?:word)?|pwd|парол[ьяи]?|пасс)\s*[:=\-–—→]?\s*(\S+)/i);
      const emMatches = (line.match(U7_EMAIL_RE) || []).filter((m) => u7IsValidEmail(m));

      if (emMatches.length > 0 && inlinePw) {
        const pwCandidate = inlinePw[1].trim();
        if (u7LooksLikePassword(pwCandidate, ignoredSet)) {
          pushCombo(emMatches[0], pwCandidate);
          continue;
        }
      }

      const emLabel = line.match(U7_EMAIL_LABEL_LINE_RE);
      if (emLabel) {
        const val = emLabel[1].trim();
        const pair = u7SplitEmailPassPair(val);
        if (pair && pair.password && u7LooksLikePassword(pair.password, ignoredSet)) {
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

      const pwLabel = line.match(U7_PASS_LABEL_LINE_RE);
      if (pwLabel) {
        const tok = pwLabel[1].trim().split(/\s+/)[0] || '';
        if (tok && u7LooksLikePassword(tok, ignoredSet)) {
          pendingPasses.push(tok);
          pushPass(tok);
        }
        continue;
      }

      if (emMatches.length > 0) {
        const pair = u7SplitEmailPassPair(line);
        if (pair && pair.password && u7LooksLikePassword(pair.password, ignoredSet)) {
          pushCombo(pair.email, pair.password);
        } else {
          for (const em of emMatches) {
            pendingEmails.push(u7CleanToken(em));
            pushEmail(em);
          }
        }
        continue;
      }

      // Single standalone password token (no spaces)
      const tokens = line.split(/\s+/).filter(Boolean);
      if (tokens.length === 1 && u7LooksLikePassword(tokens[0], ignoredSet) && !/^[a-z]{1,8}$/i.test(tokens[0])) {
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
  // === U7BUY_PARSER_END ===

  const state = {
    accessToken: null,
    refreshToken: null,
    clientId: U7BUY_DEFAULT_CLIENT_ID,
    sellerId: null,
    sellerChatUid: null,
    talkjsToken: null,
    talkjsTokenExp: null,
    orderChatMap: new Map(),
    lastPublishedSessionKey: '',
    memberInfoFetchInFlight: null
  };

  function readCookie(name) {
    try {
      const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
      return m ? decodeURIComponent(m[1]).trim() : null;
    } catch {
      return null;
    }
  }

  function cleanAccessToken(raw) {
    if (typeof raw !== 'string') return null;
    const clean = raw.replace(/^Bearer\s+/i, '').trim();
    return clean || null;
  }

  // U7BUY keeps the sign-in it really uses inside one JSON cookie. The older accessToken cookie can stay
  // behind for weeks with a token U7BUY no longer accepts, so it only counts when the new one is missing.
  function readU7Config() {
    try {
      const parsed = JSON.parse(readCookie('u7CookieConfig') || 'null');
      const config = parsed?.state && typeof parsed.state === 'object' ? parsed.state : parsed;
      return config && typeof config === 'object' ? config : null;
    } catch {
      return null;
    }
  }

  function syncCookiesIntoState() {
    const config = readU7Config();
    if (config && !config.accessToken) {
      // Signed out: do not go on with the sign-in from before.
      state.accessToken = null;
      state.refreshToken = null;
      return false;
    }
    const at = config
      ? cleanAccessToken(config.accessToken)
      : state.accessToken || cleanAccessToken(readCookie('accessToken'));
    const rt = config ? config.refreshToken : readCookie('refreshToken');
    let changed = false;
    if (at && at !== state.accessToken) {
      state.accessToken = at;
      changed = true;
    }
    if (rt && rt !== state.refreshToken) {
      state.refreshToken = rt;
      changed = true;
    }
    return changed;
  }

  function getSessionSnapshot() {
    syncCookiesIntoState();
    return {
      accessToken: state.accessToken,
      refreshToken: state.refreshToken,
      clientId: state.clientId || U7BUY_DEFAULT_CLIENT_ID,
      sellerId: state.sellerId,
      sellerChatUid: state.sellerChatUid,
      talkjsToken: state.talkjsToken,
      talkjsTokenExp: state.talkjsTokenExp
    };
  }

  function emitSessionCaptured(force = false) {
    const snap = getSessionSnapshot();
    if (!snap.accessToken && !snap.talkjsToken) return;
    const key = [
      snap.accessToken || '',
      snap.clientId || '',
      snap.sellerId || '',
      snap.sellerChatUid || '',
      snap.talkjsToken || ''
    ].join('|');
    if (!force && key === state.lastPublishedSessionKey) return;
    state.lastPublishedSessionKey = key;
    window.postMessage({ source: 'U7BUY_SESSION_CAPTURED', session: snap }, window.location.origin);
  }

  function recordTalkjsToken(token) {
    if (typeof token !== 'string') return false;
    const clean = token.trim();
    if (!clean || clean.split('.').length < 3) return false;
    const payload = decodeTalkjsJwtPayload(clean);
    if (payload?.iss && payload.iss !== U7BUY_TALKJS_APP_ID) return false;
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

  function isBotSelfText(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    return U7BUY_BOT_SELF_PREFIXES.some((prefix) => t.startsWith(prefix));
  }

  function normalizeTalkjsMessage(msg, fallbackConvId) {
    if (!msg || typeof msg !== 'object') return null;
    const type = String(msg.type || 'UserMessage');
    if (type !== 'UserMessage') return null;
    if (msg.custom && typeof msg.custom === 'object' && msg.custom.type === 'u7-chat-card') {
      return null;
    }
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
    const sellerUid = state.sellerChatUid || decodeTalkjsJwtPayload(state.talkjsToken)?.sub || null;
    const isSelf =
      (sellerUid && senderId === String(sellerUid)) ||
      isBotSelfText(text);
    const rawCreated = Number(msg.createdAt);
    const createdAtMs =
      Number.isFinite(rawCreated) && rawCreated > 0
        ? rawCreated < 1e12
          ? rawCreated * 1000
          : rawCreated
        : Date.now();
    return {
      id: String(msg.id || `${convId}:${createdAtMs}:${text.slice(0, 48)}`),
      chatId: convId,
      text,
      senderId,
      senderUsername: typeof senderObj?.name === 'string' ? senderObj.name.trim() : null,
      isFromBuyer: !isSelf,
      createdAtMs
    };
  }

  function attachCachedChatId(order) {
    if (!order || typeof order !== 'object') return order;
    const oid = String(order.orderId || order.id || '').replace(/^u7s/i, '').trim();
    const cachedChatId = oid ? state.orderChatMap.get(oid) : null;
    if (cachedChatId && !order.chatId && !order.conversationId) {
      return { ...order, chatId: cachedChatId };
    }
    return order;
  }

  function inspectApiResponse(urlStr, json) {
    if (!json || typeof json !== 'object' || (json.code && Number(json.code) !== 200)) return;
    try {
      const path = new URL(urlStr, window.location.origin).pathname;

      if (/\/prod-api\/member\/user\/memberInfo$/i.test(path) && json.data && typeof json.data === 'object') {
        const sid = json.data.id || json.data.sellerId || json.data.memberId;
        const cid = json.data.chatUid || json.data.uid;
        let changed = false;
        if (sid !== undefined && sid !== null && String(sid).trim() !== state.sellerId) {
          state.sellerId = String(sid).trim();
          changed = true;
        }
        if (cid !== undefined && cid !== null && String(cid).trim() !== state.sellerChatUid) {
          state.sellerChatUid = String(cid).trim();
          changed = true;
        }
        if (changed) emitSessionCaptured(true);
        return;
      }

      if (/\/prod-api\/member\/chat\/createConversation$/i.test(path)) {
        const convId =
          typeof json.data === 'string'
            ? json.data.trim()
            : typeof json.data?.conversationId === 'string'
              ? json.data.conversationId.trim()
              : '';
        if (convId) {
          const orderParam = new URLSearchParams(window.location.search).get('orderId');
          if (orderParam) state.orderChatMap.set(String(orderParam).replace(/^u7s/i, '').trim(), convId);
        }
        return;
      }

      if (/\/prod-api\/api\/order\/seller\/(?:list|dispute\/list)$/i.test(path)) {
        const rows = Array.isArray(json.data?.rows)
          ? json.data.rows
          : Array.isArray(json.rows)
            ? json.rows
            : [];
        const filteredRows = rows.filter((o) => !isUnpaidGhostU7buyOrder(o));
        if (filteredRows.length > 0) {
          window.postMessage(
            {
              source: 'U7BUY_ORDERS_CAPTURED',
              orders: filteredRows.map(attachCachedChatId),
              force: false
            },
            window.location.origin
          );
        }
        return;
      }

      if (/\/prod-api\/api\/order\/seller\/detail\/[^/]+$/i.test(path) && json.data && typeof json.data === 'object') {
        if (!isUnpaidGhostU7buyOrder(json.data)) {
          window.postMessage(
            {
              source: 'U7BUY_ORDERS_CAPTURED',
              orders: [attachCachedChatId(json.data)],
              force: false
            },
            window.location.origin
          );
        }
      }
    } catch {}
  }

  function captureRequestHeaders(headersObj) {
    if (!headersObj) return;
    let changed = false;
    try {
      const readHeader = (name) => {
        if (typeof headersObj.get === 'function') return headersObj.get(name);
        if (Array.isArray(headersObj)) {
          const found = headersObj.find(([k]) => String(k).toLowerCase() === name.toLowerCase());
          return found ? found[1] : null;
        }
        if (typeof headersObj === 'object') {
          const key = Object.keys(headersObj).find((k) => k.toLowerCase() === name.toLowerCase());
          return key ? headersObj[key] : null;
        }
        return null;
      };
      const auth = cleanAccessToken(readHeader('authorization'));
      const cid = readHeader('clientid');
      if (auth && auth !== state.accessToken) {
        state.accessToken = auth;
        changed = true;
      }
      if (cid && String(cid).trim() && String(cid).trim() !== state.clientId) {
        state.clientId = String(cid).trim();
        changed = true;
      }
    } catch {}
    if (changed) emitSessionCaptured(false);
  }

  // Save native WebSocket before wrapping so our RPC helper never double-hooks.
  const NativeWebSocket = window.WebSocket;
  const nativeFetch = window.fetch.bind(window);

  // Hook window.fetch
  window.fetch = function (input, init) {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    const isU7Api = typeof urlStr === 'string' && urlStr.includes('/prod-api/');
    if (isU7Api) {
      if (init?.headers) captureRequestHeaders(init.headers);
      else if (input?.headers) captureRequestHeaders(input.headers);
    }
    const promise = nativeFetch(input, init);
    if (isU7Api) {
      promise
        .then((res) => {
          if (res && res.ok) {
            res
              .clone()
              .json()
              .then((json) => inspectApiResponse(urlStr, json))
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
    return promise;
  };

  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__u7Url = typeof url === 'string' ? url : String(url || '');
    this.__u7IsApi = this.__u7Url.includes('/prod-api/');
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.__u7IsApi && name) {
      const low = String(name).toLowerCase();
      if (low === 'authorization') {
        const clean = cleanAccessToken(value);
        if (clean && clean !== state.accessToken) {
          state.accessToken = clean;
          emitSessionCaptured(false);
        }
      } else if (low === 'clientid' && value) {
        const cleanCid = String(value).trim();
        if (cleanCid && cleanCid !== state.clientId) {
          state.clientId = cleanCid;
          emitSessionCaptured(false);
        }
      }
    }
    return origSetRequestHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    if (this.__u7IsApi) {
      const reqUrl = this.__u7Url;
      this.addEventListener('load', () => {
        try {
          if (this.status >= 200 && this.status < 300 && this.responseText) {
            const parsed = JSON.parse(this.responseText);
            inspectApiResponse(reqUrl, parsed);
          }
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // Hook window.WebSocket for TalkJS JWT & live incoming buyer messages
  function WrappedWebSocket(url, protocols) {
    const ws = protocols !== undefined
      ? new NativeWebSocket(url, protocols)
      : new NativeWebSocket(url);
    const urlStr = typeof url === 'string' ? url : String(url || '');
    if (urlStr.includes('realtime.talkjs.com')) {
      const origWsSend = ws.send.bind(ws);
      ws.send = function (data) {
        try {
          if (typeof data === 'string' && data.startsWith('[')) {
            const frame = JSON.parse(data);
            if (
              Array.isArray(frame) &&
              frame.length >= 4 &&
              frame[1] === 'POST' &&
              frame[2] === '/session/renew' &&
              frame[3] &&
              typeof frame[3].token === 'string'
            ) {
              recordTalkjsToken(frame[3].token);
            }
          }
        } catch {}
        return origWsSend(data);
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
                { source: 'U7BUY_LIVE_CHAT_MESSAGE', message: norm },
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

  function scanTalkjsIframes() {
    try {
      const frames = document.querySelectorAll('iframe[src*="talkjs.com"]');
      for (const f of frames) {
        const src = f.getAttribute('src') || '';
        const u = new URL(src, window.location.origin);
        const tok = u.searchParams.get('authToken');
        if (tok) recordTalkjsToken(tok);
      }
    } catch {}
  }

  let iframeScanTimer = null;
  function scheduleIframeScan() {
    if (iframeScanTimer) return;
    iframeScanTimer = setTimeout(() => {
      iframeScanTimer = null;
      scanTalkjsIframes();
    }, 600);
  }

  if (document.documentElement) {
    new MutationObserver(scheduleIframeScan).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src']
    });
  }
  scanTalkjsIframes();
  syncCookiesIntoState();
  setTimeout(() => {
    scanTalkjsIframes();
    emitSessionCaptured(false);
  }, 1500);

  async function u7buyFetch(path, init = {}) {
    syncCookiesIntoState();
    const url = path.startsWith('http')
      ? path
      : `${U7BUY_API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Language': 'en',
      'Content-Currency': 'USD',
      clientid: state.clientId || U7BUY_DEFAULT_CLIENT_ID,
      ...(init.headers || {})
    };
    if (!state.accessToken) {
      return { ok: false, status: 401, data: null, error: 'Sign in on u7buy.com first.' };
    }
    headers.Authorization = `Bearer ${state.accessToken}`;
    if (init.body && !headers['Content-Type'] && !(init.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await nativeFetch(url, {
      ...init,
      headers,
      credentials: 'include'
    });
    const text = await resp.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, status: resp.status, data: null, error: `Non-JSON response (HTTP ${resp.status})` };
    }
    // Lists come back with code 0 or none at all, which U7BUY's own site also takes as success.
    if (!resp.ok || (json?.code && Number(json.code) !== 200)) {
      const message = json?.msg || json?.message || `U7BUY API error (HTTP ${resp.status})`;
      const rejected = [401, 403].includes(resp.status) || [401, 403].includes(Number(json?.code)) || /log ?in|token|unauth|expired|无效|过期|登录/i.test(String(message));
      return {
        ok: false,
        status: resp.status,
        data: null,
        // U7BUY puts the token itself in this message, so it is never shown.
        error: rejected ? 'U7BUY no longer accepts this sign-in. Refresh the U7BUY page, sign in again if it asks, then press Sync U7BUY.' : message
      };
    }
    return {
      ok: true,
      status: resp.status,
      // Lists keep their rows next to data, not inside it.
      data: Array.isArray(json?.rows) ? json : json && 'data' in json ? json.data : json,
      raw: json,
      error: null
    };
  }

  async function ensureMemberInfo() {
    if (state.sellerId && state.sellerChatUid) return;
    if (state.memberInfoFetchInFlight) return state.memberInfoFetchInFlight;
    state.memberInfoFetchInFlight = (async () => {
      const res = await u7buyFetch('/member/user/memberInfo', { method: 'GET' });
      if (res.ok && res.data && typeof res.data === 'object') {
        const sid = res.data.id || res.data.sellerId || res.data.memberId;
        const cid = res.data.chatUid || res.data.uid;
        if (sid !== undefined && sid !== null) state.sellerId = String(sid).trim();
        if (cid !== undefined && cid !== null) state.sellerChatUid = String(cid).trim();
        emitSessionCaptured(true);
      }
    })().finally(() => {
      state.memberInfoFetchInFlight = null;
    });
    return state.memberInfoFetchInFlight;
  }

  function openTalkjsRpc(token, sellerChatUid, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const cleanToken = String(token || '').trim();
      if (!cleanToken) {
        reject(new Error('Missing TalkJS token. Open a U7BUY order chat once first.'));
        return;
      }
      const uid = String(sellerChatUid || decodeTalkjsJwtPayload(cleanToken)?.sub || '').trim();
      const randId = String(Math.floor(100000000 + Math.random() * 900000000));
      const wsUrl = `${TALKJS_WS_HOST}/v1/${U7BUY_TALKJS_APP_ID}/realtime/${encodeURIComponent(uid)}?talkjs-client-build=standalone&talkjs-core=1.12.1&talkjs-client-id=${randId}&talkjs-time=${Date.now()}`;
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
        try {
          ws.close();
        } catch {}
      };

      const request = (method, path, data = {}, headers = {}) => {
        if (closed || ws.readyState !== NativeWebSocket.OPEN) {
          return Promise.reject(new Error('TalkJS WebSocket is not open'));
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
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!Array.isArray(frame) || frame.length < 2) return;
        const [frameId, second, payload] = frame;
        if (second === 'PUBLISH') {
          if (!closed && ws.readyState === NativeWebSocket.OPEN) {
            try {
              ws.send(JSON.stringify([frameId, 'ACK']));
            } catch {}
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
        reject(new Error('Timed out connecting to TalkJS realtime WebSocket'));
      }, timeoutMs);

      ws.addEventListener('open', async () => {
        clearTimeout(openTimer);
        try {
          const authRes = await request('POST', '/session/renew', { token: cleanToken }, {});
          if (authRes.status < 200 || authRes.status >= 300) {
            throw new Error(`TalkJS session auth failed (status ${authRes.status})`);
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
        reject(new Error('Could not connect to TalkJS realtime WebSocket'));
      }, { once: true });
    });
  }

  async function resolveConversationId(orderId, orderDetail, chatIdHint) {
    if (chatIdHint && String(chatIdHint).trim()) return String(chatIdHint).trim();
    const cleanId = String(orderId || '').replace(/^u7s/i, '').trim();
    if (cleanId && state.orderChatMap.has(cleanId)) return state.orderChatMap.get(cleanId);
    const buyerMemberId = orderDetail?.memberId;
    if (!cleanId || !buyerMemberId) return null;
    const convRes = await u7buyFetch('/member/chat/createConversation', {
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
    if (convId) state.orderChatMap.set(cleanId, convId);
    return convId || null;
  }

  function postResult(source, requestId, payload) {
    window.postMessage({ source, requestId, payload }, window.location.origin);
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || typeof msg.source !== 'string') return;
    const requestId = msg.requestId;

    if (msg.source === 'U7BUY_GET_SESSION_SNAPSHOT') {
      try {
        scanTalkjsIframes();
        syncCookiesIntoState();
        if (state.accessToken) await ensureMemberInfo();
        postResult('U7BUY_SESSION_SNAPSHOT_RESULT', requestId, {
          ok: true,
          ...getSessionSnapshot()
        });
      } catch (err) {
        postResult('U7BUY_SESSION_SNAPSHOT_RESULT', requestId, {
          ok: false,
          error: err?.message || 'Failed to read U7BUY session snapshot.',
          ...getSessionSnapshot()
        });
      }
      return;
    }

    if (msg.source === 'U7BUY_SYNC_ORDERS_NOW') {
      try {
        await ensureMemberInfo();
        const [listRes, disputeRes] = await Promise.all([
          u7buyFetch('/api/order/seller/list?pageNum=1&pageSize=50', { method: 'GET' }),
          u7buyFetch('/api/order/seller/dispute/list?pageNum=1&pageSize=30', { method: 'GET' })
        ]);
        const byId = new Map();
        const listRows = Array.isArray(listRes.data?.rows) ? listRes.data.rows : [];
        const dispRows = Array.isArray(disputeRes.data?.rows) ? disputeRes.data.rows : [];
        for (const r of [...dispRows, ...listRows]) {
          if (isUnpaidGhostU7buyOrder(r)) continue;
          const id = String(r?.orderId || r?.id || '').replace(/^u7s/i, '').trim();
          if (id && !byId.has(id)) byId.set(id, attachCachedChatId(r));
        }
        const orders = Array.from(byId.values());
        if (orders.length > 0) {
          window.postMessage(
            { source: 'U7BUY_ORDERS_CAPTURED', orders, force: true },
            window.location.origin
          );
        }
        postResult('U7BUY_SYNC_ORDERS_RESULT', requestId, {
          ok: listRes.ok || disputeRes.ok,
          ordersFound: orders.length,
          orders,
          error: !listRes.ok && !disputeRes.ok ? (listRes.error || disputeRes.error) : undefined
        });
      } catch (err) {
        postResult('U7BUY_SYNC_ORDERS_RESULT', requestId, {
          ok: false,
          ordersFound: 0,
          error: err?.message || 'Failed to sync U7BUY orders.'
        });
      }
      return;
    }

    if (msg.source === 'U7BUY_POLL_RECENT_ORDERS') {
      try {
        const listRes = await u7buyFetch('/api/order/seller/list?pageNum=1&pageSize=20', { method: 'GET' });
        const rows = Array.isArray(listRes.data?.rows)
          ? listRes.data.rows.filter((o) => !isUnpaidGhostU7buyOrder(o)).map(attachCachedChatId)
          : [];
        if (rows.length > 0) {
          window.postMessage(
            { source: 'U7BUY_ORDERS_CAPTURED', orders: rows, force: false },
            window.location.origin
          );
        }
        postResult('U7BUY_POLL_RECENT_ORDERS_RESULT', requestId, {
          ok: listRes.ok,
          count: rows.length
        });
      } catch {
        postResult('U7BUY_POLL_RECENT_ORDERS_RESULT', requestId, { ok: false, count: 0 });
      }
      return;
    }

    if (msg.source === 'U7BUY_EXTRACT_ORDER_CONTEXT') {
      try {
        scanTalkjsIframes();
        await ensureMemberInfo();
        const rawOrderId =
          msg.orderId ||
          new URLSearchParams(window.location.search).get('orderId') ||
          '';
        const orderId = String(rawOrderId).replace(/^u7s/i, '').trim();
        if (!orderId) {
          postResult('U7BUY_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
            error: 'Missing U7BUY order ID.'
          });
          return;
        }

        const detailRes = await u7buyFetch(`/api/order/seller/detail/${encodeURIComponent(orderId)}`, {
          method: 'GET'
        });
        if (!detailRes.ok || !detailRes.data) {
          postResult('U7BUY_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
            error: detailRes.error || 'Could not load U7BUY order detail.'
          });
          return;
        }
        let detail = detailRes.data;
        const buyerUsername = String(detail.memberName || msg.buyerUsernameHint || '').trim() || orderId;
        const buyerExternalId = detail.memberId !== undefined && detail.memberId !== null ? String(detail.memberId).trim() : null;

        if (!state.talkjsToken && typeof msg.fallbackTalkjsToken === 'string' && msg.fallbackTalkjsToken.trim()) {
          recordTalkjsToken(msg.fallbackTalkjsToken);
        }
        const effectiveTalkjsToken = state.talkjsToken || (typeof msg.fallbackTalkjsToken === 'string' ? msg.fallbackTalkjsToken.trim() : '');
        const effectiveSellerUid = state.sellerChatUid || (msg.fallbackSellerChatUid ? String(msg.fallbackSellerChatUid).trim() : '');

        let checkoutCombos = [];
        let extraEmails = [];
        let extraPasswords = [];
        let invalidLogins = [];

        if (Number(detail.viewFlag) !== 2) {
          const deliveryRes = await u7buyFetch(
            `/api/order/seller/delivery/view?orderId=${encodeURIComponent(orderId)}`,
            { method: 'GET' }
          );
          if (deliveryRes.ok && deliveryRes.data) {
            const parsedDeliv = parseU7buyDeliveryParamsToCombos(deliveryRes.data);
            checkoutCombos = parsedDeliv.checkoutCombos;
            extraEmails = parsedDeliv.extraEmails;
            extraPasswords = parsedDeliv.extraPasswords;
            invalidLogins = parsedDeliv.invalidLogins;
          }
        }

        let deliveryStarted = false;
        let deliveryStartError = null;
        if (
          msg.startDelivery === true &&
          Number(detail.orderStatus) === 2 &&
          Number(detail.deliveryFlag ?? 0) !== 1 &&
          Number(detail.payDisputeFlag ?? 0) !== 1 &&
          Number(detail.disputeFlag ?? 0) !== 1 &&
          Number(detail.cancelFlag ?? 0) !== 1
        ) {
          try {
            const startRes = await u7buyFetch('/api/order/seller/delivery/start', {
              method: 'POST',
              body: JSON.stringify({ orderId })
            });
            if (startRes.ok) {
              deliveryStarted = true;
              detail = { ...detail, orderStatus: 3, orderStatusName: 'Delivering' };
            } else {
              deliveryStartError = startRes.error || 'Could not start delivery.';
            }
          } catch (err) {
            deliveryStartError = err?.message || 'Could not start delivery.';
          }
        }

        const conversationId = await resolveConversationId(orderId, detail, msg.chatId);
        const chatCombos = [];
        const seenMessageIds = [];
        const ignoredTokens = [buyerUsername, effectiveSellerUid || ''];

        if (effectiveTalkjsToken && conversationId) {
          let rpc = null;
          try {
            rpc = await openTalkjsRpc(effectiveTalkjsToken, effectiveSellerUid, 10000);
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
            const normMsgs = rawMsgs
              .map((m) => normalizeTalkjsMessage(m, conversationId))
              .filter(Boolean)
              .sort((a, b) => a.createdAtMs - b.createdAtMs);
            for (const m of normMsgs) {
              if (m.id) seenMessageIds.push(m.id);
              if (!m.isFromBuyer) continue;
              const parsed = parseU7buyChatMessage(m.text, ignoredTokens);
              for (const c of parsed.combos) chatCombos.push(c);
              for (const e of parsed.emails) {
                if (!extraEmails.includes(e)) extraEmails.push(e);
              }
              for (const p of parsed.passwords) {
                if (!extraPasswords.includes(p)) extraPasswords.push(p);
              }
              for (const inv of parsed.invalidLogins) {
                if (!invalidLogins.includes(inv)) invalidLogins.push(inv);
              }
            }
          } catch {} finally {
            rpc?.close();
          }
        }

        postResult('U7BUY_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
          platform: 'u7buy',
          buyerUsername,
          buyerExternalId,
          chatId: conversationId,
          dealId: orderId,
          deliveryStarted,
          deliveryStartError,
          checkoutCombos,
          chatCombos,
          extraEmails,
          extraPasswords,
          invalidLogins,
          seenMessageIds,
          orderForWebhook: {
            ...detail,
            orderId,
            chatId: conversationId
          }
        });
      } catch (err) {
        postResult('U7BUY_EXTRACT_ORDER_CONTEXT_RESULT', requestId, {
          error: err?.message || 'Could not extract U7BUY order context.'
        });
      }
      return;
    }

    if (msg.source === 'U7BUY_POLL_CHAT_MESSAGES') {
      const chatId = String(msg.chatId || '').trim();
      if (!state.talkjsToken && typeof msg.fallbackTalkjsToken === 'string' && msg.fallbackTalkjsToken.trim()) {
        recordTalkjsToken(msg.fallbackTalkjsToken);
      }
      const effectiveToken = state.talkjsToken || (typeof msg.fallbackTalkjsToken === 'string' ? msg.fallbackTalkjsToken.trim() : '');
      const effectiveSellerUid = state.sellerChatUid || (msg.fallbackSellerChatUid ? String(msg.fallbackSellerChatUid).trim() : '');
      if (!chatId || !effectiveToken) {
        postResult('U7BUY_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: false, messages: [] });
        return;
      }
      let rpc = null;
      try {
        rpc = await openTalkjsRpc(effectiveToken, effectiveSellerUid, 9000);
        const histRes = await rpc.request(
          'GET',
          `/me/conversations/${encodeURIComponent(chatId)}/messages`,
          { limit: 40 }
        );
        if (histRes.status < 200 || histRes.status >= 300) {
          postResult('U7BUY_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: false, messages: [] });
          return;
        }
        const rawMsgs = Array.isArray(histRes.data?.data)
          ? histRes.data.data
          : Array.isArray(histRes.data?.messages)
            ? histRes.data.messages
            : [];
        const messages = rawMsgs
          .map((m) => normalizeTalkjsMessage(m, chatId))
          .filter(Boolean)
          .sort((a, b) => a.createdAtMs - b.createdAtMs)
          .slice(-40);
        postResult('U7BUY_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: true, messages });
      } catch {
        postResult('U7BUY_POLL_CHAT_MESSAGES_RESULT', requestId, { ok: false, messages: [] });
      } finally {
        rpc?.close();
      }
      return;
    }

    if (msg.source === 'U7BUY_SEND_SINGLE_MESSAGE') {
      const chatId = String(msg.chatId || '').trim();
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!chatId || !text) {
        postResult('U7BUY_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: false,
          error: 'Missing chatId or message text.'
        });
        return;
      }
      scanTalkjsIframes();
      if (!state.talkjsToken && typeof msg.fallbackTalkjsToken === 'string' && msg.fallbackTalkjsToken.trim()) {
        recordTalkjsToken(msg.fallbackTalkjsToken);
      }
      const effectiveToken = state.talkjsToken || (typeof msg.fallbackTalkjsToken === 'string' ? msg.fallbackTalkjsToken.trim() : '');
      const effectiveSellerUid = state.sellerChatUid || (msg.fallbackSellerChatUid ? String(msg.fallbackSellerChatUid).trim() : '');
      if (!effectiveToken) {
        postResult('U7BUY_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: false,
          error: 'No TalkJS token captured on this tab yet.'
        });
        return;
      }
      let rpc = null;
      try {
        rpc = await openTalkjsRpc(effectiveToken, effectiveSellerUid, 10000);
        const sendRes = await rpc.request(
          'POST',
          `/conversations/${encodeURIComponent(chatId)}/messages`,
          {
            content: [{ type: 'text', children: [text] }],
            idempotencyKey: generateTalkjsIdempotencyKey()
          }
        );
        if (sendRes.status < 200 || sendRes.status >= 300) {
          const errDetail = [
            sendRes.data?.errorCode,
            sendRes.data?.reasons ? JSON.stringify(sendRes.data.reasons) : null
          ].filter(Boolean).join(': ');
          postResult('U7BUY_SEND_SINGLE_MESSAGE_RESULT', requestId, {
            success: false,
            error: `TalkJS rejected message (status ${sendRes.status}${errDetail ? ` - ${errDetail}` : ''})`
          });
          return;
        }
        const messageId = sendRes.data?.id || sendRes.data?.message?.id || null;
        postResult('U7BUY_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: true,
          messageId
        });
      } catch (err) {
        postResult('U7BUY_SEND_SINGLE_MESSAGE_RESULT', requestId, {
          success: false,
          error: err?.message || 'TalkJS send failed.'
        });
      } finally {
        rpc?.close();
      }
      return;
    }

    if (msg.source === 'U7BUY_OFFERS_ACTION') {
      const action = msg.action;
      const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      try {
        if (action === 'detect') {
          const res = await u7buyFetch('/product/topUp/B2C/supplier/getPageList?pageNum=1&pageSize=100', {
            method: 'GET'
          });
          if (!res.ok) {
            postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { error: res.error || 'Could not load U7BUY offers.' });
            return;
          }
          const rows = Array.isArray(res.data?.rows) ? res.data.rows : [];
          postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { ok: true, rows });
          return;
        }
        if (action === 'onSale') {
          const offerIds = Array.isArray(payload.offerIds)
            ? payload.offerIds.map((id) => String(id).replace(/^u7buy:/i, '').trim()).filter(Boolean)
            : [];
          const onSale = Number(payload.onSale) === 1 ? 1 : 0;
          const res = await u7buyFetch('/product/topUp/B2C/supplier/onSale', {
            method: 'POST',
            body: JSON.stringify({ offerIds, onSale })
          });
          if (!res.ok) {
            postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { error: res.error || 'Failed to update U7BUY offer status.' });
            return;
          }
          postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { ok: true, offerIds, onSale });
          return;
        }
        if (action === 'updateData') {
          const res = await u7buyFetch('/product/topUp/B2C/supplier/updateData', {
            method: 'POST',
            body: JSON.stringify({
              offerId: String(payload.offerId || '').replace(/^u7buy:/i, '').trim(),
              skuId: String(payload.skuId || '').trim(),
              priceUsd: String(payload.priceUsd ?? ''),
              onSale: Number(payload.onSale) === 1 ? 1 : 0,
              inventory: Math.max(0, Math.floor(Number(payload.inventory ?? 0)))
            })
          });
          if (!res.ok) {
            postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { error: res.error || 'Failed to update U7BUY offer data.' });
            return;
          }
          postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { ok: true });
          return;
        }
        postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, { error: 'Unsupported U7BUY offer action.' });
      } catch (err) {
        postResult('U7BUY_OFFERS_ACTION_RESULT', requestId, {
          error: err?.message || 'U7BUY offer request failed.'
        });
      }
    }
  });
})();
