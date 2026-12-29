"""Connects the Epic Manager on this PC to the Ledger, without the browser extension.

The Ledger checks the marketplaces and hands over new orders. This module opens their logins in the
manager, reports progress, sends live pictures while the Live page is open, and performs the taps
and typing that come back from it.
"""

import base64
import ctypes
import json
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from email.utils import parsedate_to_datetime

import websocket

CONFIG_PATH = os.path.join(
    os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "epic_manager_ledger_link.json"
)
MARKETPLACE_PROFILE = os.path.join(
    os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "EpicManagerMarketplaces"
)
TOKEN_RE = re.compile(r"^lw_[\w-]{20,}$")
WAITING_STATES = {"WAITING_CREDENTIALS", "WRONG_EMAIL", "WRONG_PASSWORD", "WAITING_2FA_EMAIL", "WAITING_2FA_APP"}
CODE_STATES = {"WAITING_2FA_EMAIL", "WAITING_2FA_APP", "RESENDING_2FA", "SUBMITTING_2FA"}
CHATS_PER_CHECK = 10
POLL_EVERY_SEC = 20.0
CHAT_EVERY_SEC = 6.0
TICK_IDLE_SEC, TICK_BUSY_SEC, TICK_WATCHED_SEC = 10.0, 3.0, 0.7
MAX_OPEN_LOGINS = 12
MESSAGE_RETRY_SEC = (5, 15, 30, 60, 120, 300)

KEY_CODES = {
    "Enter": 13, "Backspace": 8, "Tab": 9, "Escape": 27,
    "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40,
}


def load_token():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            token = json.load(f).get("token") or ""
        return token if TOKEN_RE.match(token) else ""
    except Exception:
        return ""


def save_token(token):
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump({"token": token}, f)


