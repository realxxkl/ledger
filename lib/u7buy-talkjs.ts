import { U7BUY_TALKJS_APP_ID, u7buyApiFetch, type U7buySessionRecord } from "@/lib/u7buy-session"

const TALKJS_WS_URL = "wss://realtime.talkjs.com/v1"
const TALKJS_API_URL = `https://api.talkjs.com/v1/${U7BUY_TALKJS_APP_ID}`

export type TalkjsRpcOptions = {
  wsUrl?: string
  apiUrl?: string
  timeoutMs?: number
}

export type TalkjsMessage = {
  id: string
  type: string
  senderId: string | null
  senderName: string | null
  plaintext: string
  custom: Record<string, unknown> | null
  createdAt: number
}

export type TalkjsRpcSession = {
  request: <T = unknown>(
    method: string,
    path: string,
    data?: Record<string, unknown>,
    headers?: Record<string, unknown>,
  ) => Promise<{ status: number; data: T }>
  close: () => void
}

async function wsMessageDataToText(data: unknown): Promise<string> {
  if (typeof data === "string") return data
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8")
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text()
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8")
  }
  return String(data ?? "")
}

export async function openTalkjsRpcSession(
  talkjsToken: string,
  opts?: TalkjsRpcOptions,
): Promise<TalkjsRpcSession> {
  const token = talkjsToken.trim()
  if (!token) {
    throw new Error("Missing TalkJS token. Open U7BUY chat or click [Sync U7BUY] in the extension.")
  }

  const timeoutMs = opts?.timeoutMs ?? 12_000
  const baseWsUrl = opts?.wsUrl || TALKJS_WS_URL
  const sep = baseWsUrl.includes("?") ? "&" : "?"
  const ws = new WebSocket(`${baseWsUrl}${sep}talkjs-time=${Date.now()}`)

  let nextCallId = 1
  let closed = false
  const pending = new Map<
    number,
    {
      resolve: (value: { status: number; data: unknown }) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  const cleanupAll = (err: Error) => {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    pending.clear()
  }

  const close = () => {
    if (closed) return
    closed = true
    cleanupAll(new Error("TalkJS WebSocket closed"))
    try {
      ws.close()
    } catch {
      // ignore
    }
  }

  ws.addEventListener("message", (event) => {
    void wsMessageDataToText(event.data)
      .then((raw) => {
        if (!raw) return
        let frame: unknown
        try {
          frame = JSON.parse(raw)
        } catch {
          return
        }
        if (!Array.isArray(frame) || frame.length < 2) return

        const frameId = frame[0]
        const frameSecond = frame[1]

        if (frameSecond === "PUBLISH") {
          if (!closed && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify([frameId, "ACK"]))
            } catch {
              // ignore
            }
          }
          return
        }

        if (typeof frameId === "number" && typeof frameSecond === "number") {
          const waiter = pending.get(frameId)
          if (waiter) {
            pending.delete(frameId)
            clearTimeout(waiter.timer)
            waiter.resolve({ status: frameSecond, data: frame[2] ?? null })
          }
        }
      })
      .catch(() => {})
  })

  ws.addEventListener("close", () => {
    closed = true
    cleanupAll(new Error("TalkJS WebSocket closed before response"))
  })

  ws.addEventListener("error", () => {
    if (!closed) {
      cleanupAll(new Error("TalkJS WebSocket connection failed"))
    }
  })

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      close()
      reject(new Error("Timed out connecting to TalkJS realtime WebSocket"))
    }, timeoutMs)

    const onOpen = () => {
      clearTimeout(timer)
      resolve()
    }
    const onError = () => {
      clearTimeout(timer)
      close()
      reject(new Error("Could not connect to TalkJS realtime WebSocket"))
    }
    ws.addEventListener("open", onOpen, { once: true })
    ws.addEventListener("error", onError, { once: true })
  })

  const request = <T = unknown>(
    method: string,
    path: string,
    data: Record<string, unknown> = {},
    headers: Record<string, unknown> = {},
  ): Promise<{ status: number; data: T }> => {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("TalkJS WebSocket is not open"))
    }
    const callId = nextCallId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(callId)
        reject(new Error(`TalkJS RPC timeout: ${method} ${path}`))
      }, timeoutMs)

      pending.set(callId, {
        resolve: (v) => resolve(v as { status: number; data: T }),
        reject,
        timer,
      })

      try {
        ws.send(JSON.stringify([callId, method, path, data, headers]))
      } catch (err) {
        pending.delete(callId)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error("Failed to send TalkJS RPC frame"))
      }
    })
  }

  try {
    const authRes = await request("POST", "/session/renew", { token }, {})
    if (authRes.status < 200 || authRes.status >= 300) {
      throw new Error(`TalkJS session authentication failed (status ${authRes.status}). Sync U7BUY in the extension.`)
    }
  } catch (err) {
    close()
    throw err
  }

  return { request, close }
}

export async function resolveU7buyConversationId(
  session: U7buySessionRecord,
  input: {
    orderId: string
    orderNo?: string | null
    productName?: string | null
    buyerMemberId: string
  },
): Promise<{ ok: true; conversationId: string } | { ok: false; error: string; authError: boolean }> {
  const res = await u7buyApiFetch<string | { conversationId?: string }>(
    session,
    "/member/chat/createConversation",
    {
      method: "POST",
      body: JSON.stringify({
        orderId: String(input.orderId),
        orderNumber: input.orderNo?.trim() || `u7s${input.orderId}`,
        productName: input.productName?.trim() || "U7Buy Order",
        uid: String(input.buyerMemberId),
        type: 2,
      }),
    },
  )

  if (!res.ok) {
    return {
      ok: false,
      error: res.error || "Could not create/resolve U7BUY chat conversation.",
      authError: res.authError,
    }
  }

  const convId =
    typeof res.data === "string"
      ? res.data.trim()
      : res.data && typeof res.data === "object" && typeof res.data.conversationId === "string"
        ? res.data.conversationId.trim()
        : ""
  if (!convId) {
    return { ok: false, error: "U7BUY returned no conversation ID.", authError: false }
  }
  return { ok: true, conversationId: convId }
}

