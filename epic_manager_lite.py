import ctypes
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import random
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import unicodedata
import tkinter as tk
from tkinter import font as tkfont, messagebox, ttk
import urllib.error
import urllib.request
import uuid

import psutil
import websocket

from ledger_link import LedgerLink

EmptyWorkingSet = ctypes.windll.psapi.EmptyWorkingSet
OpenProcess = ctypes.windll.kernel32.OpenProcess
CloseHandle = ctypes.windll.kernel32.CloseHandle
PROCESS_SET_QUOTA = 0x0100
PROCESS_QUERY_INFORMATION = 0x0400


class WIN_POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class WIN_RECT(ctypes.Structure):
    _fields_ = [
        ("left", wintypes.LONG),
        ("top", wintypes.LONG),
        ("right", wintypes.LONG),
        ("bottom", wintypes.LONG),
    ]


class WIN_WINDOWPLACEMENT(ctypes.Structure):
    _fields_ = [
        ("length", wintypes.UINT),
        ("flags", wintypes.UINT),
        ("showCmd", wintypes.UINT),
        ("ptMinPosition", WIN_POINT),
        ("ptMaxPosition", WIN_POINT),
        ("rcNormalPosition", WIN_RECT),
    ]

LOCAL_BRIDGE_HOST = "127.0.0.1"
LOCAL_BRIDGE_PORT = int(os.environ.get("EPIC_MANAGER_PORT", "48123"))
LOCAL_BRIDGE_TOKEN = os.environ.get("EPIC_MANAGER_TOKEN", "pk-epic-mgr-local-9f4e2a7c1b8d3e6f")
LEDGER_BASE_URL = os.environ.get("LEDGER_BASE_URL", "https://ledger-one-gules.vercel.app").rstrip("/")
SESSION_META_FILENAME = ".epic_session_meta.json"
SETTINGS_FILE_PATH = os.path.join(
    os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
    "epic_manager_settings.json",
)
DEFAULT_MANAGER_SETTINGS = {
    "manual_login_mode": False,
    "auto_kill_completed": True,
    "auto_minimize_on_wait": True,
    "always_on_top": True,
    "max_active_browsers": 1,
    "use_hardware_gpu": True,
    "close_idle_browsers": True,
}
# Idle browsers are fully closed (0 MB, 0% CPU) instead of being kept suspended.
# 2FA waits are never closed: the emailed code only works on the page that requested it.
IDLE_CLOSE_DELAY_SEC = {
    "AUTHENTICATED": 20.0,
    "WAITING_CREDENTIALS": 120.0,
    "WRONG_EMAIL": 120.0,
    "WRONG_PASSWORD": 120.0,
}
IDLE_CLOSE_POLL_SEC = 5.0
PERF_SETTINGS_VERSION = 2
COMPLETED_REAP_INTERVAL_SEC = 12.0
MANUAL_REAP_GRACE_SEC = 60.0
MAX_AUTO_PW_ATTEMPTS_PER_WAVE = 3
MAX_AUTO_EMAIL_ATTEMPTS_PER_WAVE = 3
LINK_PAGE_RELOAD_SEC = 45.0
LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "epic_manager.log")
_LOG_LOCK = threading.Lock()
# A slow link lets queued buyers use the browser slot after this long, then takes it back.
LINK_SLOT_TURN_SEC = 60.0
# How long Epic gets to answer a submitted 2FA code before it is tried again.
CODE_ANSWER_WAIT_SEC = 45.0
PW_RETRY_COOLDOWNS = (4.5, 8.0, 12.0)
EMAIL_RETRY_COOLDOWN_RANGE = (3.5, 5.5)

RESEND_2FA_MIN_COOLDOWN_SEC = 25.0

MSG_WRONG_EMAIL = (
    "Неверная почта. Пожалуйста, проверьте и отправьте правильную почту от Epic Games."
)
MSG_WRONG_PASSWORD = (
    "Неверный пароль. Пожалуйста, проверьте и отправьте правильный пароль от Epic Games."
)
MSG_NEED_2FA_EMAIL = (
    "Код подтверждения (2FA) от Epic Games отправлен на вашу почту — отправьте 6-значный код в чат, пожалуйста."
)
MSG_INVALID_2FA = (
    "Неверный или устаревший код. Пожалуйста, отправьте новый 6-значный код с почты."
)
MSG_INVALID_2FA_RESENT = (
    "Неверный или устаревший код. Я отправил новый 6-значный код на вашу почту — отправьте его в чат, пожалуйста."
)
MSG_RESENT_2FA = (
    "Отправил новый код подтверждения (2FA) на вашу почту — проверьте также папку «Спам» и отправьте 6-значный код сюда, пожалуйста."
)

MSG_WRONG_EMAIL_EN = (
    "Incorrect email. Please check and send the correct Epic Games email address."
)
MSG_WRONG_PASSWORD_EN = (
    "Incorrect password. Please check and send the correct Epic Games password."
)
MSG_NEED_2FA_EMAIL_EN = (
    "An Epic Games 2FA verification code has been sent to your email — please send the 6-digit code in chat."
)
MSG_INVALID_2FA_EN = (
    "Invalid or expired code. Please send a fresh 6-digit code from your email."
)
MSG_INVALID_2FA_RESENT_EN = (
    "Invalid or expired code. I've sent a new 6-digit code to your email — please send it in chat."
)
MSG_RESENT_2FA_EN = (
    "I've sent a new 2FA verification code to your email — please check your spam folder too and send the 6-digit code here."
)

U7BUY_MESSAGE_TRANSLATIONS = {
    MSG_WRONG_EMAIL: MSG_WRONG_EMAIL_EN,
    MSG_WRONG_PASSWORD: MSG_WRONG_PASSWORD_EN,
    MSG_NEED_2FA_EMAIL: MSG_NEED_2FA_EMAIL_EN,
    MSG_INVALID_2FA: MSG_INVALID_2FA_EN,
    MSG_INVALID_2FA_RESENT: MSG_INVALID_2FA_RESENT_EN,
    MSG_RESENT_2FA: MSG_RESENT_2FA_EN,
}


def normalize_platform(raw):
    p = str(raw or "").strip().lower()
    if p in ("u7buy", "u7"):
        return "u7buy"
    if p in ("gameboost", "gb"):
        return "gameboost"
    return "playerok"

ACTIVE_AUTO_STATES = {
    "STARTING",
    "ENTERING_EMAIL",
    "TRYING_PASSWORD",
    "SWITCHING_2FA_EMAIL",
    "RESENDING_2FA",
    "SUBMITTING_2FA",
    "LINKING_LEDGER",
}

WAIT_POLL_STATES = {
    "WAITING_CREDENTIALS",
    "WRONG_EMAIL",
    "WRONG_PASSWORD",
    "WAITING_2FA_EMAIL",
    "WAITING_2FA_APP",
}

SLEEPABLE_WAIT_STATES = WAIT_POLL_STATES | {"AUTHENTICATED"}

WATCHABLE_STATES = {
    "STARTING",
    "QUEUED",
    "MANUAL_LOGIN",
    "WAITING_CREDENTIALS",
    "ENTERING_EMAIL",
    "WRONG_EMAIL",
    "TRYING_PASSWORD",
    "WRONG_PASSWORD",
    "NEEDS_CAPTCHA",
    "SWITCHING_2FA_EMAIL",
    "RESENDING_2FA",
    "WAITING_2FA_EMAIL",
    "WAITING_2FA_APP",
    "SUBMITTING_2FA",
}

LEDGER_THEME = {
    "bg": "#0b0b0b",
    "card": "#131313",
    "secondary": "#1f1f1f",
    "secondary_hover": "#2a2a2a",
    "border": "#2e2e2e",
    "fg": "#f2f2f2",
    "muted": "#929292",
    "primary": "#c2f433",
    "primary_hover": "#d2fa5e",
    "primary_fg": "#0d0d0d",
    "destructive": "#e64343",
    "negative": "#f75d59",
    "danger_bg": "#261212",
    "danger_border": "#5c2020",
    "amber": "#f9ad26",
    "amber_bg": "#261d0c",
    "amber_border": "#5c4314",
    "info": "#38bdf8",
    "info_bg": "#0f2230",
    "info_border": "#1d4f73",
    "violet": "#c084fc",
}

STATE_LABELS = {
    "MANUAL": ("Manual Browser", "#929292"),
    "MANUAL_LOGIN": ("Manual Login", "#38bdf8"),
    "STARTING": ("Starting Chrome…", "#38bdf8"),
    "QUEUED": ("Queued (Waiting Slot)", "#929292"),
    "WAITING_CREDENTIALS": ("Waiting Credentials", "#c084fc"),
    "ENTERING_EMAIL": ("Entering Email…", "#38bdf8"),
    "WRONG_EMAIL": ("Wrong Email (Asked Buyer)", "#f75d59"),
    "TRYING_PASSWORD": ("Trying Password…", "#38bdf8"),
    "WRONG_PASSWORD": ("Wrong Password (Asked Buyer)", "#f75d59"),
    "NEEDS_CAPTCHA": ("NEEDS CAPTCHA — Solve Manually", "#f9ad26"),
    "SWITCHING_2FA_EMAIL": ("Switching 2FA to Email…", "#38bdf8"),
    "RESENDING_2FA": ("Resending 2FA Code…", "#38bdf8"),
    "WAITING_2FA_EMAIL": ("Waiting Email 2FA Code", "#c084fc"),
    "WAITING_2FA_APP": ("Waiting App 2FA Code", "#f9ad26"),
    "SUBMITTING_2FA": ("Submitting 2FA Code…", "#38bdf8"),
    "LINKING_LEDGER": ("Confirming Ledger Auth…", "#38bdf8"),
    "AUTHENTICATED": ("Authenticated ✓", "#c2f433"),
    "NO_LEDGER_ORDER": ("Auth Pending (Order Not Synced)", "#f9ad26"),
    "AUTH_FAILED": ("Ledger Auth Error — Retry", "#f75d59"),
    "PAUSED": ("Automation Paused", "#929292"),
}

EMAIL_REGEX = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}", re.IGNORECASE)
URL_REGEX = re.compile(r"https?://\S+", re.IGNORECASE)
UUID_REGEX = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE)
PRICE_REGEX = re.compile(r"(?<!\d)\d+(?:[.,]\d+)?\s*(?:₽|руб\.?|rub\b|usd\b|\$)", re.IGNORECASE)
CODE_6_REGEX = re.compile(r"(?<!\d)(\d{6})(?!\d)")
TIME_TOKEN_RE = re.compile(r"^\d{1,2}:\d{2}(?::\d{2})?$")
DATE_TOKEN_RE = re.compile(r"^\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?$")
ASCII_PRINTABLE_RE = re.compile(r"^[\x21-\x7E]+$")
IGNORED_EMAIL_DOMAINS = ("playerok.com", "epicgames.com")

FILLER_WORDS = {
    "привет", "здравствуйте", "здравствуй", "приветствую", "здрасте", "ку", "хай",
    "секунду", "сек", "секундочку", "подожди", "подождите", "жди", "ждите", "сейчас",
    "щас", "ща", "ок", "окей", "ok", "okay", "хорошо", "ладно", "да", "нет", "неа",
    "не", "ага", "угу", "спасибо", "спс", "благодарю", "готово", "сделал", "сделала",
    "отправил", "отправила", "минуту", "минутку", "мин", "момент", "код", "почта",
    "пароль", "майл", "мыло", "логин", "зашел", "зашёл", "выслал", "скинул", "скинула",
    "пришел", "пришёл", "онлайн", "офлайн", "сегодня", "вчера", "заказ", "сделка",
    "оплатил", "оплатила", "оплачен", "поддержка", "пожалуйста", "данные", "получение",
    "hello", "hi", "hey", "wait", "sec", "moment", "yes", "no", "thanks", "thank",
    "done", "ready", "code", "email", "mail", "pass", "password", "please", "pls",
    "online", "offline", "playerok", "fortnite", "vbucks", "epic", "epicgames",
    "authenticate", "login", "order", "today", "yesterday",
}

NON_LOGIN_WORDS = {
    "gmail", "mail", "yandex", "rambler", "outlook", "icloud", "yahoo", "hotmail",
    "inbox", "list", "bk", "check", "sent", "wrong", "invalid", "error", "failed",
    "worked", "working", "problem", "issue", "help", "forgot", "remember", "unknown",
    "empty", "changed", "updated", "steam", "xbox", "psn", "google", "apple",
    "nintendo", "account", "reset", "change", "here", "none", "null",
}

PRODUCT_NOISE_WORDS = {
    "vbucks", "v-bucks", "vbuck", "v-buck", "fortnite", "epicgames", "playstation",
    "psn", "xbox", "nintendo", "steam", "playerok", "battlepass", "iphone", "android",
    "google", "apple", "yandex", "rambler", "outlook", "icloud", "gmail", "mail",
    "telegram", "discord", "support", "admin", "moderator", "account", "login",
    "password", "email", "authenticator", "microsoft", "windows", "samsung",
    "xiaomi", "huawei", "redmi", "poco", "item_paid", "deal_confirmed",
    "deal_completed", "order_paid",
}

MUSTACHE_EVENT_RE = re.compile(r"^\{\{\s*[A-Za-z0-9_.\-]+\s*\}\}$")
SYSTEM_EVENT_PREFIX_RE = re.compile(
    r"^(?:item|deal|order|chat|payment|review|feedback|problem|dispute|arbitrage|obtaining|system|notification|support)_[a-z][a-z_]+$",
    re.IGNORECASE,
)
SYSTEM_EVENT_CODES = {
    "item_paid", "item_sent", "item_confirmed", "item_completed", "item_refunded",
    "item_canceled", "item_cancelled", "item_created", "item_deleted",
    "deal_created", "deal_paid", "deal_sent", "deal_confirmed", "deal_completed",
    "deal_refunded", "deal_canceled", "deal_cancelled", "deal_rolled_back",
    "deal_has_problem", "deal_problem", "deal_dispute",
    "order_paid", "order_created", "order_confirmed", "order_completed",
    "order_refunded", "order_canceled", "order_cancelled",
    "problem_created", "problem_resolved", "review_created", "feedback_created",
    "payment_success", "payment_failed", "arbitrage_started", "arbitrage_resolved",
    "chat_created", "support_joined", "auto_response", "system_message",
}

POST_LOGIN_PROMPT_KINDS = (
    "MFA_SETUP_PROMPT",
    "MFA_CONFIRM_METHODS_PROMPT",
    "LINK_CONSOLE_PROMPT",
    "CONTACT_INFO_PROMPT",
)

SESSION_EXPIRED_ERROR_RE = re.compile(
    r"sign-in\s+session\s+has\s+expired|session\s+has\s+expired|session\s+expired|please\s+sign\s+in\s+again|"
    r"сеанс\s+входа\s+ист[её]к|сессия\s+истекла|войдите\s+снова|войдите\s+повторно",
    re.IGNORECASE,
)

TRANSIENT_EPIC_ERROR_RE = re.compile(
    r"(?:epic\s+games\s+)?services?\s+(?:are\s+|is\s+)?(?:currently\s+|temporarily\s+)?unavailable|"
    r"temporarily\s+unavailable|currently\s+unavailable|service\s+unavailable|service\s+disruption|"
    r"try\s+back\s+later|try\s+again\s+later|please\s+try\s+again\s+later|"
    r"timed\s+out|request\s+timeout|time-out|something\s+went\s+wrong|unexpected\s+error|"
    r"(?:an?\s+)?error\s+(?:has\s+)?occurred|unable\s+to\s+(?:process|complete)|server\s+error|"
    r"network\s+error|connection\s+error|failed\s+to\s+fetch|too\s+many\s+requests|rate\s+limit|"
    r"internal\s+server\s+error|bad\s+gateway|gateway\s+timeout|temporarily\s+down|\b50[234]\b|"
    r"(?:сервисы?|служб[аы])\s+(?:epic\s+games\s+)?(?:временно\s+|сейчас\s+)?недоступн|"
    r"сервис\s+(?:epic\s+games\s+)?(?:временно\s+|сейчас\s+)?недоступен|сейчас\s+недоступн|"
    r"повторите\s+попытку\s+позже|попробуйте\s+позже|не\s+удалось\s+(?:обработать|выполнить)|"
    r"невозможно\s+обработать|произошла\s+ошибка|ошибка\s+сервера|"
    r"время\s+ожидания\s+истекло|превышено\s+время\s+ожидания|что-то\s+пошло\s+не\s+так|"
    r"произошла\s+непредвиденная\s+ошибка|ошибка\s+сети|слишком\s+много\s+запросов",
    re.IGNORECASE,
)


def is_session_expired_error(text):
    return bool(text and SESSION_EXPIRED_ERROR_RE.search(str(text)))


def is_transient_epic_error(text):
    return bool(text and TRANSIENT_EPIC_ERROR_RE.search(str(text)))

KNOWN_EMAIL_DOMAINS = {
    "gmail.com", "mail.ru", "yandex.ru", "ya.ru", "icloud.com", "outlook.com",
    "hotmail.com", "live.com", "rambler.ru", "bk.ru", "inbox.ru", "list.ru",
    "yahoo.com", "proton.me", "protonmail.com",
}
KNOWN_TLDS_SRC = r"(?:com|ru|net|org|ua|by|kz|me|io|co|uk|de|fr|pl|info|xyz|pro|gg|tv|su|biz|eu)"
CYR_TO_LAT_DOMAIN_MAP = str.maketrans(
    "аеосрхукмтАЕОСРХУКМТ",
    "aeocpxykmtAEOCPXYKMT",
)
PASS_CONNECTORS = {
    "мой", "моя", "новый", "новая", "вот", "это", "этот", "эта", "от", "на", "для",
    "поменял", "поменяла", "сменил", "сменила", "такой", "теперь", "правильный",
    "верный", "другой", "тоже", "или", "либо", "попробуй", "попробуйте", "забыл",
    "забыла", "сорри", "сори", "ой", "акка", "аккаунта", "эпика", "почты",
    "is", "my", "new", "the", "here", "try", "or", "now", "changed", "to",
}

EMAIL_LABEL_WORDS_SRC = r"(?:почт[аы]?|майл|мэйл|меил|мэил|мыло|е-?м[еэ]йл|и-?м[еэ]йл|e-?mail|mail|логин|лог|login)"
PASS_LABEL_WORDS_SRC = r"(?:парол[ьяи]?|пасс?ворд|pass(?:word)?|pwd|пасс+|пас|parol)"
PASS_PREPOSITION_SRC = r"(?:\s+(?:от|для|for)\s+(?:почт[аы]?|майл[а]?|акк(?:аунт)?[а]?|эпик[а]?|e-?mail|mail|epic))?"
_ANY_LABEL_SRC = rf"(?:{EMAIL_LABEL_WORDS_SRC}|{PASS_LABEL_WORDS_SRC})"

PASS_LABEL_RE = re.compile(
    rf"^({PASS_LABEL_WORDS_SRC})({PASS_PREPOSITION_SRC})(?:\s*([:=\-–—−―→]|->)\s*|\s+)(.+)$",
    re.IGNORECASE,
)
EMAIL_LABEL_RE = re.compile(
    rf"^({EMAIL_LABEL_WORDS_SRC})(?:\s*([:=\-–—−―→]|->)\s*|\s+)(.+)$",
    re.IGNORECASE,
)
LABEL_ONLY_EMAIL_RE = re.compile(
    rf"^(?:{EMAIL_LABEL_WORDS_SRC})\s*(?:[:=\-–—−―→]|->)?\s*$",
    re.IGNORECASE,
)
LABEL_ONLY_PASS_RE = re.compile(
    rf"^(?:{PASS_LABEL_WORDS_SRC}){PASS_PREPOSITION_SRC}\s*(?:[:=\-–—−―→]|->)?\s*$",
    re.IGNORECASE,
)
INLINE_PASS_AFTER_EMAIL_RE = re.compile(
    rf"(?:^|[\s:;|\-,/])({PASS_LABEL_WORDS_SRC}){PASS_PREPOSITION_SRC}(?:\s*([:=\-–—−―→]|->)\s*|\s+)(\S+)",
    re.IGNORECASE,
)
_SPLIT_EXPLICIT_INLINE_RE = re.compile(
    rf"(\S)([\s;,|]+|/\s*)({_ANY_LABEL_SRC}{PASS_PREPOSITION_SRC}\s*(?:[:=\-–—−―→]|->))",
    re.IGNORECASE,
)
_SPLIT_SPACE_INLINE_RE = re.compile(
    rf"(\S)([\s;,|]+)({_ANY_LABEL_SRC})(?=\s+\S)",
    re.IGNORECASE,
)
_SPACED_AT_EMAIL_RE = re.compile(
    r"\b([A-Za-z0-9._%+\-]+)([ \t]*)@([ \t]*)([A-Za-z0-9.\-]+\.[A-Za-z]{2,})\b"
)
_CYR_DOMAIN_RE = re.compile(
    r"([A-Za-z0-9._%+\-]+)@([A-Za-z0-9аеосрхукмтАЕОСРХУКМТ.\-]+\.[A-Za-zаеосрхукмтАЕОСРХУКМТ]{2,})"
)
_COMMA_TLD_RE = re.compile(
    rf"@([A-Za-z0-9\-]+),({KNOWN_TLDS_SRC})(?=$|[\s,;:.!?()\[\]<>\"'])",
    re.IGNORECASE,
)
_SPACED_DOT_TLD_RE = re.compile(
    rf"@([A-Za-z0-9\-]+)[ \t]*\.[ \t]*({KNOWN_TLDS_SRC})(?=$|[\s,;:.!?()\[\]<>\"'])",
    re.IGNORECASE,
)
_GLUED_PASS_RE = re.compile(r"(^|.)((?:парол[ьяи]?|пасс+|пас))(?=[A-Za-z0-9!@#$%^&*_])", re.IGNORECASE)
_GLUED_EMAIL_RE = re.compile(r"(^|.)((?:почт[аы]?|майл|мэйл|меил|мэил|мыло|логин))(?=[A-Za-z0-9_])", re.IGNORECASE)
_PREPOSITION_BEFORE_SPLIT_RE = re.compile(r"(?:^|\s)(?:от|для|for|from)$", re.IGNORECASE)
_PURE_LABEL_TAIL_RE = re.compile(rf"([^\s/:;=,\-]+)\s*$")
_TRAILING_BUBBLE_TIME_RE = re.compile(r"\s+\d{1,2}:\d{2}(?::\d{2})?$")
_BULLET_PREFIX_RE = re.compile(r"^(?:[-•*–—>→]+|\d+[.)])\s+(?=\S)")
_INVALID_LOGIN_CHARS_RE = re.compile(r"^[A-Za-z0-9._%+\-@]+$")


def _strip_balanced_wrappers(raw):
    s = str(raw or "").strip()
    pairs = (("(", ")"), ("[", "]"), ("{", "}"), ("<", ">"), ("«", "»"), ("“", "”"), ("‘", "’"), ('"', '"'), ("'", "'"), ("`", "`"))
    for _ in range(4):
        changed = False
        for op, cl in pairs:
            if len(s) >= 2 and s.startswith(op) and s.endswith(cl):
                s = s[len(op) : len(s) - len(cl)].strip()
                changed = True
        stripped_q = s.strip("`'\"«»“”‘’").strip()
        if stripped_q != s:
            s = stripped_q
            changed = True
        if not changed:
            break
    return s


def _is_system_event_token(raw):
    if not isinstance(raw, str):
        return False
    trimmed = raw.strip()
    if not trimmed:
        return False
    if MUSTACHE_EVENT_RE.fullmatch(trimmed):
        return True
    unwrapped = _strip_balanced_wrappers(trimmed).rstrip(".,!?:;")
    if not unwrapped:
        return False
    low = unwrapped.lower()
    if low in SYSTEM_EVENT_CODES:
        return True
    if SYSTEM_EVENT_PREFIX_RE.fullmatch(low):
        return True
    return False


def _clean_email_token(raw_email):
    return _strip_balanced_wrappers(raw_email).rstrip(".,;:!?)]»>")


def _is_valid_buyer_email(email):
    em = _clean_email_token(email)
    if not em or not EMAIL_REGEX.fullmatch(em):
        return False
    local, _, domain = em.lower().partition("@")
    if local in ("noreply", "no-reply"):
        return False
    for blocked in IGNORED_EMAIL_DOMAINS:
        if domain == blocked or domain.endswith("." + blocked):
            return False
    return True


def load_webhook_secret():
    env_secret = os.environ.get("WEBHOOK_SECRET", "").strip()
    if env_secret:
        return env_secret

    base_dir = os.path.dirname(os.path.abspath(__file__))
    env_path = os.path.join(base_dir, ".env.local")
    if os.path.exists(env_path):
        try:
            with open(env_path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    stripped = line.strip()
                    if stripped.startswith("WEBHOOK_SECRET="):
                        val = stripped.split("=", 1)[1].strip().strip('"').strip("'")
                        if val:
                            return val
        except Exception:
            pass

    bg_path = os.path.join(base_dir, "extension", "background.js")
    if os.path.exists(bg_path):
        try:
            with open(bg_path, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read(8192)
            match = re.search(r"WEBHOOK_SECRET\s*=\s*['\"]([^'\"]+)['\"]", content)
            if match:
                return match.group(1).strip()
        except Exception:
            pass

    return ""


def is_clean_password_token(token, strict_standalone=False, ignored_tokens=None):
    if not isinstance(token, str):
        return False
    if _is_system_event_token(token):
        return False
    t = _strip_balanced_wrappers(token)
    min_len = 6 if strict_standalone else 5
    if len(t) < min_len or len(t) > 96:
        return False
    if any(ch.isspace() for ch in t):
        return False
    if "@" in t and EMAIL_REGEX.search(t):
        return False
    if re.fullmatch(r"\d{6}", t) or re.fullmatch(r"\d+", t):
        return False
    if URL_REGEX.match(t) or UUID_REGEX.match(t):
        return False
    if TIME_TOKEN_RE.fullmatch(t) or DATE_TOKEN_RE.fullmatch(t):
        return False
    if re.search(r"[₽$€]", t) or re.fullmatch(r"\d+(?:[.,]\d+)?(?:руб\.?|rub|usd)", t, re.IGNORECASE):
        return False
    low_clean = t.lower().rstrip(".,!?:;")
    if low_clean in FILLER_WORDS or low_clean in PRODUCT_NOISE_WORDS:
        return False
    if ignored_tokens:
        ignored_low = {str(x).strip().lower() for x in ignored_tokens if x and str(x).strip()}
        if t.lower() in ignored_low or low_clean in ignored_low:
            return False
    if not ASCII_PRINTABLE_RE.fullmatch(t):
        return False
    if strict_standalone:
        has_letter = bool(re.search(r"[A-Za-z]", t))
        has_digit = bool(re.search(r"[0-9]", t))
        has_symbol = bool(re.search(r"[^A-Za-z0-9]", t))
        has_mixed_case = any(c.islower() for c in t) and any(c.isupper() for c in t)
        if not (has_letter and (has_digit or has_symbol or has_mixed_case)):
            return False
    return True


_CODE_LABEL_RE = re.compile(
    r"\b(?:код|вот|это|мой|ваш|the|my|your|is|it'?s|here|code|epic|2fa|otp|pin)\b", re.IGNORECASE
)
_CODE_SEPARATORS = r"[\s.,_\-\u2010-\u2015]"


def _plain_text(text):
    """Full-width digits become normal ones and invisible characters are dropped."""
    return re.sub(r"[\u200b-\u200f\u2060\ufeff]", "", unicodedata.normalize("NFKC", text))


def extract_2fa_code(text):
    if not isinstance(text, str) or not text.strip():
        return None
    text = _plain_text(text)
    # A message that holds nothing but the code, however it is spaced: "12 34 56", "123.456".
    bare = _CODE_LABEL_RE.sub(" ", text).strip(" \t\r\n:;.,!#№*\"'()[]")
    if (
        re.fullmatch(rf"\d(?:{_CODE_SEPARATORS}*\d){{5}}", bare)
        and not DATE_TOKEN_RE.fullmatch(bare)
    ):
        return re.sub(r"\D", "", bare)
    cleaned = URL_REGEX.sub(" ", text)
    cleaned = UUID_REGEX.sub(" ", cleaned)
    cleaned = PRICE_REGEX.sub(" ", cleaned)
    # Two groups of three, but not a slice of a longer number such as a phone number.
    spaced = re.sub(
        r"(?<!\d)(?<!\d[\s\-])(\d{3})\s?[\s\-\u2010-\u2015]\s?(\d{3})(?![\s\-]?\d)", r"\1\2", cleaned
    )
    labelled = re.findall(r"(?:код|code)\D{0,12}?(?<!\d)(\d{6})(?!\d)", spaced, re.IGNORECASE)
    if labelled:
        return labelled[-1]
    matches = CODE_6_REGEX.findall(spaced)
    return matches[-1] if matches else None


_RESEND_2FA_RU_RE = re.compile(
    r"(?:код\s+)?не\s+(?:приш[её]л|приходит|пришло|дош[её]л|получил[аи]?|вижу)"
    r"|ничего\s+не\s+пришл[оа]"
    r"|нет\s+кода|кода\s+нет"
    r"|пусто\s+(?:на\s+почте|в\s+почте)"
    r"|(?:отправ(?:ь|ьте)?|вышл(?:и|ите)|скин(?:ь|ьте)|пришл(?:и|ите)|пошл(?:и|ите))\s+(?:код\s+)?(?:ещ[её]\s+раз|повторно|заново|снова|новый(?:\s+код)?)"
    r"|переотправ"
    r"|перешл(?:и|ите)\s+код"
    r"|повтор(?:и|ите)(?:\s+отправку|\s+код)?"
    r"|(?:можно\s+)?(?:новый|другой)\s+код"
    r"|(?:можно\s+|давай\s+)?ещ[её]\s+раз(?:\s+код)?"
    r"|повторно(?:\s+код)?",
    re.IGNORECASE,
)
_RESEND_2FA_EN_RE = re.compile(
    r"\bresend\b"
    r"|send\s+(?:it\s+|the\s+code\s+|a\s+code\s+|code\s+)?(?:again|another|new)"
    r"|new\s+code"
    r"|didn'?t\s+(?:receive|get)"
    r"|did\s+not\s+(?:receive|get)"
    r"|not\s+received"
    r"|never\s+(?:came|arrived|got)"
    r"|nothing\s+(?:came|arrived)"
    r"|no\s+code",
    re.IGNORECASE,
)


def is_2fa_resend_request(text):
    if not isinstance(text, str):
        return False
    cleaned = text.strip()
    if not cleaned:
        return False
    if extract_2fa_code(cleaned) is not None:
        return False
    if EMAIL_REGEX.search(cleaned):
        return False
    return bool(_RESEND_2FA_RU_RE.search(cleaned) or _RESEND_2FA_EN_RE.search(cleaned))


def _is_usable_labeled_password(cand, ignored_tokens=None):
    if _is_system_event_token(cand):
        return False
    c = _strip_balanced_wrappers(cand)
    if len(c) < 4 or len(c) > 96 or any(ch.isspace() for ch in c):
        return False
    if EMAIL_REGEX.fullmatch(c):
        return False
    if URL_REGEX.match(c) or UUID_REGEX.match(c):
        return False
    if TIME_TOKEN_RE.fullmatch(c) or DATE_TOKEN_RE.fullmatch(c):
        return False
    if re.search(r"[₽$€]", c) or re.fullmatch(r"\d+(?:[.,]\d+)?(?:руб\.?|rub|usd)", c, re.IGNORECASE):
        return False
    if not ASCII_PRINTABLE_RE.fullmatch(c):
        return False
    low = c.lower().rstrip(".,!?:;")
    if low in FILLER_WORDS or low in NON_LOGIN_WORDS:
        return False
    if ignored_tokens:
        ignored_low = {str(x).strip().lower() for x in ignored_tokens if x and str(x).strip()}
        if low in ignored_low:
            return False
    return True


def _extract_invalid_login_candidate(raw_rest, label_word, has_explicit_sep, ignored_tokens=None):
    trimmed = str(raw_rest or "").strip()
    if not trimmed:
        return None
    words = trimmed.split()
    if not has_explicit_sep and len(words) > 2:
        return None
    tok = _strip_balanced_wrappers(words[0]).rstrip(".,;:!?)")
    if len(words) > 3 and not re.search(r"[@\d]", tok):
        return None
    if len(tok) < 3 or len(tok) > 96:
        return None
    if _is_valid_buyer_email(tok):
        return None
    if re.search(r"@(?:.*\.)?(?:playerok\.com|epicgames\.com)$", tok, re.IGNORECASE) or re.match(
        r"^(?:noreply|no-reply)@", tok, re.IGNORECASE
    ):
        return None
    if not _INVALID_LOGIN_CHARS_RE.fullmatch(tok) or not re.search(r"[A-Za-z]", tok):
        return None
    if URL_REGEX.match(tok) or UUID_REGEX.match(tok):
        return None
    if TIME_TOKEN_RE.fullmatch(tok) or DATE_TOKEN_RE.fullmatch(tok):
        return None
    low = tok.lower()
    if low in FILLER_WORDS or low in NON_LOGIN_WORDS:
        return None
    if not has_explicit_sep and ignored_tokens:
        ignored_low = {str(x).strip().lower() for x in ignored_tokens if x and str(x).strip()}
        if low in ignored_low:
            return None
    if not has_explicit_sep and re.fullmatch(r"e-?mail|mail|login", str(label_word or ""), re.IGNORECASE):
        if not re.search(r"[\d@._\-]", tok):
            return None
    return tok


def _normalize_and_split_credential_lines(text):
    cleaned = URL_REGEX.sub(" ", text)
    cleaned = UUID_REGEX.sub(" ", cleaned)
    lines = []

    def _sub_cyr_domain(match):
        local, dom = match.groups()
        mapped = dom.translate(CYR_TO_LAT_DOMAIN_MAP)
        if mapped.lower() in KNOWN_EMAIL_DOMAINS:
            return f"{local}@{mapped}"
        return match.group(0)

    def _sub_glued(match):
        prev, label = match.groups()
        if prev and re.match(r"[а-яёА-ЯЁ]", prev):
            return match.group(0)
        if prev and not prev.isspace():
            return f"{prev}\n{label}: "
        return f"{label}: "

    def _sub_explicit(match):
        before = match.string[: match.start() + 1]
        if _PREPOSITION_BEFORE_SPLIT_RE.search(before):
            return match.group(0)
        if match.group(2).startswith("/"):
            tail_m = _PURE_LABEL_TAIL_RE.search(before)
            if tail_m and re.fullmatch(_ANY_LABEL_SRC, tail_m.group(1), re.IGNORECASE):
                return match.group(0)
        return f"{match.group(1)}\n{match.group(3)}"

    def _sub_space(match):
        before = match.string[: match.start() + 1]
        if _PREPOSITION_BEFORE_SPLIT_RE.search(before):
            return match.group(0)
        return f"{match.group(1)}\n{match.group(3)}"

    def _sub_spaced_at(match):
        local, sp1, sp2, domain = match.groups()
        if (sp1 or sp2) and re.fullmatch(r"e-?mail|mail|login", local, re.IGNORECASE):
            return match.group(0)
        return f"{local}@{domain}"

    for raw_ln in re.split(r"[\r\n]+", cleaned):
        ln = _TRAILING_BUBBLE_TIME_RE.sub("", raw_ln).strip()
        ln = _BULLET_PREFIX_RE.sub("", ln).strip()
        if not ln or _is_system_event_token(ln):
            continue
        ln = _CYR_DOMAIN_RE.sub(_sub_cyr_domain, ln)
        ln = _COMMA_TLD_RE.sub(r"@\1.\2", ln)
        ln = _SPACED_DOT_TLD_RE.sub(r"@\1.\2", ln)
        ln = _SPACED_AT_EMAIL_RE.sub(_sub_spaced_at, ln)
        ln = _GLUED_PASS_RE.sub(_sub_glued, ln)
        ln = _GLUED_EMAIL_RE.sub(_sub_glued, ln)
        ln = _SPLIT_EXPLICIT_INLINE_RE.sub(_sub_explicit, ln)
        ln = _SPLIT_SPACE_INLINE_RE.sub(_sub_space, ln)
        for sub_ln in ln.split("\n"):
            trimmed = sub_ln.strip()
            if trimmed:
                lines.append(trimmed)
    return lines


def _extract_password_tokens_from_sentence(line, permissive=False, ignored_tokens=None):
    if not isinstance(line, str) or not any(ch.isspace() for ch in line):
        return []
    has_cyrillic = bool(re.search(r"[а-яё]", line, re.IGNORECASE))
    has_hint = bool(
        re.search(
            r"(?:^|[\s:.,!?])(?:парол|пас+|новый|новая|правильн|верн|поменял|сменил|попробуй|вот|или|либо|другой|acc|pass(?:word)?|pwd|new|correct|fixed|try|or|here)(?=$|[\s:.,!?])",
            line,
            re.IGNORECASE,
        )
    )
    if not has_cyrillic and not has_hint:
        return []
    has_negative = bool(re.search(r"(?:^|\s)(?:не|нет|not|no|never|dont|don't)(?=$|\s|[:.,!?])", line, re.IGNORECASE))
    out = []
    for raw_tok in line.split():
        tok = _strip_balanced_wrappers(raw_tok).rstrip(",;")
        if not tok:
            continue
        if tok.endswith(".") and "." not in tok[:-1]:
            tok = tok[:-1]
        if not tok or "@" in tok or URL_REGEX.match(tok) or UUID_REGEX.match(tok):
            continue
        strict_ok = is_clean_password_token(tok, strict_standalone=True, ignored_tokens=ignored_tokens)
        permissive_ok = (
            permissive
            and has_hint
            and not has_negative
            and is_clean_password_token(tok, strict_standalone=False, ignored_tokens=ignored_tokens)
            and tok.lower() not in PASS_CONNECTORS
        )
        if (strict_ok or permissive_ok) and tok not in out:
            out.append(tok)
    return out


def _is_accepted_pass_candidate(label_word, has_explicit_sep, raw_rest, cand_tok, ignored_tokens=None):
    if not _is_usable_labeled_password(cand_tok, ignored_tokens=ignored_tokens):
        return False
    clean_tok = _strip_balanced_wrappers(cand_tok)
    is_eng = bool(re.fullmatch(r"pass(?:word)?|pwd|parol", str(label_word or ""), re.IGNORECASE))
    if not has_explicit_sep:
        rest_words = str(raw_rest or "").strip().split()
        if is_eng:
            has_digit = bool(re.search(r"[0-9]", clean_tok))
            has_symbol = bool(re.search(r"[^A-Za-z0-9]", clean_tok))
            has_mixed = any(c.islower() for c in clean_tok) and any(c.isupper() for c in clean_tok)
            if not (has_digit or has_symbol or has_mixed):
                return False
        elif re.fullmatch(r"[a-z]{4,}", clean_tok) and len(rest_words) > 1:
            return False
    return True


def parse_chat_message_for_credentials_ex(text, permissive=False, ignored_tokens=None):
    combos = []
    extra_emails = []
    extra_passwords = []
    invalid_logins = []
    if not isinstance(text, str) or not text.strip():
        return combos, extra_emails, extra_passwords, invalid_logins

    lines = _normalize_and_split_credential_lines(text)

    pending_email = None
    pending_password = None
    expect_next_line = None

    def _collect_alt_passwords(text_slice, paired_email=None):
        if not text_slice:
            return
        expect_alt = False
        for raw_t in text_slice.strip().split():
            low_raw = raw_t.lower().rstrip(",;:.!?")
            if re.fullmatch(r"или|либо|or|/", low_raw):
                expect_alt = True
                continue
            if expect_alt:
                expect_alt = False
                clean_alt = _strip_balanced_wrappers(raw_t).rstrip(",;")
                if is_clean_password_token(clean_alt, strict_standalone=True, ignored_tokens=ignored_tokens) or (
                    permissive and is_clean_password_token(clean_alt, strict_standalone=False, ignored_tokens=ignored_tokens)
                ):
                    if paired_email:
                        combos.append((paired_email, clean_alt))
                    else:
                        extra_passwords.append(clean_alt)

    def _handle_email_match(line_text, m_email):
        nonlocal pending_email, pending_password
        em = _clean_email_token(m_email.group(0))
        extra_emails.append(em)
        after_raw = line_text[m_email.end():]
        pw_inline = INLINE_PASS_AFTER_EMAIL_RE.search(after_raw)
        if pw_inline and _is_accepted_pass_candidate(
            pw_inline.group(1),
            bool(pw_inline.group(2)),
            pw_inline.group(3),
            pw_inline.group(3),
            ignored_tokens=ignored_tokens,
        ):
            combos.append((em, _strip_balanced_wrappers(pw_inline.group(3))))
            pending_email = None
            pending_password = None
            _collect_alt_passwords(after_raw[pw_inline.end():], paired_email=em)
            return
        delim_m = re.match(r"^[\s:;|\-,/–—−=→>]+(\S+)", after_raw)
        if delim_m and is_clean_password_token(delim_m.group(1), strict_standalone=False, ignored_tokens=ignored_tokens):
            combos.append((em, _strip_balanced_wrappers(delim_m.group(1))))
            pending_email = None
            pending_password = None
            _collect_alt_passwords(after_raw[delim_m.end():], paired_email=em)
            return
        if pending_password:
            combos.append((em, pending_password))
            pending_password = None
            pending_email = None
            return
        pending_email = em

    for line in lines:
        starts_new_label = bool(
            LABEL_ONLY_PASS_RE.match(line)
            or LABEL_ONLY_EMAIL_RE.match(line)
            or PASS_LABEL_RE.match(line)
            or EMAIL_LABEL_RE.match(line)
        )
        if expect_next_line and starts_new_label:
            expect_next_line = None

        if expect_next_line == "password":
            expect_next_line = None
            if _is_usable_labeled_password(line, ignored_tokens=ignored_tokens) and not any(ch.isspace() for ch in line.strip()):
                cand = _strip_balanced_wrappers(line)
                if pending_email:
                    combos.append((pending_email, cand))
                    pending_email = None
                    pending_password = None
                else:
                    extra_passwords.append(cand)
                    pending_password = cand
                continue

        if expect_next_line == "email":
            expect_next_line = None
            m_exp = next((m for m in EMAIL_REGEX.finditer(line) if _is_valid_buyer_email(m.group(0))), None)
            if m_exp:
                _handle_email_match(line, m_exp)
                continue
            bad_login = _extract_invalid_login_candidate(line, "логин", True, ignored_tokens=ignored_tokens)
            if bad_login:
                invalid_logins.append(bad_login)
                continue

        if LABEL_ONLY_PASS_RE.match(line):
            expect_next_line = "password"
            continue

        if LABEL_ONLY_EMAIL_RE.match(line):
            expect_next_line = "email"
            continue

        pass_match = PASS_LABEL_RE.match(line)
        if pass_match:
            pass_label_word = pass_match.group(1)
            pass_sep = pass_match.group(3) or ""
            pass_rest = pass_match.group(4).strip()
            first_tok = line.split()[0] if line.split() else ""
            is_hyphen_email_token = (not pass_sep or pass_sep == "-") and _is_valid_buyer_email(first_tok)
            if not is_hyphen_email_token:
                raw_tok0 = pass_rest.split()[0] if pass_rest else ""
                cand = _strip_balanced_wrappers(raw_tok0)
                if _is_accepted_pass_candidate(
                    pass_label_word,
                    bool(pass_sep),
                    pass_rest,
                    cand,
                    ignored_tokens=ignored_tokens,
                ):
                    paired_em = pending_email
                    if paired_em:
                        combos.append((paired_em, cand))
                        pending_email = None
                        pending_password = None
                    else:
                        extra_passwords.append(cand)
                        pending_password = cand
                    _collect_alt_passwords(pass_rest[len(raw_tok0):], paired_email=paired_em)
                else:
                    skipped_connector = False
                    has_negative = False
                    has_hint_connector = False
                    kept = []
                    for raw_t in pass_rest.split():
                        t_clean = _strip_balanced_wrappers(raw_t).rstrip(",;")
                        if t_clean.endswith(".") and "." not in t_clean[:-1]:
                            t_clean = t_clean[:-1]
                        t_low = t_clean.rstrip("!?").lower()
                        if re.fullmatch(r"не|нет|not|no|never|dont|don't", t_low):
                            has_negative = True
                            skipped_connector = True
                            continue
                        if t_low in PASS_CONNECTORS or t_low in FILLER_WORDS or re.fullmatch(r"[а-яё]+", t_clean, re.IGNORECASE):
                            if re.fullmatch(
                                r"новый|новая|правильный|верный|теперь|поменял|сменил|другой|или|либо|попробуй|вот|pass|new|correct|try|or",
                                t_low,
                            ):
                                has_hint_connector = True
                            skipped_connector = True
                            continue
                        if t_clean:
                            kept.append(t_clean)
                    if skipped_connector and not has_negative and kept:
                        is_eng_label = bool(re.fullmatch(r"pass(?:word)?|pwd|parol", str(pass_label_word or ""), re.IGNORECASE))
                        paired_em = pending_email
                        paired_any = False
                        for tok in kept:
                            strict_req = not (permissive or (len(kept) == 1 and not is_eng_label and (has_hint_connector or bool(pass_sep))))
                            if is_clean_password_token(tok, strict_standalone=strict_req, ignored_tokens=ignored_tokens):
                                if paired_em:
                                    combos.append((paired_em, tok))
                                    paired_any = True
                                else:
                                    extra_passwords.append(tok)
                                    if not pending_password:
                                        pending_password = tok
                        if paired_any:
                            pending_email = None
                            pending_password = None
                continue

        email_label_match = EMAIL_LABEL_RE.match(line)
        if email_label_match:
            email_label_word = email_label_match.group(1)
            has_explicit_sep = bool(email_label_match.group(2))
            sub = email_label_match.group(3)
            email_found = next((m for m in EMAIL_REGEX.finditer(sub) if _is_valid_buyer_email(m.group(0))), None)
            if email_found:
                _handle_email_match(sub, email_found)
                continue
            bad_login = _extract_invalid_login_candidate(
                sub,
                email_label_word,
                has_explicit_sep,
                ignored_tokens=ignored_tokens,
            )
            if bad_login:
                invalid_logins.append(bad_login)
                continue
            if has_explicit_sep:
                continue

        email_found = next((m for m in EMAIL_REGEX.finditer(line) if _is_valid_buyer_email(m.group(0))), None)
        if email_found:
            _handle_email_match(line, email_found)
            continue

        if pending_email and is_clean_password_token(line, strict_standalone=False, ignored_tokens=ignored_tokens):
            combos.append((pending_email, _strip_balanced_wrappers(line)))
            pending_email = None
            pending_password = None
            continue

        if is_clean_password_token(line, strict_standalone=(not permissive), ignored_tokens=ignored_tokens):
            extra_passwords.append(_strip_balanced_wrappers(line))
            continue

        if any(ch.isspace() for ch in line):
            for s_tok in _extract_password_tokens_from_sentence(line, permissive=permissive, ignored_tokens=ignored_tokens):
                if pending_email:
                    combos.append((pending_email, s_tok))
                    pending_email = None
                    pending_password = None
                else:
                    extra_passwords.append(s_tok)

    # Deduplicate while preserving order
    seen_c = set()
    uniq_combos = []
    for em, pw in combos:
        key = (em.lower(), pw)
        if key not in seen_c:
            seen_c.add(key)
            uniq_combos.append((em, pw))

    seen_e = set()
    uniq_emails = []
    for em in extra_emails:
        low = em.lower()
        if low not in seen_e:
            seen_e.add(low)
            uniq_emails.append(em)

    seen_p = set()
    uniq_passwords = []
    for pw in extra_passwords:
        if pw not in seen_p:
            seen_p.add(pw)
            uniq_passwords.append(pw)

    seen_inv = set()
    uniq_invalid = []
    for inv in invalid_logins:
        low = inv.lower()
        if low not in seen_inv:
            seen_inv.add(low)
            uniq_invalid.append(inv)

    return uniq_combos, uniq_emails, uniq_passwords, uniq_invalid


def parse_chat_message_for_credentials(text, permissive=False, ignored_tokens=None):
    combos, emails, passwords, _ = parse_chat_message_for_credentials_ex(
        text,
        permissive=permissive,
        ignored_tokens=ignored_tokens,
    )
    return combos, emails, passwords


class CredentialQueue:
    """In-memory ordered credential store: checkout combos first, then chat combos/passwords."""

    def __init__(self):
        self.lock = threading.RLock()
        self.combos = []
        self.extra_emails = []
        self.extra_passwords = []
        self.invalid_logins = []
        self.tried_emails_invalid = set()
        self.tried_combos = set()

    def clear(self):
        with self.lock:
            self.combos.clear()
            self.extra_emails.clear()
            self.extra_passwords.clear()
            self.invalid_logins.clear()
            self.tried_emails_invalid.clear()
            self.tried_combos.clear()

    def _add_combo(self, email, password, prepend=False):
        em = str(email or "").strip()
        pw = str(password or "").strip()
        if not em or not EMAIL_REGEX.fullmatch(em) or not pw or _is_system_event_token(pw):
            return
        key = (em.lower(), pw)
        existing_keys = {(e.lower(), p) for e, p in self.combos}
        if key not in existing_keys:
            if prepend:
                self.combos.insert(0, (em, pw))
            else:
                self.combos.append((em, pw))
        elif prepend:
            self.combos = [(em, pw)] + [pair for pair in self.combos if (pair[0].lower(), pair[1]) != key]

    def _add_email(self, email, prepend=False):
        em = str(email or "").strip()
        if not em or not EMAIL_REGEX.fullmatch(em):
            return
        low = em.lower()
        if low not in [e.lower() for e in self.extra_emails]:
            if prepend:
                self.extra_emails.insert(0, em)
            else:
                self.extra_emails.append(em)

    def _add_password(self, password, prepend=False):
        pw = str(password or "").strip()
        if not pw or _is_system_event_token(pw):
            return
        if pw not in self.extra_passwords:
            if prepend:
                self.extra_passwords.insert(0, pw)
            else:
                self.extra_passwords.append(pw)

    def _add_invalid_login(self, login, prepend=False):
        tok = str(login or "").strip()
        if not tok or EMAIL_REGEX.fullmatch(tok):
            return
        low = tok.lower()
        if low not in [x.lower() for x in self.invalid_logins]:
            if prepend:
                self.invalid_logins.insert(0, tok)
            else:
                self.invalid_logins.append(tok)

    def add_initial_data(
        self,
        checkout_combos=None,
        chat_combos=None,
        extra_emails=None,
        extra_passwords=None,
        invalid_logins=None,
    ):
        with self.lock:
            for item in checkout_combos or []:
                if isinstance(item, dict):
                    self._add_combo(item.get("email"), item.get("password"), prepend=False)
                elif isinstance(item, (list, tuple)) and len(item) >= 2:
                    self._add_combo(item[0], item[1], prepend=False)

            for item in chat_combos or []:
                if isinstance(item, dict):
                    self._add_combo(item.get("email"), item.get("password"), prepend=False)
                elif isinstance(item, (list, tuple)) and len(item) >= 2:
                    self._add_combo(item[0], item[1], prepend=False)

            for em in extra_emails or []:
                self._add_email(em, prepend=False)

            for pw in extra_passwords or []:
                self._add_password(pw, prepend=False)

            for inv in invalid_logins or []:
                self._add_invalid_login(inv, prepend=False)

    def add_correction(
        self,
        combos=None,
        emails=None,
        passwords=None,
        invalid_logins=None,
        preferred_email=None,
        force_retry=False,
    ):
        with self.lock:
            added = False
            for em, pw in combos or []:
                self.tried_emails_invalid.discard(em.lower())
                if force_retry:
                    self.tried_combos.discard((em.lower(), pw))
                self._add_combo(em, pw, prepend=True)
                self._add_password(pw, prepend=True)
                added = True

            for em in emails or []:
                em_clean = str(em or "").strip()
                if EMAIL_REGEX.fullmatch(em_clean):
                    self.tried_emails_invalid.discard(em_clean.lower())
                    self._add_email(em_clean, prepend=True)
                    added = True

            for inv in invalid_logins or []:
                inv_clean = str(inv or "").strip()
                if inv_clean and not EMAIL_REGEX.fullmatch(inv_clean):
                    self._add_invalid_login(inv_clean, prepend=True)
                    added = True

            target_em = preferred_email or self.get_next_email()
            for pw in passwords or []:
                pw_clean = str(pw or "").strip()
                if not pw_clean:
                    continue
                self._add_password(pw_clean, prepend=True)
                if target_em:
                    if force_retry:
                        self.tried_combos.discard((target_em.lower(), pw_clean))
                    self._add_combo(target_em, pw_clean, prepend=True)
                added = True
            return added

    def known_emails(self):
        with self.lock:
            seen = set()
            out = []
            for em, _ in self.combos:
                low = em.lower()
                if low not in seen:
                    seen.add(low)
                    out.append(em)
            for em in self.extra_emails:
                low = em.lower()
                if low not in seen:
                    seen.add(low)
                    out.append(em)
            return out

    def all_passwords(self):
        with self.lock:
            seen = set()
            out = []
            for _, pw in self.combos:
                if pw not in seen:
                    seen.add(pw)
                    out.append(pw)
            for pw in self.extra_passwords:
                if pw not in seen:
                    seen.add(pw)
                    out.append(pw)
            return out

    def get_next_email(self):
        with self.lock:
            for em in self.known_emails():
                if em.lower() not in self.tried_emails_invalid:
                    return em
            return None

    def get_next_combo(self, preferred_email=None):
        with self.lock:
            pref_low = preferred_email.lower() if preferred_email else None
            # 1. Explicit combos matching preferred_email first
            if pref_low and pref_low not in self.tried_emails_invalid:
                for em, pw in self.combos:
                    if em.lower() == pref_low and (em.lower(), pw) not in self.tried_combos:
                        return em, pw
                for pw in self.all_passwords():
                    if (pref_low, pw) not in self.tried_combos:
                        return preferred_email, pw

            # 2. Any untried explicit combo with valid email
            for em, pw in self.combos:
                if em.lower() not in self.tried_emails_invalid and (em.lower(), pw) not in self.tried_combos:
                    return em, pw

            # 3. Pair first valid known email with any untried password
            em = self.get_next_email()
            if em:
                for pw in self.all_passwords():
                    if (em.lower(), pw) not in self.tried_combos:
                        return em, pw
            return None, None

    def mark_email_invalid(self, email):
        with self.lock:
            if email:
                self.tried_emails_invalid.add(email.lower())

    def mark_combo_tried(self, email, password):
        with self.lock:
            if email and password:
                self.tried_combos.add((email.lower(), password))

    def unmark_combo_tried(self, email, password):
        with self.lock:
            if email and password:
                self.tried_combos.discard((email.lower(), password))

    def latest_invalid_login(self):
        with self.lock:
            for tok in self.invalid_logins:
                if tok.lower() not in self.tried_emails_invalid:
                    return tok
            return None

    def snapshot_summary(self):
        with self.lock:
            return {
                "combos": len(self.combos),
                "emails": len(self.known_emails()),
                "passwords": len(self.all_passwords()),
                "invalidLogins": len(self.invalid_logins),
            }


def otp_boxes_js():
    """JS expression for Epic's one-digit code boxes, first to last."""
    return (
        f"(() => {{ {SHARED_VISIBILITY_JS}\n "
        "return Array.from(document.querySelectorAll('input'))"
        ".filter(el => !el.disabled && !el.readOnly && isVisible(el, 16, 16) "
        "&& !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes((el.type || '').toLowerCase()) "
        "&& (Number(el.maxLength) === 1 || /code|otp|digit|pin/i.test(getInputMeta(el))))"
        ".sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left); })()"
    )


class CDPClient:
    """Thread-safe Chrome DevTools Protocol client for one buyer Chrome instance."""

    def __init__(self, port):
        self.port = port
        self.lock = threading.Lock()
        self.ws = None
        self.target_id = None
        self.cmd_id = 0
        self.bg_viewport_applied = False

    def close(self):
        with self.lock:
            if self.ws is not None:
                try:
                    self.ws.close()
                except Exception:
                    pass
                self.ws = None
                self.target_id = None
            self.bg_viewport_applied = False

    def _find_target(self):
        url = f"http://127.0.0.1:{self.port}/json"
        with urllib.request.urlopen(url, timeout=2) as resp:
            tabs = json.loads(resp.read().decode("utf-8", "ignore"))
        pages = [t for t in tabs if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
        if not pages:
            return None
        for t in pages:
            if "epicgames.com" in (t.get("url") or "").lower():
                return t
        return pages[0]

    def _call_on_open_ws(self, method, params=None, timeout=2.0):
        """Send a best-effort CDP command while self.lock is already held and self.ws is connected."""
        if self.ws is None:
            return None
        try:
            self.cmd_id += 1
            expected_id = self.cmd_id
            payload = {"id": expected_id, "method": method}
            if params is not None:
                payload["params"] = params
            prev_timeout = None
            try:
                prev_timeout = self.ws.gettimeout()
                self.ws.settimeout(timeout)
            except Exception:
                pass
            try:
                self.ws.send(json.dumps(payload))
                deadline = time.time() + timeout
                while time.time() < deadline:
                    raw = self.ws.recv()
                    msg = json.loads(raw)
                    if msg.get("id") == expected_id:
                        return msg.get("result", {})
            finally:
                if prev_timeout is not None:
                    try:
                        self.ws.settimeout(prev_timeout)
                    except Exception:
                        pass
        except Exception:
            pass
        return None

    def _ensure_connected(self):
        target = self._find_target()
        if not target:
            raise RuntimeError("No open Chrome tab found")
        if self.ws is not None and self.target_id == target.get("id"):
            return
        if self.ws is not None:
            try:
                self.ws.close()
            except Exception:
                pass
            self.ws = None
        self.ws = websocket.create_connection(target["webSocketDebuggerUrl"], timeout=5)
        self.target_id = target.get("id")
        self.bg_viewport_applied = False
        self._call_on_open_ws("Emulation.setFocusEmulationEnabled", {"enabled": True})
        self._call_on_open_ws("Page.setWebLifecycleState", {"state": "active"})

    def ensure_background_active(self, viewport_collapsed=False, doc_hidden=False):
        if viewport_collapsed and not self.bg_viewport_applied:
            try:
                self.call(
                    "Emulation.setDeviceMetricsOverride",
                    {"width": 1100, "height": 820, "deviceScaleFactor": 1, "mobile": False},
                )
                self.bg_viewport_applied = True
            except Exception:
                pass
        if doc_hidden or viewport_collapsed:
            try:
                self.call("Emulation.setFocusEmulationEnabled", {"enabled": True})
            except Exception:
                pass
            try:
                self.call("Page.setWebLifecycleState", {"state": "active"})
            except Exception:
                pass

    def clear_background_viewport(self):
        try:
            self.call("Emulation.clearDeviceMetricsOverride")
        except Exception:
            pass
        self.bg_viewport_applied = False

    def minimize_window(self):
        try:
            win = self.call("Browser.getWindowForTarget")
            win_id = win.get("windowId") if isinstance(win, dict) else None
            if win_id is not None:
                self.call("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"windowState": "minimized"}})
                return True
        except Exception:
            pass
        return False

    def _call_locked(self, method, params=None):
        last_err = None
        for _ in range(2):
            try:
                self._ensure_connected()
                self.cmd_id += 1
                expected_id = self.cmd_id
                payload = {"id": expected_id, "method": method}
                if params is not None:
                    payload["params"] = params
                self.ws.send(json.dumps(payload))
                deadline = time.time() + 6.0
                while time.time() < deadline:
                    raw = self.ws.recv()
                    msg = json.loads(raw)
                    if msg.get("id") == expected_id:
                        if "error" in msg:
                            raise RuntimeError(msg["error"].get("message", "CDP error"))
                        return msg.get("result", {})
                raise RuntimeError(f"CDP timeout waiting for {method}")
            except Exception as exc:
                last_err = exc
                try:
                    if self.ws is not None:
                        self.ws.close()
                except Exception:
                    pass
                self.ws = None
                self.target_id = None
        raise RuntimeError(str(last_err or "CDP communication failed"))

    def call(self, method, params=None):
        with self.lock:
            return self._call_locked(method, params)

    def eval_js(self, expression):
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": f"(function() {{ {expression} }})()",
                "returnByValue": True,
                "awaitPromise": True,
            },
        )
        if "exceptionDetails" in res:
            return None
        return res.get("result", {}).get("value")

    def eval_js_if_idle(self, expression):
        if not self.lock.acquire(blocking=False):
            return None
        try:
            res = self._call_locked(
                "Runtime.evaluate",
                {
                    "expression": f"(function() {{ {expression} }})()",
                    "returnByValue": True,
                    "awaitPromise": True,
                },
            )
            if "exceptionDetails" in res:
                return None
            return res.get("result", {}).get("value")
        except Exception:
            return None
        finally:
            self.lock.release()

    def navigate(self, url):
        self.call("Page.enable")
        return self.call("Page.navigate", {"url": url})

    def click_by_js(self, js_find_element_expr):
        rect = self.eval_js(
            f"""
            const el = {js_find_element_expr};
            if (!el) return null;
            window.__epicClickState = 'armed';
            try {{
              el.addEventListener('click', () => {{ window.__epicClickState = 'fired'; }}, {{ once: true, capture: true }});
            }} catch (_) {{}}
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            try {{ el.focus(); }} catch (_) {{}}
            const r = el.getBoundingClientRect();
            if (!r || r.width <= 0 || r.height <= 0) return null;
            return {{ left: r.left, top: r.top, width: r.width, height: r.height }};
            """
        )
        if not rect:
            return False
        if "left" in rect and "width" in rect and "top" in rect and "height" in rect:
            x = float(rect["left"]) + float(rect["width"]) * random.uniform(0.35, 0.65)
            y = float(rect["top"]) + float(rect["height"]) * random.uniform(0.35, 0.65)
        else:
            x = float(rect["x"])
            y = float(rect["y"])
        needs_js_fallback = False
        try:
            self.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
            time.sleep(random.uniform(0.06, 0.13))
            self.call(
                "Input.dispatchMouseEvent",
                {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1},
            )
            time.sleep(random.uniform(0.04, 0.09))
            self.call(
                "Input.dispatchMouseEvent",
                {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1},
            )
            time.sleep(random.uniform(0.06, 0.12))
            click_state = self.eval_js("return window.__epicClickState || 'navigated';")
            needs_js_fallback = click_state == "armed"
        except Exception:
            needs_js_fallback = True
        if needs_js_fallback:
            self.eval_js(
                f"""
                const el = {js_find_element_expr};
                if (el) el.click();
                """
            )
        return True

    def fill_input_by_js(self, js_find_input_expr, value):
        rect = self.eval_js(
            f"""
            const el = {js_find_input_expr};
            if (!el) return null;
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            el.focus();
            const r = el.getBoundingClientRect();
            if (!r || r.width <= 0 || r.height <= 0) return null;
            return {{ left: r.left, top: r.top, width: r.width, height: r.height }};
            """
        )
        if not rect:
            return False
        try:
            if "left" in rect and "width" in rect and "top" in rect and "height" in rect:
                x = float(rect["left"]) + float(rect["width"]) * random.uniform(0.35, 0.65)
                y = float(rect["top"]) + float(rect["height"]) * random.uniform(0.35, 0.65)
            else:
                x = float(rect["x"])
                y = float(rect["y"])
            self.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
            time.sleep(random.uniform(0.05, 0.11))
            self.call(
                "Input.dispatchMouseEvent",
                {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1},
            )
            time.sleep(random.uniform(0.04, 0.08))
            self.call(
                "Input.dispatchMouseEvent",
                {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1},
            )
            time.sleep(random.uniform(0.10, 0.18))
            # Ctrl+A + Backspace to clear cleanly
            self.call(
                "Input.dispatchKeyEvent",
                {"type": "keyDown", "modifiers": 2, "key": "a", "code": "KeyA", "windowsVirtualKeyCode": 65},
            )
            self.call(
                "Input.dispatchKeyEvent",
                {"type": "keyUp", "modifiers": 2, "key": "a", "code": "KeyA", "windowsVirtualKeyCode": 65},
            )
            time.sleep(random.uniform(0.04, 0.08))
            self.call(
                "Input.dispatchKeyEvent",
                {"type": "keyDown", "key": "Backspace", "code": "Backspace", "windowsVirtualKeyCode": 8},
            )
            self.call(
                "Input.dispatchKeyEvent",
                {"type": "keyUp", "key": "Backspace", "code": "Backspace", "windowsVirtualKeyCode": 8},
            )
        except Exception:
            pass

        self.eval_js(
            f"""
            const el = {js_find_input_expr};
            if (el) {{
              el.focus();
              if (el.value) {{
                const tracker = el._valueTracker;
                if (tracker) tracker.setValue('__force_clear__');
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
                if (setter) setter.call(el, '');
                else el.value = '';
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
              }}
            }}
            """
        )
        time.sleep(random.uniform(0.08, 0.16))
        for idx, ch in enumerate(str(value or "")):
            self.call("Input.insertText", {"text": ch})
            time.sleep(random.uniform(0.035, 0.095))
            if idx > 0 and idx % 6 == 0 and random.random() < 0.30:
                time.sleep(random.uniform(0.10, 0.18))
        time.sleep(random.uniform(0.15, 0.28))

        verified = self.eval_js(
            f"""
            const el = {js_find_input_expr};
            if (!el) return false;
            if (el.value === {json.dumps(value)}) return true;
            const tracker = el._valueTracker;
            if (tracker) tracker.setValue('');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, {json.dumps(value)});
            else el.value = {json.dumps(value)};
            el.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: {json.dumps(value)}, inputType: 'insertText' }}));
            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            return el.value === {json.dumps(value)};
            """
        )
        return bool(verified)

    def _focus_otp_box(self, boxes_expr, idx):
        """Put the cursor in one code box and make sure it stays there."""
        for _ in range(4):
            self.eval_js(
                f"""
                const b = {boxes_expr}[{int(idx)}];
                if (b && document.activeElement !== b) b.focus();
                return true;
                """
            )
            time.sleep(0.04)
            if self.eval_js(f"const b = {boxes_expr}[{int(idx)}]; return Boolean(b) && document.activeElement === b;"):
                return True
        return False

    def reset_otp_boxes(self, boxes_expr):
        """Empty the code boxes and leave the cursor in the first one.

        Epic moves the cursor to the next box on every input event, so boxes that are already empty
        are left alone and filled ones are emptied from last to first.
        """
        try:
            self.call("Emulation.setFocusEmulationEnabled", {"enabled": True})
        except Exception:
            pass
        for _ in range(6):
            left = self.eval_js(
                f"""
                const boxes = {boxes_expr}.slice(0, 6);
                const filled = boxes.map((b, i) => (b.value ? i : -1)).filter(i => i >= 0);
                return filled.length ? filled[filled.length - 1] : -1;
                """
            )
            if not isinstance(left, int) or left < 0:
                break
            for idx in range(left, -1, -1):
                self.eval_js(
                    f"""
                    const b = {boxes_expr}[{idx}];
                    if (!b || !b.value) return false;
                    b.focus();
                    const tracker = b._valueTracker;
                    if (tracker) tracker.setValue('__clear__');
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
                    if (setter) setter.call(b, ''); else b.value = '';
                    b.dispatchEvent(new InputEvent('input', {{ bubbles: true, inputType: 'deleteContentBackward' }}));
                    return true;
                    """
                )
                time.sleep(0.02)
            time.sleep(0.05)
        # Late cursor moves from the clearing above land within a moment; settle, then take box one.
        time.sleep(0.08)
        self.eval_js("if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return true;")
        return self._focus_otp_box(boxes_expr, 0)

    def fill_2fa_code(self, code):
        digits = re.sub(r"\D", "", str(code or ""))
        if len(digits) != 6:
            return False

        otp_boxes_list_expr = otp_boxes_js()

        count = self.eval_js(f"return ({otp_boxes_list_expr}).length;")
        if isinstance(count, int) and count >= 6:
            value_js = f"const bs = {otp_boxes_list_expr}.slice(0, 6); return [bs.length, bs.map(b => b.value || '').join('')];"

            def entered(wait_sec):
                """True once all six digits sit in order, or the page took them and moved on."""
                end = time.time() + wait_sec
                while True:
                    got = self.eval_js(value_js)
                    if isinstance(got, list) and len(got) == 2:
                        if got[1] == digits or (isinstance(got[0], int) and got[0] < 6):
                            return True
                    if time.time() >= end:
                        return False
                    time.sleep(0.1)

            # Paste first: it is what a person does. Epic pastes from the box it thinks is active,
            # so the cursor has to be settled in the first box before anything is entered.
            if self.reset_otp_boxes(otp_boxes_list_expr):
                self.eval_js(
                    f"""
                    const first = {otp_boxes_list_expr}[0];
                    if (!first) return false;
                    try {{
                      const dt = new DataTransfer();
                      dt.setData('text/plain', {json.dumps(digits)});
                      first.dispatchEvent(new ClipboardEvent('paste', {{ bubbles: true, cancelable: true, clipboardData: dt }}));
                    }} catch (_) {{ return false; }}
                    return true;
                    """
                )
                if entered(0.8):
                    return True

            # Paste was not taken: type one digit per box, checking the cursor before each one.
            for _attempt in range(2):
                if not self.reset_otp_boxes(otp_boxes_list_expr):
                    continue
                for idx in range(6):
                    if not self._focus_otp_box(otp_boxes_list_expr, idx):
                        break
                    try:
                        self.call("Input.insertText", {"text": digits[idx]})
                    except Exception:
                        break
                    time.sleep(0.07)
                if entered(0.6):
                    return True
            return False

        single_expr = (
            f"(() => {{ {SHARED_VISIBILITY_JS}\n "
            "const all = Array.from(document.querySelectorAll('input')).filter(el => isInteractableInput(el) && !['hidden','checkbox','radio','submit','button','file'].includes((el.type || '').toLowerCase())); "
            "return all.find(el => /code|otp|token|pin|mfa/i.test(getInputMeta(el))) || all[0] || null; })()"
        )
        return self.fill_input_by_js(single_expr, digits)


SHARED_VISIBILITY_JS = r"""
const isVisible = (el, minW = 10, minH = 10, allowBelowFold = false) => {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden], [aria-hidden="true"], [inert], template')) return false;
  const r = el.getBoundingClientRect();
  if (!r || r.width < minW || r.height < minH) return false;
  const hasViewport = window.innerWidth > 20 && window.innerHeight > 20;
  if (hasViewport && (r.bottom <= 0 || r.right <= 0 || (!allowBelowFold && r.top >= window.innerHeight) || r.left >= window.innerWidth)) return false;
  let cur = el;
  while (cur && cur.nodeType === 1) {
    const st = getComputedStyle(cur);
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
    if (parseFloat(st.opacity || '1') <= 0.05) return false;
    if (st.clip === 'rect(0px, 0px, 0px, 0px)' || st.clipPath === 'inset(100%)' || st.clipPath === 'inset(50%)') return false;
    if (
      cur !== el &&
      (st.overflow === 'hidden' || st.overflow === 'clip' ||
       st.overflowX === 'hidden' || st.overflowY === 'hidden' ||
       st.overflowX === 'clip' || st.overflowY === 'clip')
    ) {
      const cr = cur.getBoundingClientRect();
      if (cr.width <= 1 || cr.height <= 1) return false;
      if (r.right <= cr.left + 1 || r.left >= cr.right - 1 || r.bottom <= cr.top + 1 || r.top >= cr.bottom - 1) return false;
    }
    cur = cur.parentElement;
  }
  return true;
};

const isInteractableInput = (el) => {
  if (!el || el.disabled || el.readOnly || el.tabIndex === -1) return false;
  if (!isVisible(el, 60, 18)) return false;
  if (window.innerWidth <= 20 || window.innerHeight <= 20) return true;
  const r = el.getBoundingClientRect();
  const cx = Math.min(window.innerWidth - 2, Math.max(2, r.left + r.width / 2));
  const cy = Math.min(window.innerHeight - 2, Math.max(2, r.top + r.height / 2));
  const hit = document.elementFromPoint(cx, cy);
  if (!hit) return true;
  if (hit === el || el.contains(hit) || hit.contains(el)) return true;
  const sameGroup = (sel) => {
    const a = el.closest(sel);
    const b = hit.closest(sel);
    return Boolean(a && b && a === b);
  };
  if (sameGroup('.MuiInputBase-root, .MuiFormControl-root, label, [class*="Input"], [class*="input"], [class*="Field"], [class*="field"]')) return true;
  if (el.parentElement && (el.parentElement === hit || el.parentElement === hit.parentElement)) return true;
  const formA = el.closest('form');
  const formB = hit.closest('form');
  if (formA && formB && formA === formB && hit.tagName === 'LABEL') return true;
  return false;
};

const getInputMeta = (el) => {
  if (!el) return '';
  let lblText = '';
  if (el.id) {
    try {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) lblText = lbl.innerText || lbl.textContent || '';
    } catch (_) {}
  }
  if (!lblText) {
    const wrapLbl = el.closest('.MuiFormControl-root, label')?.querySelector('label');
    if (wrapLbl) lblText = wrapLbl.innerText || wrapLbl.textContent || '';
  }
  return [
    el.id || '',
    el.name || '',
    el.autocomplete || '',
    el.placeholder || '',
    el.getAttribute('aria-label') || '',
    el.getAttribute('data-testid') || '',
    lblText
  ].join(' ');
};
"""

EMAIL_INPUT_EXPR = (
    "(() => {\n"
    + SHARED_VISIBILITY_JS
    + r"""
const textInputs = Array.from(document.querySelectorAll('input')).filter(
  el => !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes((el.type || '').toLowerCase()) && isInteractableInput(el)
);
const pw = textInputs.find(el => (el.type || '').toLowerCase() === 'password' || /\bpassword\b|парол/i.test(getInputMeta(el)));
const em = textInputs.find(el => el !== pw && ((el.type || '').toLowerCase() === 'email' || /email|e-?mail|почт|username/i.test(getInputMeta(el))));
if (em) return em;
if (!pw && textInputs.length === 1 && Number(textInputs[0].maxLength) !== 1 && !/code|otp|totp|mfa|pin|token/i.test(getInputMeta(textInputs[0]))) {
  return textInputs[0];
}
return null;
})()"""
)

PASSWORD_INPUT_EXPR = (
    "(() => {\n"
    + SHARED_VISIBILITY_JS
    + r"""
const textInputs = Array.from(document.querySelectorAll('input')).filter(
  el => !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes((el.type || '').toLowerCase()) && isInteractableInput(el)
);
return textInputs.find(el => (el.type || '').toLowerCase() === 'password' || /\bpassword\b|парол/i.test(getInputMeta(el))) || null;
})()"""
)


DETECT_PAGE_STATE_JS = SHARED_VISIBILITY_JS + r"""
const href = location.href || '';
const lowerHref = href.toLowerCase();
const bodyTextRaw = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
const bodyLower = bodyTextRaw.toLowerCase();

const allVisibleInputs = Array.from(document.querySelectorAll('input')).filter(
  el => !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes((el.type || '').toLowerCase()) && isVisible(el, 16, 16)
);
const textInputs = allVisibleInputs.filter(isInteractableInput);

const passwordInput = textInputs.find(
  el => (el.type || '').toLowerCase() === 'password' || /\bpassword\b|парол/i.test(getInputMeta(el))
) || null;
const anyVisiblePasswordInput = allVisibleInputs.find(
  el => (el.type || '').toLowerCase() === 'password' || /\bpassword\b|парол/i.test(getInputMeta(el))
) || null;
let emailInput = textInputs.find(
  el => el !== passwordInput && ((el.type || '').toLowerCase() === 'email' || /email|e-?mail|почт|username/i.test(getInputMeta(el)))
) || null;

const singleCharInputs = allVisibleInputs.filter(el => Number(el.maxLength) === 1);
const readyOtpBoxInputs = allVisibleInputs.filter(
  el =>
    !el.disabled &&
    !el.readOnly &&
    el.tabIndex !== -1 &&
    el !== anyVisiblePasswordInput &&
    el !== emailInput &&
    isVisible(el, 16, 16) &&
    (Number(el.maxLength) === 1 || /code|otp|digit|pin|totp|mfa|token|one-time-code|код/i.test(getInputMeta(el)))
);
const namedCodeInput = textInputs.find(
  el => el !== anyVisiblePasswordInput && el !== passwordInput && el !== emailInput && (
    /code|otp|totp|mfa|pin|token|one-time-code|код/i.test(getInputMeta(el)) ||
    ((el.getAttribute('inputmode') || '').toLowerCase() === 'numeric' && /\/id\/login\/mfa\b/i.test(lowerHref))
  )
) || null;
const hasReadyOtpInput = readyOtpBoxInputs.length >= 4 || Boolean(namedCodeInput);

if (!emailInput && !anyVisiblePasswordInput && /\/id\/login\b/i.test(lowerHref) && textInputs.length === 1 && textInputs[0] !== namedCodeInput && Number(textInputs[0].maxLength) !== 1) {
  emailInput = textInputs[0];
}

const captchaFrames = Array.from(document.querySelectorAll('iframe')).filter(f => {
  if (!isVisible(f, 30, 30)) return false;
  const meta = ((f.src || '') + ' ' + (f.title || '') + ' ' + (f.id || '') + ' ' + (f.className || '')).toLowerCase();
  return /hcaptcha|arkose|funcaptcha|talon|captcha|challenge/i.test(meta);
});
const hasCaptcha =
  captchaFrames.length > 0 ||
  Boolean(Array.from(document.querySelectorAll('#talon_frame, [id*="captcha"], [class*="captcha"]')).find(el => isVisible(el, 40, 40))) ||
  /verify you are human|complete the challenge|подтвердите, что вы человек|проверка безопасности/i.test(bodyLower);

const alertSelectors = '[role="alert"], .MuiFormHelperText-root.Mui-error, [data-testid*="error"], [class*="errorText"], [class*="ErrorMessage"], [class*="alert"]';
const alertTexts = Array.from(document.querySelectorAll(alertSelectors))
  .filter(el => isVisible(el, 10, 10))
  .map(el => (el.innerText || '').trim())
  .filter(Boolean);
const errorText = alertTexts.join(' | ').slice(0, 260);

const buttons = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], a')).filter(el => isVisible(el, 12, 12));
const buttonTexts = buttons.map(b => (b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim());

const hasSignInWithEpic = !emailInput && !passwordInput && buttons.some(b => {
  const txt = (b.innerText || '').toLowerCase();
  return b.id === 'login-with-epic' || /sign in with epic|войти через epic|войти с помощью epic/i.test(txt);
});

const tryAnotherWayRe = /try another way|choose another method|use another method|другой способ|выбрать другой способ|использовать другой способ/i;
const maybeLaterRe = /maybe later|not now|remind me later|skip for now|возможно,?\s*позже|может быть,?\s*позже|не сейчас|напомнить позже|позже|пропустить/i;
const confirmBtnExactRe = /^(?:confirm|подтвердить)$/i;
const doneLinkingRe = /^(?:done linking|skip linking|continue without linking|завершить привязку|привязка завершена|готово|пропустить)$/i;
const confirmContactBtnRe = /^(?:yes,?\s*that['’]?s\s+correct|yes,?\s*that\s+is\s+correct|да,?\s*(?:это\s+|вс[её]\s+)?верно)$/i;
const resendCodeExactRe = /^(?:resend(?:\s+(?:security\s+)?(?:code|email|request))?|send\s+(?:a\s+)?new\s+code|отправить\s+(?:код\s+)?(?:повторно|ещ[её]\s+раз|заново|снова)|отправить\s+новый\s+код|выслать\s+(?:код\s+)?(?:повторно|ещ[её]\s+раз)|повторить\s+отправку)$/i;
const isInteractiveDisabled = (el) => {
  if (!el) return true;
  if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) return true;
  const parentBtn = typeof el.closest === 'function' ? el.closest('button, a, [role="button"]') : null;
  if (parentBtn && (parentBtn.disabled || (typeof parentBtn.getAttribute === 'function' && parentBtn.getAttribute('aria-disabled') === 'true'))) return true;
  return false;
};
let hasTryAnotherWay = false;
let hasMaybeLater = false;
let hasConfirmBtn = false;
let hasDoneLinking = false;
let hasConfirmContactBtn = false;
let hasResendCode = false;
const rawInteractive = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex], span'));
for (const b of rawInteractive) {
  if (hasTryAnotherWay && hasMaybeLater && hasConfirmBtn && hasDoneLinking && hasConfirmContactBtn && hasResendCode) break;
  const txt = (b.innerText || (typeof b.getAttribute === 'function' ? b.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim();
  if (!txt || txt.length >= 80) continue;
  const matchTry = !hasTryAnotherWay && tryAnotherWayRe.test(txt);
  const matchMaybe = !hasMaybeLater && txt.length < 60 && maybeLaterRe.test(txt) && !/set up|настро/i.test(txt);
  const matchConfirm = !hasConfirmBtn && txt.length < 40 && confirmBtnExactRe.test(txt);
  const matchDone = !hasDoneLinking && txt.length < 60 && doneLinkingRe.test(txt);
  const matchConfirmContact = !hasConfirmContactBtn && txt.length < 60 && confirmContactBtnRe.test(txt) && !/no,|update|обнов|измен|нет/i.test(txt);
  const matchResend = !hasResendCode && txt.length < 70 && resendCodeExactRe.test(txt) && !/\b(?:in|через)\s+\d+|\d+\s*(?:s|sec|с|сек)\b/i.test(txt) && !/try another way|choose another|другой способ/i.test(txt);
  if (!matchTry && !matchMaybe && !matchConfirm && !matchDone && !matchConfirmContact && !matchResend) continue;
  if (isInteractiveDisabled(b)) continue;
  if (matchTry && isVisible(b, 8, 8)) hasTryAnotherWay = true;
  if ((matchMaybe || matchConfirm || matchDone || matchConfirmContact || matchResend) && isVisible(b, 8, 8, true)) {
    if (matchMaybe) hasMaybeLater = true;
    if (matchConfirm) hasConfirmBtn = true;
    if (matchDone) hasDoneLinking = true;
    if (matchConfirmContact) hasConfirmContactBtn = true;
    if (matchResend) hasResendCode = true;
  }
}
const resendCountdownMatch = bodyLower.match(/(?:resend(?:\s+(?:security\s+)?(?:code|request|email))?|отправить\s+(?:код\s+)?повторно|повторить\s+отправку|повторная\s+отправка)\s+(?:in|через)\s+(\d{1,3})\s*(?:s|sec|с|сек)?/i);
const resendCountdownSec = resendCountdownMatch ? parseInt(resendCountdownMatch[1], 10) : null;
const combinedErrText = (errorText + ' ' + bodyLower).trim();
const isSessionExpiredError = /sign-in\s+session\s+has\s+expired|session\s+has\s+expired|session\s+expired|please\s+sign\s+in\s+again|сеанс\s+входа\s+ист[её]к|сессия\s+истекла|войдите\s+снова|войдите\s+повторно/i.test(combinedErrText);
const isTransientError = /(?:epic\s+games\s+)?services?\s+(?:are\s+|is\s+)?(?:currently\s+|temporarily\s+)?unavailable|temporarily\s+unavailable|currently\s+unavailable|service\s+unavailable|service\s+disruption|try\s+back\s+later|try\s+again\s+later|please\s+try\s+again\s+later|timed\s+out|request\s+timeout|time-out|something\s+went\s+wrong|unexpected\s+error|(?:an?\s+)?error\s+(?:has\s+)?occurred|unable\s+to\s+(?:process|complete)|server\s+error|network\s+error|connection\s+error|failed\s+to\s+fetch|too\s+many\s+requests|rate\s+limit|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout|temporarily\s+down|(?:сервисы?|служб[аы])\s+(?:epic\s+games\s+)?(?:временно\s+|сейчас\s+)?недоступн|сервис\s+(?:epic\s+games\s+)?(?:временно\s+|сейчас\s+)?недоступен|сейчас\s+недоступн|повторите\s+попытку\s+позже|попробуйте\s+позже|не\s+удалось\s+(?:обработать|выполнить)|невозможно\s+обработать|произошла\s+ошибка|ошибка\s+сервера|время\s+ожидания\s+истекло|превышено\s+время\s+ожидания|что-то\s+пошло\s+не\s+так|произошла\s+непредвиденная\s+ошибка|ошибка\s+сети|слишком\s+много\s+запросов/i.test(combinedErrText) || /\b50[234]\b/.test(errorText);
const hasInvalidCodeError = !isSessionExpiredError && !isTransientError && Boolean(
  /(?:security\s+code|verification\s+code|\bcode\b|код(?:\s+безопасности|\s+подтверждения)?).{0,45}(?:invalid|expired|incorrect|wrong|not\s+valid|неверн|истек|устарев|недействител)|(?:invalid|expired|incorrect|wrong|неверн|истек|устарев|недействител).{0,30}(?:security\s+code|verification\s+code|\bcode\b|код)/i.test(bodyLower) ||
  /invalid|expired|incorrect|неверн|истек|устарев/i.test(errorText.toLowerCase())
);

const backExactRe = /^(?:back|go back|previous|назад|вернуться)$/i;
const backSoftRe = /\b(?:back|go back)\b|назад|вернуться/i;
const backAttrRe = /(?:^|[-_])back(?:[-_]|$)|back[-_]?btn|btn[-_]?back|go[-_]?back/i;
const hasBackButton = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex]')).some(el => {
  if (!isVisible(el, 8, 8, true) || isInteractiveDisabled(el)) return false;
  const t = (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim();
  const meta = [
    el.id || '',
    typeof el.getAttribute === 'function' ? (el.getAttribute('data-testid') || '') : '',
    typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '',
    typeof el.getAttribute === 'function' ? (el.getAttribute('title') || '') : '',
  ].join(' ');
  if (/try back later|feedback|callback|background|fallback/i.test(t + ' ' + meta)) return false;
  if (t.length > 40) return false;
  return backExactRe.test(t) || (t.length > 0 && backSoftRe.test(t)) || backAttrRe.test(meta);
});

const hasMfaSetupCopy = /protect your account|set up two-factor authentication|set up email 2fa|set up other 2fa|защитите свою уч[её]тную запись|защита уч[её]тной записи|настройте двухфакторн/i.test(bodyLower);
const hasConfirm2faMethodsCopy = /confirm your two-factor authentication methods|we recommend setting up at least 2 authentication methods|update authentication methods|подтвердите.*двухфакторн|рекомендуем настроить.*2.*способ|обновить способы аутентификации/i.test(bodyLower);
const hasLinkConsoleCopy = /link all your console accounts|access your progress and purchases wherever you play|done linking|привяжите.*консол|привязка.*консол|завершить привязку/i.test(bodyLower);
const hasContactInfoCopy = /is your contact information correct|please check your contact information|check your contact information to help protect|no,\s*update info|верна ли ваша контактная информация|проверьте свою контактную информацию|проверьте контактную информацию/i.test(bodyLower);

const hasEmailChoice = /email|e-?mail|почт|эл\.\s*почт/i.test(bodyLower) &&
  /authenticator|epic games app|sms|аутентификатор|приложен|телефон|sms-сообщен|другой способ|choose.*method|select.*method|choose another|try another way/i.test(bodyLower) &&
  !/check your inbox|проверьте\s+входящ|enter the 6-digit|введите 6-значн|code we sent|код.*отправлен/i.test(bodyLower) &&
  !hasConfirm2faMethodsCopy &&
  !hasMfaSetupCopy &&
  !hasLinkConsoleCopy &&
  !hasContactInfoCopy &&
  !emailInput && !anyVisiblePasswordInput && readyOtpBoxInputs.length < 4 && !namedCodeInput;

const hasMaskedOrPlainEmail = /[a-z0-9*._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/i.test(bodyLower);
const hasInboxCue = /check your inbox|\binbox\b|проверьте\s+входящ|входящ/i.test(bodyLower);
const hasEmailTextCue = /sent.*email|check your email|security code.*sent to|code sent to|emailed|email address|отправлен.*почт|код.*на.*почт|на вашу почту|по электронной почте|\bemail\b|\be-mail\b|почт/i.test(bodyLower);
const hasEmailMfaCue = hasInboxCue || hasMaskedOrPlainEmail || hasEmailTextCue;
const hasAppMfaCue = /authenticator app|authenticator|check the epic games app|epic games app|open the app and select|select the matching number|matching number to confirm|аутентификатор|приложение.*аутентификац|проверьте приложение epic games|приложение epic games|откройте приложение|совпадающ.*(?:числ|номер)/i.test(bodyLower);
const hasSmsMfaCue = /\bsms\b|text message|phone number|телефон|на номер|sms-сообщен|\+\d[\d*\s\-]{4,}/i.test(bodyLower);

let mfaChannel = 'unknown';
if (hasInboxCue || (hasMaskedOrPlainEmail && !hasAppMfaCue && !hasSmsMfaCue)) {
  mfaChannel = 'email';
} else if (hasAppMfaCue && !hasEmailMfaCue) {
  mfaChannel = 'app';
} else if (hasSmsMfaCue && !hasEmailMfaCue) {
  mfaChannel = 'sms';
} else if (hasEmailMfaCue && !hasAppMfaCue) {
  mfaChannel = 'email';
} else if (hasAppMfaCue) {
  mfaChannel = 'app';
} else if (hasSmsMfaCue) {
  mfaChannel = 'sms';
}

const isActivatePage = /\/activate\b/i.test(lowerHref);
const headingText = Array.from(document.querySelectorAll('h1, h2, h3'))
  .filter(el => isVisible(el, 10, 10))
  .map(el => (el.innerText || '').trim())
  .join(' ')
  .toLowerCase();
const isRegisterOrCreate = /\/id\/register\b/i.test(lowerHref) ||
  (!emailInput && !anyVisiblePasswordInput && readyOtpBoxInputs.length < 4 && (
    /create your epic games account|sign up for epic|зарегистрируйтесь|создание учетной записи/i.test(bodyLower) ||
    /create account|создать учетную запись/i.test(headingText)
  ));
const isMfaSetupPrompt = Boolean(
  !anyVisiblePasswordInput &&
  !emailInput &&
  !hasReadyOtpInput &&
  hasMaybeLater &&
  (
    /\/id\/login\/mfa\/(?:add|setup|enroll)\b/i.test(lowerHref) ||
    hasMfaSetupCopy
  )
);
const isConfirm2faMethodsPrompt = Boolean(
  !anyVisiblePasswordInput &&
  !emailInput &&
  !hasReadyOtpInput &&
  hasConfirmBtn &&
  (
    hasConfirm2faMethodsCopy ||
    /\/id\/login\/mfa\/(?:confirm|review|verify-methods)\b/i.test(lowerHref)
  )
);
const isLinkConsolePrompt = Boolean(
  !anyVisiblePasswordInput &&
  !emailInput &&
  !hasReadyOtpInput &&
  hasDoneLinking &&
  (
    hasLinkConsoleCopy ||
    /\/id\/(?:login\/)?link\b/i.test(lowerHref)
  )
);
const isContactInfoPrompt = Boolean(
  !anyVisiblePasswordInput &&
  !emailInput &&
  !hasReadyOtpInput &&
  hasConfirmContactBtn &&
  (
    hasContactInfoCopy ||
    /\/id\/(?:login\/)?(?:contact|verify-contact|confirm-contact)/i.test(lowerHref)
  )
);
const hasAppPushMfa = Boolean(
  !anyVisiblePasswordInput &&
  !emailInput &&
  !hasEmailChoice &&
  !isMfaSetupPrompt &&
  !isConfirm2faMethodsPrompt &&
  !isLinkConsolePrompt &&
  !isContactInfoPrompt &&
  !hasConfirm2faMethodsCopy &&
  !hasContactInfoCopy &&
  /\/id\/login\/mfa\b/i.test(lowerHref) &&
  (
    /check the epic games app|open the app and select|select the matching number|matching number to confirm|проверьте приложение epic games|приложение epic games|откройте приложение|совпадающ.*(?:числ|номер)/i.test(bodyLower) ||
    (hasAppMfaCue && hasTryAnotherWay && !hasEmailMfaCue)
  )
);
const isMfaPrompt = !anyVisiblePasswordInput && (hasReadyOtpInput || hasAppPushMfa);
const isLoggedOutOfId = /epicgames\.com/i.test(lowerHref) &&
  !/\/id\/login\b|\/id\/register\b|\/id\/reset-password\b|\/id\/logout\b|\/id\/link\b|\/activate\b/i.test(lowerHref) &&
  !hasMfaSetupCopy &&
  !hasConfirm2faMethodsCopy &&
  !hasLinkConsoleCopy &&
  !hasContactInfoCopy;

const hasStrictProfileCopy = /choose\s+(?:an?\s+)?account|select\s+(?:an?\s+)?account|pick\s+(?:an?\s+)?account|saved\s+account|continue\s+as|sign\s+in\s+as|выберите\s+(?:уч[её]тную\s+запись|аккаунт)|продолжить\s+как|войти\s+как/i.test(bodyLower);
const hasProfileCopy = hasStrictProfileCopy || /use\s+another\s+account|sign\s+in\s+to\s+another\s+account|other\s+accounts?|другой\s+аккаунт/i.test(bodyLower);
const profileHardExcludeRe = /use\s+another|another\s+account|different\s+account|add\s+account|sign\s+in\s+with|continue\s+with|google|apple|facebook|xbox|playstation|\bpsn\b|nintendo|steam|privacy|terms|create\s+account|sign\s+up|\bback\b|go\s+back|назад|вернуться|resend|try\s+another\s+way|trouble\s+signing|другой\s+аккаунт|добавить\s+аккаунт/i;
const profileControlOnlyRe = /^(?:remove|delete|forget|forgot|continue|sign\s+in|log\s+in|next|confirm|maybe\s+later|done\s+linking|cancel|close|удалить|забыть|продолжить|войти|далее|подтвердить|готово|отмена|закрыть)$/i;
const profileMetaExcludeRe = /remove|delete|forget|close|dismiss|another[-_]?account|add[-_]?account|social|back[-_]?btn|btn[-_]?back|privacy|terms/i;
const profileEmailRe = /[a-z0-9*._%+\-]+@[a-z0-9*.\-]+\.[a-z*]{2,}/i;
const profileCardMetaRe = /account[-_]?card|profile[-_]?card|saved[-_]?account|user[-_]?card|recent[-_]?account|account[-_]?item|account[-_]?tile|select[-_]?account/i;
const profileCardEligible = Boolean(
  !hasCaptcha &&
  !isActivatePage &&
  !isRegisterOrCreate &&
  !isMfaSetupPrompt &&
  !isConfirm2faMethodsPrompt &&
  !isLinkConsolePrompt &&
  !isContactInfoPrompt &&
  !hasEmailChoice &&
  !isMfaPrompt &&
  !emailInput &&
  !anyVisiblePasswordInput &&
  !hasSignInWithEpic &&
  !isLoggedOutOfId &&
  !isTransientError &&
  !isSessionExpiredError &&
  /\/id\//i.test(lowerHref) &&
  !(hasInboxCue || hasAppMfaCue || hasSmsMfaCue || hasTryAnotherWay)
);
const findProfilePickerEl = profileCardEligible
  ? (Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex]')).find(el => {
      if (!isVisible(el, 90, 34, true) || isInteractiveDisabled(el)) return false;
      const t = (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim();
      const meta = [
        el.id || '',
        typeof el.getAttribute === 'function' ? (el.getAttribute('data-testid') || '') : '',
        typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '',
        typeof el.getAttribute === 'function' ? (el.getAttribute('title') || '') : '',
        String(el.className || ''),
      ].join(' ');
      if (!t || t.length > 180) return false;
      if (profileMetaExcludeRe.test(meta) || profileHardExcludeRe.test(t) || profileControlOnlyRe.test(t)) return false;
      const hasEmail = profileEmailRe.test(t);
      const hasCardMeta = profileCardMetaRe.test(meta);
      const hasAvatar = typeof el.querySelector === 'function' && Boolean(el.querySelector('img, [class*="avatar" i], [data-testid*="avatar" i]'));
      const hasContinueAs = /\bcontinue\s+as\b|\bsign\s+in\s+as\b|продолжить\s+как|войти\s+как/i.test(t);
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      const hasWideCard = hasStrictProfileCopy && r && r.width >= 140 && r.height >= 42;
      return hasEmail || hasCardMeta || hasWideCard || (hasProfileCopy && (hasAvatar || hasContinueAs));
    }) || null)
  : null;
const hasProfilePicker = Boolean(findProfilePickerEl);

const isLoadingTransition = Boolean(
  !hasCaptcha &&
  !isActivatePage &&
  !isRegisterOrCreate &&
  !isMfaSetupPrompt &&
  !isConfirm2faMethodsPrompt &&
  !isLinkConsolePrompt &&
  !isContactInfoPrompt &&
  !hasEmailChoice &&
  !isMfaPrompt &&
  !hasProfilePicker &&
  !isTransientError &&
  !isSessionExpiredError &&
  (
    (anyVisiblePasswordInput && !passwordInput) ||
    (/\/id\/login\/mfa\b/i.test(lowerHref) && !hasReadyOtpInput && !hasAppPushMfa) ||
    (/\/id\/(?:login\/)?link\b/i.test(lowerHref) && !isLinkConsolePrompt) ||
    ((hasConfirm2faMethodsCopy || hasLinkConsoleCopy || hasMfaSetupCopy || hasContactInfoCopy) && /epicgames\.com/i.test(lowerHref))
  )
);

let kind = 'UNKNOWN';
if (hasCaptcha) kind = 'CAPTCHA';
else if (isActivatePage) kind = 'ACTIVATE_PAGE';
else if (isRegisterOrCreate) kind = 'WRONG_EMAIL_REGISTER';
else if (isMfaSetupPrompt) kind = 'MFA_SETUP_PROMPT';
else if (isConfirm2faMethodsPrompt) kind = 'MFA_CONFIRM_METHODS_PROMPT';
else if (isLinkConsolePrompt) kind = 'LINK_CONSOLE_PROMPT';
else if (isContactInfoPrompt) kind = 'CONTACT_INFO_PROMPT';
else if (hasEmailChoice) kind = 'MFA_METHOD_CHOOSER';
else if (isMfaPrompt) kind = 'MFA_PROMPT';
else if (isLoadingTransition) kind = 'LOADING';
else if (emailInput && passwordInput) kind = 'COMBINED_LOGIN';
else if (emailInput) kind = 'EMAIL_INPUT';
else if (passwordInput) kind = 'PASSWORD_INPUT';
else if (hasProfilePicker) kind = 'PROFILE_PICKER';
else if (hasSignInWithEpic) kind = 'PROVIDER_CHOOSER';
else if (isLoggedOutOfId && bodyTextRaw.length > 20) kind = 'LOGGED_IN';

return {
  url: href,
  kind,
  errorText,
  mfaChannel,
  hasTryAnotherWay,
  hasMaybeLater,
  hasConfirmBtn,
  hasDoneLinking,
  hasConfirmContactBtn,
  hasResendCode,
  hasBackButton,
  hasProfilePicker,
  resendCountdownSec,
  hasInvalidCodeError,
  isTransientError,
  isSessionExpiredError,
  hasAppPushMfa,
  hasReadyOtpInput,
  hasCaptcha,
  hasPasswordInput: Boolean(passwordInput),
  hasEmailInput: Boolean(emailInput),
  emailValue: emailInput ? (emailInput.value || '') : '',
  otpCount: readyOtpBoxInputs.length,
  sampleText: bodyTextRaw.slice(0, 320),
  buttonTexts: buttonTexts.slice(0, 20),
  viewportCollapsed: window.innerWidth < 300 || window.innerHeight < 300,
  documentHidden: Boolean(document.hidden),
  readyState: document.readyState || '',
};
"""


def build_local_handler(app_ref):
    class EpicBridgeHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, status_code, payload):
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _is_authorized(self):
            token = self.headers.get("X-Epic-Manager-Token", "")
            return token == LOCAL_BRIDGE_TOKEN

        def _read_json(self):
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            if length <= 0 or length > 2_000_000:
                return {}
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else {}
            except Exception:
                return {}

        def do_GET(self):
            if not self._is_authorized():
                self._send_json(401, {"ok": False, "error": "Unauthorized"})
                return
            if self.path == "/api/health":
                self._send_json(200, app_ref.get_bridge_health())
                return
            self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self):
            if not self._is_authorized():
                self._send_json(401, {"ok": False, "error": "Unauthorized"})
                return
            body = self._read_json()
            if self.path == "/api/queue-buyer":
                result = app_ref.queue_buyer_from_bridge(body)
                self._send_json(200 if result.get("ok") else 400, result)
                return
            if self.path == "/api/chat-message":
                result = app_ref.ingest_chat_message_from_bridge(body)
                self._send_json(200, result)
                return
            if self.path == "/api/outbox-claim":
                msg_id = str(body.get("id") or "")
                claimed = app_ref.claim_outbox_message(msg_id)
                self._send_json(200, {"ok": True, "claimed": bool(claimed)})
                return
            if self.path == "/api/outbox-fail":
                msg_id = str(body.get("id") or "")
                app_ref.fail_outbox_message(msg_id)
                self._send_json(200, {"ok": True})
                return
            if self.path == "/api/outbox-ack":
                msg_id = str(body.get("id") or "")
                app_ref.ack_outbox_message(msg_id)
                self._send_json(200, {"ok": True})
                return
            if self.path == "/api/ledger-rpc-result":
                result = app_ref.resolve_ledger_rpc_result(body)
                self._send_json(200, result)
                return
            if self.path == "/api/check-completed":
                result = app_ref.check_and_kill_completed_sessions(manual=True)
                self._send_json(200 if result.get("ok") else 502, result)
                return
            if self.path == "/api/auto-auth-state":
                result = app_ref.set_auto_auth_state_from_bridge(body)
                self._send_json(200, result)
                return
            self._send_json(404, {"ok": False, "error": "Not found"})

    return EpicBridgeHandler


class EpicManagerApp:
    def _apply_dark_titlebar(self, win):
        if os.name != "nt":
            return
        try:
            win.update_idletasks()
            hwnd = ctypes.windll.user32.GetParent(win.winfo_id()) or win.winfo_id()
            val = ctypes.c_int(1)
            for attr in (20, 19):
                ctypes.windll.dwmapi.DwmSetWindowAttribute(
                    hwnd, attr, ctypes.byref(val), ctypes.sizeof(val)
                )
        except Exception:
            pass

    def _make_flat_button(
        self,
        parent,
        text,
        command,
        bg,
        fg,
        hover_bg=None,
        border=None,
        font_size=9,
        padx=10,
        pady=4,
        width=None,
    ):
        t = LEDGER_THEME
        hbg = hover_bg or t["secondary_hover"]
        bdr = border or t["border"]
        kw = {
            "text": text,
            "font": (getattr(self, "ui_font", "Consolas"), font_size, "bold"),
            "bg": bg,
            "fg": fg,
            "activebackground": hbg,
            "activeforeground": fg,
            "relief": "flat",
            "bd": 0,
            "highlightthickness": 1,
            "highlightbackground": bdr,
            "highlightcolor": bdr,
            "cursor": "hand2",
            "padx": padx,
            "pady": pady,
            "command": command,
        }
        if width is not None:
            kw["width"] = width
        btn = tk.Button(parent, **kw)
        btn._base_bg = bg
        btn._hover_bg = hbg
        btn._ledger_flat = True
        btn.bind("<Enter>", lambda _e, b=btn: b.config(bg=getattr(b, "_hover_bg", b.cget("bg"))))
        btn.bind("<Leave>", lambda _e, b=btn: b.config(bg=getattr(b, "_base_bg", b.cget("bg"))))
        return btn

    def _update_flat_button(self, btn, text=None, bg=None, fg=None, hover_bg=None, border=None):
        if not btn:
            return
        cfg = {}
        if text is not None:
            cfg["text"] = text
        if bg is not None:
            cfg["bg"] = bg
        if fg is not None:
            cfg["fg"] = fg
        if getattr(btn, "_ledger_flat", False):
            hbg = hover_bg or bg
            if bg is not None:
                btn._base_bg = bg
            if hbg is not None:
                btn._hover_bg = hbg
                cfg["activebackground"] = hbg
            if fg is not None:
                cfg["activeforeground"] = fg
            if border is not None:
                cfg["highlightbackground"] = border
                cfg["highlightcolor"] = border
        btn.config(**cfg)

    def __init__(self, root):
        t = LEDGER_THEME
        self.root = root
        self.root.title("EPIC MANAGER · LEDGER BRIDGE")
        self.root.geometry("800x600")
        self.root.minsize(700, 440)
        self.root.configure(bg=t["bg"])

        self.settings_path = SETTINGS_FILE_PATH
        loaded_cfg = self._load_manager_settings()
        self.manual_login_mode = loaded_cfg["manual_login_mode"]
        self.auto_kill_completed = loaded_cfg["auto_kill_completed"]
        self.auto_minimize_on_wait = loaded_cfg["auto_minimize_on_wait"]
        self.always_on_top = loaded_cfg["always_on_top"]
        self.max_active_browsers = loaded_cfg["max_active_browsers"]
        self.use_hardware_gpu = loaded_cfg["use_hardware_gpu"]
        self.close_idle_browsers = loaded_cfg["close_idle_browsers"]

        self.root.attributes("-topmost", self.always_on_top)
        self._apply_dark_titlebar(self.root)

        try:
            avail_fonts = set(tkfont.families())
        except Exception:
            avail_fonts = set()
        self.ui_font = next(
            (f for f in ("JetBrains Mono", "Cascadia Mono", "Consolas") if f in avail_fonts),
            "Consolas",
        )

        self.base_dir = os.path.abspath("temp_epic_sessions")
        os.makedirs(self.base_dir, exist_ok=True)

        self.active_sessions = {}
        self.sessions_lock = threading.RLock()
        self._active_slot_lock = threading.Lock()
        self._active_slot_cond = threading.Condition(self._active_slot_lock)
        self._active_slot_holders = set()
        self.outbox_lock = threading.Lock()
        self.extension_outbox = []
        self.ledger_rpc_lock = threading.Lock()
        self.extension_ledger_rpcs = []
        self.ledger_rpc_waiters = {}
        self.prefer_extension_ledger_rpc = False
        self.webhook_secret = load_webhook_secret()
        self.bridge_server = None
        self.reap_lock = threading.Lock()
        self.manual_login_mode_var = tk.BooleanVar(value=self.manual_login_mode)
        self.auto_kill_completed_var = tk.BooleanVar(value=self.auto_kill_completed)
        self.auto_minimize_on_wait_var = tk.BooleanVar(value=self.auto_minimize_on_wait)
        self.always_on_top_var = tk.BooleanVar(value=self.always_on_top)
        self.use_hardware_gpu_var = tk.BooleanVar(value=self.use_hardware_gpu)
        self.close_idle_browsers_var = tk.BooleanVar(value=self.close_idle_browsers)
        self.auto_auth_enabled = False
        self.auto_auth_pending = None
        self.auto_auth_var = tk.BooleanVar(value=False)
        self._active_tab = "sessions"

        # Scrollbar Theme
        try:
            style = ttk.Style(root)
            style.theme_use("clam")
            style.configure(
                "Ledger.Vertical.TScrollbar",
                troughcolor=t["bg"],
                background=t["border"],
                darkcolor=t["border"],
                lightcolor=t["border"],
                bordercolor=t["bg"],
                arrowcolor=t["muted"],
                borderwidth=0,
                relief="flat",
            )
            style.map(
                "Ledger.Vertical.TScrollbar",
                background=[("active", t["muted"])],
            )
        except Exception:
            pass

        # Persistent Header Bar + Tab Navigation
        top_frame = tk.Frame(root, bg=t["bg"])
        top_frame.pack(fill="x", padx=16, pady=(12, 6))

        header_row = tk.Frame(top_frame, bg=t["bg"])
        header_row.pack(fill="x", pady=(0, 8))
        brand_box = tk.Frame(header_row, bg=t["bg"])
        brand_box.pack(side="left")
        tk.Frame(brand_box, bg=t["primary"], width=10, height=10).pack(side="left", padx=(0, 8))
        tk.Label(
            brand_box,
            text="EPIC MANAGER",
            font=(self.ui_font, 12, "bold"),
            bg=t["bg"],
            fg=t["fg"],
        ).pack(side="left")
        tk.Label(
            brand_box,
            text="AUTO LOGIN · 2FA · LEDGER AUTH",
            font=(self.ui_font, 8),
            bg=t["bg"],
            fg=t["muted"],
        ).pack(side="left", padx=(10, 0), pady=(2, 0))

        self.bridge_label = tk.Label(
            header_row,
            text=f"BRIDGE :{LOCAL_BRIDGE_PORT} · STARTING",
            font=(self.ui_font, 8, "bold"),
            bg=t["card"],
            fg=t["muted"],
            padx=8,
            pady=3,
            highlightthickness=1,
            highlightbackground=t["border"],
        )
        self.bridge_label.pack(side="right")

        tab_bar = tk.Frame(top_frame, bg=t["bg"])
        tab_bar.pack(fill="x")
        self.tab_sessions_btn = self._make_flat_button(
            tab_bar,
            text="SESSIONS",
            command=lambda: self.switch_tab("sessions"),
            bg=t["card"],
            fg=t["primary"],
            hover_bg=t["secondary_hover"],
            border=t["primary"],
            font_size=8,
            padx=14,
            pady=4,
        )
        self.tab_sessions_btn.pack(side="left", padx=(0, 6))
        self.tab_settings_btn = self._make_flat_button(
            tab_bar,
            text="SETTINGS",
            command=lambda: self.switch_tab("settings"),
            bg=t["bg"],
            fg=t["muted"],
            hover_bg=t["secondary_hover"],
            border=t["border"],
            font_size=8,
            padx=14,
            pady=4,
        )
        self.tab_settings_btn.pack(side="left")

        self.mode_badge_btn = self._make_flat_button(
            tab_bar,
            text="MODE: FULL AUTO",
            command=lambda: self.switch_tab("settings"),
            bg=t["card"],
            fg=t["primary"],
            hover_bg=t["secondary_hover"],
            border=t["border"],
            font_size=8,
            padx=10,
            pady=4,
        )
        self.mode_badge_btn.pack(side="right")

        # Tab Body Container
        self.tab_body = tk.Frame(root, bg=t["bg"])
        self.tab_body.pack(fill="both", expand=True)

        # ---------- SESSIONS TAB ----------
        self.sessions_tab_frame = tk.Frame(self.tab_body, bg=t["bg"])

        # Launch & Action Card
        launch_card = tk.Frame(
            self.sessions_tab_frame,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=12,
            pady=10,
        )
        launch_card.pack(fill="x", padx=16, pady=(2, 4))

        tk.Label(
            launch_card,
            text="BUYER / SESSION",
            font=(self.ui_font, 8, "bold"),
            bg=t["card"],
            fg=t["muted"],
        ).pack(anchor="w", pady=(0, 5))

        input_row = tk.Frame(launch_card, bg=t["card"])
        input_row.pack(fill="x")

        self.entry = tk.Entry(
            input_row,
            font=(self.ui_font, 11),
            width=22,
            bg=t["secondary"],
            fg=t["fg"],
            insertbackground=t["primary"],
            selectbackground=t["primary"],
            selectforeground=t["primary_fg"],
            relief="flat",
            bd=6,
            highlightthickness=1,
            highlightbackground=t["border"],
            highlightcolor=t["primary"],
        )
        self.entry.pack(side="left", padx=(0, 8), fill="x", expand=True)
        self.entry.focus()
        self.entry.bind("<Return>", lambda event: self.launch_chrome())

        self._make_flat_button(
            input_row,
            text="OPEN BUYER",
            command=self.launch_chrome,
            bg=t["primary"],
            fg=t["primary_fg"],
            hover_bg=t["primary_hover"],
            border=t["primary"],
            font_size=9,
            padx=12,
            pady=5,
        ).pack(side="left", padx=(0, 5))
        self._make_flat_button(
            input_row,
            text="FLUSH RAM",
            command=self.flush_all_ram,
            bg=t["secondary"],
            fg=t["fg"],
            hover_bg=t["secondary_hover"],
            border=t["border"],
            font_size=9,
            padx=10,
            pady=5,
        ).pack(side="left", padx=(0, 5))
        self._make_flat_button(
            input_row,
            text="KILL COMPLETED",
            command=self.trigger_kill_completed_now,
            bg=t["amber_bg"],
            fg=t["amber"],
            hover_bg=t["amber_border"],
            border=t["amber_border"],
            font_size=9,
            padx=10,
            pady=5,
        ).pack(side="left")

        # Status & Toggles Strip
        status_row = tk.Frame(self.sessions_tab_frame, bg=t["bg"])
        status_row.pack(fill="x", padx=16, pady=(6, 4))
        self.count_label = tk.Label(
            status_row,
            text="ACTIVE BUYERS (0)",
            font=(self.ui_font, 9, "bold"),
            bg=t["bg"],
            fg=t["fg"],
        )
        self.count_label.pack(side="left")

        tk.Checkbutton(
            status_row,
            text="AUTO-KILL COMPLETED",
            font=(self.ui_font, 8, "bold"),
            bg=t["bg"],
            fg=t["fg"],
            activebackground=t["bg"],
            activeforeground=t["fg"],
            selectcolor=t["card"],
            highlightthickness=0,
            bd=0,
            cursor="hand2",
            variable=self.auto_kill_completed_var,
            command=self._toggle_auto_kill_completed,
        ).pack(side="right")
        tk.Checkbutton(
            status_row,
            text="AUTO-AUTH NEW ORDERS",
            font=(self.ui_font, 8, "bold"),
            bg=t["bg"],
            fg=t["primary"],
            activebackground=t["bg"],
            activeforeground=t["primary"],
            selectcolor=t["card"],
            highlightthickness=0,
            bd=0,
            cursor="hand2",
            variable=self.auto_auth_var,
            command=self._toggle_auto_auth_from_ui,
        ).pack(side="right", padx=(0, 12))
        self.reap_status_label = tk.Label(
            status_row,
            text="",
            font=(self.ui_font, 8),
            bg=t["bg"],
            fg=t["muted"],
        )
        self.reap_status_label.pack(side="right", padx=(0, 10))

        # Scrollable Dark List Area
        container = tk.Frame(
            self.sessions_tab_frame,
            bg=t["bg"],
            highlightthickness=1,
            highlightbackground=t["border"],
            bd=0,
        )
        container.pack(fill="both", expand=True, padx=16, pady=4)

        self.canvas = tk.Canvas(container, bg=t["bg"], highlightthickness=0, bd=0)
        self.scrollbar = ttk.Scrollbar(
            container,
            orient="vertical",
            command=self.canvas.yview,
            style="Ledger.Vertical.TScrollbar",
        )
        self.list_frame = tk.Frame(self.canvas, bg=t["bg"])

        self.list_frame.bind(
            "<Configure>",
            lambda e: self.canvas.configure(scrollregion=self.canvas.bbox("all")),
        )
        self.canvas_window = self.canvas.create_window((0, 0), window=self.list_frame, anchor="nw")
        self.canvas.bind("<Configure>", lambda e: self.canvas.itemconfig(self.canvas_window, width=e.width))
        self.canvas.configure(yscrollcommand=self.scrollbar.set)

        self.canvas.pack(side="left", fill="both", expand=True)
        self.scrollbar.pack(side="right", fill="y")

        # Bottom Actions
        bottom_frame = tk.Frame(self.sessions_tab_frame, bg=t["bg"])
        bottom_frame.pack(fill="x", padx=16, pady=(6, 12))
        self._make_flat_button(
            bottom_frame,
            text="KILL ALL & WIPE SESSIONS",
            command=self.cleanup_all,
            bg=t["danger_bg"],
            fg=t["negative"],
            hover_bg=t["destructive"],
            border=t["danger_border"],
            font_size=9,
            pady=7,
        ).pack(fill="x")

        # ---------- SETTINGS TAB ----------
        self.settings_tab_frame = tk.Frame(self.tab_body, bg=t["bg"])
        self._build_settings_tab_ui()

        # Context-aware mousewheel scrolling across active tab
        self.root.bind_all("<MouseWheel>", self._handle_mousewheel)

        self._refresh_mode_ui()
        self.switch_tab("sessions")

        self.root.protocol("WM_DELETE_WINDOW", self.on_closing)

        # Recover already-open buyer windows WITHOUT waking them all at once
        self.recover_existing_sessions()
        self.start_local_bridge()

        self.ledger_link = LedgerLink(
            self, sys.modules[__name__], LEDGER_BASE_URL, on_status=self._show_ledger_status
        )
        threading.Thread(target=self.idle_browser_closer, daemon=True).start()
        threading.Thread(target=self.completed_order_reaper, daemon=True).start()
        if os.name == "nt":
            threading.Thread(target=self.window_interaction_watcher, daemon=True).start()

    def _build_settings_tab_ui(self):
        t = LEDGER_THEME
        fnt = getattr(self, "ui_font", "Consolas")

        settings_container = tk.Frame(self.settings_tab_frame, bg=t["bg"], bd=0)
        settings_container.pack(fill="both", expand=True, padx=16, pady=(2, 12))

        self.settings_canvas = tk.Canvas(settings_container, bg=t["bg"], highlightthickness=0, bd=0)
        settings_sb = ttk.Scrollbar(
            settings_container,
            orient="vertical",
            command=self.settings_canvas.yview,
            style="Ledger.Vertical.TScrollbar",
        )
        settings_inner = tk.Frame(self.settings_canvas, bg=t["bg"])
        settings_inner.bind(
            "<Configure>",
            lambda _e: self.settings_canvas.configure(scrollregion=self.settings_canvas.bbox("all")),
        )
        win_id = self.settings_canvas.create_window((0, 0), window=settings_inner, anchor="nw")
        self.settings_canvas.bind("<Configure>", lambda e: self.settings_canvas.itemconfig(win_id, width=e.width))
        self.settings_canvas.configure(yscrollcommand=settings_sb.set)
        self.settings_canvas.pack(side="left", fill="both", expand=True)
        settings_sb.pack(side="right", fill="y")

        # Card 1: LOGIN MODE
        mode_card = tk.Frame(
            settings_inner,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=14,
            pady=12,
        )
        mode_card.pack(fill="x", pady=(0, 10))
        tk.Label(
            mode_card,
            text="LOGIN MODE",
            font=(fnt, 9, "bold"),
            bg=t["card"],
            fg=t["fg"],
        ).pack(anchor="w")
        tk.Label(
            mode_card,
            text="Saved automatically · Applies immediately to new & active browsers.",
            font=(fnt, 8),
            bg=t["card"],
            fg=t["muted"],
        ).pack(anchor="w", pady=(2, 10))

        self.mode_full_auto_card, self.mode_full_auto_badge, self.mode_full_auto_title, self.mode_full_auto_desc = (
            self._build_mode_option_card(
                mode_card,
                title="FULL AUTO",
                description=(
                    "Auto-fills email & password from PlayerOK, switches 2FA to email, waits for & "
                    "enters 6-digit code, bypasses popups, and confirms with Ledger in background."
                ),
                on_click=lambda: self.set_manual_login_mode(False),
            )
        )
        self.mode_full_auto_card.pack(fill="x", pady=(0, 8))

        (
            self.mode_manual_login_card,
            self.mode_manual_login_badge,
            self.mode_manual_login_title,
            self.mode_manual_login_desc,
        ) = self._build_mode_option_card(
            mode_card,
            title="MANUAL EMAIL & PASSWORD",
            description=(
                "Opens browser on-screen so you enter email & password yourself. Automatically switches "
                "2FA to email, requests & inputs the 6-digit code, dismisses popups, confirms with "
                "Ledger, and sends messages as usual."
            ),
            on_click=lambda: self.set_manual_login_mode(True),
        )
        self.mode_manual_login_card.pack(fill="x")

        # Card 2: AUTOMATION & WINDOW
        auto_card = tk.Frame(
            settings_inner,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=14,
            pady=12,
        )
        auto_card.pack(fill="x", pady=(0, 10))
        tk.Label(
            auto_card,
            text="AUTOMATION & WINDOW",
            font=(fnt, 9, "bold"),
            bg=t["card"],
            fg=t["fg"],
        ).pack(anchor="w", pady=(0, 8))

        checkbox_items = (
            ("AUTO-AUTH NEW ORDERS", t["primary"], self.auto_auth_var, self._toggle_auto_auth_from_ui),
            ("AUTO-KILL COMPLETED ORDERS", t["fg"], self.auto_kill_completed_var, self._toggle_auto_kill_completed),
            (
                "AUTO-MINIMIZE WHEN WAITING FOR 2FA / AUTHENTICATED",
                t["fg"],
                self.auto_minimize_on_wait_var,
                self._toggle_auto_minimize_on_wait,
            ),
            (
                "KEEP MANAGER WINDOW ALWAYS ON TOP",
                t["fg"],
                self.always_on_top_var,
                self._toggle_always_on_top,
            ),
        )
        for label_text, fg_color, var, cmd in checkbox_items:
            tk.Checkbutton(
                auto_card,
                text=label_text,
                font=(fnt, 8, "bold"),
                bg=t["card"],
                fg=fg_color,
                activebackground=t["card"],
                activeforeground=fg_color,
                selectcolor=t["secondary"],
                highlightthickness=0,
                bd=0,
                anchor="w",
                cursor="hand2",
                variable=var,
                command=cmd,
            ).pack(fill="x", pady=3)

        # Card 3: PERFORMANCE
        perf_card = tk.Frame(
            settings_inner,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=14,
            pady=12,
        )
        perf_card.pack(fill="x", pady=(0, 10))
        tk.Label(
            perf_card,
            text="PERFORMANCE",
            font=(fnt, 9, "bold"),
            bg=t["card"],
            fg=t["fg"],
        ).pack(anchor="w")
        tk.Label(
            perf_card,
            text="Extra orders queue at 0 MB RAM / 0% CPU until the active browser sleeps (waiting for 2FA) or finishes.",
            font=(fnt, 8),
            bg=t["card"],
            fg=t["muted"],
            wraplength=670,
            justify="left",
        ).pack(anchor="w", pady=(2, 8))

        tk.Label(
            perf_card,
            text="MAX ACTIVE BROWSERS AT ONCE",
            font=(fnt, 8, "bold"),
            bg=t["card"],
            fg=t["muted"],
        ).pack(anchor="w", pady=(0, 4))
        slot_row = tk.Frame(perf_card, bg=t["card"])
        slot_row.pack(fill="x", pady=(0, 8))
        self.max_browser_btns = {}
        for n, label in ((1, "1 (LIGHTEST)"), (2, "2"), (3, "3")):
            b = self._make_flat_button(
                slot_row,
                text=label,
                command=lambda val=n: self.set_max_active_browsers(val),
                bg=t["secondary"],
                fg=t["fg"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
                font_size=8,
                padx=12,
                pady=4,
            )
            b.pack(side="left", padx=(0, 6))
            self.max_browser_btns[n] = b

        tk.Checkbutton(
            perf_card,
            text="USE HARDWARE GPU (LESS CPU, MORE VRAM)",
            font=(fnt, 8, "bold"),
            bg=t["card"],
            fg=t["fg"],
            activebackground=t["card"],
            activeforeground=t["fg"],
            selectcolor=t["secondary"],
            highlightthickness=0,
            bd=0,
            anchor="w",
            cursor="hand2",
            variable=self.use_hardware_gpu_var,
            command=self._toggle_use_hardware_gpu,
        ).pack(fill="x", pady=(2, 0))
        tk.Checkbutton(
            perf_card,
            text="CLOSE IDLE BROWSERS (REOPEN ON DEMAND, 2FA WAITS STAY OPEN)",
            font=(fnt, 8, "bold"),
            bg=t["card"],
            fg=t["fg"],
            activebackground=t["card"],
            activeforeground=t["fg"],
            selectcolor=t["secondary"],
            highlightthickness=0,
            bd=0,
            anchor="w",
            cursor="hand2",
            variable=self.close_idle_browsers_var,
            command=self._toggle_close_idle_browsers,
        ).pack(fill="x", pady=(2, 0))

        # Ledger connection
        link_card = tk.Frame(
            settings_inner,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=14,
            pady=12,
        )
        link_card.pack(fill="x", pady=(0, 10))
        tk.Label(
            link_card, text="CONNECT TO LEDGER", font=(fnt, 9, "bold"), bg=t["card"], fg=t["fg"]
        ).pack(anchor="w")
        tk.Label(
            link_card,
            text="Paste the PC key from the Ledger's Live logins page. New orders then arrive without the extension.",
            font=(fnt, 8),
            bg=t["card"],
            fg=t["muted"],
            wraplength=670,
            justify="left",
        ).pack(anchor="w", pady=(2, 8))
        link_row = tk.Frame(link_card, bg=t["card"])
        link_row.pack(fill="x")
        self.ledger_key_entry = tk.Entry(
            link_row, show="*", font=(fnt, 9), bg=t["secondary"], fg=t["fg"], insertbackground=t["fg"], relief="flat"
        )
        self.ledger_key_entry.pack(side="left", fill="x", expand=True, ipady=5, padx=(0, 6))
        for label, command in (
            ("CONNECT", self._connect_ledger_link),
            ("MARKETPLACE SIGN-IN", lambda: self.ledger_link.open_marketplace_sign_in()),
        ):
            self._make_flat_button(
                link_row,
                text=label,
                command=command,
                bg=t["secondary"],
                fg=t["fg"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
                font_size=8,
                padx=10,
                pady=4,
            ).pack(side="left", padx=(0, 6))
        self.ledger_status_label = tk.Label(
            link_card, text="", font=(fnt, 8, "bold"), bg=t["card"], fg=t["muted"], anchor="w"
        )
        self.ledger_status_label.pack(fill="x", pady=(8, 0))

        # Card 4: BRIDGE & DEFAULTS
        info_card = tk.Frame(
            settings_inner,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=14,
            pady=12,
        )
        info_card.pack(fill="x")
        tk.Label(
            info_card,
            text="BRIDGE & DEFAULTS",
            font=(fnt, 9, "bold"),
            bg=t["card"],
            fg=t["fg"],
        ).pack(anchor="w", pady=(0, 6))

        for line in (
            f"LOCAL BRIDGE: http://{LOCAL_BRIDGE_HOST}:{LOCAL_BRIDGE_PORT}",
            f"LEDGER: {LEDGER_BASE_URL}",
            f"SETTINGS FILE: {self.settings_path}",
        ):
            tk.Label(
                info_card,
                text=line,
                font=(fnt, 8),
                bg=t["card"],
                fg=t["muted"],
                anchor="w",
                justify="left",
            ).pack(fill="x", pady=1)

        btn_row = tk.Frame(info_card, bg=t["card"])
        btn_row.pack(fill="x", pady=(10, 0))
        self._make_flat_button(
            btn_row,
            text="RESET DEFAULTS",
            command=self.reset_manager_settings,
            bg=t["secondary"],
            fg=t["fg"],
            hover_bg=t["secondary_hover"],
            border=t["border"],
            font_size=8,
            padx=12,
            pady=4,
        ).pack(side="left")

    def _build_mode_option_card(self, parent, title, description, on_click):
        t = LEDGER_THEME
        fnt = getattr(self, "ui_font", "Consolas")
        card = tk.Frame(
            parent,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            padx=12,
            pady=10,
            cursor="hand2",
        )
        top = tk.Frame(card, bg=t["card"], cursor="hand2")
        top.pack(fill="x")
        title_lbl = tk.Label(
            top,
            text=title,
            font=(fnt, 9, "bold"),
            bg=t["card"],
            fg=t["fg"],
            anchor="w",
            cursor="hand2",
        )
        title_lbl.pack(side="left")
        badge_lbl = tk.Label(
            top,
            text="SELECT",
            font=(fnt, 7, "bold"),
            bg=t["secondary"],
            fg=t["muted"],
            padx=7,
            pady=2,
            cursor="hand2",
        )
        badge_lbl.pack(side="right")
        desc_lbl = tk.Label(
            card,
            text=description,
            font=(fnt, 8),
            bg=t["card"],
            fg=t["muted"],
            anchor="w",
            justify="left",
            wraplength=670,
            cursor="hand2",
        )
        desc_lbl.pack(fill="x", pady=(5, 0))
        for widget in (card, top, title_lbl, badge_lbl, desc_lbl):
            widget.bind("<Button-1>", lambda _e, fn=on_click: fn())
        card._top_row = top
        return card, badge_lbl, title_lbl, desc_lbl

    def _handle_mousewheel(self, event):
        step = int(-1 * (event.delta / 120))
        if getattr(self, "_active_tab", "sessions") == "settings":
            target = getattr(self, "settings_canvas", None)
        else:
            target = getattr(self, "canvas", None)
        if target and target.winfo_exists():
            target.yview_scroll(step, "units")

    def switch_tab(self, tab_name):
        t = LEDGER_THEME
        target_tab = "settings" if tab_name == "settings" else "sessions"
        self._active_tab = target_tab
        sessions_frame = getattr(self, "sessions_tab_frame", None)
        settings_frame = getattr(self, "settings_tab_frame", None)
        if target_tab == "settings":
            if sessions_frame:
                sessions_frame.pack_forget()
            if settings_frame:
                settings_frame.pack(fill="both", expand=True)
            self._update_flat_button(
                getattr(self, "tab_sessions_btn", None),
                bg=t["bg"],
                fg=t["muted"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
            )
            self._update_flat_button(
                getattr(self, "tab_settings_btn", None),
                bg=t["card"],
                fg=t["primary"],
                hover_bg=t["secondary_hover"],
                border=t["primary"],
            )
        else:
            if settings_frame:
                settings_frame.pack_forget()
            if sessions_frame:
                sessions_frame.pack(fill="both", expand=True)
            self._update_flat_button(
                getattr(self, "tab_sessions_btn", None),
                bg=t["card"],
                fg=t["primary"],
                hover_bg=t["secondary_hover"],
                border=t["primary"],
            )
            self._update_flat_button(
                getattr(self, "tab_settings_btn", None),
                bg=t["bg"],
                fg=t["muted"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
            )

    def _load_manager_settings(self):
        cfg = dict(DEFAULT_MANAGER_SETTINGS)
        path = getattr(self, "settings_path", SETTINGS_FILE_PATH)
        if not path or not os.path.exists(path):
            return cfg
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for k in ("manual_login_mode", "auto_kill_completed", "auto_minimize_on_wait", "always_on_top", "use_hardware_gpu", "close_idle_browsers"):
                    # Older settings files stored GPU=off as the default, not as a choice.
                    if k == "use_hardware_gpu" and raw.get("perf_settings_version") != PERF_SETTINGS_VERSION:
                        continue
                    if isinstance(raw.get(k), bool):
                        cfg[k] = raw[k]
                if isinstance(raw.get("max_active_browsers"), (int, float)) and not isinstance(raw.get("max_active_browsers"), bool):
                    cfg["max_active_browsers"] = max(1, min(3, int(raw["max_active_browsers"])))
        except Exception:
            pass
        return cfg

    def _save_manager_settings(self):
        path = getattr(self, "settings_path", SETTINGS_FILE_PATH)
        if not path:
            return
        data = {
            "manual_login_mode": bool(getattr(self, "manual_login_mode", False)),
            "auto_kill_completed": bool(getattr(self, "auto_kill_completed", True)),
            "auto_minimize_on_wait": bool(getattr(self, "auto_minimize_on_wait", True)),
            "always_on_top": bool(getattr(self, "always_on_top", True)),
            "max_active_browsers": max(1, min(3, int(getattr(self, "max_active_browsers", 1)))),
            "use_hardware_gpu": bool(getattr(self, "use_hardware_gpu", True)),
            "close_idle_browsers": bool(getattr(self, "close_idle_browsers", True)),
            "perf_settings_version": PERF_SETTINGS_VERSION,
        }
        try:
            parent = os.path.dirname(path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
        except Exception:
            pass

    def _refresh_mode_ui(self):
        t = LEDGER_THEME
        is_manual = bool(getattr(self, "manual_login_mode", False))
        badge_btn = getattr(self, "mode_badge_btn", None)
        if badge_btn and badge_btn.winfo_exists():
            if is_manual:
                self._update_flat_button(
                    badge_btn,
                    text="MODE: MANUAL LOGIN",
                    bg=t["info_bg"],
                    fg=t["info"],
                    hover_bg=t["info_border"],
                    border=t["info_border"],
                )
            else:
                self._update_flat_button(
                    badge_btn,
                    text="MODE: FULL AUTO",
                    bg=t["card"],
                    fg=t["primary"],
                    hover_bg=t["secondary_hover"],
                    border=t["border"],
                )

        def style_card(card, badge, title_lbl, desc_lbl, active):
            if not card or not card.winfo_exists():
                return
            bg = t["secondary"] if active else t["card"]
            bdr = t["primary"] if active else t["border"]
            card.config(bg=bg, highlightbackground=bdr, highlightcolor=bdr)
            if getattr(card, "_top_row", None):
                card._top_row.config(bg=bg)
            title_lbl.config(bg=bg, fg=t["primary"] if active else t["fg"])
            desc_lbl.config(bg=bg, fg=t["fg"] if active else t["muted"])
            badge.config(
                text="ACTIVE" if active else "SELECT",
                bg=t["primary"] if active else t["secondary"],
                fg=t["primary_fg"] if active else t["muted"],
            )

        style_card(
            getattr(self, "mode_full_auto_card", None),
            getattr(self, "mode_full_auto_badge", None),
            getattr(self, "mode_full_auto_title", None),
            getattr(self, "mode_full_auto_desc", None),
            not is_manual,
        )
        style_card(
            getattr(self, "mode_manual_login_card", None),
            getattr(self, "mode_manual_login_badge", None),
            getattr(self, "mode_manual_login_title", None),
            getattr(self, "mode_manual_login_desc", None),
            is_manual,
        )
        cur_max = max(1, min(3, int(getattr(self, "max_active_browsers", 1))))
        for n, btn in (getattr(self, "max_browser_btns", None) or {}).items():
            if not btn or not btn.winfo_exists():
                continue
            active = n == cur_max
            self._update_flat_button(
                btn,
                bg=t["primary"] if active else t["secondary"],
                fg=t["primary_fg"] if active else t["fg"],
                hover_bg=t["primary_hover"] if active else t["secondary_hover"],
                border=t["primary"] if active else t["border"],
            )

    def _wake_all_sessions(self):
        with self.sessions_lock:
            snapshot = list(self.active_sessions.values())
        for s in snapshot:
            evt = s.get("wake_event")
            if evt:
                evt.set()

    def set_manual_login_mode(self, enabled):
        self.manual_login_mode = bool(enabled)
        var = getattr(self, "manual_login_mode_var", None)
        if var is not None:
            var.set(self.manual_login_mode)
        self._refresh_mode_ui()
        self._save_manager_settings()
        self._log_diag(f"[SETTINGS] manual_login_mode -> {self.manual_login_mode}")
        self._wake_all_sessions()

    def _toggle_auto_kill_completed(self):
        self.auto_kill_completed = bool(self.auto_kill_completed_var.get())
        self._save_manager_settings()

    def _toggle_auto_minimize_on_wait(self):
        self.auto_minimize_on_wait = bool(self.auto_minimize_on_wait_var.get())
        self._save_manager_settings()

    def _toggle_always_on_top(self):
        self.always_on_top = bool(self.always_on_top_var.get())
        try:
            self.root.attributes("-topmost", self.always_on_top)
        except Exception:
            pass
        self._save_manager_settings()

    def set_max_active_browsers(self, n):
        self.max_active_browsers = max(1, min(3, int(n)))
        self._refresh_mode_ui()
        self._save_manager_settings()
        self._ensure_slot_sync()
        with self._active_slot_cond:
            self._active_slot_cond.notify_all()
        self._log_diag(f"[SETTINGS] max_active_browsers -> {self.max_active_browsers}")
        self._wake_all_sessions()

    def _toggle_use_hardware_gpu(self):
        self.use_hardware_gpu = bool(self.use_hardware_gpu_var.get())
        self._save_manager_settings()
        self._log_diag(f"[SETTINGS] use_hardware_gpu -> {self.use_hardware_gpu}")

    def _connect_ledger_link(self):
        if self.ledger_link.set_token(self.ledger_key_entry.get()):
            self.ledger_key_entry.delete(0, tk.END)
            # The Ledger hands over new orders now; the extension must not open them a second time.
            self.auto_auth_var.set(False)
            self._toggle_auto_auth_from_ui()
        else:
            messagebox.showerror("Connect to Ledger", "That is not a PC key. Copy it again from Live logins.")

    def _show_ledger_status(self, text, ok):
        self.run_on_ui(
            lambda: self.ledger_status_label.config(text=text, fg=LEDGER_THEME["primary" if ok else "amber"])
        )

    def _toggle_close_idle_browsers(self):
        self.close_idle_browsers = bool(self.close_idle_browsers_var.get())
        self._save_manager_settings()
        self._log_diag(f"[SETTINGS] close_idle_browsers -> {self.close_idle_browsers}")

    def reset_manager_settings(self):
        self.manual_login_mode = DEFAULT_MANAGER_SETTINGS["manual_login_mode"]
        self.auto_kill_completed = DEFAULT_MANAGER_SETTINGS["auto_kill_completed"]
        self.auto_minimize_on_wait = DEFAULT_MANAGER_SETTINGS["auto_minimize_on_wait"]
        self.always_on_top = DEFAULT_MANAGER_SETTINGS["always_on_top"]
        self.max_active_browsers = DEFAULT_MANAGER_SETTINGS["max_active_browsers"]
        self.use_hardware_gpu = DEFAULT_MANAGER_SETTINGS["use_hardware_gpu"]
        self.close_idle_browsers = DEFAULT_MANAGER_SETTINGS["close_idle_browsers"]
        for attr, val in (
            ("manual_login_mode_var", self.manual_login_mode),
            ("auto_kill_completed_var", self.auto_kill_completed),
            ("auto_minimize_on_wait_var", self.auto_minimize_on_wait),
            ("always_on_top_var", self.always_on_top),
            ("use_hardware_gpu_var", self.use_hardware_gpu),
            ("close_idle_browsers_var", self.close_idle_browsers),
        ):
            var = getattr(self, attr, None)
            if var is not None:
                var.set(val)
        try:
            self.root.attributes("-topmost", self.always_on_top)
        except Exception:
            pass
        self._refresh_mode_ui()
        self._save_manager_settings()
        self._ensure_slot_sync()
        with self._active_slot_cond:
            self._active_slot_cond.notify_all()
        self._log_diag("[SETTINGS] reset defaults")
        self._wake_all_sessions()

    def _toggle_auto_auth_from_ui(self):
        enabled = bool(self.auto_auth_var.get())
        self.auto_auth_enabled = enabled
        self.auto_auth_pending = enabled
        self._log_diag(f"[AUTO_AUTH] UI toggle -> {enabled}")

    def set_auto_auth_state_from_bridge(self, payload):
        enabled = bool(payload.get("enabled"))
        ack_pending = bool(payload.get("ackPending"))
        if ack_pending:
            if self.auto_auth_pending == enabled:
                self.auto_auth_pending = None
                self.auto_auth_enabled = enabled
        else:
            self.auto_auth_pending = None
            self.auto_auth_enabled = enabled
            self.run_on_ui(lambda val=enabled: self.auto_auth_var.set(val))
        return {
            "ok": True,
            "autoAuthEnabled": self.auto_auth_enabled,
            "pendingAutoAuth": self.auto_auth_pending,
        }

    def _set_reap_status_text(self, text, color=None):
        def apply_ui():
            lbl = getattr(self, "reap_status_label", None)
            if lbl and lbl.winfo_exists():
                lbl.config(text=text, fg=color or LEDGER_THEME["muted"])

        self.run_on_ui(apply_ui)

    def _save_session_meta(self, session):
        """Persist non-sensitive order routing metadata inside the buyer profile folder."""
        if not session:
            return
        profile_dir = session.get("dir")
        if not profile_dir:
            return
        try:
            os.makedirs(profile_dir, exist_ok=True)
            meta = {
                "buyer_username": session.get("buyer_username"),
                "deal_id": session.get("deal_id"),
                "chat_id": session.get("chat_id"),
                "ledger_order_id": session.get("ledger_order_id"),
                "platform": normalize_platform(session.get("platform")),
                "state": session.get("state"),
                "created_at_ms": session.get("created_at_ms"),
            }
            meta_path = os.path.join(profile_dir, SESSION_META_FILENAME)
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(meta, f, separators=(",", ":"))
        except Exception:
            pass

    def _load_session_meta(self, profile_dir):
        """Load non-sensitive routing metadata saved alongside an existing buyer profile."""
        if not profile_dir:
            return {}
        meta_path = os.path.join(profile_dir, SESSION_META_FILENAME)
        if not os.path.exists(meta_path):
            return {}
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            return loaded if isinstance(loaded, dict) else {}
        except Exception:
            return {}

    def run_on_ui(self, fn):
        try:
            self.root.after(0, fn)
        except Exception:
            pass

    def sanitize_buyer_name(self, buyer_name):
        safe = "".join(c for c in str(buyer_name or "") if c.isalnum() or c in (" ", "_", "-")).rstrip().replace(" ", "_")
        return safe or f"buyer_{uuid.uuid4().hex[:6]}"

    def get_chrome_path(self):
        chrome_paths = [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            os.path.expanduser(r"~\AppData\Local\Google\Chrome\Application\chrome.exe"),
        ]
        return next((p for p in chrome_paths if os.path.exists(p)), None)

    def start_local_bridge(self):
        t = LEDGER_THEME
        try:
            handler = build_local_handler(self)
            self.bridge_server = ThreadingHTTPServer((LOCAL_BRIDGE_HOST, LOCAL_BRIDGE_PORT), handler)
            self.bridge_server.daemon_threads = True
            threading.Thread(target=self.bridge_server.serve_forever, daemon=True).start()
            self.bridge_label.config(
                text=f"BRIDGE :{LOCAL_BRIDGE_PORT} · ON",
                fg=t["primary"],
                highlightbackground=t["primary"],
            )
        except OSError as exc:
            self.bridge_label.config(
                text=f"BRIDGE ERR ({exc.strerror or 'port busy'})",
                fg=t["negative"],
                highlightbackground=t["danger_border"],
            )

    def update_counter(self):
        self.count_label.config(
            text=f"ACTIVE BUYERS ({len(self.active_sessions)})"
        )

    def get_free_port(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("", 0))
            return s.getsockname()[1]

    def get_session_tree_pids(self, pid):
        pids = {pid}
        try:
            parent = psutil.Process(pid)
            for c in parent.children(recursive=True):
                pids.add(c.pid)
        except Exception:
            pass
        return pids

    def _find_session_window_hwnds(self, session):
        if os.name != "nt":
            return []
        target_pids = self.get_session_tree_pids(session["pid"])
        user32 = ctypes.windll.user32
        WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        found_hwnds = []

        def callback(hwnd, _lparam):
            if user32.IsWindowVisible(hwnd):
                pid_out = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid_out))
                if pid_out.value in target_pids:
                    if user32.GetWindowTextLengthW(hwnd) > 0:
                        found_hwnds.append(hwnd)
            return True

        try:
            user32.EnumWindows(WNDENUMPROC(callback), 0)
        except Exception:
            pass
        return found_hwnds

    def _get_virtual_screen_bounds(self):
        if os.name != "nt":
            return (0, 0, 1920, 1080)
        try:
            user32 = ctypes.windll.user32
            vx = int(user32.GetSystemMetrics(76))  # SM_XVIRTUALSCREEN
            vy = int(user32.GetSystemMetrics(77))  # SM_YVIRTUALSCREEN
            vw = int(user32.GetSystemMetrics(78))  # SM_CXVIRTUALSCREEN
            vh = int(user32.GetSystemMetrics(79))  # SM_CYVIRTUALSCREEN
            if vw > 0 and vh > 0:
                return (vx, vy, vw, vh)
        except Exception:
            pass
        return (0, 0, 1920, 1080)

    def _get_offscreen_parking_pos(self):
        vx, vy, vw, _vh = self._get_virtual_screen_bounds()
        return (vx + vw + 400, max(vy, 0) + 100)

    def _get_session_hwnd(self, session):
        if os.name != "nt" or not session or not session.get("pid"):
            return None
        hwnd = session.get("hwnd")
        try:
            if hwnd and ctypes.windll.user32.IsWindow(hwnd):
                return hwnd
        except Exception:
            pass
        now = time.time()
        last_lookup = float(session.get("_last_hwnd_lookup_at") or 0.0)
        if last_lookup and (now - last_lookup) < 3.0:
            return None
        session["_last_hwnd_lookup_at"] = now
        hwnds = self._find_session_window_hwnds(session)
        if hwnds:
            session["hwnd"] = hwnds[0]
            return hwnds[0]
        return None

    def _is_hwnd_offscreen(self, hwnd):
        if os.name != "nt" or not hwnd:
            return False
        try:
            rect = WIN_RECT()
            if not ctypes.windll.user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                return False
            vx, vy, vw, vh = self._get_virtual_screen_bounds()
            return (
                rect.left >= vx + vw - 40
                or rect.right <= vx + 40
                or rect.top >= vy + vh - 40
                or rect.bottom <= vy + 40
            )
        except Exception:
            return False

    def _is_session_window_minimized(self, session):
        if os.name != "nt" or not session:
            return False
        hwnd = self._get_session_hwnd(session)
        if not hwnd:
            return False
        try:
            return bool(ctypes.windll.user32.IsIconic(hwnd))
        except Exception:
            return False

    def park_buyer_window_offscreen(self, buyer_name):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session or session.get("sleeping") or os.name != "nt":
            return False
        hwnd = self._get_session_hwnd(session)
        if not hwnd:
            return False
        off_x, off_y = self._get_offscreen_parking_pos()
        user32 = ctypes.windll.user32
        try:
            wp = WIN_WINDOWPLACEMENT()
            wp.length = ctypes.sizeof(WIN_WINDOWPLACEMENT)
            wp.flags = 0
            wp.showCmd = 4  # SW_SHOWNOACTIVATE
            wp.ptMinPosition = WIN_POINT(-32000, -32000)
            wp.ptMaxPosition = WIN_POINT(-1, -1)
            wp.rcNormalPosition = WIN_RECT(off_x, off_y, off_x + 1100, off_y + 820)
            user32.SetWindowPlacement(hwnd, ctypes.byref(wp))
            # HWND_BOTTOM = 1, SWP_NOACTIVATE (0x0010) | SWP_SHOWWINDOW (0x0040)
            user32.SetWindowPos(hwnd, 1, off_x, off_y, 1100, 820, 0x0010 | 0x0040)
            session["parked_offscreen"] = True
            return True
        except Exception:
            return False

    def _bring_hwnd_onscreen(self, hwnd, activate=False):
        if os.name != "nt" or not hwnd:
            return
        user32 = ctypes.windll.user32
        try:
            was_iconic = bool(user32.IsIconic(hwnd))
            was_offscreen = self._is_hwnd_offscreen(hwnd)
            if was_iconic:
                user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            if was_offscreen or self._is_hwnd_offscreen(hwnd):
                flags = 0x0040 if activate else (0x0010 | 0x0040)
                user32.SetWindowPos(hwnd, 0, 120, 70, 1100, 820, flags)
            if activate:
                user32.ShowWindow(hwnd, 5)  # SW_SHOW
                user32.SetForegroundWindow(hwnd)
        except Exception:
            pass

    def minimize_buyer_window(self, buyer_name):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session or session.get("sleeping"):
            return False
        cdp = session.get("cdp")
        if cdp and cdp.minimize_window():
            return True
        if os.name != "nt":
            return False
        user32 = ctypes.windll.user32
        hwnd = self._get_session_hwnd(session)
        if hwnd:
            try:
                user32.ShowWindow(hwnd, 6)  # SW_MINIMIZE
                return True
            except Exception:
                pass
        return False

    def focus_buyer_window(self, buyer_name):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session:
            return
        session["user_focused"] = True
        session["minimized_once"] = True
        session["parked_offscreen"] = False
        session["woken_by_peek"] = False
        if session.get("pid") is None:
            threading.Thread(
                target=lambda bk=buyer_name: self._materialize_queued_session(bk, force_visible=True),
                daemon=True,
            ).start()
            return
        if session.get("sleeping"):
            self.set_session_sleeping(buyer_name, False, from_ui=True)
        cdp = session.get("cdp")
        if cdp:
            threading.Thread(target=cdp.clear_background_viewport, daemon=True).start()
        if os.name != "nt":
            return
        hwnd = self._get_session_hwnd(session)
        if hwnd:
            self._bring_hwnd_onscreen(hwnd, activate=True)

    def _poll_window_interactions_once(self, prev_fg_hwnd=None):
        if os.name != "nt":
            return None
        user32 = ctypes.windll.user32
        try:
            fg_hwnd = user32.GetForegroundWindow()
        except Exception:
            return prev_fg_hwnd

        with self.sessions_lock:
            items = list(self.active_sessions.items())

        for buyer_key, session in items:
            hwnd = self._get_session_hwnd(session)
            if not hwnd:
                continue
            try:
                is_iconic = bool(user32.IsIconic(hwnd))
            except Exception:
                continue
            was_iconic = bool(session.get("_last_iconic", False))
            session["_last_iconic"] = is_iconic

            if not is_iconic and fg_hwnd == hwnd:
                is_offscreen = bool(session.get("parked_offscreen") or self._is_hwnd_offscreen(hwnd))
                just_focused_or_restored = (prev_fg_hwnd != hwnd) or was_iconic or is_offscreen
                if is_offscreen:
                    self._bring_hwnd_onscreen(hwnd, activate=False)
                    session["parked_offscreen"] = False
                    session["user_focused"] = True
                if session.get("sleeping") and just_focused_or_restored:
                    session["woken_by_peek"] = True
                    self.set_session_sleeping(buyer_key, False, from_ui=True)
                if is_offscreen:
                    cdp = session.get("cdp")
                    if cdp:
                        threading.Thread(target=cdp.clear_background_viewport, daemon=True).start()
            elif is_iconic and not session.get("sleeping"):
                state = session.get("state")
                if (
                    session.get("woken_by_peek")
                    and state in SLEEPABLE_WAIT_STATES
                    and session.get("auto_slept_state") == state
                    and not session.get("pending_2fa_code")
                ):
                    session["woken_by_peek"] = False
                    self.set_session_sleeping(buyer_key, True)
                elif state in ACTIVE_AUTO_STATES and not session.get("auto_paused"):
                    self.park_buyer_window_offscreen(buyer_key)

        return fg_hwnd

    def window_interaction_watcher(self):
        prev_fg_hwnd = None
        while True:
            try:
                prev_fg_hwnd = self._poll_window_interactions_once(prev_fg_hwnd)
            except Exception:
                pass
            time.sleep(0.40)

    def trim_process_tree_ram(self, pid):
        if not pid:
            return
        try:
            parent = psutil.Process(pid)
            for p in [parent] + parent.children(recursive=True):
                handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_QUERY_INFORMATION, False, p.pid)
                if handle:
                    EmptyWorkingSet(handle)
                    CloseHandle(handle)
        except Exception:
            pass

    def idle_browser_closer(self):
        """Close browsers that are only waiting. Replaces the old repeated RAM trimming, which
        pushed live memory to the pagefile and then forced Windows to read it back."""
        while True:
            time.sleep(IDLE_CLOSE_POLL_SEC)
            if not getattr(self, "close_idle_browsers", True):
                continue
            with self.sessions_lock:
                keys = list(self.active_sessions.keys())
            for key in keys:
                try:
                    self._close_idle_browser(key)
                except Exception as exc:
                    self._log_diag(f"[IDLE] close failed for buyer={key}: {exc}")

    def _is_idle_closable(self, session):
        delay = IDLE_CLOSE_DELAY_SEC.get(session.get("state"))
        if delay is None or not session.get("sleeping") or not session.get("pid"):
            return False
        if (
            session.get("auto_paused")
            or session.get("pending_wake_for_slot")
            or session.get("pending_2fa_code")
            or session.get("pending_2fa_resend")
            or session.get("force_ledger_auth")
        ):
            return False
        slept_at = session.setdefault("_slept_at", time.time())
        return (time.time() - slept_at) >= delay

    def _close_idle_browser(self, buyer_key):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_key)
        if not session or not self._is_idle_closable(session):
            return False
        with session["sleep_lock"]:
            # Re-check under the lock: a buyer message may have just woken this session.
            if not self._session_alive(buyer_key) or not self._is_idle_closable(session):
                return False
            pid, cdp = session["pid"], session.get("cdp")
            try:
                parent = psutil.Process(pid)
                procs = [parent] + parent.children(recursive=True)
            except Exception:
                procs = []
            # Detach first so the label loop and worker never see a dead PID.
            session["hibernated"] = True
            session["pid"] = None
            session["port"] = None
            session["cdp"] = None
            session["hwnd"] = None
            session["parked_offscreen"] = False

            if cdp and procs and session.get("state") == "AUTHENTICATED":
                # Clean exit so the profile on disk stays signed in if it is reopened.
                for p in procs:
                    try:
                        p.resume()
                    except Exception:
                        pass
                try:
                    cdp.call("Browser.close")
                    psutil.wait_procs(procs, timeout=3.0)
                except Exception:
                    pass
            if cdp:
                cdp.close()
            for p in procs:
                try:
                    p.kill()
                except Exception:
                    pass
            psutil.wait_procs(procs, timeout=3.0)
        self._log_diag(f"[IDLE] Closed idle browser for buyer={session.get('buyer_username') or buyer_key}")
        return True

    def flush_all_ram(self):
        with self.sessions_lock:
            items = list(self.active_sessions.items())
        now = time.time()
        for _, data in items:
            pid = data.get("pid")
            # Trimming an awake browser only causes page faults, so do sleeping ones only.
            if not pid or not data.get("sleeping"):
                continue
            self.trim_process_tree_ram(pid)
            data["_last_ram_trim_at"] = now

    def _banner_accent_for_state(self, state):
        t = LEDGER_THEME
        if state in ("WRONG_EMAIL", "WRONG_PASSWORD", "AUTH_FAILED"):
            return t["negative"]
        if state in ("NEEDS_CAPTCHA", "WAITING_2FA_APP", "NO_LEDGER_ORDER"):
            return t["amber"]
        if state in ("WAITING_CREDENTIALS", "WAITING_2FA_EMAIL"):
            return t["violet"]
        if (state in ACTIVE_AUTO_STATES and state != "STARTING") or state == "MANUAL_LOGIN":
            return t["info"]
        return t["primary"]

    def _build_banner_js(self, session, include_title=True):
        display_buyer = str(session.get("buyer_username") or session.get("buyer_key") or "").upper()
        status_text = session.get("banner_status") or f"BUYER: {display_buyer}"
        banner_text = (
            f"BUYER: {display_buyer}"
            if status_text == "MANUAL BROWSER"
            else f"BUYER: {display_buyer} | {status_text}"
        )
        accent = self._banner_accent_for_state(session.get("state"))
        t = LEDGER_THEME
        css = (
            f"position:fixed;top:0;left:0;width:100%;background:{t['bg']};color:{accent};"
            f"border-bottom:2px solid {accent};text-align:center;"
            f"font-family:'JetBrains Mono','Cascadia Mono',Consolas,monospace;"
            f"font-size:12px;font-weight:800;letter-spacing:0.06em;padding:5px 12px;"
            f"z-index:2147483647;box-shadow:0 4px 14px rgba(0,0,0,0.65);pointer-events:none;"
        )
        title_block = ""
        if include_title:
            title_block = (
                f"const tag = {json.dumps(f'[{display_buyer}] ')};"
                f"if (!document.title.startsWith(tag)) {{ document.title = tag + document.title; }}"
            )
        return banner_text, (
            f"""
            {title_block}
            if (document.body) {{
              let bar = document.getElementById('epic-buyer-bar');
              if (!bar) {{
                bar = document.createElement('div');
                bar.id = 'epic-buyer-bar';
                document.body.appendChild(bar);
              }}
              if (bar.getAttribute('data-style') !== {json.dumps(css)}) {{
                bar.style.cssText = {json.dumps(css)};
                bar.setAttribute('data-style', {json.dumps(css)});
              }}
              const nextTxt = {json.dumps(banner_text)};
              if (bar.textContent !== nextTxt) bar.textContent = nextTxt;
            }}
            """
        )

    def _push_banner_once(self, session):
        try:
            _, js_code = self._build_banner_js(session, include_title=False)
            session["cdp"].eval_js(js_code)
        except Exception:
            pass

    def set_session_sleeping(self, buyer_name, should_sleep, from_ui=False):
        """Thread-safe, idempotent sleep/wake helper for one buyer Chrome instance."""
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session:
            return False

        sleep_lock = session.setdefault("sleep_lock", threading.Lock())
        with sleep_lock:
            currently_sleeping = bool(session.get("sleeping"))
            target_sleep = bool(should_sleep)
            if currently_sleeping == target_sleep:
                return True

            if session.get("hibernated"):
                # Browser was closed while idle. Unblock the worker; it reopens Chrome when it gets a slot.
                session["hibernated"] = False
                session["sleeping"] = False
                self._set_sleep_btn_awake(session)
                session["wake_event"].set()
                return True

            pid = session.get("pid")
            if not pid:
                return False
            try:
                parent = psutil.Process(pid)
                children = parent.children(recursive=True)
            except Exception:
                return False

            t = LEDGER_THEME
            if target_sleep:
                self._push_banner_once(session)
                cdp = session.get("cdp")
                if cdp:
                    try:
                        cdp.call("Page.setWebLifecycleState", {"state": "frozen"})
                    except Exception:
                        pass
                    try:
                        cdp.close()
                    except Exception:
                        pass
                for p in children:
                    try:
                        p.suspend()
                    except Exception:
                        pass
                if os.name == "nt":
                    try:
                        parent.nice(psutil.IDLE_PRIORITY_CLASS)
                    except Exception:
                        pass
                self.trim_process_tree_ram(pid)
                session["_last_ram_trim_at"] = time.time()
                session["sleeping"] = True
                session["_slept_at"] = time.time()
                self._release_browser_slot(buyer_name, clear_waiter=True)

                def mark_ui_sleeping():
                    btn = session.get("sleep_btn")
                    if btn and btn.winfo_exists():
                        self._update_flat_button(
                            btn,
                            text="Wake",
                            bg=t["amber_bg"],
                            fg=t["amber"],
                            hover_bg=t["amber_border"],
                            border=t["amber_border"],
                        )

                self.run_on_ui(mark_ui_sleeping)
                self._log_diag(f"[RAM] Paused/slept browser for buyer={session.get('buyer_username') or buyer_name}")
                return True

            if os.name == "nt":
                try:
                    parent.nice(psutil.BELOW_NORMAL_PRIORITY_CLASS)
                except Exception:
                    pass
            for p in [parent] + children:
                for _ in range(6):
                    try:
                        p.resume()
                    except Exception:
                        pass
            session["sleeping"] = False
            self._set_sleep_btn_awake(session)
            if not from_ui:
                time.sleep(0.35)
            session["wake_event"].set()
            self._log_diag(f"[RAM] Resumed browser for buyer={session.get('buyer_username') or buyer_name}")
            return True

    def _set_sleep_btn_awake(self, session):
        t = LEDGER_THEME

        def mark_ui_awake():
            btn = session.get("sleep_btn")
            if btn and btn.winfo_exists():
                self._update_flat_button(
                    btn,
                    text="Sleep",
                    bg=t["secondary"],
                    fg=t["muted"],
                    hover_bg=t["secondary_hover"],
                    border=t["border"],
                )

        self.run_on_ui(mark_ui_awake)

    def toggle_sleep(self, buyer_name):
        """Wakes or sleeps a SINGLE buyer safely."""
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if session and session.get("hibernated"):
            self.focus_buyer_window(buyer_name)
            return
        if not session or not session.get("pid"):
            return
        session["woken_by_peek"] = False
        self.set_session_sleeping(buyer_name, not session.get("sleeping"), from_ui=True)

    def toggle_pause_auto(self, buyer_name):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session:
            return
        t = LEDGER_THEME
        session["auto_paused"] = not session.get("auto_paused", False)
        if session["auto_paused"]:
            self._release_browser_slot(buyer_name, clear_waiter=True)
            self._update_flat_button(
                session["pause_btn"],
                text="Auto",
                bg=t["info_bg"],
                fg=t["info"],
                hover_bg=t["info_border"],
                border=t["info_border"],
            )
            self.set_session_status(buyer_name, "PAUSED", "Paused (Manual Control)")
        else:
            session["consecutive_required_errors"] = 0
            self._update_flat_button(
                session["pause_btn"],
                text="Pause",
                bg=t["secondary"],
                fg=t["fg"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
            )
            self.ensure_worker_running(buyer_name)
            session["wake_event"].set()

    def set_session_status(self, buyer_name, state, custom_detail=None):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session:
            return
        session["state"] = state
        session["detail"] = custom_detail
        base_label, color = STATE_LABELS.get(state, (state, LEDGER_THEME["muted"]))
        display = f"{base_label} — {custom_detail}" if custom_detail else base_label
        session["banner_status"] = display.upper()

        def apply_ui():
            lbl = session.get("status_label")
            if lbl and lbl.winfo_exists():
                lbl.config(text=display, fg=color)
            accent_bar = session.get("accent_bar")
            if accent_bar and accent_bar.winfo_exists():
                accent_bar.config(bg=color)

        self.run_on_ui(apply_ui)

    def inject_label_loop(self, buyer_name, port):
        last_pushed_sig = None
        last_push_at = 0.0
        while True:
            with self.sessions_lock:
                session = self.active_sessions.get(buyer_name)
            if not session or session.get("port") != port:
                break
            pid = session.get("pid")
            if not pid:
                time.sleep(3.0)
                continue
            if not psutil.pid_exists(pid):
                self._log_diag(f"[EPIC] Chrome exited for buyer={session.get('buyer_username') or buyer_name}")
                self.set_session_status(buyer_name, "PAUSED", "Browser closed — Re-Auth or Kill")
                session["wake_event"].set()
                break
            if not session.get("sleeping", False):
                cdp = session.get("cdp")
                if cdp:
                    banner_text, js_code = self._build_banner_js(session, include_title=True)
                    accent = self._banner_accent_for_state(session.get("state"))
                    sig = (banner_text, accent)
                    now = time.time()
                    if sig != last_pushed_sig or (now - last_push_at) >= 15.0:
                        if cdp.eval_js_if_idle(js_code) is not None:
                            last_pushed_sig = sig
                            last_push_at = now
                time.sleep(3.0)
            else:
                time.sleep(4.0)

    def _sync_banner_now(self, session):
        if not session or session.get("sleeping"):
            return
        cdp = session.get("cdp")
        if not cdp:
            return
        try:
            _, js_code = self._build_banner_js(session, include_title=True)
            cdp.eval_js(js_code + "\nreturn true;")
        except Exception:
            pass

    def open_manual_input_modal(self, buyer_name):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
        if not session:
            return

        t = LEDGER_THEME
        fnt = getattr(self, "ui_font", "Consolas")
        modal = tk.Toplevel(self.root)
        modal.title(f"MANUAL INPUT · {session.get('buyer_username') or buyer_name}")
        modal.geometry("480x295")
        modal.configure(bg=t["bg"])
        modal.attributes("-topmost", True)
        self._apply_dark_titlebar(modal)

        tk.Label(
            modal,
            text=f"BUYER: {session.get('buyer_username') or buyer_name}",
            font=(fnt, 10, "bold"),
            bg=t["bg"],
            fg=t["primary"],
        ).pack(anchor="w", padx=14, pady=(12, 8))

        def _make_modal_entry(label_text):
            tk.Label(
                modal,
                text=label_text,
                font=(fnt, 8, "bold"),
                bg=t["bg"],
                fg=t["muted"],
            ).pack(anchor="w", padx=14)
            e = tk.Entry(
                modal,
                font=(fnt, 10),
                bg=t["secondary"],
                fg=t["fg"],
                insertbackground=t["primary"],
                relief="flat",
                bd=5,
                highlightthickness=1,
                highlightbackground=t["border"],
                highlightcolor=t["primary"],
            )
            e.pack(fill="x", padx=14, pady=(2, 8))
            return e

        email_var = _make_modal_entry("EMAIL (OPTIONAL)")
        pass_var = _make_modal_entry("PASSWORD (OPTIONAL)")
        code_var = _make_modal_entry("6-DIGIT 2FA CODE (OPTIONAL)")

        def _resume_and_wake_async(target_fn):
            threading.Thread(target=target_fn, daemon=True).start()

        def submit_manual():
            em = email_var.get().strip()
            pw = pass_var.get().strip()
            code = re.sub(r"\D", "", code_var.get().strip())
            q = session["cred_queue"]
            if em and pw:
                q.add_correction(combos=[(em, pw)], force_retry=True)
            elif em:
                q.add_correction(emails=[em], force_retry=True)
            elif pw:
                q.add_correction(passwords=[pw], preferred_email=session.get("current_email"), force_retry=True)
            if len(code) == 6:
                with session["input_lock"]:
                    session["pending_2fa_code"] = code
            session["auto_paused"] = False
            session["auto_slept_state"] = None
            session["pw_wave_attempts"] = 0
            session["email_wave_attempts"] = 0
            session["consecutive_required_errors"] = 0
            session["otp_fill_failures"] = 0
            self._reset_transient_retries(session)
            if em or pw:
                session["notified_wrong_email"] = False
                session["notified_wrong_password"] = False
            self._update_flat_button(
                session["pause_btn"],
                text="Pause",
                bg=t["secondary"],
                fg=t["fg"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
            )
            modal.destroy()

            def finish_wake():
                if session.get("sleeping"):
                    self.set_session_sleeping(buyer_name, False)
                self.ensure_worker_running(buyer_name)
                session["wake_event"].set()

            _resume_and_wake_async(finish_wake)

        def trigger_ledger_auth_now():
            session["force_ledger_auth"] = True
            session["auto_paused"] = False
            session["auto_slept_state"] = None
            session["pw_wave_attempts"] = 0
            session["email_wave_attempts"] = 0
            session["consecutive_required_errors"] = 0
            session["otp_fill_failures"] = 0
            self._reset_transient_retries(session)
            self._update_flat_button(
                session["pause_btn"],
                text="Pause",
                bg=t["secondary"],
                fg=t["fg"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
            )
            modal.destroy()

            def finish_wake():
                if session.get("sleeping"):
                    self.set_session_sleeping(buyer_name, False)
                self.ensure_worker_running(buyer_name)
                session["wake_event"].set()

            _resume_and_wake_async(finish_wake)

        def trigger_resend_2fa_now():
            session["pending_2fa_resend"] = True
            session["auto_paused"] = False
            session["auto_slept_state"] = None
            self._reset_transient_retries(session)
            self._update_flat_button(
                session["pause_btn"],
                text="Pause",
                bg=t["secondary"],
                fg=t["fg"],
                hover_bg=t["secondary_hover"],
                border=t["border"],
            )
            modal.destroy()

            def finish_wake():
                if session.get("sleeping"):
                    self.set_session_sleeping(buyer_name, False)
                self.ensure_worker_running(buyer_name)
                session["wake_event"].set()

            _resume_and_wake_async(finish_wake)

        btn_row = tk.Frame(modal, bg=t["bg"])
        btn_row.pack(fill="x", padx=14, pady=6)
        self._make_flat_button(
            btn_row,
            text="SUBMIT & RESUME",
            command=submit_manual,
            bg=t["primary"],
            fg=t["primary_fg"],
            hover_bg=t["primary_hover"],
            border=t["primary"],
            font_size=9,
            padx=12,
            pady=5,
        ).pack(side="left", padx=(0, 8))
        self._make_flat_button(
            btn_row,
            text="RESEND 2FA",
            command=trigger_resend_2fa_now,
            bg=t["amber_bg"],
            fg=t["amber"],
            hover_bg=t["amber_border"],
            border=t["amber_border"],
            font_size=9,
            padx=10,
            pady=5,
        ).pack(side="left", padx=(0, 8))
        self._make_flat_button(
            btn_row,
            text="RETRY LEDGER AUTH",
            command=trigger_ledger_auth_now,
            bg=t["info_bg"],
            fg=t["info"],
            hover_bg=t["info_border"],
            border=t["info_border"],
            font_size=9,
            padx=12,
            pady=5,
        ).pack(side="left")

    def add_buyer_row(
        self,
        buyer_name,
        pid,
        profile_dir,
        port,
        is_sleeping=False,
        chat_id=None,
        deal_id=None,
        buyer_username=None,
        initial_state="MANUAL",
        ledger_order_id=None,
        recovered=False,
        created_at_ms=None,
        platform="playerok",
    ):
        t = LEDGER_THEME
        fnt = getattr(self, "ui_font", "Consolas")
        norm_platform = normalize_platform(platform)
        base_label, color = STATE_LABELS.get(initial_state, (initial_state, t["muted"]))

        row = tk.Frame(
            self.list_frame,
            bg=t["card"],
            highlightthickness=1,
            highlightbackground=t["border"],
            bd=0,
        )
        row.pack(fill="x", padx=6, pady=3)

        accent_bar = tk.Frame(row, bg=color, width=3)
        accent_bar.pack(side="left", fill="y")

        info_col = tk.Frame(row, bg=t["card"], pady=6)
        info_col.pack(side="left", padx=10, fill="x", expand=True)

        raw_display = buyer_username or buyer_name
        if norm_platform == "gameboost":
            display_name = f"[GB] {raw_display}"
        elif norm_platform == "u7buy":
            display_name = f"[U7] {raw_display}"
        else:
            display_name = f"{raw_display}"
        tk.Label(
            info_col,
            text=display_name,
            font=(fnt, 10, "bold"),
            bg=t["card"],
            fg=t["fg"],
            anchor="w",
        ).pack(fill="x")

        status_label = tk.Label(
            info_col,
            text=base_label,
            font=(fnt, 8, "bold"),
            fg=color,
            bg=t["card"],
            anchor="w",
            justify="left",
        )
        status_label.pack(fill="x")
        # A long status wraps instead of pushing the buttons out of the window.
        info_col.bind("<Configure>", lambda e, lbl=status_label: lbl.config(wraplength=max(120, e.width - 4)))

        controls_col = tk.Frame(row, bg=t["card"])
        controls_col.pack(side="right", padx=8, before=info_col)

        self._make_flat_button(
            controls_col,
            text="FOCUS",
            command=lambda b=buyer_name: self.focus_buyer_window(b),
            bg=t["info_bg"],
            fg=t["info"],
            hover_bg=t["info_border"],
            border=t["info_border"],
            font_size=8,
            padx=7,
            pady=3,
        ).pack(side="left", padx=2)

        self._make_flat_button(
            controls_col,
            text="INPUT",
            command=lambda b=buyer_name: self.open_manual_input_modal(b),
            bg=t["secondary"],
            fg=t["violet"],
            hover_bg=t["secondary_hover"],
            border=t["border"],
            font_size=8,
            padx=7,
            pady=3,
        ).pack(side="left", padx=2)

        pause_btn = self._make_flat_button(
            controls_col,
            text="Pause",
            command=lambda b=buyer_name: self.toggle_pause_auto(b),
            bg=t["secondary"],
            fg=t["fg"],
            hover_bg=t["secondary_hover"],
            border=t["border"],
            font_size=8,
            padx=6,
            pady=3,
            width=5,
        )
        pause_btn.pack(side="left", padx=2)

        btn_text = "Wake" if is_sleeping else "Sleep"
        btn_bg = t["amber_bg"] if is_sleeping else t["secondary"]
        btn_fg = t["amber"] if is_sleeping else t["muted"]
        btn_hover = t["amber_border"] if is_sleeping else t["secondary_hover"]
        btn_bdr = t["amber_border"] if is_sleeping else t["border"]

        sleep_btn = self._make_flat_button(
            controls_col,
            text=btn_text,
            command=lambda b=buyer_name: self.toggle_sleep(b),
            bg=btn_bg,
            fg=btn_fg,
            hover_bg=btn_hover,
            border=btn_bdr,
            font_size=8,
            padx=6,
            pady=3,
            width=5,
        )
        sleep_btn.pack(side="left", padx=2)

        self._make_flat_button(
            controls_col,
            text="KILL",
            command=lambda b=buyer_name: self.kill_single_session(b),
            bg=t["danger_bg"],
            fg=t["negative"],
            hover_bg=t["destructive"],
            border=t["danger_border"],
            font_size=8,
            padx=7,
            pady=3,
        ).pack(side="left", padx=(2, 0))

        session_obj = {
            "buyer_key": buyer_name,
            "buyer_username": buyer_username or buyer_name,
            "pid": pid,
            "dir": profile_dir,
            "row": row,
            "accent_bar": accent_bar,
            "port": port,
            "sleeping": is_sleeping,
            "sleep_btn": sleep_btn,
            "pause_btn": pause_btn,
            "status_label": status_label,
            "state": initial_state,
            "detail": None,
            "banner_status": base_label.upper(),
            "chat_id": chat_id,
            "deal_id": deal_id,
            "ledger_order_id": ledger_order_id,
            "platform": norm_platform,
            "created_at_ms": int(created_at_ms) if isinstance(created_at_ms, (int, float)) else int(time.time() * 1000),
            "manual_launch": (initial_state == "MANUAL" and not recovered),
            "recovered": bool(recovered),
            "cred_queue": CredentialQueue(),
            "cdp": CDPClient(port) if port else None,
            "wake_event": threading.Event(),
            "input_lock": threading.Lock(),
            "sleep_lock": threading.Lock(),
            "seen_message_ids": set(),
            "wait_started_at_ms": int(time.time() * 1000),
            "pending_2fa_code": None,
            "pending_2fa_resend": False,
            "last_2fa_resend_at": 0.0,
            "pending_wake_for_slot": False,
            "_last_hwnd_lookup_at": 0.0,
            "_last_ram_trim_at": 0.0,
            "current_email": None,
            "auto_paused": False,
            "auto_slept_state": None,
            "pw_wave_attempts": 0,
            "email_wave_attempts": 0,
            "consecutive_required_errors": 0,
            "otp_fill_failures": 0,
            "worker_started": False,
            "notified_wrong_email": False,
            "notified_wrong_password": False,
            "notified_2fa": False,
            "mfa_email_switch_attempted": False,
            "mfa_email_unavailable": False,
            "force_ledger_auth": False,
        }
        with self.sessions_lock:
            self.active_sessions[buyer_name] = session_obj
        self.update_counter()
        if pid and port:
            threading.Thread(target=self.inject_label_loop, args=(buyer_name, port), daemon=True).start()
        return session_obj

    def _ensure_slot_sync(self):
        if not hasattr(self, "_active_slot_lock"):
            self._active_slot_lock = threading.Lock()
            self._active_slot_cond = threading.Condition(self._active_slot_lock)
            self._active_slot_holders = set()
        if not hasattr(self, "_slot_waiters"):
            self._slot_waiters = {}
        if not hasattr(self, "_slot_wait_seq"):
            self._slot_wait_seq = 0

    def _slot_priority_for_session(self, session):
        if not session:
            return 2
        if session.get("link_yielded"):
            return 3
        if (
            bool(session.get("pending_2fa_code"))
            or session.get("state") in ("SUBMITTING_2FA", "LINKING_LEDGER")
            or bool(session.get("force_ledger_auth"))
        ):
            return 0
        # "dir" is set once a buyer has had a browser, so one closed while idle keeps its place.
        if bool(session.get("pending_2fa_resend")) or session.get("pid") is not None or session.get("dir"):
            return 1
        return 2

    def _prune_dead_slot_waiters_locked(self):
        sessions_map = getattr(self, "active_sessions", None)
        if not isinstance(sessions_map, dict):
            return
        for wk in list(self._slot_waiters.keys()):
            ws = sessions_map.get(wk)
            if not ws or ws.get("auto_paused"):
                self._slot_waiters.pop(wk, None)

    def _register_slot_waiter(self, buyer_key, priority):
        self._ensure_slot_sync()
        with self._active_slot_cond:
            if buyer_key in self._active_slot_holders:
                return
            prio = int(priority)
            if buyer_key in self._slot_waiters:
                old_prio, seq = self._slot_waiters[buyer_key]
                self._slot_waiters[buyer_key] = (min(old_prio, prio), seq)
            else:
                self._slot_wait_seq += 1
                self._slot_waiters[buyer_key] = (prio, self._slot_wait_seq)
            self._active_slot_cond.notify_all()

    def _max_active_browsers(self):
        try:
            return max(1, min(3, int(getattr(self, "max_active_browsers", 1))))
        except Exception:
            return 1

    def _try_acquire_browser_slot_now(self, buyer_key, priority=None):
        self._ensure_slot_sync()
        if priority is None:
            sessions_map = getattr(self, "active_sessions", None)
            session = sessions_map.get(buyer_key) if isinstance(sessions_map, dict) else None
            prio = self._slot_priority_for_session(session)
        else:
            prio = int(priority)
        with self._active_slot_cond:
            if buyer_key in self._active_slot_holders:
                self._slot_waiters.pop(buyer_key, None)
                return True
            self._prune_dead_slot_waiters_locked()
            free_slots = self._max_active_browsers() - len(self._active_slot_holders)
            higher_waiters = sum(
                1 for k, (p, _) in self._slot_waiters.items() if k != buyer_key and p < prio
            )
            if free_slots > higher_waiters:
                self._slot_waiters.pop(buyer_key, None)
                self._active_slot_holders.add(buyer_key)
                return True
            return False

    def _acquire_browser_slot(self, buyer_key):
        self._ensure_slot_sync()
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_key)
        if not session:
            return False
        announced_wait = False
        try:
            while self._session_alive(buyer_key) and not session.get("auto_paused"):
                prio = self._slot_priority_for_session(session)
                need_announce = False
                with self._active_slot_cond:
                    if buyer_key in self._active_slot_holders:
                        self._slot_waiters.pop(buyer_key, None)
                        return True
                    if buyer_key in self._slot_waiters:
                        _, seq = self._slot_waiters[buyer_key]
                        self._slot_waiters[buyer_key] = (prio, seq)
                    else:
                        self._slot_wait_seq += 1
                        self._slot_waiters[buyer_key] = (prio, self._slot_wait_seq)
                    self._prune_dead_slot_waiters_locked()
                    free_slots = self._max_active_browsers() - len(self._active_slot_holders)
                    if free_slots > 0:
                        ordered = sorted(
                            self._slot_waiters.items(),
                            key=lambda kv: (kv[1][0], kv[1][1]),
                        )
                        top_keys = {k for k, _ in ordered[:free_slots]}
                        if buyer_key in top_keys:
                            self._slot_waiters.pop(buyer_key, None)
                            self._active_slot_holders.add(buyer_key)
                            return True
                    if not announced_wait and session.get("pid") is None:
                        announced_wait = True
                        need_announce = True
                    else:
                        self._active_slot_cond.wait(timeout=0.35)
                if need_announce:
                    self.set_session_status(buyer_key, "QUEUED", "Waiting for active browser slot")
            return False
        finally:
            with self._active_slot_cond:
                removed = self._slot_waiters.pop(buyer_key, None)
                if removed is not None:
                    self._active_slot_cond.notify_all()

    def _release_browser_slot(self, buyer_key, clear_waiter=False):
        self._ensure_slot_sync()
        with self._active_slot_cond:
            changed = False
            if buyer_key in self._active_slot_holders:
                self._active_slot_holders.discard(buyer_key)
                changed = True
            if clear_waiter and buyer_key in self._slot_waiters:
                self._slot_waiters.pop(buyer_key, None)
                changed = True
            if changed:
                self._active_slot_cond.notify_all()

    def _materialize_queued_session(self, buyer_key, force_visible=False):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_key)
        if not session:
            return False
        if session.get("pid") is not None and session.get("cdp") is not None:
            return True

        # Let an in-progress idle close finish: two Chromes can't share one profile folder.
        with session["sleep_lock"]:
            was_authenticated = bool(session.get("hibernated")) and session.get("state") == "AUTHENTICATED"
            was_hibernated = bool(session.get("hibernated"))

        done_evt = threading.Event()
        ok_box = {"ok": False}

        def spawn_on_ui():
            try:
                if not self._session_alive(buyer_key):
                    return
                if session.get("pid") is not None and session.get("cdp") is not None:
                    ok_box["ok"] = True
                    return
                is_manual_login = bool(getattr(self, "manual_login_mode", False)) or bool(force_visible)
                proc, profile_dir, port = self._spawn_chrome_process(
                    buyer_key,
                    start_minimized=not is_manual_login,
                )
                session["pid"] = proc.pid
                session["dir"] = profile_dir
                session["port"] = port
                session["cdp"] = CDPClient(port)
                session["start_minimized"] = not is_manual_login
                session["minimized_once"] = is_manual_login
                session["user_focused"] = is_manual_login
                session["parked_offscreen"] = False
                session["hwnd"] = None
                session["_last_hwnd_lookup_at"] = 0.0
                if was_hibernated:
                    session["hibernated"] = False
                    session["sleeping"] = False
                    self._set_sleep_btn_awake(session)
                    session["wake_event"].set()
                if was_authenticated and force_visible:
                    # Just looking at a finished buyer: keep the authenticated status.
                    self.set_session_status(buyer_key, "AUTHENTICATED", session.get("detail"))
                else:
                    self.set_session_status(
                        buyer_key,
                        "MANUAL_LOGIN" if is_manual_login else "STARTING",
                    )
                self._save_session_meta(session)
                threading.Thread(target=self.inject_label_loop, args=(buyer_key, port), daemon=True).start()
                self._log_diag(
                    f"[SLOT] Spawned queued Chrome for buyer={session.get('buyer_username') or buyer_key} "
                    f"pid={proc.pid} visible={is_manual_login}"
                )
                ok_box["ok"] = True
            except Exception as exc:
                self.set_session_status(buyer_key, "PAUSED", f"Spawn failed: {str(exc)[:36]}")
                self._log_diag(f"[SLOT] Spawn failed for buyer={buyer_key}: {exc}")
            finally:
                done_evt.set()

        self.run_on_ui(spawn_on_ui)
        done_evt.wait(timeout=15.0)
        return ok_box["ok"]

    def ensure_worker_running(self, buyer_name):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_name)
            if not session or session.get("worker_started"):
                return
            session["worker_started"] = True
        threading.Thread(target=self.run_buyer_automation, args=(buyer_name,), daemon=True).start()

    def recover_existing_sessions(self):
        """Finds all currently open buyer Chrome windows and preserves their current sleep/wake state."""
        for p in psutil.process_iter(["pid", "name", "cmdline", "status"]):
            try:
                if p.info["name"] and "chrome" in p.info["name"].lower() and p.info["cmdline"]:
                    cmd = " ".join(p.info["cmdline"])
                    if "--type=" not in cmd and "temp_epic_sessions" in cmd:
                        port_match = re.search(r"--remote-debugging-port=(\d+)", cmd)
                        dir_match = re.search(r"--user-data-dir=([^\s\"]+)", cmd)
                        if port_match and dir_match:
                            port = int(port_match.group(1))
                            profile_dir = dir_match.group(1)
                            buyer_name = os.path.basename(profile_dir)

                            is_sleeping = p.info["status"] == psutil.STATUS_STOPPED
                            if not is_sleeping:
                                for c in p.children(recursive=True):
                                    try:
                                        if c.status() == psutil.STATUS_STOPPED:
                                            is_sleeping = True
                                            break
                                    except Exception:
                                        pass

                            if buyer_name not in self.active_sessions:
                                meta = self._load_session_meta(profile_dir)
                                restored_buyer = meta.get("buyer_username") or buyer_name
                                restored_state = "AUTHENTICATED" if meta.get("state") == "AUTHENTICATED" else "MANUAL"
                                self.add_buyer_row(
                                    buyer_name,
                                    p.info["pid"],
                                    profile_dir,
                                    port,
                                    is_sleeping=is_sleeping,
                                    chat_id=meta.get("chat_id"),
                                    deal_id=meta.get("deal_id"),
                                    buyer_username=restored_buyer,
                                    initial_state=restored_state,
                                    ledger_order_id=meta.get("ledger_order_id"),
                                    recovered=True,
                                    created_at_ms=meta.get("created_at_ms"),
                                    platform=normalize_platform(meta.get("platform")),
                                )
            except Exception:
                pass

    def _configure_profile_preferences(self, profile_dir):
        """Suppress Chrome's Save Password / leak detection prompts in temp buyer profiles."""
        try:
            default_dir = os.path.join(profile_dir, "Default")
            os.makedirs(default_dir, exist_ok=True)
            prefs_path = os.path.join(default_dir, "Preferences")
            prefs = {}
            if os.path.exists(prefs_path):
                with open(prefs_path, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                    if isinstance(loaded, dict):
                        prefs = loaded
            prefs["credentials_enable_service"] = False
            profile_cfg = prefs.get("profile")
            if not isinstance(profile_cfg, dict):
                profile_cfg = {}
            profile_cfg["password_manager_enabled"] = False
            profile_cfg["password_manager_leak_detection"] = False
            prefs["profile"] = profile_cfg
            with open(prefs_path, "w", encoding="utf-8") as f:
                json.dump(prefs, f, separators=(",", ":"))
        except Exception:
            pass

    def _spawn_chrome_process(self, safe_name, start_minimized=False):
        chrome_path = self.get_chrome_path()
        if not chrome_path:
            raise RuntimeError("Could not find Google Chrome.")

        profile_dir = os.path.join(self.base_dir, safe_name)
        self._configure_profile_preferences(profile_dir)
        port = self.get_free_port()

        popen_kwargs = {}
        if os.name == "nt":
            popen_kwargs["creationflags"] = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x00004000)
            if start_minimized:
                si = subprocess.STARTUPINFO()
                si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
                si.wShowWindow = 7  # SW_SHOWMINNOACTIVE
                popen_kwargs["startupinfo"] = si

        args = [
            chrome_path,
            f"--user-data-dir={profile_dir}",
            f"--remote-debugging-port={port}",
            "--remote-allow-origins=*",
            "--new-window",
            "--window-size=1100,820",
            "--no-first-run",
            "--no-default-browser-check",
            "--enable-low-end-device-mode",
            "--disable-dev-shm-usage",
            "--disable-sync",
            "--disable-background-networking",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling",
            "--disable-ipc-flooding-protection",
            "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,BackForwardCache,Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,AudioServiceOutOfProcess",
            "--disable-default-apps",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-extensions",
            "--mute-audio",
            "--disable-breakpad",
            "--no-pings",
            "--disable-client-side-phishing-detection",
            "--disable-translate",
            "--disable-hang-monitor",
            "--disk-cache-size=10485760",
            "--media-cache-size=1048576",
            "--renderer-process-limit=1",
            "--js-flags=--max-old-space-size=128",
            "https://www.epicgames.com/id/login",
        ]
        if not bool(getattr(self, "use_hardware_gpu", True)):
            args.insert(-1, "--disable-gpu")

        proc = subprocess.Popen(args, **popen_kwargs)
        return proc, profile_dir, port

    def launch_chrome(self):
        buyer_name = self.entry.get().strip()
        if not buyer_name:
            return
        safe_name = self.sanitize_buyer_name(buyer_name)
        with self.sessions_lock:
            if safe_name in self.active_sessions or buyer_name in self.active_sessions:
                messagebox.showwarning("Duplicate", f"'{buyer_name}' is already open!")
                return

        self.entry.delete(0, tk.END)
        try:
            proc, profile_dir, port = self._spawn_chrome_process(safe_name)
        except Exception as exc:
            messagebox.showerror("Error", str(exc))
            return

        is_manual_login = bool(getattr(self, "manual_login_mode", False))
        session = self.add_buyer_row(
            safe_name,
            proc.pid,
            profile_dir,
            port,
            is_sleeping=False,
            buyer_username=buyer_name,
            initial_state="MANUAL_LOGIN" if is_manual_login else "MANUAL",
        )
        if is_manual_login:
            session["start_minimized"] = False
            session["minimized_once"] = True
            session["user_focused"] = True
            self.ensure_worker_running(safe_name)
        self._save_session_meta(session)

    def kill_single_session(self, buyer_name, sync_kill=False):
        with self.sessions_lock:
            session = self.active_sessions.pop(buyer_name, None)
        if not session:
            return

        self._release_browser_slot(buyer_name, clear_waiter=True)
        session["wake_event"].set()
        session["cred_queue"].clear()
        cdp = session.get("cdp")
        if cdp:
            try:
                cdp.close()
            except Exception:
                pass
        self.update_counter()
        if session["row"].winfo_exists():
            session["row"].destroy()

        pid = session.get("pid")
        profile_dir = session.get("dir")
        if not pid and not profile_dir:
            return
        taskkill_kwargs = {
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
        }
        if os.name == "nt":
            taskkill_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        def wipe_folder_with_retries(path):
            for delay in (1.0, 1.5, 2.0, 2.5, 3.0):
                if not os.path.exists(path):
                    return
                time.sleep(delay)
                shutil.rmtree(path, ignore_errors=True)

        def terminate_and_wipe():
            try:
                if pid:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], **taskkill_kwargs)
            except Exception:
                pass
            wipe_folder_with_retries(profile_dir)

        if sync_kill:
            try:
                if pid:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], **taskkill_kwargs)
            except Exception:
                pass
            threading.Thread(target=wipe_folder_with_retries, args=(profile_dir,), daemon=True).start()
        else:
            threading.Thread(target=terminate_and_wipe, daemon=True).start()

    def cleanup_all(self):
        if not messagebox.askyesno(
            "Confirm Wipe",
            "Are you sure you want to kill ALL open buyer windows and wipe their data?",
        ):
            return
        with self.sessions_lock:
            buyers = list(self.active_sessions.keys())
        for buyer in buyers:
            self.kill_single_session(buyer, sync_kill=True)
        time.sleep(1)
        shutil.rmtree(self.base_dir, ignore_errors=True)
        os.makedirs(self.base_dir, exist_ok=True)

    def on_closing(self):
        if messagebox.askyesno(
            "Exit Manager",
            "Close the manager AND kill all open Chrome windows?\n\n(Click 'No' to cancel)",
        ):
            with self.sessions_lock:
                buyers = list(self.active_sessions.keys())
            for buyer in buyers:
                self.kill_single_session(buyer, sync_kill=True)
            if self.bridge_server:
                try:
                    self.bridge_server.shutdown()
                except Exception:
                    pass
            self.root.destroy()

    # ---------- Local Bridge Methods ----------

    def get_bridge_health(self):
        with self.sessions_lock:
            sessions = list(self.active_sessions.values())
        watched = []
        active_buyers = []
        for s in sessions:
            state = s.get("state")
            active_buyers.append(
                {
                    "buyer": s.get("buyer_key"),
                    "buyerUsername": s.get("buyer_username"),
                    "state": state,
                    "chatId": s.get("chat_id"),
                    "dealId": s.get("deal_id"),
                    "platform": normalize_platform(s.get("platform")),
                }
            )
            if s.get("chat_id") and state in WATCHABLE_STATES:
                watched.append(
                    {
                        "chatId": s.get("chat_id"),
                        "buyer": s.get("buyer_username") or s.get("buyer_key"),
                        "dealId": s.get("deal_id"),
                        "platform": normalize_platform(s.get("platform")),
                        "state": state,
                        "isWaiting": state in WAIT_POLL_STATES,
                        "waitingSinceMs": s.get("wait_started_at_ms") or 0,
                    }
                )
        self._ensure_outbox_sync()
        with self.outbox_lock:
            outbox_copy = [
                {
                    "id": m["id"],
                    "chatId": m["chatId"],
                    "buyerUsername": m["buyerUsername"],
                    "text": m["text"],
                    "platform": normalize_platform(m.get("platform")),
                }
                for m in self.extension_outbox
                if m.get("state", "pending") == "pending"
            ]
        with self.ledger_rpc_lock:
            ledger_rpc_copy = [
                {"id": r["id"], "path": r["path"], "payload": r["payload"]}
                for r in self.extension_ledger_rpcs
            ]
        return {
            "ok": True,
            "activeBuyers": active_buyers,
            "watchedChats": watched,
            "outbox": outbox_copy,
            "ledgerRpc": ledger_rpc_copy,
            "autoAuthEnabled": bool(getattr(self, "auto_auth_enabled", False)),
            "pendingAutoAuth": getattr(self, "auto_auth_pending", None),
            "manualLoginMode": bool(getattr(self, "manual_login_mode", False)),
        }

    def _ensure_outbox_sync(self):
        if not hasattr(self, "_outbox_events"):
            self._outbox_events = {}
        if not hasattr(self, "_recent_sent_messages"):
            self._recent_sent_messages = {}

    def claim_outbox_message(self, msg_id):
        if not msg_id:
            return False
        self._ensure_outbox_sync()
        with self.outbox_lock:
            for m in self.extension_outbox:
                if m.get("id") == msg_id:
                    if m.get("state", "pending") == "pending":
                        m["state"] = "claimed"
                        m["claimed_at"] = time.time()
                        return True
                    return False
        return False

    def fail_outbox_message(self, msg_id):
        if not msg_id:
            return
        self._ensure_outbox_sync()
        with self.outbox_lock:
            for m in self.extension_outbox:
                if m.get("id") == msg_id:
                    m["state"] = "failed"
                    break
            evt = self._outbox_events.get(msg_id)
            if evt is not None:
                evt.set()

    def ack_outbox_message(self, msg_id):
        if not msg_id:
            return
        self._ensure_outbox_sync()
        with self.outbox_lock:
            self.extension_outbox = [m for m in self.extension_outbox if m.get("id") != msg_id]
            evt = self._outbox_events.pop(msg_id, None)
            if evt is not None:
                evt.set()

    def resolve_ledger_rpc_result(self, body):
        rpc_id = str(body.get("id") or "").strip()
        if not rpc_id:
            return {"ok": False, "error": "Missing id"}
        with self.ledger_rpc_lock:
            self.extension_ledger_rpcs = [r for r in self.extension_ledger_rpcs if r.get("id") != rpc_id]
            waiter = self.ledger_rpc_waiters.get(rpc_id)
            if waiter is not None:
                try:
                    status = int(body.get("status") or 0)
                except Exception:
                    status = 0
                data = body.get("data")
                waiter["result"] = (status, data if data is not None else {})
                waiter["event"].set()
        return {"ok": True}

    def _log_diag(self, message):
        try:
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] {message}", flush=True)
        except Exception:
            pass
        # Kept so a missed step can be looked up later. Codes and passwords are never written here.
        try:
            with _LOG_LOCK:
                if os.path.exists(LOG_PATH) and os.path.getsize(LOG_PATH) > 2_000_000:
                    os.replace(LOG_PATH, LOG_PATH + ".1")
                with open(LOG_PATH, "a", encoding="utf-8") as out:
                    out.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
        except Exception:
            pass

    def queue_buyer_from_bridge(self, payload):
        raw_buyer = str(payload.get("buyerUsername") or payload.get("buyer") or "").strip()
        chat_id = str(payload.get("chatId") or "").strip() or None
        deal_id = str(payload.get("dealId") or "").strip() or None
        platform = normalize_platform(payload.get("platform"))
        if not raw_buyer and not chat_id:
            return {"ok": False, "error": "Buyer username or chat ID is required."}

        safe_name = self.sanitize_buyer_name(raw_buyer or (chat_id[:8] if chat_id else "buyer"))
        checkout_combos = payload.get("checkoutCombos") or []
        chat_combos = payload.get("chatCombos") or []
        extra_emails = payload.get("extraEmails") or []
        extra_passwords = payload.get("extraPasswords") or []
        invalid_logins = payload.get("invalidLogins") or []
        seen_ids = payload.get("seenMessageIds") or []

        done_evt = threading.Event()
        result_box = {}

        def apply_on_ui():
            try:
                is_manual_login = bool(getattr(self, "manual_login_mode", False))
                with self.sessions_lock:
                    existing = self.active_sessions.get(safe_name)
                    if not existing and chat_id:
                        for s in self.active_sessions.values():
                            if s.get("chat_id") == chat_id:
                                existing = s
                                break

                if existing:
                    existing_pid = existing.get("pid")
                    if existing_pid and not psutil.pid_exists(existing_pid):
                        self._log_diag(
                            f"[QUEUE] Dead Chrome PID {existing_pid} for buyer={existing.get('buyer_username') or existing['buyer_key']} — replacing session"
                        )
                        self.kill_single_session(existing["buyer_key"], sync_kill=True)
                        existing = None

                if existing:
                    if chat_id and not existing.get("chat_id"):
                        existing["chat_id"] = chat_id
                    if deal_id and not existing.get("deal_id"):
                        existing["deal_id"] = deal_id
                    if raw_buyer:
                        existing["buyer_username"] = raw_buyer
                    if platform in ("u7buy", "gameboost") or not existing.get("platform"):
                        existing["platform"] = platform
                    existing["cred_queue"].add_initial_data(
                        checkout_combos=checkout_combos,
                        chat_combos=chat_combos,
                        extra_emails=extra_emails,
                        extra_passwords=extra_passwords,
                        invalid_logins=invalid_logins,
                    )
                    for mid in seen_ids:
                        if mid:
                            existing["seen_message_ids"].add(str(mid))
                    existing["auto_paused"] = False
                    existing["auto_slept_state"] = None
                    existing["pw_wave_attempts"] = 0
                    existing["email_wave_attempts"] = 0
                    existing["consecutive_required_errors"] = 0
                    existing["otp_fill_failures"] = 0
                    existing["woken_by_peek"] = False
                    existing["manual_launch"] = False
                    self._update_flat_button(
                        existing["pause_btn"],
                        text="Pause",
                        bg=LEDGER_THEME["secondary"],
                        fg=LEDGER_THEME["fg"],
                        hover_bg=LEDGER_THEME["secondary_hover"],
                        border=LEDGER_THEME["border"],
                    )
                    self._save_session_meta(existing)
                    if is_manual_login:
                        self.focus_buyer_window(existing["buyer_key"])
                    elif existing.get("sleeping"):
                        self.set_session_sleeping(existing["buyer_key"], False, from_ui=True)
                    self.ensure_worker_running(existing["buyer_key"])
                    existing["wake_event"].set()
                    summary = existing["cred_queue"].snapshot_summary()
                    self._log_diag(
                        f"[QUEUE] reused buyer={existing.get('buyer_username')} chat={(chat_id or '')[:8]} "
                        f"manual_login={is_manual_login} "
                        f"emails={summary['emails']} combos={summary['combos']} passwords={summary['passwords']} "
                        f"invalid={summary['invalidLogins']}"
                    )
                    result_box["data"] = {
                        "ok": True,
                        "reused": True,
                        "buyer": existing.get("buyer_username"),
                        "state": existing.get("state"),
                        "manualLoginMode": is_manual_login,
                        **summary,
                    }
                    return

                slot_ready = self._try_acquire_browser_slot_now(safe_name, priority=2)
                if slot_ready:
                    proc, profile_dir, port = self._spawn_chrome_process(safe_name, start_minimized=not is_manual_login)
                    session = self.add_buyer_row(
                        safe_name,
                        proc.pid,
                        profile_dir,
                        port,
                        is_sleeping=False,
                        chat_id=chat_id,
                        deal_id=deal_id,
                        buyer_username=raw_buyer or safe_name,
                        initial_state="MANUAL_LOGIN" if is_manual_login else "STARTING",
                        platform=platform,
                    )
                    session["start_minimized"] = not is_manual_login
                    session["minimized_once"] = is_manual_login
                    session["user_focused"] = is_manual_login
                else:
                    session = self.add_buyer_row(
                        safe_name,
                        None,
                        None,
                        None,
                        is_sleeping=False,
                        chat_id=chat_id,
                        deal_id=deal_id,
                        buyer_username=raw_buyer or safe_name,
                        initial_state="QUEUED",
                        platform=platform,
                    )
                    session["start_minimized"] = not is_manual_login
                    session["minimized_once"] = is_manual_login
                    session["user_focused"] = is_manual_login
                    self.set_session_status(safe_name, "QUEUED", "Waiting for active browser slot")
                session["parked_offscreen"] = False
                session["woken_by_peek"] = False
                session["cred_queue"].add_initial_data(
                    checkout_combos=checkout_combos,
                    chat_combos=chat_combos,
                    extra_emails=extra_emails,
                    extra_passwords=extra_passwords,
                    invalid_logins=invalid_logins,
                )
                for mid in seen_ids:
                    if mid:
                        session["seen_message_ids"].add(str(mid))
                self._save_session_meta(session)
                self.ensure_worker_running(safe_name)
                summary = session["cred_queue"].snapshot_summary()
                self._log_diag(
                    f"[QUEUE] {'opened' if slot_ready else 'deferred'} buyer={session['buyer_username']} "
                    f"chat={(chat_id or '')[:8]} manual_login={is_manual_login} "
                    f"emails={summary['emails']} combos={summary['combos']} passwords={summary['passwords']} "
                    f"invalid={summary['invalidLogins']}"
                )
                result_box["data"] = {
                    "ok": True,
                    "reused": False,
                    "queued": not slot_ready,
                    "buyer": session["buyer_username"],
                    "state": session["state"],
                    "manualLoginMode": is_manual_login,
                    **summary,
                }
            except Exception as exc:
                result_box["data"] = {"ok": False, "error": str(exc)}
            finally:
                done_evt.set()

        self.run_on_ui(apply_on_ui)
        done_evt.wait(timeout=10.0)
        return result_box.get("data") or {"ok": False, "error": "Timed out launching buyer browser."}

    @staticmethod
    def _join_split_code(session, text):
        """Some buyers send the code as two messages of three digits."""
        half = _plain_text(text).strip()
        if not re.fullmatch(r"\d{3}", half):
            session["half_2fa_code"] = None
            return None
        first = session.get("half_2fa_code")
        if first and time.time() - first[1] < 90.0:
            session["half_2fa_code"] = None
            return first[0] + half
        session["half_2fa_code"] = (half, time.time())
        return None

    def ingest_chat_message_from_bridge(self, payload):
        chat_id = str(payload.get("chatId") or "").strip()
        buyer = str(payload.get("buyer") or payload.get("senderUsername") or "").strip()
        msg_id = str(payload.get("messageId") or "").strip()
        text = str(payload.get("text") or "").strip()
        is_from_buyer = payload.get("isFromBuyer") is not False
        created_at_ms = payload.get("createdAtMs")

        if not text or not is_from_buyer:
            return {"ok": True, "ignored": True}

        with self.sessions_lock:
            candidates = list(self.active_sessions.values())

        target = None
        if chat_id:
            target = next((s for s in candidates if s.get("chat_id") == chat_id), None)
        if not target and buyer:
            low_buyer = buyer.lower()
            target = next(
                (s for s in candidates if str(s.get("buyer_username") or "").strip().lower() == low_buyer),
                None,
            )
        if not target:
            return {"ok": True, "ignored": True}

        # Only a message that can be acted on counts as read; otherwise it is looked at again later.
        state = target.get("state")
        if state not in WATCHABLE_STATES or state == "MANUAL_LOGIN":
            return {"ok": True, "ignored": True}
        with target["input_lock"]:
            if msg_id and msg_id in target["seen_message_ids"]:
                return {"ok": True, "duplicate": True}
            if msg_id:
                target["seen_message_ids"].add(msg_id)

        # Marketplace clocks are right; this PC's clock may not be, so compare on their time.
        # Some messages come without a time (0). Those are new, because older ones were already read.
        wait_since = int(target.get("wait_started_at_ms") or 0)
        if isinstance(created_at_ms, (int, float)) and created_at_ms > 0 and wait_since > 0:
            early_by = wait_since + int(getattr(self, "clock_offset_ms", 0)) - int(created_at_ms)
            if early_by > 5000:
                if extract_2fa_code(text):
                    self._log_diag(
                        f"[CHAT] buyer={target.get('buyer_username')} state={state} old code skipped, "
                        f"sent {early_by / 1000:.0f}s before the current one was requested"
                    )
                return {"ok": True, "stale": True}

        handled_kind = None
        if state in ("WAITING_2FA_EMAIL", "WAITING_2FA_APP", "RESENDING_2FA", "SUBMITTING_2FA"):
            code = extract_2fa_code(text) or self._join_split_code(target, text)
            if code:
                self._log_diag(f"[CHAT] buyer={target.get('buyer_username')} state={state} code received")
            if code and state == "RESENDING_2FA" and not (
                target.get("code_asked_at_ms") or target.get("new_code_sent")
            ):
                # Belongs to the email that is being replaced right now.
                return {"ok": True, "stale": True}
            if code and state == "SUBMITTING_2FA" and code == target.get("submitting_2fa_code"):
                return {"ok": True, "duplicate": True}
            if code:
                with target["input_lock"]:
                    target["pending_2fa_code"] = code
                    target["pending_2fa_resend"] = False
                target["transient_2fa_retries"] = 0
                target["transient_page_retries"] = 0
                handled_kind = "2fa"
            elif is_2fa_resend_request(text):
                since_last = time.time() - float(target.get("last_2fa_resend_at") or 0.0)
                if since_last >= RESEND_2FA_MIN_COOLDOWN_SEC and not target.get("pending_2fa_resend"):
                    with target["input_lock"]:
                        target["pending_2fa_resend"] = True
                    target["transient_2fa_retries"] = 0
                    target["transient_page_retries"] = 0
                    handled_kind = "2fa_resend"
                    self._log_diag(
                        f"[CHAT] buyer={target.get('buyer_username')} requested 2FA resend"
                    )
                elif state in ("WAITING_2FA_EMAIL", "WAITING_2FA_APP") and not target.get("pending_2fa_resend"):
                    # A code went out seconds ago and another would cancel it, so just say so.
                    self.send_playerok_message_for_session(target, MSG_RESENT_2FA)
                    return {"ok": True, "handled": "2fa_already_sent"}
                else:
                    return {"ok": True, "ignored": True}

        if not handled_kind:
            ignored = {target.get("buyer_username"), target.get("buyer_key")}
            has_email_context = bool(target.get("current_email") or target["cred_queue"].get_next_email())
            combos, emails, passwords, invalid_logins = parse_chat_message_for_credentials_ex(
                text,
                permissive=(state == "WRONG_PASSWORD") or (state == "WAITING_CREDENTIALS" and has_email_context),
                ignored_tokens=ignored,
            )
            if combos or emails or passwords or invalid_logins:
                with target["cred_queue"].lock:
                    has_new_invalid_login = any(
                        inv.lower() not in target["cred_queue"].tried_emails_invalid
                        for inv in invalid_logins
                    )
                target["cred_queue"].add_correction(
                    combos=combos,
                    emails=emails,
                    passwords=passwords,
                    invalid_logins=invalid_logins,
                    preferred_email=target.get("current_email"),
                    force_retry=False,
                )
                _, next_pw_after = target["cred_queue"].get_next_combo(
                    preferred_email=target.get("current_email")
                )
                has_untried_email = bool(target["cred_queue"].get_next_email())
                if (combos or passwords) and next_pw_after:
                    target["pw_wave_attempts"] = 0
                    target["consecutive_required_errors"] = 0
                    target["notified_wrong_password"] = False
                if (combos or emails) and has_untried_email:
                    target["email_wave_attempts"] = 0
                    target["consecutive_required_errors"] = 0
                    target["notified_wrong_email"] = False
                if not combos and not emails and has_new_invalid_login and not has_untried_email:
                    target["notified_wrong_email"] = False
                if state == "WRONG_PASSWORD" and not next_pw_after and not (combos or emails) and not has_new_invalid_login:
                    self._log_diag(
                        f"[CHAT] buyer={target.get('buyer_username')} state={state} "
                        f"ignored already-tried password echo (passwords={len(passwords)})"
                    )
                else:
                    self._log_diag(
                        f"[CHAT] buyer={target.get('buyer_username')} state={state} "
                        f"added combos={len(combos)} emails={len(emails)} passwords={len(passwords)} "
                        f"invalid={len(invalid_logins)}"
                    )
                    handled_kind = "credentials"

        if handled_kind:
            target["auto_slept_state"] = None
            target["woken_by_peek"] = False
            wake_prio = 0 if handled_kind == "2fa" else 1
            if target.get("sleeping"):
                if self._try_acquire_browser_slot_now(target["buyer_key"], priority=wake_prio) or not target.get("worker_started"):
                    self.set_session_sleeping(target["buyer_key"], False)
                else:
                    target["pending_wake_for_slot"] = True
                    self._register_slot_waiter(target["buyer_key"], wake_prio)
                    self.set_session_status(
                        target["buyer_key"],
                        target.get("state"),
                        "2FA Priority — waiting for slot" if handled_kind == "2fa" else "Queued to wake (slot busy)",
                    )
            elif handled_kind == "2fa":
                self._register_slot_waiter(target["buyer_key"], 0)
            self.ensure_worker_running(target["buyer_key"])
            target["wake_event"].set()
            return {"ok": True, "handled": handled_kind}

        return {"ok": True, "ignored": True}

    def check_and_kill_completed_sessions(self, manual=False):
        """Query Ledger batch order status and kill/wipe browsers whose orders are completed."""
        if not self.reap_lock.acquire(blocking=False):
            return {"ok": True, "busy": True, "checked": 0, "killed": []}
        try:
            with self.sessions_lock:
                snapshot = list(self.active_sessions.items())
            if not snapshot:
                if manual:
                    self._set_reap_status_text("No active browsers", "#4b5563")
                return {"ok": True, "checked": 0, "killed": []}

            now_ms = int(time.time() * 1000)
            items = []
            sessions_by_key = {}
            for buyer_key, session in snapshot:
                order_id = session.get("ledger_order_id")
                deal_id = session.get("deal_id")
                chat_id = session.get("chat_id")
                buyer_username = session.get("buyer_username") or buyer_key
                created_at_ms = session.get("created_at_ms") or now_ms
                if (
                    not manual
                    and session.get("manual_launch")
                    and not deal_id
                    and not order_id
                    and (now_ms - created_at_ms) < MANUAL_REAP_GRACE_SEC * 1000
                ):
                    continue
                sessions_by_key[buyer_key] = session
                item = {
                    "key": buyer_key,
                    "buyerUsername": buyer_username,
                    "platform": normalize_platform(session.get("platform")),
                }
                if order_id:
                    item["orderId"] = order_id
                if deal_id:
                    item["dealId"] = deal_id
                if chat_id:
                    item["chatId"] = chat_id
                items.append(item)

            if not items:
                if manual:
                    self._set_reap_status_text("No eligible browsers", "#4b5563")
                return {"ok": True, "checked": 0, "killed": []}

            status_code, data = self._ledger_post("/api/playerok/order-statuses", {"items": items})
            if status_code != 200 or not isinstance(data, dict) or not isinstance(data.get("results"), list):
                err_msg = data.get("error") if isinstance(data, dict) else None
                if manual:
                    label_err = err_msg or (f"HTTP {status_code}" if status_code else "Offline")
                    self._set_reap_status_text(f"Check failed ({str(label_err)[:24]})", LEDGER_THEME["negative"])
                return {
                    "ok": False,
                    "error": err_msg or f"HTTP {status_code}",
                    "checked": len(items),
                    "killed": [],
                }

            to_kill = []
            for res in data["results"]:
                if not isinstance(res, dict):
                    continue
                key = res.get("key")
                session = sessions_by_key.get(key)
                if not session:
                    continue
                if res.get("completed") is True:
                    exact_id = bool(session.get("deal_id") or session.get("ledger_order_id"))
                    if not manual and not exact_id and session.get("state") in ACTIVE_AUTO_STATES:
                        continue
                    to_kill.append(key)
                    self._log_diag(
                        f"[CLEANUP] Order completed (orderId={res.get('orderId')}, status={res.get('orderStatus')}) "
                        f"— killing & wiping buyer={session.get('buyer_username') or key}"
                    )
                elif res.get("matched") is True:
                    changed = False
                    if res.get("orderId") and not session.get("ledger_order_id"):
                        session["ledger_order_id"] = res.get("orderId")
                        changed = True
                    if res.get("dealId") and not session.get("deal_id"):
                        session["deal_id"] = res.get("dealId")
                        changed = True
                    if res.get("chatId") and not session.get("chat_id"):
                        session["chat_id"] = res.get("chatId")
                        changed = True
                    if (
                        res.get("buyerUsername")
                        and str(res.get("buyerUsername")).strip()
                        and (not session.get("buyer_username") or session.get("buyer_username") == key)
                    ):
                        session["buyer_username"] = str(res.get("buyerUsername")).strip()
                        changed = True
                    if changed:
                        self._save_session_meta(session)

            for key in to_kill:
                self.run_on_ui(lambda bk=key: self.kill_single_session(bk))

            if to_kill:
                prefix = "Killed" if manual else "Auto-killed"
                self._set_reap_status_text(f"{prefix} {len(to_kill)} completed", LEDGER_THEME["primary"])
            elif manual:
                self._set_reap_status_text("No completed orders open", LEDGER_THEME["muted"])

            return {"ok": True, "checked": len(items), "killed": to_kill}
        finally:
            self.reap_lock.release()

    def completed_order_reaper(self):
        while True:
            time.sleep(COMPLETED_REAP_INTERVAL_SEC)
            try:
                if not getattr(self, "auto_kill_completed", True):
                    continue
                with self.sessions_lock:
                    has_sessions = bool(self.active_sessions)
                if not has_sessions:
                    continue
                self.check_and_kill_completed_sessions(manual=False)
            except Exception:
                pass

    def trigger_kill_completed_now(self):
        self._set_reap_status_text("Checking completed…", LEDGER_THEME["info"])
        threading.Thread(
            target=lambda: self.check_and_kill_completed_sessions(manual=True),
            daemon=True,
        ).start()

    # ---------- Ledger HTTP + PlayerOK Messaging Helpers ----------

    def _direct_ledger_post(self, path, payload):
        url = f"{LEDGER_BASE_URL}{path}"
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "EpicManager/1.0",
        }
        if self.webhook_secret:
            headers["x-webhook-secret"] = self.webhook_secret
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                raw = resp.read().decode("utf-8", "ignore")
                return resp.status, json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "ignore")
            try:
                parsed = json.loads(raw) if raw else {}
            except Exception:
                parsed = {"error": raw[:200]}
            return err.code, parsed
        except Exception as exc:
            return 0, {"error": str(exc)}

    def _call_ledger_via_extension(self, path, payload, timeout_sec=15.0):
        rpc_id = uuid.uuid4().hex
        evt = threading.Event()
        waiter = {"event": evt, "result": None}
        with self.ledger_rpc_lock:
            self.ledger_rpc_waiters[rpc_id] = waiter
            self.extension_ledger_rpcs.append({"id": rpc_id, "path": path, "payload": payload})
        self._log_diag(f"[RPC] queued extension Ledger RPC {path} (id={rpc_id[:8]})")
        evt.wait(timeout=timeout_sec)
        with self.ledger_rpc_lock:
            self.extension_ledger_rpcs = [r for r in self.extension_ledger_rpcs if r.get("id") != rpc_id]
            self.ledger_rpc_waiters.pop(rpc_id, None)
        if waiter["result"] is not None:
            return waiter["result"]
        return 0, {"error": "Chrome extension did not respond (keep Chrome open & signed into Ledger)"}

    def _ledger_post(self, path, payload):
        if self.prefer_extension_ledger_rpc:
            ext_status, ext_data = self._call_ledger_via_extension(path, payload)
            if ext_status != 0:
                return ext_status, ext_data

        status, data = self._direct_ledger_post(path, payload)
        if status in (0, 401):
            ext_status, ext_data = self._call_ledger_via_extension(path, payload)
            if ext_status != 0:
                if ext_status != 401:
                    self.prefer_extension_ledger_rpc = True
                return ext_status, ext_data
        return status, data

    def localize_message_for_session(self, session, text):
        if session and normalize_platform(session.get("platform")) in ("u7buy", "gameboost"):
            return U7BUY_MESSAGE_TRANSLATIONS.get(text, text)
        return text

    def _fallback_ledger_send_if_unacked(
        self, msg_id, recipient, text, delay_sec=12.0, claim_lease_sec=25.0, platform="playerok"
    ):
        if msg_id:
            self._ensure_outbox_sync()
            should_send = False
            while True:
                with self.outbox_lock:
                    item = next(
                        (m for m in self.extension_outbox if m.get("id") == msg_id),
                        None,
                    )
                    if item is None:
                        self._outbox_events.pop(msg_id, None)
                        return
                    state = item.get("state", "pending")
                    now = time.time()
                    if state == "failed":
                        self.extension_outbox = [
                            m for m in self.extension_outbox if m.get("id") != msg_id
                        ]
                        self._outbox_events.pop(msg_id, None)
                        should_send = True
                        break
                    if state == "claimed":
                        elapsed = now - float(item.get("claimed_at") or now)
                        if elapsed >= claim_lease_sec:
                            self.extension_outbox = [
                                m for m in self.extension_outbox if m.get("id") != msg_id
                            ]
                            self._outbox_events.pop(msg_id, None)
                            should_send = True
                            break
                        wait_timeout = min(0.5, max(0.05, claim_lease_sec - elapsed))
                    else:
                        elapsed = now - float(item.get("created_at") or now)
                        if elapsed >= delay_sec:
                            self.extension_outbox = [
                                m for m in self.extension_outbox if m.get("id") != msg_id
                            ]
                            self._outbox_events.pop(msg_id, None)
                            should_send = True
                            break
                        wait_timeout = min(0.5, max(0.05, delay_sec - elapsed))
                    evt = self._outbox_events.get(msg_id)
                if evt is not None:
                    evt.wait(timeout=wait_timeout)
                    evt.clear()
                else:
                    time.sleep(wait_timeout)
            if not should_send:
                return
        elif delay_sec > 0:
            time.sleep(delay_sec)

        norm_plat = normalize_platform(platform)
        if norm_plat == "gameboost":
            messages_endpoint = "/api/gameboost/messages"
        elif norm_plat == "u7buy":
            messages_endpoint = "/api/u7buy/messages"
        else:
            messages_endpoint = "/api/playerok/messages"
        status_code, data = self._ledger_post(
            messages_endpoint,
            {"recipients": [recipient], "messageText": text},
        )
        if status_code == 200 and isinstance(data, dict):
            results = data.get("results") or []
            if results and results[0].get("status") == "sent":
                self._log_diag(
                    f"[MSG] fallback ledger sent ({messages_endpoint}) buyer={recipient.get('buyerUsername')}"
                )

    def send_playerok_message_for_session(self, session, text, dedup_window_sec=20.0):
        buyer_username = session.get("buyer_username") or session.get("buyer_key")
        chat_id = session.get("chat_id")
        deal_id = session.get("deal_id")
        platform = normalize_platform(session.get("platform"))
        if not chat_id and not buyer_username:
            return False

        text = self.localize_message_for_session(session, text)

        self._ensure_outbox_sync()
        dedup_key = (
            str(chat_id or buyer_username).strip().lower(),
            str(text or "").strip(),
        )
        msg_id = None
        now = time.time()
        with self.outbox_lock:
            stale_keys = [
                k for k, ts in self._recent_sent_messages.items() if now - ts > 120.0
            ]
            for k in stale_keys:
                self._recent_sent_messages.pop(k, None)
            prev_ts = self._recent_sent_messages.get(dedup_key)
            if prev_ts is not None and (now - prev_ts) < dedup_window_sec:
                self._log_diag(
                    f"[MSG] suppressed duplicate buyer={buyer_username} chat={str(chat_id or '')[:8]}"
                )
                return False
            self._recent_sent_messages[dedup_key] = now
            if chat_id:
                msg_id = uuid.uuid4().hex
                self._outbox_events[msg_id] = threading.Event()
                self.extension_outbox.append(
                    {
                        "id": msg_id,
                        "chatId": chat_id,
                        "buyerUsername": buyer_username,
                        "text": text,
                        "platform": platform,
                        "state": "pending",
                        "created_at": now,
                        "claimed_at": 0.0,
                    }
                )

        recipient = {"buyerUsername": buyer_username}
        if chat_id:
            recipient["chatId"] = chat_id
        if deal_id:
            recipient["orderId"] = deal_id

        if chat_id:
            self._log_diag(f"[MSG] queued outbox ({platform}) buyer={buyer_username} chat={str(chat_id)[:8]}")
            threading.Thread(
                target=self._fallback_ledger_send_if_unacked,
                args=(msg_id, recipient, text, 12.0),
                kwargs={"platform": platform},
                daemon=True,
            ).start()
            return True

        threading.Thread(
            target=self._fallback_ledger_send_if_unacked,
            args=(None, recipient, text, 0.0),
            kwargs={"platform": platform},
            daemon=True,
        ).start()
        return True

    # ---------- Epic Login + 2FA + Ledger Auth Automation Worker ----------

    def _session_alive(self, buyer_key):
        with self.sessions_lock:
            return buyer_key in self.active_sessions

    def _wait_if_paused_or_sleeping(self, session):
        buyer_key = session["buyer_key"]
        while self._session_alive(buyer_key):
            sleeping = bool(session.get("sleeping"))
            paused = bool(session.get("auto_paused"))
            # A code can arrive in the moment the browser is being put to sleep, after the wake-up
            # call was already spent. Looking at the code itself means it can never be slept through.
            pending_wake = bool(
                session.get("pending_wake_for_slot")
                or session.get("pending_2fa_code")
                or session.get("pending_2fa_resend")
            )
            if paused or (sleeping and not pending_wake):
                self._release_browser_slot(buyer_key)
                session["wake_event"].wait(timeout=1.0)
                session["wake_event"].clear()
                continue
            break
        if not self._session_alive(buyer_key):
            self._release_browser_slot(buyer_key)
            return False
        if not self._acquire_browser_slot(buyer_key):
            return False
        session["pending_wake_for_slot"] = False
        if session.get("sleeping") and not self.set_session_sleeping(buyer_key, False):
            # Chrome is gone, so it cannot wake. Go on, and the loop reports the closed browser.
            session["sleeping"] = False
        return self._session_alive(buyer_key)

    def _detect_state_safe(self, session):
        try:
            res = session["cdp"].eval_js(DETECT_PAGE_STATE_JS)
            if not isinstance(res, dict):
                return {"kind": "UNKNOWN", "url": ""}
            collapsed = bool(res.get("viewportCollapsed"))
            hidden = bool(res.get("documentHidden"))
            if collapsed or hidden:
                session["cdp"].ensure_background_active(
                    viewport_collapsed=collapsed,
                    doc_hidden=hidden,
                )
                if collapsed:
                    res2 = session["cdp"].eval_js(DETECT_PAGE_STATE_JS)
                    if isinstance(res2, dict):
                        return res2
            return res
        except Exception:
            return {"kind": "UNKNOWN", "url": ""}

    @staticmethod
    def _is_state_transient_error(st):
        if not isinstance(st, dict):
            return False
        return bool(
            st.get("isTransientError")
            or is_transient_epic_error(st.get("errorText") or "")
        )

    @staticmethod
    def _is_state_session_expired(st):
        if not isinstance(st, dict):
            return False
        return bool(
            st.get("isSessionExpiredError")
            or is_session_expired_error(st.get("errorText") or "")
        )

    def _recover_from_session_expired(self, session, current_kind=None):
        buyer_key = session["buyer_key"]
        cdp = session.get("cdp")
        count = int(session.get("session_expired_recoveries") or 0) + 1
        session["session_expired_recoveries"] = count
        if count > 2:
            self._log_diag(
                f"[RECOVERY] buyer={session.get('buyer_username')} session expired recovery exhausted"
            )
            return False
        last_combo = session.get("last_tried_combo")
        if isinstance(last_combo, tuple) and len(last_combo) == 2:
            session["cred_queue"].unmark_combo_tried(last_combo[0], last_combo[1])
        session["pw_wave_attempts"] = 0
        session["email_wave_attempts"] = 0
        session["mfa_email_switch_attempted"] = False
        session["notified_wrong_password"] = False
        session["notified_2fa"] = False
        session["transient_2fa_retries"] = 0
        session["transient_pw_retries"] = 0
        session["transient_email_retries"] = 0
        session["transient_page_retries"] = 0
        session["auto_slept_state"] = None
        self._log_diag(
            f"[RECOVERY] buyer={session.get('buyer_username')} session expired — restarting sign-in ({count}/2)"
        )
        self.set_session_status(buyer_key, "ENTERING_EMAIL", f"Session expired — restarting ({count}/2)")
        if current_kind not in ("EMAIL_INPUT", "COMBINED_LOGIN") and cdp:
            try:
                cdp.navigate("https://www.epicgames.com/id/login")
            except Exception:
                pass
            time.sleep(1.5)
        return True

    def _handle_transient_epic_error(self, session, context_label, retry_key):
        buyer_key = session["buyer_key"]
        cdp = session.get("cdp")
        count = int(session.get(retry_key) or 0) + 1
        session[retry_key] = count
        session["auto_slept_state"] = None
        if count == 1:
            self._log_diag(
                f"[RETRY] buyer={session.get('buyer_username')} transient error in {context_label} (1/3) — retrying in place"
            )
            self.set_session_status(
                buyer_key,
                session.get("state") or "STARTING",
                "Epic temporary error — retrying…",
            )
            time.sleep(2.5)
            return "retry"
        if count in (2, 3):
            reload_num = count - 1
            sleep_before = 1.5 if count == 2 else 3.0
            self._log_diag(
                f"[RETRY] buyer={session.get('buyer_username')} transient error in {context_label} ({count}/3) — refreshing page"
            )
            self.set_session_status(
                buyer_key,
                session.get("state") or "STARTING",
                f"Epic temporary error — refreshing ({reload_num}/2)…",
            )
            time.sleep(sleep_before)
            if cdp:
                try:
                    cdp.call("Page.reload", {"ignoreCache": False})
                except Exception:
                    try:
                        cdp.navigate("https://www.epicgames.com/id/login")
                    except Exception:
                        pass
            time.sleep(2.5)
            return "reloaded"
        session[retry_key] = 0
        self._log_diag(
            f"[RETRY] buyer={session.get('buyer_username')} transient error in {context_label} exhausted"
        )
        return "exhausted"

    @staticmethod
    def _reset_transient_retries(session):
        if not session:
            return
        session["transient_pw_retries"] = 0
        session["transient_email_retries"] = 0
        session["transient_2fa_retries"] = 0
        session["transient_page_retries"] = 0
        session["transient_resend_retries"] = 0

    def _prepare_reauth_from_recovery(self, session):
        last_combo = session.get("last_tried_combo")
        q = session.get("cred_queue")
        was_marked = False
        if isinstance(last_combo, tuple) and len(last_combo) == 2 and q is not None:
            key = (str(last_combo[0] or "").strip().lower(), str(last_combo[1] or "").strip())
            with q.lock:
                was_marked = key in q.tried_combos
            q.unmark_combo_tried(last_combo[0], last_combo[1])
        if was_marked:
            pw_wave_cur = int(session.get("pw_wave_attempts") or 0)
            if pw_wave_cur > 0:
                session["pw_wave_attempts"] = pw_wave_cur - 1
        session["email_wave_attempts"] = 0
        session["notified_2fa"] = False

    def _wait_while_captcha(self, session, prev_state):
        buyer_key = session["buyer_key"]
        self.set_session_status(buyer_key, "NEEDS_CAPTCHA")
        self.run_on_ui(lambda b=buyer_key: self.focus_buyer_window(b))
        while self._session_alive(buyer_key):
            if session.get("sleeping") or session.get("auto_paused"):
                if not self._wait_if_paused_or_sleeping(session):
                    return {"kind": "STOPPED"}
            # A person has to solve this, which can take long. Other buyers use the slot meanwhile.
            self._release_browser_slot(buyer_key)
            st = self._detect_state_safe(session)
            if st.get("kind") != "CAPTCHA":
                if not self._wait_if_paused_or_sleeping(session):
                    return {"kind": "STOPPED"}
                return self._detect_state_safe(session)
            time.sleep(1.2)
        return {"kind": "STOPPED"}

    def _click_primary_continue_button(self, cdp, wait_enabled_sec=1.5):
        btn_expr = f"""
            (() => {{
              {SHARED_VISIBILITY_JS}
              const btns = Array.from(document.querySelectorAll('button[type="submit"], button')).filter(
                b => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && isVisible(b, 20, 14)
              );
              // A <button> without a type counts as "submit", so Back or Resend can look like the main button.
              const label = b => ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.id || '')).trim();
              const wrong = b => /google|apple|facebook|xbox|playstation|nintendo|steam|\\bback\\b|resend|new code|cancel|close|another|назад|вернуться|повторно|ещ[её] раз|новый код|отмена|другой/i.test(label(b));
              const ok = btns.filter(b => !wrong(b));
              const named = b => /^(continue|sign in|log in|next|verify|confirm|allow|send code|продолжить|войти|далее|подтвердить|отправить)$/i.test((b.innerText || '').trim());
              return ok.find(b => b.type === 'submit' && named(b)) || ok.find(b => b.type === 'submit') || ok.find(named) || null;
            }})()
        """
        deadline = time.time() + max(0.0, float(wait_enabled_sec))
        while True:
            if cdp.click_by_js(btn_expr):
                return True
            if time.time() >= deadline:
                return False
            time.sleep(0.15)

    def _try_switch_2fa_to_email(self, session, initial_kind="MFA_PROMPT"):
        buyer_key = session["buyer_key"]
        cdp = session["cdp"]
        self.set_session_status(buyer_key, "SWITCHING_2FA_EMAIL")

        if initial_kind != "MFA_METHOD_CHOOSER":
            landed_kind = None
            for attempt in range(2):
                clicked_another = cdp.click_by_js(
                    rf"""
                    (() => {{
                      {SHARED_VISIBILITY_JS}
                      const re = /try another way|choose another method|use another method|другой способ|выбрать другой способ|использовать другой способ/i;
                      const exactRe = /^(?:try another way|choose another method|use another method|другой способ|выбрать другой способ|использовать другой способ)$/i;
                      const norm = (el) => (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim();
                      const isDisabled = (el) => {{
                        if (!el) return true;
                        if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) return true;
                        const p = typeof el.closest === 'function' ? el.closest('button, a, [role="button"]') : null;
                        return Boolean(p && (p.disabled || (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true')));
                      }};
                      const matches = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex], span'))
                        .filter(el => isVisible(el, 8, 8) && !isDisabled(el))
                        .filter(el => {{
                          const t = norm(el);
                          return t.length > 0 && t.length < 80 && re.test(t);
                        }});
                      if (!matches.length) return null;
                      matches.sort((a, b) => {{
                        const aExact = exactRe.test(norm(a)) ? 0 : 1;
                        const bExact = exactRe.test(norm(b)) ? 0 : 1;
                        if (aExact !== bExact) return aExact - bExact;
                        const aHasChild = matches.some(o => o !== a && typeof a.contains === 'function' && a.contains(o)) ? 1 : 0;
                        const bHasChild = matches.some(o => o !== b && typeof b.contains === 'function' && b.contains(o)) ? 1 : 0;
                        if (aHasChild !== bHasChild) return aHasChild - bHasChild;
                        return norm(a).length - norm(b).length;
                      }});
                      const best = matches[0];
                      if (best && best.tagName === 'SPAN' && typeof best.closest === 'function') {{
                        const interactive = best.closest('button, a, [role="button"]');
                        if (interactive && isVisible(interactive, 8, 8) && !isDisabled(interactive)) {{
                          const pTxt = norm(interactive);
                          if (pTxt.length > 0 && pTxt.length < 80 && exactRe.test(pTxt)) return interactive;
                        }}
                      }}
                      return best;
                    }})()
                    """
                )
                self._log_diag(
                    f"[2FA_SWITCH] buyer={session.get('buyer_username')} try_another_way attempt={attempt + 1} clicked={clicked_another}"
                )
                if not clicked_another:
                    if attempt == 0:
                        time.sleep(0.4)
                        continue
                    return False

                # Wait up to 4.5s per attempt for chooser screen or direct email prompt
                deadline = time.time() + 4.5
                polls = 0
                while time.time() < deadline and polls < 22 and self._session_alive(buyer_key):
                    polls += 1
                    st = self._detect_state_safe(session)
                    if st.get("kind") == "CAPTCHA":
                        st = self._wait_while_captcha(session, "SWITCHING_2FA_EMAIL")
                    landed_kind = st.get("kind")
                    if self._is_state_transient_error(st):
                        return False
                    if landed_kind == "MFA_PROMPT" and st.get("mfaChannel") == "email":
                        self._log_diag(
                            f"[2FA_SWITCH] buyer={session.get('buyer_username')} landed=MFA_PROMPT(email)"
                        )
                        return True
                    if landed_kind == "MFA_METHOD_CHOOSER":
                        self._log_diag(
                            f"[2FA_SWITCH] buyer={session.get('buyer_username')} landed=MFA_METHOD_CHOOSER"
                        )
                        break
                    time.sleep(0.25)

                if landed_kind == "MFA_METHOD_CHOOSER":
                    break
                if attempt == 0:
                    time.sleep(0.4)

            if landed_kind != "MFA_METHOD_CHOOSER":
                self._log_diag(
                    f"[2FA_SWITCH] buyer={session.get('buyer_username')} did not reach chooser (landed={landed_kind})"
                )
                return False

        self._note_code_asked(session)
        clicked_email = cdp.click_by_js(
            rf"""
            (() => {{
              {SHARED_VISIBILITY_JS}
              const isEmailOpt = (txt) => {{
                const hasEmail = /email|e-?mail|почт|эл\.\s*почт|inbox|входящ|@/i.test(txt);
                const isOther = /authenticator|auth app|epic games app|приложен|sms|phone|телефон/i.test(txt);
                return hasEmail && !isOther && txt.length > 0 && txt.length < 180;
              }};
              const candidates = Array.from(document.querySelectorAll('button, [role="radio"], [role="button"], label, li, a, [tabindex]'))
                .filter(el => !el.disabled && !(typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') && isVisible(el, 12, 12))
                .map(el => ({{ el, txt: (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim() }}))
                .filter(item => isEmailOpt(item.txt));
              if (!candidates.length) return null;
              candidates.sort((a, b) => {{
                const aLeaf = candidates.some(o => o.el !== a.el && typeof a.el.contains === 'function' && a.el.contains(o.el)) ? 1 : 0;
                const bLeaf = candidates.some(o => o.el !== b.el && typeof b.el.contains === 'function' && b.el.contains(o.el)) ? 1 : 0;
                if (aLeaf !== bLeaf) return aLeaf - bLeaf;
                return a.txt.length - b.txt.length;
              }});
              return candidates[0].el;
            }})()
            """
        )
        self._log_diag(
            f"[2FA_SWITCH] buyer={session.get('buyer_username')} choose_email clicked={clicked_email}"
        )
        if not clicked_email:
            return False

        time.sleep(0.35)
        cur_st = self._detect_state_safe(session)
        if cur_st.get("kind") == "MFA_METHOD_CHOOSER":
            self._click_primary_continue_button(cdp)

        last_st = cur_st
        deadline = time.time() + 8.0
        polls = 0
        while time.time() < deadline and polls < 35 and self._session_alive(buyer_key):
            polls += 1
            st = self._detect_state_safe(session)
            last_st = st
            if st.get("kind") == "CAPTCHA":
                st = self._wait_while_captcha(session, "SWITCHING_2FA_EMAIL")
                last_st = st
            if self._is_state_transient_error(st):
                self._log_diag(
                    f"[2FA_SWITCH] buyer={session.get('buyer_username')} switched=False transient_error"
                )
                return False
            if st.get("kind") == "MFA_PROMPT" and st.get("mfaChannel") == "email":
                self._log_diag(
                    f"[2FA_SWITCH] buyer={session.get('buyer_username')} switched=True mfa=email"
                )
                return True
            time.sleep(0.25)
        self._log_diag(
            f"[2FA_SWITCH] buyer={session.get('buyer_username')} switched=False final_kind={last_st.get('kind')} mfa={last_st.get('mfaChannel')}"
        )
        return False

    @staticmethod
    def _build_post_login_prompt_click_js(kind):
        """Return JS expression locating the dismissal button for a post-login Epic modal."""
        specs = {
            "MFA_SETUP_PROMPT": (
                "/maybe later|not now|remind me later|skip for now|возможно,?\\s*позже|может быть,?\\s*позже|не сейчас|напомнить позже|позже|пропустить/i",
                "/^(?:maybe later|not now|remind me later|skip for now|возможно,?\\s*позже|может быть,?\\s*позже|не сейчас|напомнить позже|позже|пропустить)$/i",
                "/set up|настро/i",
                60,
            ),
            "MFA_CONFIRM_METHODS_PROMPT": (
                "/^(?:confirm|подтвердить)$/i",
                "/^(?:confirm|подтвердить)$/i",
                "/update|обнов|cancel|отмен/i",
                40,
            ),
            "LINK_CONSOLE_PROMPT": (
                "/done linking|skip linking|continue without linking|завершить привязку|привязка завершена|готово|пропустить/i",
                "/^(?:done linking|skip linking|continue without linking|завершить привязку|привязка завершена|готово|пропустить)$/i",
                "/^(?:link|привязать)$/i",
                60,
            ),
            "CONTACT_INFO_PROMPT": (
                "/yes,?\\s*that['’]?s\\s+correct|yes,?\\s*that\\s+is\\s+correct|да,?\\s*(?:это\\s+|вс[её]\\s+)?верно/i",
                "/^(?:yes,?\\s*that['’]?s\\s+correct|yes,?\\s*that\\s+is\\s+correct|да,?\\s*(?:это\\s+|вс[её]\\s+)?верно)$/i",
                "/no,|update|обнов|измен|нет/i",
                60,
            ),
        }
        spec = specs.get(kind)
        if not spec:
            return "null"
        match_re_js, exact_re_js, exclude_re_js, max_len = spec
        return f"""
        (() => {{
          {SHARED_VISIBILITY_JS}
          const re = {match_re_js};
          const exactRe = {exact_re_js};
          const excludeRe = {exclude_re_js};
          const maxLen = {max_len};
          const norm = (el) => (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\\s+/g, ' ').trim();
          const isDisabled = (el) => {{
            if (!el) return true;
            if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) return true;
            const p = typeof el.closest === 'function' ? el.closest('button, a, [role="button"]') : null;
            return Boolean(p && (p.disabled || (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true')));
          }};
          const matches = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex], span'))
            .filter(el => isVisible(el, 8, 8, true) && !isDisabled(el))
            .filter(el => {{
              const t = norm(el);
              return t.length > 0 && t.length < maxLen && !excludeRe.test(t) && re.test(t);
            }});
          if (!matches.length) return null;
          matches.sort((a, b) => {{
            const aExact = exactRe.test(norm(a)) ? 0 : 1;
            const bExact = exactRe.test(norm(b)) ? 0 : 1;
            if (aExact !== bExact) return aExact - bExact;
            const aHasChild = matches.some(o => o !== a && typeof a.contains === 'function' && a.contains(o)) ? 1 : 0;
            const bHasChild = matches.some(o => o !== b && typeof b.contains === 'function' && b.contains(o)) ? 1 : 0;
            if (aHasChild !== bHasChild) return aHasChild - bHasChild;
            return norm(a).length - norm(b).length;
          }});
          const best = matches[0];
          if (best && best.tagName === 'SPAN' && typeof best.closest === 'function') {{
            const interactive = best.closest('button, a, [role="button"]');
            if (interactive && isVisible(interactive, 8, 8, true) && !isDisabled(interactive)) {{
              const pTxt = norm(interactive);
              if (pTxt.length > 0 && pTxt.length < maxLen && !excludeRe.test(pTxt) && exactRe.test(pTxt)) return interactive;
            }}
          }}
          return best;
        }})()
        """.strip()

    def _dismiss_post_login_prompt(self, session, kind):
        cdp = session.get("cdp")
        if not cdp:
            return False
        js_expr = self._build_post_login_prompt_click_js(kind)
        if js_expr == "null":
            return False
        clicked = cdp.click_by_js(js_expr)
        self._log_diag(
            f"[POST_LOGIN_PROMPT] buyer={session.get('buyer_username')} kind={kind} clicked={clicked}"
        )
        return bool(clicked)

    @staticmethod
    def _build_resend_2fa_click_js():
        """Return JS expression locating the clickable Resend Code button on Epic's 2FA page."""
        return f"""
        (() => {{
          {SHARED_VISIBILITY_JS}
          const re = /resend(?:\\s+(?:security\\s+)?(?:code|email|request))?|send\\s+(?:a\\s+)?new\\s+code|отправить\\s+(?:код\\s+)?(?:повторно|ещ[её]\\s+раз|заново|снова)|отправить\\s+новый\\s+код|выслать\\s+(?:код\\s+)?(?:повторно|ещ[её]\\s+раз)|повторить\\s+отправку/i;
          const exactRe = /^(?:resend(?:\\s+(?:security\\s+)?(?:code|email|request))?|send\\s+(?:a\\s+)?new\\s+code|отправить\\s+(?:код\\s+)?(?:повторно|ещ[её]\\s+раз|заново|снова)|отправить\\s+новый\\s+код|выслать\\s+(?:код\\s+)?(?:повторно|ещ[её]\\s+раз)|повторить\\s+отправку)$/i;
          const excludeRe = /\\b(?:in|через)\\s+\\d+|\\d+\\s*(?:s|sec|с|сек)\\b|try another way|choose another|другой способ/i;
          const norm = (el) => (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\\s+/g, ' ').trim();
          const isDisabled = (el) => {{
            if (!el) return true;
            if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) return true;
            const p = typeof el.closest === 'function' ? el.closest('button, a, [role="button"]') : null;
            return Boolean(p && (p.disabled || (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true')));
          }};
          const matches = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex], span'))
            .filter(el => !isDisabled(el))
            .filter(el => {{
              const t = norm(el);
              return t.length > 0 && t.length < 70 && !excludeRe.test(t) && re.test(t) && isVisible(el, 8, 8, true);
            }});
          if (!matches.length) return null;
          matches.sort((a, b) => {{
            const aExact = exactRe.test(norm(a)) ? 0 : 1;
            const bExact = exactRe.test(norm(b)) ? 0 : 1;
            if (aExact !== bExact) return aExact - bExact;
            const aHasChild = matches.some(o => o !== a && typeof a.contains === 'function' && a.contains(o)) ? 1 : 0;
            const bHasChild = matches.some(o => o !== b && typeof b.contains === 'function' && b.contains(o)) ? 1 : 0;
            if (aHasChild !== bHasChild) return aHasChild - bHasChild;
            return norm(a).length - norm(b).length;
          }});
          const best = matches[0];
          if (best && best.tagName === 'SPAN' && typeof best.closest === 'function') {{
            const interactive = best.closest('button, a, [role="button"]');
            if (interactive && isVisible(interactive, 8, 8, true) && !isDisabled(interactive)) {{
              const pTxt = norm(interactive);
              if (pTxt.length > 0 && pTxt.length < 70 && !excludeRe.test(pTxt) && exactRe.test(pTxt)) return interactive;
            }}
          }}
          return best;
        }})()
        """.strip()

    def _clear_2fa_inputs(self, cdp):
        if not cdp:
            return
        try:
            boxes = otp_boxes_js()
            count = cdp.eval_js(f"return ({boxes}).length;")
            if isinstance(count, int) and count >= 6:
                cdp.reset_otp_boxes(boxes)
        except Exception:
            pass

    @staticmethod
    def _build_back_button_click_js():
        """Return JS expression locating the clickable Back button on Epic's login/MFA pages."""
        return (
            "(() => {\n"
            + SHARED_VISIBILITY_JS
            + r"""
          const exactRe = /^(?:back|go back|previous|назад|вернуться)$/i;
          const softRe = /\b(?:back|go back)\b|назад|вернуться/i;
          const attrRe = /(?:^|[-_])back(?:[-_]|$)|back[-_]?btn|btn[-_]?back|go[-_]?back/i;
          const norm = (el) => (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim();
          const getMeta = (el) => [
            el.id || '',
            typeof el.getAttribute === 'function' ? (el.getAttribute('data-testid') || '') : '',
            typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '',
            typeof el.getAttribute === 'function' ? (el.getAttribute('title') || '') : '',
          ].join(' ');
          const isDisabled = (el) => {
            if (!el) return true;
            if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) return true;
            const p = typeof el.closest === 'function' ? el.closest('button, a, [role="button"]') : null;
            return Boolean(p && (p.disabled || (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true')));
          };
          const matches = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex]'))
            .filter(el => isVisible(el, 8, 8, true) && !isDisabled(el))
            .filter(el => {
              const t = norm(el);
              const meta = getMeta(el);
              if (/try back later|feedback|callback|background|fallback/i.test(t + ' ' + meta)) return false;
              if (t.length > 40) return false;
              return exactRe.test(t) || (t.length > 0 && softRe.test(t)) || attrRe.test(meta);
            });
          if (!matches.length) return null;
          matches.sort((a, b) => {
            const aExact = exactRe.test(norm(a)) ? 0 : 1;
            const bExact = exactRe.test(norm(b)) ? 0 : 1;
            if (aExact !== bExact) return aExact - bExact;
            const aAttr = attrRe.test(getMeta(a)) ? 0 : 1;
            const bAttr = attrRe.test(getMeta(b)) ? 0 : 1;
            if (aAttr !== bAttr) return aAttr - bAttr;
            const aTop = typeof a.getBoundingClientRect === 'function' ? a.getBoundingClientRect().top : 0;
            const bTop = typeof b.getBoundingClientRect === 'function' ? b.getBoundingClientRect().top : 0;
            return aTop - bTop;
          });
          return matches[0];
        })()
        """
        ).strip()

    @staticmethod
    def _build_profile_picker_click_js(preferred_email=""):
        """Return JS expression locating the clickable saved profile card on Epic's account picker."""
        pref_literal = json.dumps(str(preferred_email or "").strip().lower())
        body = (
            "(() => {\n"
            + SHARED_VISIBILITY_JS
            + f"\nconst preferred = {pref_literal};\n"
            + r"""
          let prefLocalPrefix = '';
          let prefDomain = '';
          if (preferred && preferred.includes('@')) {
            const parts = preferred.split('@');
            prefLocalPrefix = parts[0].slice(0, 1);
            prefDomain = parts.slice(1).join('@');
          }
          const norm = (el) => (el.innerText || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\s+/g, ' ').trim();
          const getMeta = (el) => [
            el.id || '',
            typeof el.getAttribute === 'function' ? (el.getAttribute('data-testid') || '') : '',
            typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '',
            typeof el.getAttribute === 'function' ? (el.getAttribute('title') || '') : '',
            String(el.className || ''),
          ].join(' ');
          const isDisabled = (el) => {
            if (!el) return true;
            if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) return true;
            const p = typeof el.closest === 'function' ? el.closest('button, a, [role="button"]') : null;
            return Boolean(p && (p.disabled || (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true')));
          };
          const bodyLower = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
          const hasStrictProfileCopy = /choose\s+(?:an?\s+)?account|select\s+(?:an?\s+)?account|pick\s+(?:an?\s+)?account|saved\s+account|continue\s+as|sign\s+in\s+as|выберите\s+(?:уч[её]тную\s+запись|аккаунт)|продолжить\s+как|войти\s+как/i.test(bodyLower);
          const hasProfileCopy = hasStrictProfileCopy || /use\s+another\s+account|sign\s+in\s+to\s+another\s+account|other\s+accounts?|другой\s+аккаунт/i.test(bodyLower);
          const hardExcludeRe = /use\s+another|another\s+account|different\s+account|add\s+account|sign\s+in\s+with|continue\s+with|google|apple|facebook|xbox|playstation|\bpsn\b|nintendo|steam|privacy|terms|create\s+account|sign\s+up|\bback\b|go\s+back|назад|вернуться|resend|try\s+another\s+way|trouble\s+signing|другой\s+аккаунт|добавить\s+аккаунт/i;
          const controlOnlyRe = /^(?:remove|delete|forget|forgot|continue|sign\s+in|log\s+in|next|confirm|maybe\s+later|done\s+linking|cancel|close|удалить|забыть|продолжить|войти|далее|подтвердить|готово|отмена|закрыть)$/i;
          const metaExcludeRe = /remove|delete|forget|close|dismiss|another[-_]?account|add[-_]?account|social|back[-_]?btn|btn[-_]?back|privacy|terms/i;
          const emailRe = /[a-z0-9*._%+\-]+@[a-z0-9*.\-]+\.[a-z*]{2,}/i;
          const cardMetaRe = /account[-_]?card|profile[-_]?card|saved[-_]?account|user[-_]?card|recent[-_]?account|account[-_]?item|account[-_]?tile|select[-_]?account/i;

          const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex]'))
            .filter(el => isVisible(el, 90, 34, true) && !isDisabled(el))
            .map(el => ({ el, txt: norm(el), meta: getMeta(el) }))
            .filter(item => {
              const t = item.txt;
              const meta = item.meta;
              if (!t || t.length > 180) return false;
              if (metaExcludeRe.test(meta) || hardExcludeRe.test(t) || controlOnlyRe.test(t)) return false;
              const hasEmail = emailRe.test(t);
              const hasCardMeta = cardMetaRe.test(meta);
              const hasAvatar = typeof item.el.querySelector === 'function' && Boolean(item.el.querySelector('img, [class*="avatar" i], [data-testid*="avatar" i]'));
              const hasContinueAs = /\bcontinue\s+as\b|\bsign\s+in\s+as\b|продолжить\s+как|войти\s+как/i.test(t);
              const r = typeof item.el.getBoundingClientRect === 'function' ? item.el.getBoundingClientRect() : null;
              const hasWideCard = hasStrictProfileCopy && r && r.width >= 140 && r.height >= 42;
              return hasEmail || hasCardMeta || hasWideCard || (hasProfileCopy && (hasAvatar || hasContinueAs));
            });

          if (!candidates.length) return null;
          const matchScore = (item) => {
            const low = item.txt.toLowerCase();
            if (preferred && low.includes(preferred)) return 0;
            if (prefDomain && low.includes('@' + prefDomain) && (!prefLocalPrefix || low.includes(prefLocalPrefix))) return 1;
            if (emailRe.test(item.txt)) return 2;
            if (cardMetaRe.test(item.meta)) return 3;
            return 4;
          };
          candidates.sort((a, b) => {
            const sa = matchScore(a);
            const sb = matchScore(b);
            if (sa !== sb) return sa - sb;
            const aHasChild = candidates.some(o => o.el !== a.el && typeof a.el.contains === 'function' && a.el.contains(o.el)) ? 1 : 0;
            const bHasChild = candidates.some(o => o.el !== b.el && typeof b.el.contains === 'function' && b.el.contains(o.el)) ? 1 : 0;
            if (aHasChild !== bHasChild) return aHasChild - bHasChild;
            return a.txt.length - b.txt.length;
          });
          return candidates[0].el;
        })()
        """
        )
        return body.strip()

    def _click_epic_back_button(self, session):
        cdp = session.get("cdp")
        if not cdp:
            return None
        back_js = self._build_back_button_click_js()
        for attempt in range(2):
            clicked = False
            try:
                clicked = bool(cdp.click_by_js(back_js))
            except Exception:
                clicked = False
            if clicked:
                self._log_diag(f"[RECOVERY] buyer={session.get('buyer_username')} back_clicked=dom")
                return "dom"
            if attempt == 0:
                time.sleep(0.35)
        try:
            hist_len = cdp.eval_js("return window.history ? window.history.length : 0;")
            if isinstance(hist_len, int) and hist_len > 1:
                cdp.eval_js("window.history.back(); return true;")
                self._log_diag(f"[RECOVERY] buyer={session.get('buyer_username')} back_clicked=history")
                return "history"
        except Exception:
            pass
        self._log_diag(f"[RECOVERY] buyer={session.get('buyer_username')} back_clicked=none")
        return None

    def _reload_epic_page(self, session):
        cdp = session.get("cdp")
        if not cdp:
            return False
        try:
            cdp.call("Page.reload", {"ignoreCache": False})
            return True
        except Exception:
            try:
                cdp.navigate("https://www.epicgames.com/id/login")
                return True
            except Exception:
                return False

    def _click_profile_picker(self, session):
        cdp = session.get("cdp")
        if not cdp:
            return False
        q = session.get("cred_queue")
        pref_email = session.get("current_email") or (q.get_next_email() if q else "") or ""
        profile_js = self._build_profile_picker_click_js(pref_email)
        self._note_code_asked(session)
        clicked = False
        for attempt in range(2):
            try:
                clicked = bool(cdp.click_by_js(profile_js))
            except Exception:
                clicked = False
            if clicked:
                break
            if attempt == 0:
                time.sleep(0.3)
        self._log_diag(
            f"[RECOVERY] buyer={session.get('buyer_username')} profile_clicked={clicked} pref={pref_email}"
        )
        return clicked

    def _wait_for_epic_settle(self, session, timeout_sec=7.0, min_wait_sec=0.45, target_kinds=None):
        buyer_key = session["buyer_key"]
        if min_wait_sec > 0:
            time.sleep(min_wait_sec)
        poll_interval = 0.35
        max_polls = max(3, int(round(max(1.0, float(timeout_sec)) / poll_interval)) + 2)
        deadline = time.time() + max(0.5, float(timeout_sec))
        last_st = {"kind": "UNKNOWN", "url": ""}
        for _ in range(max_polls):
            if not self._session_alive(buyer_key) or session.get("auto_paused") or session.get("sleeping"):
                break
            if time.time() >= deadline:
                break
            st = self._detect_state_safe(session)
            last_st = st
            kind = st.get("kind")
            if kind == "CAPTCHA":
                st = self._wait_while_captcha(session, session.get("state"))
                last_st = st
                kind = st.get("kind")
            if self._is_state_transient_error(st) or self._is_state_session_expired(st):
                return st
            if target_kinds:
                if kind in target_kinds:
                    return st
            elif kind not in ("LOADING", "UNKNOWN", None):
                return st
            time.sleep(poll_interval)
        return last_st

    def _ensure_email_2fa_after_profile(self, session, initial_st=None):
        buyer_key = session["buyer_key"]
        cdp = session.get("cdp")
        session["mfa_email_switch_attempted"] = False
        session["mfa_email_unavailable"] = False
        last_st = initial_st if isinstance(initial_st, dict) else {"kind": "UNKNOWN", "url": ""}

        deadline = time.time() + 10.0
        for poll_idx in range(25):
            if not self._session_alive(buyer_key) or session.get("auto_paused"):
                return "stopped", last_st
            if time.time() >= deadline and poll_idx > 0:
                break

            if poll_idx == 0 and isinstance(initial_st, dict) and initial_st.get("kind") not in (None, "LOADING", "UNKNOWN"):
                st = initial_st
            else:
                st = self._detect_state_safe(session)
            last_st = st
            kind = st.get("kind")

            if kind == "CAPTCHA":
                st = self._wait_while_captcha(session, "SWITCHING_2FA_EMAIL")
                last_st = st
                kind = st.get("kind")

            if self._is_state_transient_error(st):
                return "transient", st
            if self._is_state_session_expired(st):
                return "session_expired", st
            if kind in ("LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS:
                self._reset_transient_retries(session)
                return "logged_in", st

            if kind == "MFA_METHOD_CHOOSER":
                session["mfa_email_switch_attempted"] = True
                switched = self._try_switch_2fa_to_email(session, initial_kind="MFA_METHOD_CHOOSER")
                post_st = self._detect_state_safe(session)
                if self._is_state_transient_error(post_st):
                    return "transient", post_st
                if switched or (post_st.get("kind") == "MFA_PROMPT" and post_st.get("mfaChannel") == "email"):
                    self._clear_2fa_inputs(cdp)
                    self._note_code_sent(session)
                    return "email_2fa", post_st
                session["mfa_email_unavailable"] = True
                return "mfa_unavailable", post_st

            if kind == "MFA_PROMPT":
                channel = st.get("mfaChannel")
                if channel in ("app", "sms") or (st.get("hasAppPushMfa") and channel != "email"):
                    if st.get("hasTryAnotherWay") and not session.get("mfa_email_switch_attempted"):
                        session["mfa_email_switch_attempted"] = True
                        switched = self._try_switch_2fa_to_email(session, initial_kind="MFA_PROMPT")
                        post_st = self._detect_state_safe(session)
                        if self._is_state_transient_error(post_st):
                            return "transient", post_st
                        if switched or (post_st.get("kind") == "MFA_PROMPT" and post_st.get("mfaChannel") == "email"):
                            self._clear_2fa_inputs(cdp)
                            self._note_code_sent(session)
                            return "email_2fa", post_st
                    session["mfa_email_unavailable"] = True
                    return "app_2fa", st

                if st.get("hasReadyOtpInput"):
                    self._clear_2fa_inputs(cdp)
                    self._note_code_sent(session)
                    return "email_2fa", st

            if kind in ("PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER"):
                self._prepare_reauth_from_recovery(session)
                return "reauth", st

            if kind == "PROFILE_PICKER" and poll_idx in (2, 8):
                self._click_profile_picker(session)

            time.sleep(0.35)

        return "unknown", last_st

    def _begin_new_code_request(self, session):
        """From here on only codes that arrive after Epic is asked again count."""
        session["new_code_sent"] = False
        session["code_asked_at_ms"] = 0

    def _note_code_asked(self, session):
        """Called right before the click that makes Epic email a code."""
        now = time.time()
        session["code_asked_at_ms"] = int(now * 1000)
        session["wait_started_at_ms"] = int(now * 1000)
        with session["input_lock"]:
            # The new email cancels every earlier code.
            session["pending_2fa_code"] = None
        session["half_2fa_code"] = None
        session["last_2fa_resend_at"] = now

    def _note_code_sent(self, session):
        """Epic shows a fresh code page. The buyer is told when the wait starts."""
        if not session.get("code_asked_at_ms"):
            self._note_code_asked(session)
        session["code_asked_at_ms"] = 0
        session["new_code_sent"] = True
        session["resend_failures"] = 0
        with session["input_lock"]:
            session["pending_2fa_resend"] = False

    def _click_resend_button(self, session):
        """Press Epic's own Resend button on the code page. True only if the click landed."""
        cdp = session.get("cdp")
        st = self._detect_state_safe(session)
        if st.get("kind") != "MFA_PROMPT" or not st.get("hasResendCode"):
            return False
        self.set_session_status(session["buyer_key"], "RESENDING_2FA", "Pressing Resend…")
        self._note_code_asked(session)
        try:
            clicked = bool(cdp.click_by_js(self._build_resend_2fa_click_js()))
        except Exception:
            clicked = False
        self._log_diag(f"[RESEND] buyer={session.get('buyer_username')} resend_button={clicked}")
        if not clicked:
            session["code_asked_at_ms"] = 0
            return False
        time.sleep(1.2)
        after = self._detect_state_safe(session)
        if after.get("kind") != "MFA_PROMPT" or self._is_state_transient_error(after):
            session["code_asked_at_ms"] = 0
            return False
        self._clear_2fa_inputs(cdp)
        self._note_code_sent(session)
        return True

    def _finish_resend(self, session, outcome, message, exhausted_state="WAITING_2FA_EMAIL"):
        """One place that decides what follows a request for a new code."""
        buyer_key = session["buyer_key"]
        self._log_diag(f"[RESEND] buyer={session.get('buyer_username')} outcome={outcome}")
        if outcome in ("logged_in", "stopped"):
            return
        if outcome == "email_2fa":
            session["resend_message"] = message
            with session["input_lock"]:
                has_fresh_code = bool(session.get("pending_2fa_code"))
            if not has_fresh_code:
                self._enter_wait_and_sleep(session, "WAITING_2FA_EMAIL")
            return
        session["auto_slept_state"] = None
        # The next code page, however it is reached, is announced with this message.
        session["resend_message"] = message
        if outcome in ("reauth", "session_expired"):
            session["notified_2fa"] = False
            session["resend_message"] = None
            return
        if outcome in ("app_2fa", "mfa_unavailable"):
            return
        failures = int(session.get("resend_failures") or 0) + 1
        session["resend_failures"] = failures
        if outcome != "exhausted" and failures < 2:
            with session["input_lock"]:
                if not session.get("pending_2fa_code"):
                    session["pending_2fa_resend"] = True
            self.set_session_status(buyer_key, "RESENDING_2FA", f"Not sent yet, trying again ({failures + 1}/2)")
            time.sleep(1.5)
            return
        session["resend_failures"] = 0
        self._enter_wait_and_sleep(session, exhausted_state, detail="New code NOT sent. Press Resend 2FA")

    def _recover_via_back_to_profile(self, session, refresh_after_back=False, context_label="2FA", retry_key=None, _allow_escalate=True):
        """
        Recover or resend 2FA code by going Back -> Profile -> Email 2FA -> Wait.
        When refresh_after_back=True (e.g. 'Epic Games services unavailable'), refreshes after Back;
        if refresh does not land on PROFILE_PICKER, presses Back again without refreshing and picks profile.
        """
        buyer_key = session["buyer_key"]
        cdp = session.get("cdp")
        if not cdp:
            return "unknown"

        attempt_num = 0
        if refresh_after_back and retry_key:
            attempt_num = int(session.get(retry_key) or 0) + 1
            session[retry_key] = attempt_num
            if attempt_num > 3:
                session[retry_key] = 0
                self._log_diag(
                    f"[RECOVERY] buyer={session.get('buyer_username')} {context_label} back->refresh->profile exhausted"
                )
                return "exhausted"

        session["mfa_email_switch_attempted"] = False
        session["mfa_email_unavailable"] = False
        session["auto_slept_state"] = None
        self._begin_new_code_request(session)
        # Starting on the code page, that same page still showing means Back has not worked yet.
        # It must not be mistaken for a new code page.
        from_code_page = self._detect_state_safe(session).get("kind") == "MFA_PROMPT"

        settled_targets = (
            ("PROFILE_PICKER", "MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER", "LOGGED_IN", "ACTIVATE_PAGE")
            + POST_LOGIN_PROMPT_KINDS
        )
        if from_code_page:
            settled_targets = tuple(k for k in settled_targets if k != "MFA_PROMPT")

        if not refresh_after_back:
            self.set_session_status(buyer_key, "RESENDING_2FA", "Pressing Back button…")
            back_res = self._click_epic_back_button(session)
            st_back = self._wait_for_epic_settle(
                session, timeout_sec=6.0, min_wait_sec=0.45, target_kinds=settled_targets
            )
            self._log_diag(
                f"[RECOVERY] buyer={session.get('buyer_username')} ctx={context_label} flow=back_to_profile back={back_res} landed={st_back.get('kind')}"
            )
            if st_back.get("kind") in ("LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS:
                self._reset_transient_retries(session)
                return "logged_in"

            if self._is_state_transient_error(st_back):
                if _allow_escalate:
                    return self._recover_via_back_to_profile(
                        session,
                        refresh_after_back=True,
                        context_label=f"{context_label}_TRANSIENT",
                        retry_key=retry_key or "transient_2fa_retries",
                        _allow_escalate=False,
                    )
                return "retry_needed"

            if st_back.get("kind") == "PROFILE_PICKER":
                self.set_session_status(buyer_key, "RESENDING_2FA", "Pressing profile…")
                self._click_profile_picker(session)
                post_profile_targets = (
                    ("MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER", "LOGGED_IN", "ACTIVATE_PAGE")
                    + POST_LOGIN_PROMPT_KINDS
                )
                post_prof = self._wait_for_epic_settle(
                    session, timeout_sec=8.0, min_wait_sec=0.45, target_kinds=post_profile_targets
                )
                if self._is_state_transient_error(post_prof):
                    if _allow_escalate:
                        return self._recover_via_back_to_profile(
                            session,
                            refresh_after_back=True,
                            context_label=f"{context_label}_TRANSIENT",
                            retry_key=retry_key or "transient_2fa_retries",
                            _allow_escalate=False,
                        )
                    return "retry_needed"
                outcome, _ = self._ensure_email_2fa_after_profile(session, initial_st=post_prof)
                if outcome == "transient" and _allow_escalate:
                    return self._recover_via_back_to_profile(
                        session,
                        refresh_after_back=True,
                        context_label=f"{context_label}_TRANSIENT",
                        retry_key=retry_key or "transient_2fa_retries",
                        _allow_escalate=False,
                    )
                self._log_diag(
                    f"[RECOVERY] buyer={session.get('buyer_username')} ctx={context_label} flow=back_to_profile outcome={outcome}"
                )
                return outcome

            if from_code_page and st_back.get("kind") == "MFA_PROMPT":
                # Back never left the code page, so nothing was sent.
                if self._click_resend_button(session):
                    return "email_2fa"
                if _allow_escalate:
                    return self._recover_via_back_to_profile(
                        session,
                        refresh_after_back=True,
                        context_label=f"{context_label}_STUCK",
                        retry_key=retry_key or "transient_2fa_retries",
                        _allow_escalate=False,
                    )
                return "retry_needed"

            if st_back.get("kind") in ("MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER"):
                outcome, _ = self._ensure_email_2fa_after_profile(session, initial_st=st_back)
                if outcome == "transient" and _allow_escalate:
                    return self._recover_via_back_to_profile(
                        session,
                        refresh_after_back=True,
                        context_label=f"{context_label}_TRANSIENT",
                        retry_key=retry_key or "transient_2fa_retries",
                        _allow_escalate=False,
                    )
                return outcome

            return "unknown"

        # Flow 2: transient error ("Epic Games services unavailable", etc.):
        # Back -> Refresh -> Profile Picker (or if not Profile Picker -> Back without refresh -> Profile Picker) -> Email 2FA -> Wait
        step_prefix = f" ({attempt_num}/3)" if attempt_num > 0 else ""
        self.set_session_status(buyer_key, "RESENDING_2FA", f"Back{step_prefix}…")
        back_res1 = self._click_epic_back_button(session)
        st_back1 = self._wait_for_epic_settle(
            session, timeout_sec=4.0, min_wait_sec=0.45, target_kinds=settled_targets
        )
        if st_back1.get("kind") in ("LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS:
            self._reset_transient_retries(session)
            return "logged_in"

        self.set_session_status(buyer_key, "RESENDING_2FA", f"Refreshing{step_prefix}…")
        self._reload_epic_page(session)
        st_refresh = self._wait_for_epic_settle(
            session, timeout_sec=8.0, min_wait_sec=0.6, target_kinds=settled_targets
        )
        self._log_diag(
            f"[RECOVERY] buyer={session.get('buyer_username')} ctx={context_label}{step_prefix} back1={back_res1} refresh_landed={st_refresh.get('kind')}"
        )
        if st_refresh.get("kind") in ("LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS:
            self._reset_transient_retries(session)
            return "logged_in"

        if st_refresh.get("kind") == "PROFILE_PICKER":
            self.set_session_status(buyer_key, "RESENDING_2FA", "Pressing profile…")
            self._click_profile_picker(session)
            post_profile_targets = (
                ("MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER", "LOGGED_IN", "ACTIVATE_PAGE")
                + POST_LOGIN_PROMPT_KINDS
            )
            post_prof = self._wait_for_epic_settle(
                session, timeout_sec=8.0, min_wait_sec=0.45, target_kinds=post_profile_targets
            )
            if self._is_state_transient_error(post_prof):
                session["wake_event"].wait(timeout=1.5)
                session["wake_event"].clear()
                return "retry_needed"
            outcome, _ = self._ensure_email_2fa_after_profile(session, initial_st=post_prof)
            self._log_diag(
                f"[RECOVERY] buyer={session.get('buyer_username')} ctx={context_label}{step_prefix} branch=refresh_profile outcome={outcome}"
            )
            if outcome == "transient":
                session["wake_event"].wait(timeout=1.5)
                session["wake_event"].clear()
                return "retry_needed"
            return outcome

        # Refresh did not show Profile Picker -> press Back again WITHOUT refreshing -> Profile -> Email 2FA
        self.set_session_status(buyer_key, "RESENDING_2FA", f"Pressing Back again{step_prefix}…")
        back_res2 = self._click_epic_back_button(session)
        st_back2 = self._wait_for_epic_settle(
            session, timeout_sec=6.0, min_wait_sec=0.5, target_kinds=settled_targets
        )
        self._log_diag(
            f"[RECOVERY] buyer={session.get('buyer_username')} ctx={context_label}{step_prefix} back2={back_res2} landed={st_back2.get('kind')}"
        )
        if st_back2.get("kind") in ("LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS:
            self._reset_transient_retries(session)
            return "logged_in"

        if st_back2.get("kind") == "PROFILE_PICKER":
            self.set_session_status(buyer_key, "RESENDING_2FA", "Pressing profile…")
            self._click_profile_picker(session)
            post_profile_targets = (
                ("MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER", "LOGGED_IN", "ACTIVATE_PAGE")
                + POST_LOGIN_PROMPT_KINDS
            )
            post_prof2 = self._wait_for_epic_settle(
                session, timeout_sec=8.0, min_wait_sec=0.45, target_kinds=post_profile_targets
            )
            if self._is_state_transient_error(post_prof2):
                session["wake_event"].wait(timeout=1.5)
                session["wake_event"].clear()
                return "retry_needed"
            outcome, _ = self._ensure_email_2fa_after_profile(session, initial_st=post_prof2)
            self._log_diag(
                f"[RECOVERY] buyer={session.get('buyer_username')} ctx={context_label}{step_prefix} branch=back2_profile outcome={outcome}"
            )
            if outcome == "transient":
                session["wake_event"].wait(timeout=1.5)
                session["wake_event"].clear()
                return "retry_needed"
            return outcome

        if self._is_state_transient_error(st_back2):
            session["wake_event"].wait(timeout=1.5)
            session["wake_event"].clear()
            return "retry_needed"

        if from_code_page and st_back2.get("kind") == "MFA_PROMPT":
            return "email_2fa" if self._click_resend_button(session) else "retry_needed"

        if st_back2.get("kind") in ("MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER"):
            outcome, _ = self._ensure_email_2fa_after_profile(session, initial_st=st_back2)
            if outcome == "transient":
                session["wake_event"].wait(timeout=1.5)
                session["wake_event"].clear()
                return "retry_needed"
            return outcome

        session["wake_event"].wait(timeout=1.5)
        session["wake_event"].clear()
        return "retry_needed"

    def _others_waiting_for_slot(self, buyer_key, codes_only=False):
        self._ensure_slot_sync()
        with self._active_slot_cond:
            self._prune_dead_slot_waiters_locked()
            waiting = [k for k in self._slot_waiters if k != buyer_key]
        if not codes_only:
            return bool(waiting)
        return any((self.active_sessions.get(k) or {}).get("pending_2fa_code") for k in waiting)

    def _yield_slot_while_linking(self, session, ledger_order_id, device_code, deadline):
        """Let queued buyers go first while this link code stays valid. None = slot is back, keep linking."""
        buyer_key = session["buyer_key"]
        session["link_yielded"] = True
        try:
            self.set_session_status(buyer_key, "LINKING_LEDGER", "link still valid, letting others go first")
            self._release_browser_slot(buyer_key)
            last_poll_at = time.time()
            while time.time() < deadline and self._session_alive(buyer_key) and not session.get("auto_paused"):
                time.sleep(1.0)
                if time.time() - last_poll_at >= 5.0:
                    last_poll_at = time.time()
                    result = self._check_link_status(session, ledger_order_id, device_code)
                    if result is not None:
                        return result
                if self._try_acquire_browser_slot_now(buyer_key, priority=3):
                    return None
            return None
        finally:
            session["link_yielded"] = False

    def _check_link_status(self, session, ledger_order_id, device_code):
        """True = linked, False = failed, "expired" = code ran out, None = still waiting."""
        buyer_key = session["buyer_key"]
        st_code, st_data = self._ledger_post(
            "/api/epic/status",
            {"orderId": ledger_order_id, "deviceCode": device_code},
        )
        if st_code != 200 or not isinstance(st_data, dict):
            return None
        epic_status = st_data.get("status")
        if epic_status == "completed":
            disp = st_data.get("displayName") or session.get("buyer_username")
            vb = st_data.get("vbucksBefore")
            detail = f"{disp}" + (f" · {vb} VB" if vb is not None else "")
            session["cred_queue"].clear()
            session["auto_slept_state"] = None
            self.set_session_status(buyer_key, "AUTHENTICATED", detail)
            self._save_session_meta(session)
            if session.get("cdp"):
                self._sync_banner_now(session)
                time.sleep(0.25)
                if (
                    bool(getattr(self, "manual_login_mode", False))
                    and bool(getattr(self, "auto_minimize_on_wait", True))
                    and not session.get("parked_offscreen")
                ):
                    self.minimize_buyer_window(buyer_key)
            self.set_session_sleeping(buyer_key, True)
            return True
        if epic_status == "expired":
            return "expired"
        if epic_status == "superseded":
            self.set_session_status(buyer_key, "AUTH_FAILED", "A newer link replaced this one")
            return False
        if epic_status == "error":
            self.set_session_status(buyer_key, "AUTH_FAILED", str(st_data.get("error") or epic_status)[:50])
            return False
        return None

    def _run_ledger_auth(self, session):
        buyer_key = session["buyer_key"]
        cdp = session["cdp"]
        self.set_session_status(buyer_key, "LINKING_LEDGER")

        gen_attempts = 3
        status_code, gen_data = 0, {}
        for attempt in range(gen_attempts):
            if not self._session_alive(buyer_key):
                return False
            status_code, gen_data = self._ledger_post(
                "/api/epic/generate",
                {
                    "externalOrderId": session.get("deal_id"),
                    "chatId": session.get("chat_id"),
                    "buyerUsername": session.get("buyer_username"),
                    "platform": normalize_platform(session.get("platform")),
                },
            )
            if status_code not in (0, 404, 500, 502, 503, 504) or attempt >= gen_attempts - 1:
                break
            delay = 2.5 if attempt == 0 else 4.0
            if status_code == 404:
                self.set_session_status(
                    buyer_key,
                    "LINKING_LEDGER",
                    f"Waiting for Ledger sync… (retry {attempt + 2}/{gen_attempts})",
                )
            else:
                self.set_session_status(
                    buyer_key,
                    "LINKING_LEDGER",
                    f"Retrying Ledger… ({attempt + 2}/{gen_attempts})",
                )
            for _ in range(max(1, int(round(delay / 0.25)))):
                if not self._session_alive(buyer_key):
                    return False
                time.sleep(0.25)

        if status_code == 404:
            self.set_session_status(buyer_key, "NO_LEDGER_ORDER")
            return False
        if status_code == 401:
            self.set_session_status(buyer_key, "AUTH_FAILED", "Sign in to Ledger in Chrome, then Retry")
            return False
        if status_code < 200 or status_code >= 300 or not isinstance(gen_data, dict):
            err_msg = gen_data.get("error") if isinstance(gen_data, dict) else f"HTTP {status_code}"
            self.set_session_status(buyer_key, "AUTH_FAILED", str(err_msg or "Generate failed")[:50])
            return False

        verify_url = gen_data.get("verification_uri_complete")
        device_code = gen_data.get("device_code")
        user_code = gen_data.get("user_code") or ""
        ledger_order_id = gen_data.get("orderId")
        if not verify_url or not device_code or not ledger_order_id:
            self.set_session_status(buyer_key, "AUTH_FAILED", "Invalid Epic auth response")
            return False

        session["ledger_order_id"] = ledger_order_id
        self._save_session_meta(session)
        try:
            cdp.navigate(verify_url)
        except Exception as exc:
            self.set_session_status(buyer_key, "AUTH_FAILED", str(exc)[:50])
            return False

        # Epic says how long this link code is valid. Keep trying until then instead of giving up early.
        try:
            valid_for = float(gen_data.get("expires_in") or 600)
        except (TypeError, ValueError):
            valid_for = 600.0
        deadline = time.time() + max(75.0, valid_for)
        time.sleep(2.0)
        last_poll_at = 0.0
        last_click_at = 0.0
        last_on_page_at = time.time()
        last_minutes = None
        turn_started_at = time.time()

        while time.time() < deadline and self._session_alive(buyer_key):
            if not self._wait_if_paused_or_sleeping(session):
                return False

            st = self._detect_state_safe(session)
            if st.get("kind") == "CAPTCHA":
                st = self._wait_while_captcha(session, "LINKING_LEDGER")
                last_minutes = None

            now = time.time()
            minutes = max(1, int((deadline - now + 59) // 60))
            if minutes != last_minutes:
                last_minutes = minutes
                self.set_session_status(buyer_key, "LINKING_LEDGER", f"code valid for {minutes} more min")
            if st.get("kind") == "ACTIVATE_PAGE" or st.get("kind") in POST_LOGIN_PROMPT_KINDS:
                last_on_page_at = now
            elif now - last_on_page_at >= LINK_PAGE_RELOAD_SEC:
                # Epic wandered off to another page: go back to the same code while it is still valid.
                last_on_page_at = now
                try:
                    cdp.navigate(verify_url)
                except Exception as exc:
                    self._log_diag(f"[LINK] reopen failed buyer={buyer_key}: {exc}")
                time.sleep(2.0)
                continue

            if st.get("kind") in POST_LOGIN_PROMPT_KINDS and now - last_click_at >= 2.0:
                last_click_at = now
                self._dismiss_post_login_prompt(session, st.get("kind"))

            if st.get("kind") == "ACTIVATE_PAGE" and now - last_click_at >= 2.0:
                last_click_at = now
                if user_code:
                    cdp.eval_js(
                        f"""
                        {SHARED_VISIBILITY_JS}
                        const codeEl = Array.from(document.querySelectorAll('input')).find(el => isInteractableInput(el) && !['hidden','checkbox','radio','submit','button','file'].includes((el.type||'').toLowerCase()) && !el.value);
                        if (codeEl) {{
                          const tracker = codeEl._valueTracker;
                          if (tracker) tracker.setValue('');
                          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
                          if (setter) setter.call(codeEl, {json.dumps(user_code)});
                          else codeEl.value = {json.dumps(user_code)};
                          codeEl.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: {json.dumps(user_code)}, inputType: 'insertText' }}));
                          codeEl.dispatchEvent(new Event('change', {{ bubbles: true }}));
                        }}
                        """
                    )
                cdp.click_by_js(
                    f"""
                    (() => {{
                      {SHARED_VISIBILITY_JS}
                      const btns = Array.from(document.querySelectorAll('button[type="submit"], button, a, [role="button"]'))
                        .filter(b => !b.disabled && !(typeof b.getAttribute === 'function' && b.getAttribute('aria-disabled') === 'true') && isVisible(b, 12, 12));
                      return btns.find(b => {{
                        const t = (b.innerText || (typeof b.getAttribute === 'function' ? b.getAttribute('aria-label') : '') || '').trim().toLowerCase();
                        if (/cancel|deny|reject|decline|отмена|отклон|выйти|switch/i.test(t)) return false;
                        return /confirm|allow|continue|link|approve|authorize|подтверд|разреш|продолж|привяз/i.test(t);
                      }}) || null;
                    }})()
                    """
                )

            if now - last_poll_at >= 2.5:
                last_poll_at = now
                result = self._check_link_status(session, ledger_order_id, device_code)
                if result == "expired":
                    break
                if result is not None:
                    return result

            if (
                now - turn_started_at >= LINK_SLOT_TURN_SEC and self._others_waiting_for_slot(buyer_key)
            ) or self._others_waiting_for_slot(buyer_key, codes_only=True):
                result = self._yield_slot_while_linking(session, ledger_order_id, device_code, deadline)
                if result == "expired":
                    break
                if result is not None:
                    return result
                turn_started_at = last_on_page_at = time.time()
                last_minutes = None

            time.sleep(0.8)

        if self._session_alive(buyer_key):
            self.set_session_status(buyer_key, "AUTH_FAILED", "Link code expired. Press Auto for a new one")
        return False

    def _resolve_missing_email_wait_state(self, q):
        """Return (state, detail, notify_flag, notify_msg) when no valid buyer email is queued."""
        has_invalid = bool(q.tried_emails_invalid or q.invalid_logins)
        if not has_invalid:
            return "WAITING_CREDENTIALS", "No email found — waiting chat / Input", None, None
        bad_login = q.latest_invalid_login()
        if bad_login:
            q.mark_email_invalid(bad_login)
            detail = f"Not an email: {bad_login}"
        elif q.invalid_logins and not any(EMAIL_REGEX.fullmatch(x) for x in q.tried_emails_invalid):
            detail = f"Not an email: {q.invalid_logins[0]}"
        else:
            detail = None
        return "WRONG_EMAIL", detail, "notified_wrong_email", MSG_WRONG_EMAIL

    def _enter_wait_and_sleep(self, session, wait_state, detail=None, notify_flag=None, notify_msg=None):
        buyer_key = session["buyer_key"]
        self.set_session_status(buyer_key, wait_state, detail)
        if wait_state == "WAITING_2FA_EMAIL" and session.get("new_code_sent"):
            # Every new code gets exactly one message, whichever way the page was reached.
            session["new_code_sent"] = False
            message = session.get("resend_message") or (
                MSG_RESENT_2FA if session.get("notified_2fa") else MSG_NEED_2FA_EMAIL
            )
            session["resend_message"] = None
            session["notified_2fa"] = True
            self.send_playerok_message_for_session(session, message, dedup_window_sec=0.0)
        elif notify_flag and notify_msg and not session.get(notify_flag):
            session[notify_flag] = True
            now_ms = int(time.time() * 1000)
            sent_ms = int(session.get("password_sent_at_ms") or 0) if notify_flag == "notified_2fa" else 0
            session["password_sent_at_ms"] = 0
            session["wait_started_at_ms"] = sent_ms if now_ms - sent_ms < 15 * 60 * 1000 else now_ms
            self.send_playerok_message_for_session(session, notify_msg)

        if session.get("auto_slept_state") != wait_state:
            session["auto_slept_state"] = wait_state
            if session.get("cdp"):
                self._sync_banner_now(session)
                time.sleep(0.35)
                if (
                    bool(getattr(self, "manual_login_mode", False))
                    and bool(getattr(self, "auto_minimize_on_wait", True))
                    and not session.get("parked_offscreen")
                ):
                    self.minimize_buyer_window(buyer_key)
            self.set_session_sleeping(buyer_key, True)

        if session.get("sleeping"):
            return

        session["wake_event"].wait(timeout=1.5)
        session["wake_event"].clear()

    def _interruptible_cooldown(self, session, duration_sec, status_state, detail_prefix):
        """Pause between retries in 0.25s slices so pause/sleep/kill/new-input reacts promptly."""
        buyer_key = session["buyer_key"]
        deadline = time.time() + max(0.0, float(duration_sec))
        last_sec = -1
        while time.time() < deadline and self._session_alive(buyer_key):
            if session.get("sleeping") or session.get("auto_paused"):
                return False
            remaining = max(0.0, deadline - time.time())
            whole_sec = max(1, int(round(remaining))) if remaining >= 0.5 else 1
            if whole_sec != last_sec:
                last_sec = whole_sec
                self.set_session_status(buyer_key, status_state, f"{detail_prefix} ({remaining:.1f}s)")
            session["wake_event"].wait(timeout=min(0.25, remaining))
            session["wake_event"].clear()
        return self._session_alive(buyer_key) and not session.get("sleeping") and not session.get("auto_paused")

    def _submit_password_step(self, session, st, include_email=False):
        buyer_key = session["buyer_key"]
        cdp = session["cdp"]
        q = session["cred_queue"]
        err_low = (st.get("errorText") or "").lower()
        is_sess_expired = self._is_state_session_expired(st)
        if is_sess_expired:
            if not self._recover_from_session_expired(session, current_kind=st.get("kind")):
                self._enter_wait_and_sleep(
                    session,
                    "WAITING_CREDENTIALS",
                    detail="Session expired — retry manually",
                )
            return

        is_transient = self._is_state_transient_error(st)
        if is_transient:
            self._prepare_reauth_from_recovery(session)
            outcome = self._recover_via_back_to_profile(
                session,
                refresh_after_back=True,
                context_label="PASSWORD",
                retry_key="transient_pw_retries",
            )
            if outcome == "exhausted":
                self._enter_wait_and_sleep(
                    session,
                    "WAITING_CREDENTIALS",
                    detail="Epic temporarily unavailable",
                )
            elif outcome == "email_2fa":
                self._enter_wait_and_sleep(
                    session,
                    "WAITING_2FA_EMAIL",
                    notify_flag="notified_2fa",
                    notify_msg=MSG_NEED_2FA_EMAIL,
                )
            return

        is_required_err = bool(re.search(r"\brequired\b|обязательн", err_low))
        if is_required_err:
            req_count = int(session.get("consecutive_required_errors") or 0) + 1
            session["consecutive_required_errors"] = req_count
            if req_count >= 3:
                session["auto_paused"] = True
                session["auto_slept_state"] = None
                self.run_on_ui(
                    lambda btn=session["pause_btn"]: self._update_flat_button(
                        btn,
                        text="Auto",
                        bg=LEDGER_THEME["info_bg"],
                        fg=LEDGER_THEME["info"],
                        hover_bg=LEDGER_THEME["info_border"],
                        border=LEDGER_THEME["info_border"],
                    )
                )
                self.set_session_status(buyer_key, "MANUAL", "Form rejected input (Required)")
                return
            time.sleep(random.uniform(1.5, 2.5))
        else:
            session["consecutive_required_errors"] = 0

        cur_em = session.get("current_email") or q.get_next_email()
        if cur_em and not is_required_err and not is_transient and not is_sess_expired and re.search(
            r"not found|invalid email|doesn't exist|не найден|учетная запись не найдена",
            err_low,
        ):
            q.mark_email_invalid(cur_em)
            session["current_email"] = None
            cur_em = q.get_next_email()
            if not include_email:
                try:
                    cdp.navigate("https://www.epicgames.com/id/login")
                except Exception:
                    pass
                time.sleep(1.5)
                return

        next_em, next_pw = q.get_next_combo(preferred_email=cur_em)
        if include_email and not next_em and not cur_em:
            wait_state, detail, notify_flag, notify_msg = self._resolve_missing_email_wait_state(q)
            self._enter_wait_and_sleep(
                session,
                wait_state,
                detail=detail,
                notify_flag=notify_flag,
                notify_msg=notify_msg,
            )
            return

        if not next_pw:
            if include_email and cur_em:
                existing_val = str(st.get("emailValue") or "").strip().lower()
                if existing_val != cur_em.lower():
                    cdp.fill_input_by_js(EMAIL_INPUT_EXPR, cur_em)
            tried_for_cur = len([1 for e, _ in q.tried_combos if cur_em and e == cur_em.lower()])
            has_pw_error = (not is_required_err and not is_transient and not is_sess_expired) and bool(
                re.search(
                    r"incorrect|invalid credentials|sorry, the credentials|wrong password|неверн|данные для входа|ошибк",
                    err_low,
                )
            )
            if has_pw_error:
                session["transient_pw_retries"] = 0
            if tried_for_cur == 0 and not has_pw_error:
                self._enter_wait_and_sleep(session, "WAITING_CREDENTIALS", detail="Waiting for Password")
            else:
                self._enter_wait_and_sleep(
                    session,
                    "WRONG_PASSWORD",
                    notify_flag="notified_wrong_password",
                    notify_msg=MSG_WRONG_PASSWORD,
                )
            return

        if not include_email and cur_em and next_em and next_em.lower() != cur_em.lower():
            session["current_email"] = None
            try:
                cdp.navigate("https://www.epicgames.com/id/login")
            except Exception:
                pass
            time.sleep(1.5)
            return

        pw_wave = int(session.get("pw_wave_attempts") or 0)
        if pw_wave >= MAX_AUTO_PW_ATTEMPTS_PER_WAVE:
            session["transient_pw_retries"] = 0
            self._enter_wait_and_sleep(
                session,
                "WRONG_PASSWORD",
                detail="Cooling down after retries",
                notify_flag="notified_wrong_password",
                notify_msg=MSG_WRONG_PASSWORD,
            )
            return

        if pw_wave >= 1:
            base_delay = PW_RETRY_COOLDOWNS[min(pw_wave - 1, len(PW_RETRY_COOLDOWNS) - 1)]
            delay = random.uniform(base_delay * 0.85, base_delay * 1.25)
            if not self._interruptible_cooldown(session, delay, "TRYING_PASSWORD", "Cooldown before retry"):
                return

        time.sleep(random.uniform(0.3, 0.65))
        if include_email:
            existing_val = str(st.get("emailValue") or "").strip().lower()
            if existing_val != next_em.lower():
                if not cdp.fill_input_by_js(EMAIL_INPUT_EXPR, next_em):
                    self._log_diag(f"[EPIC] buyer={session.get('buyer_username')} combined email fill failed")
                    time.sleep(0.5)
                    return

        if not cdp.fill_input_by_js(PASSWORD_INPUT_EXPR, next_pw):
            self._log_diag(f"[EPIC] buyer={session.get('buyer_username')} password fill failed (element not ready)")
            time.sleep(0.5)
            return

        session["current_email"] = next_em
        session["last_tried_combo"] = (next_em, next_pw)
        session["notified_wrong_password"] = False
        session["auto_slept_state"] = None
        session["pw_wave_attempts"] = pw_wave + 1
        q.mark_combo_tried(next_em, next_pw)
        total_pws = len(q.all_passwords())
        tried_count = len([1 for e, _ in q.tried_combos if e == next_em.lower()])
        self.set_session_status(
            buyer_key,
            "TRYING_PASSWORD",
            f"Attempt {tried_count}/{max(total_pws, tried_count)}",
        )

        time.sleep(random.uniform(0.45, 0.85))
        # Epic may email a code right after this, and quick buyers send it before being asked.
        session["password_sent_at_ms"] = int(time.time() * 1000)
        self._click_primary_continue_button(cdp, wait_enabled_sec=1.5)

        deadline = time.time() + 12.0
        while time.time() < deadline and self._session_alive(buyer_key):
            nxt = self._detect_state_safe(session)
            nxt_kind = nxt.get("kind")
            nxt_err = (nxt.get("errorText") or "").lower()
            if nxt_kind not in ("PASSWORD_INPUT", "COMBINED_LOGIN", "LOADING"):
                break
            if self._is_state_transient_error(nxt) or self._is_state_session_expired(nxt):
                break
            if re.search(r"\brequired\b|обязательн", nxt_err):
                time.sleep(0.25)
                break
            if re.search(
                r"incorrect|invalid credentials|sorry, the credentials|wrong password|неверн|данные для входа|ошибк",
                nxt_err,
            ):
                time.sleep(0.35)
                break
            time.sleep(0.25)

    def run_buyer_automation(self, buyer_key):
        with self.sessions_lock:
            session = self.active_sessions.get(buyer_key)
        if not session:
            return

        cdp = session["cdp"]
        q = session["cred_queue"]
        last_logged_state = None
        consecutive_loop_errors = 0
        stuck_kind = None
        stuck_since = 0.0
        watchdog_reloads = 0
        soft_wake_sent = False

        try:
            if not self._acquire_browser_slot(buyer_key):
                return
            if session.get("state") == "QUEUED" or session.get("cdp") is None:
                if not self._materialize_queued_session(buyer_key):
                    return
                cdp = session.get("cdp")
            if not cdp:
                return

            # Give newly spawned Chrome a moment to open its debugging port
            for _ in range(25):
                if not self._session_alive(buyer_key):
                    return
                try:
                    cdp.eval_js("return Boolean(document.body);")
                    break
                except Exception:
                    time.sleep(0.3)

            if session.get("start_minimized") and not session.get("minimized_once") and not session.get("user_focused"):
                session["minimized_once"] = True
                parked = False
                for _ in range(8):
                    if session.get("user_focused") or not self._session_alive(buyer_key):
                        break
                    if self.park_buyer_window_offscreen(buyer_key):
                        parked = True
                        break
                    time.sleep(0.2)
                if not parked and not session.get("user_focused"):
                    self.minimize_buyer_window(buyer_key)
                    cdp.ensure_background_active(viewport_collapsed=True, doc_hidden=True)
                else:
                    cdp.ensure_background_active(viewport_collapsed=False, doc_hidden=True)

            while self._session_alive(buyer_key):
                try:
                    if not self._wait_if_paused_or_sleeping(session):
                        return

                    if session.get("state") == "QUEUED" or session.get("cdp") is None:
                        if not self._materialize_queued_session(buyer_key):
                            return
                        cdp = session.get("cdp")
                    if not cdp:
                        return

                    pid = session.get("pid")
                    if pid and not psutil.pid_exists(pid):
                        self._log_diag(
                            f"[EPIC] Chrome exited for buyer={session.get('buyer_username') or buyer_key}"
                        )
                        self.set_session_status(buyer_key, "PAUSED", "Browser closed — Re-Auth or Kill")
                        return

                    if (
                        session.get("state") in ACTIVE_AUTO_STATES
                        or session.get("pending_2fa_code")
                        or session.get("pending_2fa_resend")
                    ):
                        if self._is_session_window_minimized(session):
                            self.park_buyer_window_offscreen(buyer_key)

                    if session.get("force_ledger_auth"):
                        session["force_ledger_auth"] = False
                        session["auto_slept_state"] = None
                        if self._run_ledger_auth(session):
                            return
                        session["auto_paused"] = True
                        self.run_on_ui(
                            lambda btn=session["pause_btn"]: self._update_flat_button(
                                btn,
                                text="Auto",
                                bg=LEDGER_THEME["info_bg"],
                                fg=LEDGER_THEME["info"],
                                hover_bg=LEDGER_THEME["info_border"],
                                border=LEDGER_THEME["info_border"],
                            )
                        )
                        continue

                    st = self._detect_state_safe(session)
                    kind = st.get("kind")
                    consecutive_loop_errors = 0
                    state_sig = (
                        kind,
                        st.get("mfaChannel"),
                        st.get("hasEmailInput"),
                        st.get("hasPasswordInput"),
                        (st.get("errorText") or "")[:80],
                    )
                    if state_sig != last_logged_state:
                        last_logged_state = state_sig
                        self._log_diag(
                            f"[EPIC] buyer={session.get('buyer_username')} kind={kind} mfa={st.get('mfaChannel')} "
                            f"hasEmail={st.get('hasEmailInput')} hasPass={st.get('hasPasswordInput')} "
                            f"err={repr((st.get('errorText') or '')[:80])}"
                        )

                    cur_url = str(st.get("url") or "").lower()
                    if cur_url.startswith("chrome-error://"):
                        self._log_diag(
                            f"[WATCHDOG] buyer={session.get('buyer_username')} chrome-error -> navigating login"
                        )
                        cdp.navigate("https://www.epicgames.com/id/login")
                        stuck_kind = None
                        stuck_since = 0.0
                        soft_wake_sent = False
                        time.sleep(1.2)
                        continue

                    if kind in ("LOADING", "UNKNOWN"):
                        if self._is_state_transient_error(st):
                            outcome = self._recover_via_back_to_profile(
                                session,
                                refresh_after_back=True,
                                context_label=kind,
                                retry_key="transient_page_retries",
                            )
                            if outcome == "exhausted":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_CREDENTIALS",
                                    detail="Epic temporarily unavailable — retry",
                                )
                            elif outcome == "email_2fa":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_2FA_EMAIL",
                                    notify_flag="notified_2fa",
                                    notify_msg=MSG_NEED_2FA_EMAIL,
                                )
                            continue
                        now = time.time()
                        if kind != stuck_kind:
                            stuck_kind = kind
                            stuck_since = now
                            soft_wake_sent = False
                        else:
                            stuck_sec = now - stuck_since
                            if cur_url == "about:blank" and stuck_sec > 8.0:
                                self._log_diag(
                                    f"[WATCHDOG] buyer={session.get('buyer_username')} about:blank > 8s -> navigating login"
                                )
                                cdp.navigate("https://www.epicgames.com/id/login")
                                stuck_since = now
                                soft_wake_sent = False
                                time.sleep(1.0)
                                continue
                            if stuck_sec > 20.0 and not soft_wake_sent:
                                soft_wake_sent = True
                                cdp.ensure_background_active(viewport_collapsed=True, doc_hidden=True)
                            elif stuck_sec > 40.0 and watchdog_reloads < 2:
                                watchdog_reloads += 1
                                self._log_diag(
                                    f"[WATCHDOG] buyer={session.get('buyer_username')} stuck {kind} {stuck_sec:.0f}s -> reload {watchdog_reloads}/2"
                                )
                                cdp.call("Page.reload", {"ignoreCache": False})
                                stuck_since = time.time()
                                soft_wake_sent = False
                                time.sleep(1.5)
                                continue
                    else:
                        stuck_kind = None
                        stuck_since = 0.0
                        soft_wake_sent = False
                        if kind in ("EMAIL_INPUT", "LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS and not self._is_state_transient_error(st):
                            session["transient_page_retries"] = 0
                        if kind != "EMAIL_INPUT":
                            session["_recovered_expired_on_email"] = False

                    if kind == "CAPTCHA":
                        self._wait_while_captcha(session, session.get("state"))
                        time.sleep(random.uniform(1.8, 2.6))
                        continue

                    if kind == "LOGGED_IN":
                        session["auto_slept_state"] = None
                        self._reset_transient_retries(session)
                        session["session_expired_recoveries"] = 0
                        if self._run_ledger_auth(session):
                            return
                        # Wait for user Retry Auth or kill
                        session["auto_paused"] = True
                        self.run_on_ui(
                            lambda btn=session["pause_btn"]: self._update_flat_button(
                                btn,
                                text="Auto",
                                bg=LEDGER_THEME["info_bg"],
                                fg=LEDGER_THEME["info"],
                                hover_bg=LEDGER_THEME["info_border"],
                                border=LEDGER_THEME["info_border"],
                            )
                        )
                        continue

                    if kind == "PROFILE_PICKER":
                        if self._is_state_transient_error(st):
                            outcome = self._recover_via_back_to_profile(
                                session,
                                refresh_after_back=True,
                                context_label="PROFILE_PICKER",
                                retry_key="transient_page_retries",
                            )
                            if outcome == "exhausted":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_CREDENTIALS",
                                    detail="Epic temporarily unavailable — retry",
                                )
                            elif outcome == "email_2fa":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_2FA_EMAIL",
                                    notify_flag="notified_2fa",
                                    notify_msg=MSG_NEED_2FA_EMAIL,
                                )
                            continue
                        if bool(getattr(self, "manual_login_mode", False)):
                            detail = "Select profile in browser"
                            if session.get("state") != "MANUAL_LOGIN" or session.get("detail") != detail:
                                self.set_session_status(buyer_key, "MANUAL_LOGIN", detail)
                            session["wake_event"].wait(timeout=0.85)
                            session["wake_event"].clear()
                            continue
                        session["mfa_email_switch_attempted"] = False
                        session["mfa_email_unavailable"] = False
                        if self._click_profile_picker(session):
                            post_profile_targets = (
                                ("MFA_METHOD_CHOOSER", "MFA_PROMPT", "PASSWORD_INPUT", "COMBINED_LOGIN", "EMAIL_INPUT", "PROVIDER_CHOOSER", "LOGGED_IN", "ACTIVATE_PAGE")
                                + POST_LOGIN_PROMPT_KINDS
                            )
                            post_prof = self._wait_for_epic_settle(
                                session, timeout_sec=8.0, min_wait_sec=0.45, target_kinds=post_profile_targets
                            )
                            if self._is_state_transient_error(post_prof):
                                outcome = self._recover_via_back_to_profile(
                                    session,
                                    refresh_after_back=True,
                                    context_label="PROFILE_PICKER",
                                    retry_key="transient_page_retries",
                                )
                                if outcome == "exhausted":
                                    self._enter_wait_and_sleep(
                                        session,
                                        "WAITING_CREDENTIALS",
                                        detail="Epic temporarily unavailable — retry",
                                    )
                                elif outcome == "email_2fa":
                                    self._enter_wait_and_sleep(
                                        session,
                                        "WAITING_2FA_EMAIL",
                                        notify_flag="notified_2fa",
                                        notify_msg=MSG_NEED_2FA_EMAIL,
                                    )
                                continue
                            outcome, _ = self._ensure_email_2fa_after_profile(session, initial_st=post_prof)
                            if outcome == "email_2fa":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_2FA_EMAIL",
                                    notify_flag="notified_2fa",
                                    notify_msg=MSG_NEED_2FA_EMAIL,
                                )
                            elif outcome == "transient":
                                outcome2 = self._recover_via_back_to_profile(
                                    session,
                                    refresh_after_back=True,
                                    context_label="PROFILE_PICKER",
                                    retry_key="transient_page_retries",
                                )
                                if outcome2 == "exhausted":
                                    self._enter_wait_and_sleep(
                                        session,
                                        "WAITING_CREDENTIALS",
                                        detail="Epic temporarily unavailable — retry",
                                    )
                                elif outcome2 == "email_2fa":
                                    self._enter_wait_and_sleep(
                                        session,
                                        "WAITING_2FA_EMAIL",
                                        notify_flag="notified_2fa",
                                        notify_msg=MSG_NEED_2FA_EMAIL,
                                    )
                            elif outcome not in ("email_2fa", "logged_in", "reauth"):
                                time.sleep(0.6)
                            continue
                        time.sleep(0.6)
                        continue

                    manual_login_active = bool(getattr(self, "manual_login_mode", False))
                    if manual_login_active and kind in (
                        "PROVIDER_CHOOSER",
                        "WRONG_EMAIL_REGISTER",
                        "EMAIL_INPUT",
                        "COMBINED_LOGIN",
                        "PASSWORD_INPUT",
                    ):
                        if kind == "PASSWORD_INPUT":
                            detail = "Enter password in browser"
                        elif kind == "WRONG_EMAIL_REGISTER":
                            detail = "Email not found — enter email in browser"
                        else:
                            detail = "Enter email & password in browser"
                        if session.get("state") != "MANUAL_LOGIN" or session.get("detail") != detail:
                            self.set_session_status(buyer_key, "MANUAL_LOGIN", detail)
                        session["wake_event"].wait(timeout=0.85)
                        session["wake_event"].clear()
                        continue

                    if kind == "PROVIDER_CHOOSER":
                        cdp.click_by_js(
                            f"""
                            (() => {{
                              {SHARED_VISIBILITY_JS}
                              const btn = document.querySelector('#login-with-epic');
                              if (btn && !btn.disabled && isVisible(btn, 12, 12)) return btn;
                              return Array.from(document.querySelectorAll('button, a, [role="button"]'))
                                .filter(el => !el.disabled && isVisible(el, 12, 12))
                                .find(el => /sign in with epic|войти через epic|войти с помощью epic/i.test(el.innerText || '')) || null;
                            }})()
                            """
                        )
                        time.sleep(0.8)
                        continue

                    if kind == "WRONG_EMAIL_REGISTER":
                        bad_email = session.get("current_email")
                        q.mark_email_invalid(bad_email)
                        session["current_email"] = None
                        try:
                            cdp.navigate("https://www.epicgames.com/id/login")
                        except Exception:
                            pass
                        time.sleep(1.0)
                        next_em = q.get_next_email()
                        if not next_em:
                            self._enter_wait_and_sleep(
                                session,
                                "WRONG_EMAIL",
                                notify_flag="notified_wrong_email",
                                notify_msg=MSG_WRONG_EMAIL,
                            )
                        continue

                    if kind in POST_LOGIN_PROMPT_KINDS:
                        time.sleep(random.uniform(0.35, 0.7))
                        self._dismiss_post_login_prompt(session, kind)
                        time.sleep(random.uniform(0.9, 1.4))
                        continue

                    if kind in ("MFA_METHOD_CHOOSER", "MFA_PROMPT"):
                        session["transient_pw_retries"] = 0
                        session["transient_email_retries"] = 0
                        if self._is_state_transient_error(st):
                            outcome = self._recover_via_back_to_profile(
                                session,
                                refresh_after_back=True,
                                context_label="MFA",
                                retry_key="transient_2fa_retries",
                            )
                            if outcome == "exhausted":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_2FA_EMAIL",
                                    detail="Epic temporarily unavailable — retry",
                                )
                            elif outcome == "email_2fa":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_2FA_EMAIL",
                                    notify_flag="notified_2fa",
                                    notify_msg=MSG_NEED_2FA_EMAIL,
                                )
                            continue
                        if self._is_state_session_expired(st):
                            if not self._recover_from_session_expired(session, current_kind=kind):
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_CREDENTIALS",
                                    detail="Session expired — retry manually",
                                )
                            continue
                        channel = st.get("mfaChannel")
                        should_switch_to_email = (
                            not session.get("mfa_email_switch_attempted")
                            and (
                                kind == "MFA_METHOD_CHOOSER"
                                or (channel in ("app", "sms") and st.get("hasTryAnotherWay"))
                            )
                        )
                        if should_switch_to_email:
                            session["mfa_email_switch_attempted"] = True
                            switched = self._try_switch_2fa_to_email(session, initial_kind=kind)
                            if not switched:
                                session["mfa_email_unavailable"] = True
                            continue

                        if kind == "MFA_METHOD_CHOOSER":
                            # Email option unavailable on chooser: keep browser awake so user can choose manually
                            self.set_session_status(buyer_key, "WAITING_2FA_APP", "Choose 2FA method")
                            session["wake_event"].wait(timeout=1.5)
                            session["wake_event"].clear()
                            continue

                        if st.get("hasAppPushMfa") and not st.get("hasReadyOtpInput"):
                            self.set_session_status(buyer_key, "WAITING_2FA_APP", "Approve in Epic app / Choose 2FA")
                            session["wake_event"].wait(timeout=1.5)
                            session["wake_event"].clear()
                            continue

                        code = None
                        resend_requested = False
                        with session["input_lock"]:
                            code = session.get("pending_2fa_code")
                            if code:
                                session["pending_2fa_code"] = None
                                session["pending_2fa_resend"] = False
                            elif session.get("pending_2fa_resend"):
                                resend_requested = True
                                session["pending_2fa_resend"] = False

                        if not code and resend_requested:
                            outcome = self._recover_via_back_to_profile(
                                session,
                                refresh_after_back=False,
                                context_label="RESEND_2FA",
                                retry_key="transient_2fa_retries",
                            )
                            self._finish_resend(session, outcome, MSG_RESENT_2FA)
                            continue

                        if not code:
                            target_state = (
                                "WAITING_2FA_APP"
                                if (channel == "app" and session.get("mfa_email_unavailable"))
                                else "WAITING_2FA_EMAIL"
                            )
                            self._enter_wait_and_sleep(
                                session,
                                target_state,
                                notify_flag="notified_2fa",
                                notify_msg=MSG_NEED_2FA_EMAIL,
                            )
                            continue

                        old_error = bool(st.get("hasInvalidCodeError") or st.get("errorText"))
                        session["auto_slept_state"] = None
                        session["submitting_2fa_code"] = code
                        self.set_session_status(buyer_key, "SUBMITTING_2FA")
                        filled = cdp.fill_2fa_code(code)
                        if not filled:
                            cdp.ensure_background_active(viewport_collapsed=True, doc_hidden=True)
                            time.sleep(0.6)
                            filled = cdp.fill_2fa_code(code)
                        self._log_diag(f"[2FA] buyer={session.get('buyer_username')} otp_filled={filled}")
                        if not filled:
                            fail_count = int(session.get("otp_fill_failures") or 0) + 1
                            session["otp_fill_failures"] = fail_count
                            if fail_count >= 3:
                                session["auto_paused"] = True
                                self.run_on_ui(
                                    lambda btn=session["pause_btn"]: self._update_flat_button(
                                        btn,
                                        text="Auto",
                                        bg=LEDGER_THEME["info_bg"],
                                        fg=LEDGER_THEME["info"],
                                        hover_bg=LEDGER_THEME["info_border"],
                                        border=LEDGER_THEME["info_border"],
                                    )
                                )
                                self.set_session_status(buyer_key, "MANUAL", "2FA input failed — enter manually")
                                continue
                            with session["input_lock"]:
                                if not session.get("pending_2fa_code"):
                                    session["pending_2fa_code"] = code
                            time.sleep(0.8)
                            continue

                        session["otp_fill_failures"] = 0
                        time.sleep(random.uniform(0.6, 1.0))
                        check_st = self._detect_state_safe(session)
                        if check_st.get("kind") in ("MFA_PROMPT", "MFA_METHOD_CHOOSER", "UNKNOWN"):
                            self._click_primary_continue_button(cdp, wait_enabled_sec=1.5)

                        deadline = time.time() + CODE_ANSWER_WAIT_SEC
                        next_click_at = time.time() + 10.0
                        # The page may still show the error from the code before this one.
                        trust_error_at = time.time() + (6.0 if old_error else 0.0)
                        saw_terminal = False
                        last_after_st = check_st
                        while time.time() < deadline and self._session_alive(buyer_key):
                            after_st = self._detect_state_safe(session)
                            last_after_st = after_st
                            if after_st.get("kind") == "CAPTCHA":
                                after_st = self._wait_while_captcha(session, "SUBMITTING_2FA")
                                last_after_st = after_st
                            if after_st.get("kind") in ("LOGGED_IN", "ACTIVATE_PAGE") + POST_LOGIN_PROMPT_KINDS:
                                self._reset_transient_retries(session)
                                session["session_expired_recoveries"] = 0
                                with session["input_lock"]:
                                    session["pending_2fa_code"] = None
                                    session["pending_2fa_resend"] = False
                                session["new_code_sent"] = False
                                session["resend_message"] = None
                                saw_terminal = True
                                break
                            if self._is_state_session_expired(after_st):
                                if not self._recover_from_session_expired(
                                    session, current_kind=after_st.get("kind")
                                ):
                                    self.set_session_status(
                                        buyer_key,
                                        "WAITING_CREDENTIALS",
                                        "Session expired — retry manually",
                                    )
                                saw_terminal = True
                                break
                            if self._is_state_transient_error(after_st):
                                outcome = self._recover_via_back_to_profile(
                                    session,
                                    refresh_after_back=True,
                                    context_label="2FA",
                                    retry_key="transient_2fa_retries",
                                )
                                self._finish_resend(session, outcome, MSG_RESENT_2FA)
                                saw_terminal = True
                                break
                            err_low = (after_st.get("errorText") or "").lower()
                            is_invalid = (
                                not self._is_state_transient_error(after_st)
                                and not self._is_state_session_expired(after_st)
                                and bool(
                                    after_st.get("hasInvalidCodeError")
                                    or re.search(r"invalid|expired|incorrect|неверн|истек|устарев|ошибк", err_low)
                                )
                            )
                            if not is_invalid:
                                trust_error_at = 0.0
                            if is_invalid and time.time() >= trust_error_at:
                                session["transient_2fa_retries"] = 0
                                session["auto_slept_state"] = None
                                with session["input_lock"]:
                                    has_fresh_code = bool(session.get("pending_2fa_code"))
                                if has_fresh_code:
                                    # The buyer already sent another code. A resend would cancel it.
                                    saw_terminal = True
                                    break
                                outcome = self._recover_via_back_to_profile(
                                    session,
                                    refresh_after_back=False,
                                    context_label="2FA_INVALID",
                                    retry_key="transient_2fa_retries",
                                )
                                self._finish_resend(session, outcome, MSG_INVALID_2FA_RESENT)
                                saw_terminal = True
                                break
                            if after_st.get("kind") == "MFA_PROMPT" and time.time() >= next_click_at:
                                next_click_at = time.time() + 10.0
                                self._click_primary_continue_button(cdp, wait_enabled_sec=0.0)
                            time.sleep(0.5)
                        if (
                            not saw_terminal
                            and last_after_st.get("kind") == "MFA_PROMPT"
                            and last_after_st.get("hasReadyOtpInput")
                            and session.get("unanswered_2fa_code") != code
                        ):
                            # Epic never answered, so the code may still be good. A new email would cancel it.
                            session["unanswered_2fa_code"] = code
                            self._clear_2fa_inputs(cdp)
                            with session["input_lock"]:
                                if not session.get("pending_2fa_code"):
                                    session["pending_2fa_code"] = code
                            continue
                        if (
                            not saw_terminal
                            and last_after_st.get("kind") == "MFA_PROMPT"
                            and last_after_st.get("hasReadyOtpInput")
                        ):
                            outcome = self._recover_via_back_to_profile(
                                session,
                                refresh_after_back=True,
                                context_label="2FA_TIMEOUT",
                                retry_key="transient_2fa_retries",
                            )
                            self._finish_resend(session, outcome, MSG_RESENT_2FA)
                        continue

                    if kind == "EMAIL_INPUT":
                        err_low = (st.get("errorText") or "").lower()
                        is_sess_expired = self._is_state_session_expired(st)
                        if is_sess_expired and not session.get("_recovered_expired_on_email"):
                            session["_recovered_expired_on_email"] = True
                            if not self._recover_from_session_expired(
                                session, current_kind="EMAIL_INPUT"
                            ):
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_CREDENTIALS",
                                    detail="Session expired — retry manually",
                                )
                                continue
                        is_transient = self._is_state_transient_error(st)
                        if is_transient:
                            email_wave_cur = int(session.get("email_wave_attempts") or 0)
                            if email_wave_cur > 0:
                                session["email_wave_attempts"] = email_wave_cur - 1
                            action = self._handle_transient_epic_error(
                                session, "EMAIL", "transient_email_retries"
                            )
                            if action == "exhausted":
                                self._enter_wait_and_sleep(
                                    session,
                                    "WAITING_CREDENTIALS",
                                    detail="Epic temporarily unavailable",
                                )
                            continue
                        is_required_err = bool(re.search(r"\brequired\b|обязательн", err_low))
                        if is_required_err:
                            req_count = int(session.get("consecutive_required_errors") or 0) + 1
                            session["consecutive_required_errors"] = req_count
                            if req_count >= 3:
                                session["auto_paused"] = True
                                session["auto_slept_state"] = None
                                self.run_on_ui(
                                    lambda btn=session["pause_btn"]: self._update_flat_button(
                                        btn,
                                        text="Auto",
                                        bg=LEDGER_THEME["info_bg"],
                                        fg=LEDGER_THEME["info"],
                                        hover_bg=LEDGER_THEME["info_border"],
                                        border=LEDGER_THEME["info_border"],
                                    )
                                )
                                self.set_session_status(buyer_key, "MANUAL", "Form rejected input (Required)")
                                continue
                            time.sleep(random.uniform(1.5, 2.5))
                        else:
                            session["consecutive_required_errors"] = 0

                        if session.get("current_email") and not is_required_err and not is_transient and not is_sess_expired and re.search(
                            r"not found|invalid email|valid email|doesn't exist|не найден|некорректн|неверный адрес|не удалось найти",
                            err_low,
                        ):
                            q.mark_email_invalid(session["current_email"])
                            session["current_email"] = None

                        next_em, _ = q.get_next_combo()
                        if not next_em:
                            next_em = q.get_next_email()
                        if not next_em:
                            wait_state, detail, notify_flag, notify_msg = self._resolve_missing_email_wait_state(q)
                            self._enter_wait_and_sleep(
                                session,
                                wait_state,
                                detail=detail,
                                notify_flag=notify_flag,
                                notify_msg=notify_msg,
                            )
                            continue

                        email_wave = int(session.get("email_wave_attempts") or 0)
                        if email_wave >= MAX_AUTO_EMAIL_ATTEMPTS_PER_WAVE:
                            self._enter_wait_and_sleep(
                                session,
                                "WRONG_EMAIL",
                                detail="Waiting for Buyer / Manual",
                                notify_flag="notified_wrong_email",
                                notify_msg=MSG_WRONG_EMAIL,
                            )
                            continue
                        if email_wave >= 1:
                            delay = random.uniform(*EMAIL_RETRY_COOLDOWN_RANGE)
                            if not self._interruptible_cooldown(
                                session, delay, "ENTERING_EMAIL", "Cooling down before next email"
                            ):
                                continue

                        time.sleep(random.uniform(0.3, 0.6))
                        session["current_email"] = next_em
                        session["notified_wrong_email"] = False
                        session["auto_slept_state"] = None
                        session["email_wave_attempts"] = email_wave + 1
                        self.set_session_status(buyer_key, "ENTERING_EMAIL", next_em)
                        if not cdp.fill_input_by_js(EMAIL_INPUT_EXPR, next_em):
                            self._log_diag(f"[EPIC] buyer={session.get('buyer_username')} email fill failed (retrying)")
                            time.sleep(0.5)
                            continue

                        time.sleep(random.uniform(0.45, 0.85))
                        self._click_primary_continue_button(cdp, wait_enabled_sec=1.5)

                        deadline = time.time() + 10.0
                        while time.time() < deadline and self._session_alive(buyer_key):
                            nxt = self._detect_state_safe(session)
                            nxt_err = (nxt.get("errorText") or "").lower()
                            if (
                                nxt.get("kind") != "EMAIL_INPUT"
                                or self._is_state_transient_error(nxt)
                                or self._is_state_session_expired(nxt)
                                or (nxt_err and not re.search(r"\brequired\b|обязательн", nxt_err))
                            ):
                                break
                            time.sleep(0.45)
                        continue

                    if kind == "COMBINED_LOGIN":
                        self._submit_password_step(session, st, include_email=True)
                        continue

                    if kind == "PASSWORD_INPUT":
                        self._submit_password_step(session, st, include_email=False)
                        continue

                    time.sleep(0.65)
                except Exception as exc:
                    consecutive_loop_errors += 1
                    self._log_diag(
                        f"[ERR] buyer={session.get('buyer_username') or buyer_key} loop error #{consecutive_loop_errors}: {exc}"
                    )
                    code = session.get("submitting_2fa_code")
                    if session.get("state") == "SUBMITTING_2FA" and code and consecutive_loop_errors <= 4:
                        with session["input_lock"]:
                            if not session.get("pending_2fa_code"):
                                session["pending_2fa_code"] = code
                    try:
                        cdp.close()
                    except Exception:
                        pass
                    time.sleep(min(5.0, 0.75 * consecutive_loop_errors))
        finally:
            self._release_browser_slot(buyer_key)
            session["worker_started"] = False


if __name__ == "__main__":
    root = tk.Tk()
    app = EpicManagerApp(root)
    root.mainloop()