class LedgerLink:
    def __init__(self, app, manager, base_url, on_status=lambda text, ok: None):
        self.app = app
        self.m = manager  # the epic manager module (parsers and CDPClient)
        self.base_url = base_url
        self.token = load_token()
        self.enabled = False
        self.online = False
        self.watching = False
        self.watch_job_id = None
        self.poll_status = {}
        self.status_text = ""
        self.fresh = True
        self.failed = []
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.screens = {}  # job id -> (port, CDPClient used only for live view)
        self.on_status = on_status
        self._install()
        for target in (self._tick_loop, self._poll_loop, self._chat_loop, self._frame_loop):
            threading.Thread(target=target, daemon=True).start()

    # ---------- Connection ----------

    @property
    def paired(self):
        return bool(self.token)

    def set_token(self, token):
        token = (token or "").strip()
        if token and not TOKEN_RE.match(token):
            return False
        save_token(token)
        self.token = token
        self.fresh = True
        self.wake.set()
        return True

    def _request(self, path, data, content_type, timeout):
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": content_type,
                "User-Agent": "EpicManager/2.0",
            },
            method="POST",
        )
        try:
            started = time.time()
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                self._learn_clock(resp.headers.get("Date"), started)
                raw = resp.read().decode("utf-8", "ignore")
                return resp.status, json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "ignore")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = {"error": raw[:200]}
            return err.code, parsed if isinstance(parsed, dict) else {}
        except Exception as exc:
            return 0, {"error": str(exc)}

    def _learn_clock(self, date, started):
        """How far this PC's clock is off, so a buyer's fresh code is never taken for an old one."""
        try:
            took = time.time() - started
            if date and took < 5.0:
                server = parsedate_to_datetime(date).timestamp() + 0.5
                offset = int((server - (started + took / 2)) * 1000)
                self.app.clock_offset_ms = offset if abs(offset) > 2000 else 0
        except Exception:
            pass

    def post(self, path, payload=None, timeout=65):
        return self._request(path, json.dumps(payload or {}).encode("utf-8"), "application/json", timeout)

    def _install(self):
        """Route the manager's own Ledger calls and buyer messages through this connection."""
        app = self.app
        original_post = app._ledger_post
        original_send = app._fallback_ledger_send_if_unacked

        def ledger_post(path, payload):
            if not self.paired:
                return original_post(path, payload)
            return self.post("/api/worker/rpc", {"path": path, "payload": payload})

        def send_message(msg_id, recipient, text, delay_sec=12.0, **kwargs):
            if not self.paired:
                return original_send(msg_id, recipient, text, delay_sec, **kwargs)
            if msg_id:
                # Take the message back from the extension's outbox so it can only be sent once.
                with app.outbox_lock:
                    item = next((m for m in app.extension_outbox if m.get("id") == msg_id), None)
                    if item is None or item.get("state", "pending") != "pending":
                        item = None
                    else:
                        app.extension_outbox.remove(item)
                        app._outbox_events.pop(msg_id, None)
                if item is None:
                    return original_send(msg_id, recipient, text, delay_sec, **kwargs)
            self._send_to_buyer(recipient, text, kwargs.get("platform") or "playerok")

        app._ledger_post = ledger_post
        app._fallback_ledger_send_if_unacked = send_message

    def _send_to_buyer(self, recipient, text, platform):
        """Send one chat message, retrying only when the Ledger is sure it was not delivered."""
        platform = self.m.normalize_platform(platform)
        buyer = recipient.get("buyerUsername")

        def session():
            with self.app.sessions_lock:
                return next((s for s in self.app.active_sessions.values() if s.get("buyer_username") == buyer), None)

        waiting_state = None
        for wait in (*MESSAGE_RETRY_SEC, None):
            status, data = self.post(
                "/api/worker/rpc",
                {"path": f"/api/{platform}/messages", "payload": {"recipients": [recipient], "messageText": text}},
            )
            result = (data.get("results") or [{}])[0]
            outcome = result.get("status")
            current = session()
            if outcome == "sent":
                self.app._log_diag(f"[MSG] sent buyer={buyer}")
                if current and current.pop("_ledger_message_error", None):
                    self.app.set_session_status(current["buyer_key"], current.get("state"), None)
                return
            error = result.get("detail") or data.get("error") or f"HTTP {status}"
            self.app._log_diag(f"[MSG] not sent buyer={buyer}: {error}")
            unsure = status == 0 or outcome == "uncertain"
            if current:
                current["_ledger_message_error"] = True
                label = "Message may not have arrived" if unsure else "Buyer NOT messaged"
                self.app.set_session_status(
                    current["buyer_key"], current.get("state"), f"{label}: {str(error)[:90]}"
                )
            # No answer or an uncertain one may still have been delivered, so do not risk a duplicate.
            if unsure or wait is None:
                return
            time.sleep(wait)
            # The order moved on or was closed, so the old message no longer applies.
            latest = session()
            if latest is None or latest is not current or waiting_state not in (None, latest.get("state")):
                return
            waiting_state = latest.get("state")

    # ---------- Sessions ----------

    def _sessions(self):
        with self.app.sessions_lock:
            return {s["ledger_job_id"]: s for s in self.app.active_sessions.values() if s.get("ledger_job_id")}

    def _set_status(self, text, ok):
        if text != self.status_text:
            self.on_status(text, ok)
            self.status_text = text

    def _keep_pc_awake(self, on):
        if os.name == "nt":
            # ES_CONTINUOUS, plus ES_SYSTEM_REQUIRED while auto-auth is on. The screen may still turn off.
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | (0x00000001 if on else 0))

    def _tick_loop(self):
        while True:
            delay = TICK_IDLE_SEC
            try:
                if self.paired:
                    delay = self._tick()
                else:
                    self.online = False
                    self._set_status("Ledger: not connected", False)
            except Exception as exc:
                self.app._log_diag(f"[LEDGER] tick error: {exc}")
            self.wake.wait(delay)
            self.wake.clear()

    def _tick(self):
        sessions = self._sessions()
        with self.lock:
            failed, self.failed = self.failed, []
        fresh = self.fresh
        status, data = self.post(
            "/api/worker/tick",
            {
                "fresh": fresh,
                "capacity": max(0, min(3, MAX_OPEN_LOGINS - len(sessions))),
                "failed": failed,
                "sessions": [
                    {
                        "jobId": job_id,
                        "state": s.get("state"),
                        "detail": s.get("detail"),
                        "sleeping": bool(s.get("sleeping")),
                    }
                    for job_id, s in sessions.items()
                ],
            },
        )
        if status != 200:
            with self.lock:
                self.failed = failed + self.failed
            self.online = False
            self._set_status(
                "Ledger: key rejected, connect again" if status == 401 else "Ledger: cannot connect, retrying", False
            )
            return 5.0 if status == 0 else TICK_IDLE_SEC

        self.fresh = False
        self.online = True
        self.enabled = bool(data.get("enabled"))
        self.watching = bool(data.get("watching"))
        self.watch_job_id = data.get("watchJobId")
        self.poll_status = data.get("pollStatus") or {}
        auto_auth = bool(data.get("autoAuth", self.enabled))
        self._keep_pc_awake(self.enabled)
        problems = [k for k, v in self.poll_status.items() if not v.get("ok")] if auto_auth else []
        self._set_status(
            f"Ledger: check {', '.join(problems)}" if problems
            else "Ledger: connected, auto-auth on" if auto_auth
            else "Ledger: connected, auto-auth off",
            not problems,
        )

        for job_id in data.get("close") or []:
            session = sessions.get(job_id)
            if session:
                self.app.run_on_ui(lambda key=session["buyer_key"]: self.app.kill_single_session(key))
        for job in data.get("jobs") or []:
            threading.Thread(target=self._start_job, args=(job,), daemon=True).start()
        by_job = {}
        for item in data.get("inputs") or []:
            by_job.setdefault(item.get("jobId"), []).append(item.get("event") or {})
        for job_id, events in by_job.items():
            session = sessions.get(job_id)
            if session:
                threading.Thread(target=self._perform, args=(job_id, session, events), daemon=True).start()

        if self.watching:
            return TICK_WATCHED_SEC
        return TICK_BUSY_SEC if sessions or data.get("jobs") else TICK_IDLE_SEC

    # ---------- New orders ----------

    def _parse_login(self, job):
        """Turn checkout answers and chat messages into the manager's own credential format."""
        m = self.m
        ignored = {job.get("buyerUsername")}
        emails, passwords, combos = [], [], []
        for field in job.get("fields") or []:
            label, value = str(field.get("label") or ""), str(field.get("value") or "").strip()
            if m.EMAIL_REGEX.fullmatch(value):
                emails.append(value)
            elif re.search(r"pass|pwd|парол", label, re.I) and not re.search(r"\s", value):
                passwords.append(value)
            else:
                found = m.parse_chat_message_for_credentials_ex(value, ignored_tokens=ignored)
                combos += found[0]
                emails += found[1]
                passwords += found[2]
        if len(emails) == 1:
            combos = [(emails[0], pw) for pw in passwords] + combos

        chat = {"combos": [], "emails": [], "passwords": [], "invalid": [], "seen": []}
        for message in sorted(job.get("messages") or [], key=lambda x: x.get("createdAtMs") or 0):
            chat["seen"].append(str(message.get("id")))
            found = m.parse_chat_message_for_credentials_ex(str(message.get("text") or ""), ignored_tokens=ignored)
            for key, values in zip(("combos", "emails", "passwords", "invalid"), found):
                chat[key] += values
        as_dicts = lambda pairs: [{"email": e, "password": p} for e, p in pairs]
        return {
            "checkoutCombos": as_dicts(combos),
            "chatCombos": as_dicts(chat["combos"]),
            "extraEmails": emails + chat["emails"],
            "extraPasswords": passwords + chat["passwords"],
            "invalidLogins": chat["invalid"],
            "seenMessageIds": chat["seen"],
        }

    def _start_job(self, job):
        app, job_id = self.app, job.get("jobId")
        try:
            payload = {
                "platform": job.get("platform"),
                "buyerUsername": job.get("buyerUsername") or str(job.get("dealId") or job_id),
                "chatId": job.get("chatId"),
                "dealId": job.get("dealId"),
                **self._parse_login(job),
            }
            result = app.queue_buyer_from_bridge(payload)
            if not result.get("ok"):
                raise RuntimeError(result.get("error") or "The manager could not open this order")
            with app.sessions_lock:
                session = next(
                    (
                        s for s in app.active_sessions.values()
                        if (payload["dealId"] and s.get("deal_id") == payload["dealId"])
                        or (payload["chatId"] and s.get("chat_id") == payload["chatId"])
                        or s.get("buyer_username") == payload["buyerUsername"]
                    ),
                    None,
                )
                if session is None:
                    raise RuntimeError("The manager did not keep this order")
                session["ledger_job_id"] = job_id
            for warning in job.get("warnings") or []:
                app._log_diag(f"[LEDGER] order {job.get('dealId')}: {warning}")
        except Exception as exc:
            with self.lock:
                self.failed.append({"jobId": job_id, "error": str(exc)})
        self.wake.set()

    # ---------- Background checks ----------

    def _poll_loop(self):
        while True:
            started = time.time()
            if self.paired and self.online and self.enabled:
                status, data = self.post("/api/worker/poll")
                if status != 200:
                    self.app._log_diag(f"[LEDGER] order check failed: {data.get('error') or status}")
                elif data.get("created"):
                    self.wake.set()
            time.sleep(max(2.0, POLL_EVERY_SEC - (time.time() - started)))

    def _chat_loop(self):
        while True:
            time.sleep(CHAT_EVERY_SEC)
            try:
                self._check_chats()
            except Exception as exc:
                self.app._log_diag(f"[LEDGER] chat check failed: {exc}")

    def _check_chats(self):
        waiting = {
            j: s for j, s in self._sessions().items() if s.get("state") in WAITING_STATES or s.get("state") in CODE_STATES
        }
        if not (self.paired and self.online and waiting):
            return
        # Codes first, then whoever was checked longest ago, so nobody is left out when many wait.
        order = sorted(
            waiting,
            key=lambda j: (waiting[j].get("state") not in CODE_STATES, waiting[j].get("_ledger_chat_at") or 0),
        )[:CHATS_PER_CHECK]
        for job_id in order:
            waiting[job_id]["_ledger_chat_at"] = time.time()
        status, data = self.post("/api/worker/chats", {"jobIds": order})
        chats = {c.get("jobId"): c for c in data.get("chats") or []}
        for job_id in order:
            session = waiting[job_id]
            chat = chats.get(job_id)
            error = (chat or {}).get("error")
            if chat is None:
                error = f"{data.get('error') or 'no answer'} ({status})" if status != 200 else "order not found on the Ledger"
            self._show_chat_problem(session, error)
            for message in sorted((chat or {}).get("messages") or [], key=lambda x: x.get("createdAtMs") or 0):
                self.app.ingest_chat_message_from_bridge(
                    {
                        "chatId": session.get("chat_id"),
                        "buyer": session.get("buyer_username"),
                        "messageId": message.get("id"),
                        "text": message.get("text"),
                        "createdAtMs": message.get("createdAtMs"),
                        "isFromBuyer": True,
                    }
                )

    def _show_chat_problem(self, session, error):
        """A chat that cannot be read looks like a silent buyer, so say it on the order itself."""
        if not error:
            session["_ledger_chat_fails"] = 0
            if session.pop("_ledger_chat_error", None):
                self.app.set_session_status(session["buyer_key"], session.get("state"), None)
            return
        fails = session["_ledger_chat_fails"] = int(session.get("_ledger_chat_fails") or 0) + 1
        if fails == 1:
            self.app._log_diag(f"[LEDGER] chat not read buyer={session.get('buyer_username')}: {error}")
        # One failed check is normal; several in a row need attention.
        if fails >= 3 and session.get("_ledger_chat_error") != error and session.get("state") in WAITING_STATES:
            session["_ledger_chat_error"] = error
            self.app.set_session_status(
                session["buyer_key"], session.get("state"), f"Cannot read buyer chat: {str(error)[:90]}"
            )

    # ---------- Live view ----------

    def _screen(self, job_id, session):
        """A second DevTools connection, so watching never blocks the login automation."""
        port = session.get("port")
        if not port or not session.get("pid"):
            return None
        with self.lock:
            known = self.screens.get(job_id)
            if known and known[0] == port:
                return known[1]
            client = self.m.CDPClient(port)
            self.screens[job_id] = (port, client)
        if known:
            known[1].close()
        return client

    def _ensure_drawn(self, screen, session):
        """Chrome barely redraws or reacts while minimized, so move the window off screen instead."""
        if time.time() - float(session.get("_ledger_drawn_at") or 0) < 3.0:
            return
        window = screen.call("Browser.getWindowForTarget")
        if (window.get("bounds") or {}).get("windowState") == "minimized":
            if not self.app.park_buyer_window_offscreen(session["buyer_key"]):
                screen.call(
                    "Browser.setWindowBounds",
                    {"windowId": window["windowId"], "bounds": {"windowState": "normal"}},
                )
        session["_ledger_drawn_at"] = time.time()

    def _frame_loop(self):
        last_sent = {}
        while True:
            time.sleep(0.5)
            if not (self.paired and self.online and self.watching):
                continue
            sessions = self._sessions()
            for job_id in [j for j in self.screens if j not in sessions]:
                self.screens.pop(job_id)[1].close()
            for job_id, session in sessions.items():
                every = 0.9 if job_id == self.watch_job_id else 8.0
                if session.get("sleeping") or time.time() - last_sent.get(job_id, 0) < every:
                    continue
                last_sent[job_id] = time.time()
                try:
                    screen = self._screen(job_id, session)
                    if screen is None:
                        continue
                    self._ensure_drawn(screen, session)
                    shot = screen.call("Page.captureScreenshot", {"format": "jpeg", "quality": 60})
                    self._request(f"/api/worker/frame?job={job_id}", base64.b64decode(shot["data"]), "image/jpeg", 20)
                except Exception as exc:
                    self.app._log_diag(f"[LIVE] picture failed: {exc}")

    def _perform(self, job_id, session, events):
        lock = session.setdefault("_ledger_input_lock", threading.Lock())
        with lock:
            for event in events:
                try:
                    if event.get("kind") == "wake":
                        if session.get("sleeping") and not session.get("hibernated"):
                            self.app.set_session_sleeping(session["buyer_key"], False)
                        elif not session.get("pid"):
                            self.app._materialize_queued_session(session["buyer_key"], force_visible=True)
                        continue
                    screen = self._screen(job_id, session)
                    if screen is not None and not session.get("sleeping"):
                        self._ensure_drawn(screen, session)
                        self._perform_one(screen, event)
                except Exception as exc:
                    self.app._log_diag(f"[LIVE] input failed: {exc}")

    @staticmethod
    def _perform_one(screen, event):
        kind = event.get("kind")
        if kind == "text":
            screen.call("Input.insertText", {"text": event["text"]})
            return
        if kind == "key":
            code = KEY_CODES[event["key"]]
            base = {"key": event["key"], "code": event["key"], "windowsVirtualKeyCode": code}
            down = {"type": "keyDown", "text": "\r"} if event["key"] == "Enter" else {"type": "rawKeyDown"}
            screen.call("Input.dispatchKeyEvent", {**base, **down})
            screen.call("Input.dispatchKeyEvent", {**base, "type": "keyUp"})
            return
        view = screen.call("Page.getLayoutMetrics")["cssVisualViewport"]
        width, height = view["clientWidth"], view["clientHeight"]
        if event.get("ratio"):
            # Use the shape of the picture that was touched; the window may have changed height since.
            height = width * event["ratio"]

        def mouse(kind_, x, y, **extra):
            screen.call("Input.dispatchMouseEvent", {"type": kind_, "x": x * width, "y": y * height, **extra})

        if kind == "scroll":
            mouse("mouseWheel", 0.5, 0.5, deltaX=0, deltaY=event["dy"])
            return
        points = event["points"] if kind == "drag" else [[event["x"], event["y"], 0]]
        held = {"button": "left", "buttons": 1, "clickCount": 1}
        mouse("mouseMoved", points[0][0], points[0][1])
        mouse("mousePressed", points[0][0], points[0][1], **held)
        # Replay the drag exactly as the person made it, at the speed they made it.
        started = time.time()
        for x, y, at_ms in points[1:]:
            time.sleep(max(0.0, min(5.0, at_ms / 1000.0 - (time.time() - started))))
            mouse("mouseMoved", x, y, button="left", buttons=1)
        mouse("mouseReleased", points[-1][0], points[-1][1], button="left", buttons=0, clickCount=1)

    # ---------- Marketplace sign-in ----------

    def open_marketplace_sign_in(self):
        threading.Thread(target=self._marketplace_sign_in, daemon=True).start()

    def _marketplace_sign_in(self):
        """Open a normal Chrome window to sign in, and keep the Ledger updated until it is closed."""
        chrome = self.app.get_chrome_path()
        if not chrome or not self.paired:
            self._set_status("Ledger: connect first", False)
            return
        port = self.app.get_free_port()
        proc = subprocess.Popen(
            [
                chrome,
                f"--user-data-dir={MARKETPLACE_PROFILE}",
                f"--remote-debugging-port={port}",
                "--remote-allow-origins=http://127.0.0.1",
                "--no-first-run",
                "--no-default-browser-check",
                "https://playerok.com/",
                "https://www.u7buy.com/member/sold-order",
            ]
        )
        watcher = MarketplaceWatcher(port)
        sent = {}
        while proc.poll() is None:
            time.sleep(4.0)
            try:
                for path, payload in watcher.sessions():
                    key = json.dumps(payload, sort_keys=True)
                    if sent.get(path) == key:
                        continue
                    status, data = self.post("/api/worker/rpc", {"path": path, "payload": payload})
                    if status == 200:
                        sent[path] = key
                        self.app._log_diag(f"[LEDGER] saved sign-in for {path.split('/')[2]}")
                    else:
                        self.app._log_diag(f"[LEDGER] sign-in not saved: {data.get('error') or status}")
            except Exception as exc:
                self.app._log_diag(f"[LEDGER] sign-in window: {exc}")
        watcher.close()