export function flattenTalkjsContentText(content: unknown, fallbackPlaintext?: unknown): string {
  if (typeof fallbackPlaintext === "string" && fallbackPlaintext.trim()) {
    return fallbackPlaintext.trim()
  }
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return
    const rec = node as Record<string, unknown>
    if (typeof rec.text === "string") {
      parts.push(rec.text)
    }
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) walk(child)
    }
  }
  for (const block of content) walk(block)
  return parts.join("").trim()
}

export async function fetchU7buyTalkjsMessages(
  talkjsToken: string,
  conversationId: string,
  opts?: TalkjsRpcOptions,
): Promise<TalkjsMessage[]> {
  const rpc = await openTalkjsRpcSession(talkjsToken, opts)
  try {
    const path = `/me/conversations/${encodeURIComponent(conversationId)}/messages`
    const res = await rpc.request<{ messages?: Array<Record<string, unknown>> }>("GET", path, {})
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`TalkJS failed to fetch messages (status ${res.status})`)
    }
    const rawList = Array.isArray(res.data?.messages) ? res.data.messages : []
    return rawList.map((m) => {
      const senderObj = (m.sender && typeof m.sender === "object" ? m.sender : null) as Record<string, unknown> | null
      const senderId =
        typeof m.senderId === "string"
          ? m.senderId
          : typeof senderObj?.id === "string"
            ? senderObj.id
            : null
      const senderName = typeof senderObj?.name === "string" ? senderObj.name : null
      const createdAtNum = Number(m.createdAt)
      return {
        id: String(m.id ?? ""),
        type: String(m.type ?? "UserMessage"),
        senderId,
        senderName,
        plaintext: flattenTalkjsContentText(m.content, m.plaintext),
        custom:
          m.custom && typeof m.custom === "object" && !Array.isArray(m.custom)
            ? (m.custom as Record<string, unknown>)
            : null,
        createdAt: Number.isFinite(createdAtNum) ? createdAtNum : 0,
      }
    })
  } finally {
    rpc.close()
  }
}

export async function sendU7buyTalkjsTextMessage(
  talkjsToken: string,
  conversationId: string,
  text: string,
  opts?: TalkjsRpcOptions,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  let rpc: TalkjsRpcSession | null = null
  try {
    rpc = await openTalkjsRpcSession(talkjsToken, opts)
    const path = `/conversations/${encodeURIComponent(conversationId)}/messages`
    const res = await rpc.request<{ id?: string; message?: { id?: string } }>("POST", path, {
      content: [{ type: "text", children: [{ text }] }],
      referencedMessageId: null,
      custom: {},
    })
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: `TalkJS rejected text message (status ${res.status})` }
    }
    const id =
      (typeof res.data?.id === "string" && res.data.id) ||
      (typeof res.data?.message?.id === "string" && res.data.message.id) ||
      null
    return { ok: true, messageId: id }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "TalkJS send failed" }
  } finally {
    rpc?.close()
  }
}

export async function sendU7buyTalkjsImageMessage(
  talkjsToken: string,
  conversationId: string,
  imageBuffer: Buffer,
  filename: string,
  mimeType: string,
  opts?: TalkjsRpcOptions,
): Promise<{ ok: true; messageId: string | null; fileToken: string } | { ok: false; error: string }> {
  let rpc: TalkjsRpcSession | null = null
  try {
    rpc = await openTalkjsRpcSession(talkjsToken, opts)
    const validateRes = await rpc.request("POST", "/files/validate", {
      filename,
      filesize: imageBuffer.byteLength,
    })
    if (validateRes.status < 200 || validateRes.status >= 300) {
      return { ok: false, error: `TalkJS file validation failed (status ${validateRes.status})` }
    }

    const form = new FormData()
    form.append("file", new Blob([new Uint8Array(imageBuffer)], { type: mimeType }), filename)
    form.append("subtype", "image")

    const apiBase = opts?.apiUrl || TALKJS_API_URL
    const uploadResp = await fetch(`${apiBase}/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${talkjsToken.trim()}` },
      body: form,
    })
    if (!uploadResp.ok) {
      return { ok: false, error: `TalkJS image upload failed (HTTP ${uploadResp.status})` }
    }
    const uploadData = (await uploadResp.json().catch(() => null)) as { fileToken?: string } | null
    const fileToken = typeof uploadData?.fileToken === "string" ? uploadData.fileToken.trim() : ""
    if (!fileToken) {
      return { ok: false, error: "TalkJS image upload returned no fileToken" }
    }

    const path = `/conversations/${encodeURIComponent(conversationId)}/messages`
    const sendRes = await rpc.request<{ id?: string; message?: { id?: string } }>("POST", path, {
      content: [{ type: "file", fileToken }],
      referencedMessageId: null,
      custom: {},
    })
    if (sendRes.status < 200 || sendRes.status >= 300) {
      return { ok: false, error: `TalkJS rejected image message (status ${sendRes.status})` }
    }
    const id =
      (typeof sendRes.data?.id === "string" && sendRes.data.id) ||
      (typeof sendRes.data?.message?.id === "string" && sendRes.data.message.id) ||
      null
    return { ok: true, messageId: id, fileToken }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "TalkJS image send failed" }
  } finally {
    rpc?.close()
  }
}
