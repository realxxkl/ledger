import crypto from "node:crypto"
import { decodeJwtPayload, GAMEBOOST_TALKJS_APP_ID } from "@/lib/gameboost-session"
import { flattenTalkjsContentText, type TalkjsMessage, type TalkjsRpcSession } from "@/lib/u7buy-talkjs"

const TALKJS_WS_HOST = "wss://realtime.talkjs.com"
const TALKJS_API_URL = `https://api.talkjs.com/v1/${GAMEBOOST_TALKJS_APP_ID}`

export type GameboostTalkjsRpcOptions = {
  wsUrl?: string
  apiUrl?: string
  timeoutMs?: number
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

export function buildGameboostTalkjsWsUrl(sellerChatUid?: string | null, talkjsToken?: string | null): string {
  const uid = sellerChatUid?.trim() || decodeJwtPayload(talkjsToken)?.sub || ""
  const randomDigits = String(Math.floor(100000000 + Math.random() * 900000000))
  return `${TALKJS_WS_HOST}/v1/${GAMEBOOST_TALKJS_APP_ID}/realtime/${encodeURIComponent(uid)}?talkjs-client-build=jssdk-dev&talkjs-core=1.9.1&talkjs-client-id=${randomDigits}&talkjs-time=${Date.now()}`
}

export async function openGameboostTalkjsRpcSession(
  talkjsToken: string,
  sellerChatUid?: string | null,
  opts?: GameboostTalkjsRpcOptions,
): Promise<TalkjsRpcSession> {
  const token = talkjsToken.trim()
  if (!token) {
    throw new Error("Missing GameBoost TalkJS token. Open partner.gameboost.com and click [Sync GameBoost].")
  }

  const timeoutMs = opts?.timeoutMs ?? 12_000
  const wsUrl = opts?.wsUrl || buildGameboostTalkjsWsUrl(sellerChatUid, token)
  const ws = new WebSocket(wsUrl)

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
    cleanupAll(new Error("GameBoost TalkJS WebSocket closed"))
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
        const [frameId, frameSecond, framePayload] = frame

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
            waiter.resolve({ status: frameSecond, data: framePayload ?? null })
          }
        }
      })
      .catch(() => {})
  })

  ws.addEventListener("close", () => {
    closed = true
    cleanupAll(new Error("GameBoost TalkJS WebSocket closed before response"))
  })

  ws.addEventListener("error", () => {
    if (!closed) {
      cleanupAll(new Error("GameBoost TalkJS WebSocket connection failed"))
    }
  })

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      close()
      reject(new Error("Timed out connecting to GameBoost TalkJS WebSocket"))
    }, timeoutMs)

    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer)
        close()
        reject(new Error("Could not connect to GameBoost TalkJS WebSocket"))
      },
      { once: true },
    )
  })

  const request = <T = unknown>(
    method: string,
    path: string,
    data: Record<string, unknown> = {},
    headers: Record<string, unknown> = {},
  ): Promise<{ status: number; data: T }> => {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("GameBoost TalkJS WebSocket is not open"))
    }
    const callId = nextCallId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(callId)
        reject(new Error(`GameBoost TalkJS RPC timeout: ${method} ${path}`))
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
        reject(err instanceof Error ? err : new Error("Failed to send GameBoost TalkJS frame"))
      }
    })
  }

  try {
    const authRes = await request("POST", "/session/renew", { token }, {})
    if (authRes.status < 200 || authRes.status >= 300) {
      throw new Error(
        `GameBoost TalkJS authentication failed (status ${authRes.status}). Sync GameBoost in the extension.`,
      )
    }
  } catch (err) {
    close()
    throw err
  }

  return { request, close }
}

export async function fetchGameboostTalkjsMessages(
  talkjsToken: string,
  sellerChatUid: string | null | undefined,
  conversationId: string,
  opts?: GameboostTalkjsRpcOptions,
): Promise<TalkjsMessage[]> {
  const rpc = await openGameboostTalkjsRpcSession(talkjsToken, sellerChatUid, opts)
  try {
    const path = `/me/conversations/${encodeURIComponent(conversationId)}/messages`
    const res = await rpc.request<{
      data?: Array<Record<string, unknown>>
      messages?: Array<Record<string, unknown>>
    }>("GET", path, { limit: 40 })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`GameBoost TalkJS failed to fetch messages (status ${res.status})`)
    }
    const rawList = Array.isArray(res.data?.data)
      ? res.data.data
      : Array.isArray(res.data?.messages)
        ? res.data.messages
        : []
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

export async function sendGameboostTalkjsTextMessage(
  talkjsToken: string,
  sellerChatUid: string | null | undefined,
  conversationId: string,
  text: string,
  opts?: GameboostTalkjsRpcOptions,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  let rpc: TalkjsRpcSession | null = null
  try {
    rpc = await openGameboostTalkjsRpcSession(talkjsToken, sellerChatUid, opts)
    const path = `/conversations/${encodeURIComponent(conversationId)}/messages`
    const res = await rpc.request<{ id?: string; message?: { id?: string } }>("POST", path, {
      content: [{ type: "text", children: [{ text }] }],
      referencedMessageId: null,
      custom: {},
      idempotencyKey: crypto.randomUUID(),
    })
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: `TalkJS rejected message (status ${res.status})` }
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

export async function sendGameboostTalkjsImageMessage(
  talkjsToken: string,
  sellerChatUid: string | null | undefined,
  conversationId: string,
  imageBuffer: Buffer,
  filename: string,
  mimeType: string,
  opts?: GameboostTalkjsRpcOptions,
): Promise<{ ok: true; messageId: string | null; fileToken: string } | { ok: false; error: string }> {
  let rpc: TalkjsRpcSession | null = null
  try {
    rpc = await openGameboostTalkjsRpcSession(talkjsToken, sellerChatUid, opts)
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
      idempotencyKey: crypto.randomUUID(),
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