class MarketplaceWatcher:
    """Reads the sign-ins from the marketplace window through Chrome's own DevTools connection."""

    def __init__(self, port):
        self.port = port
        self.ws = None
        self.next_id = 0
        self.talkjs_token = None
        self.user_agent = None

    def close(self):
        if self.ws is not None:
            try:
                self.ws.close()
            except Exception:
                pass
            self.ws = None

    def _connect(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/version", timeout=3) as resp:
            info = json.loads(resp.read())
        self.user_agent = info.get("User-Agent")
        self.ws = websocket.create_connection(
            info["webSocketDebuggerUrl"], timeout=5, origin="http://127.0.0.1"
        )
        self._call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True})

    def _send(self, method, params=None, session_id=None):
        self.next_id += 1
        message = {"id": self.next_id, "method": method, "params": params or {}}
        if session_id:
            message["sessionId"] = session_id
        self.ws.send(json.dumps(message))
        return self.next_id

    def _handle_event(self, message):
        method, params = message.get("method"), message.get("params") or {}
        if method == "Target.attachedToTarget":
            session_id = params["sessionId"]
            # Chat runs inside a nested frame, so follow every frame below the page as well.
            self._send("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True}, session_id)
            self._send("Network.enable", {}, session_id)
        elif method == "Network.webSocketFrameSent":
            text = (params.get("response") or {}).get("payloadData") or ""
            if "/session/renew" in text:
                try:
                    token = json.loads(text)[3].get("token")
                    if token:
                        self.talkjs_token = token
                except Exception:
                    pass

    def _call(self, method, params=None):
        call_id = self._send(method, params)
        deadline = time.time() + 5
        while time.time() < deadline:
            message = json.loads(self.ws.recv())
            if message.get("id") == call_id:
                if "error" in message:
                    raise RuntimeError(message["error"].get("message"))
                return message.get("result") or {}
            self._handle_event(message)
        raise RuntimeError(f"{method} timed out")

    @staticmethod
    def _cookies_for(cookies, host, path="/"):
        jar = {}
        for c in cookies:
            domain = c["domain"].lstrip(".")
            if (host == domain or (c["domain"].startswith(".") and host.endswith("." + domain))) and path.startswith(c["path"]):
                jar[c["name"]] = c["value"]
        return jar

    def sessions(self):
        if self.ws is None:
            self._connect()
        try:
            cookies = self._call("Storage.getCookies").get("cookies") or []
        except Exception:
            self.close()
            raise
        join = lambda jar: "; ".join(f"{k}={v}" for k, v in sorted(jar.items()))
        found = []
        refresh = self._cookies_for(cookies, "sapi.playerok.com", "/auth/v1/auth/refresh")
        main = self._cookies_for(cookies, "playerok.com", "/graphql")
        # Only a signed-in window has more than analytics cookies, and only then may it replace the saved login.
        if any(re.search(r"token|session|auth", name, re.I) for name in {**main, **refresh}):
            found.append(
                ("/api/playerok/session", {"cookies": join(main), "authCookies": join(refresh), "userAgent": self.user_agent})
            )
        u7 = self._cookies_for(cookies, "www.u7buy.com")
        if u7.get("accessToken"):
            payload = {"accessToken": u7["accessToken"], "cookies": join(u7), "userAgent": self.user_agent}
            if u7.get("refreshToken"):
                payload["refreshToken"] = u7["refreshToken"]
            if self.talkjs_token:
                payload["talkjsToken"] = self.talkjs_token
            found.append(("/api/u7buy/session", payload))
        return found
