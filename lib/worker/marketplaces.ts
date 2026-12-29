import { randomUUID } from "node:crypto"
import {
  fetchGameboostV2CurrencyOrder,
  fetchGameboostV2CurrencyOrderMessages,
  getGameboostApiKey,
} from "@/lib/gameboost-api"
import { fetchGameboostOrderDetail } from "@/lib/gameboost-fulfillment"
import { getLatestGameboostSession, isGameboostTalkjsTokenUsable } from "@/lib/gameboost-session"
import { fetchGameboostTalkjsMessages } from "@/lib/gameboost-talkjs"
import { isKnownSellerMessageText } from "@/lib/marketplace-greeting"
import {
  PLAYEROK_GRAPHQL_URL,
  buildPlayerokRequestHeaders,
} from "@/lib/playerok-deal-fetch"
import { getLatestPlayerokSession, playerokFetch, type PlayerokSessionRecord } from "@/lib/playerok-session"
import { fetchU7buyOrderDetail } from "@/lib/u7buy-fulfillment"
import { getLatestU7buySession, isTalkjsTokenUsable } from "@/lib/u7buy-session"
import { fetchU7buyTalkjsMessages, type TalkjsMessage } from "@/lib/u7buy-talkjs"
import type { JobWithOrder } from "@/lib/worker/store"

export type BuyerMessage = { id: string; text: string; createdAtMs: number }
export type LoginField = { label: string; value: string }

const LOGIN_KEY = /mail|login|account|pass|pwd|логин|почт|парол/i
const NOT_LOGIN_KEY = /id$|time|date|type|status|flag|url|price|amount|fee/i

/** Finds the login details a buyer typed at checkout, whatever shape the marketplace uses. */
export function collectLoginFields(source: unknown): LoginField[] {
  const found = new Map<string, LoginField>()
  const add = (label: unknown, value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return
    const text = String(value).trim()
    if (!text || text.length > 400) return
    found.set(`${label}\0${text}`, { label: String(label ?? "").slice(0, 80), value: text })
  }
  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 6) return
    if (Array.isArray(node)) return node.forEach((child) => walk(child, depth + 1))
    const record = node as Record<string, unknown>
    const nested = record.field as Record<string, unknown> | undefined
    const label =
      record.label ?? record.fieldName ?? record.paramName ?? nested?.label ?? nested?.name ??
      (record.value !== undefined ? record.name ?? record.key : undefined)
    if (label !== undefined && (record.value ?? record.paramValue) !== undefined) {
      add(label, record.value ?? record.paramValue)
    }
    for (const [key, value] of Object.entries(record)) {
      if (LOGIN_KEY.test(key) && !NOT_LOGIN_KEY.test(key)) add(key, value)
      walk(value, depth + 1)
    }
  }
  walk(source, 0)
  return [...found.values()]
}

function fromTalkjs(messages: TalkjsMessage[], sellerIds: Array<string | null | undefined>): BuyerMessage[] {
  const strip = (id: string) => id.replace(/^u7buy_/i, "")
  const sellers = new Set(sellerIds.filter((id): id is string => Boolean(id)).map(strip))
  // Without knowing who the seller is, our own replies could be mistaken for the buyer's.
  if (sellers.size === 0) throw new Error("The chat sign-in is incomplete. Sign in to the marketplace again on the PC.")
  return messages
    .filter(
      (m) =>
        m.type !== "SystemMessage" && m.plaintext && m.senderId && !sellers.has(strip(m.senderId)) &&
        !isKnownSellerMessageText(m.plaintext),
    )
    .map((m) => ({ id: m.id, text: m.plaintext, createdAtMs: m.createdAt }))
}

const PLAYEROK_CHAT_QUERIES = [
  {
    query: `query chatMessages($filter: ChatMessageFilter, $pagination: Pagination) {
      chatMessages(filter: $filter, pagination: $pagination) {
        edges { node { id text createdAt user { id username } } }
      }
    }`,
    variables: (chatId: string) => ({ filter: { chatId }, pagination: { first: 30 } }),
  },
  {
    query: `query chatMessages($chatId: UUID!) {
      chat(id: $chatId) { id messages(first: 30) { edges { node { id text createdAt user { id username } } } } }
    }`,
    variables: (chatId: string) => ({ chatId }),
  },
]

async function readPlayerokChat(job: JobWithOrder): Promise<BuyerMessage[]> {
  const session = await getLatestPlayerokSession()
  if (!session) throw new Error("PlayerOK is not signed in on the Ledger.")
  if (!job.chat_id) throw new Error("No buyer chat is linked to this order. Sync the order on the Ledger.")
  if (!job.buyer_username?.trim()) throw new Error("The buyer's name is missing on this order. Sync the order on the Ledger.")
  let lastError = "PlayerOK did not return the chat."
  for (const { query, variables } of PLAYEROK_CHAT_QUERIES) {
    const response = await playerokFetch(session, PLAYEROK_GRAPHQL_URL, {
      method: "POST",
      headers: buildPlayerokRequestHeaders(session.cookies, {
        op: "chatMessages",
        path: `/chats/${job.chat_id}`,
        referer: `https://playerok.com/chats/${job.chat_id}`,
        userAgent: session.userAgent,
      }),
      body: JSON.stringify({ operationName: "chatMessages", query, variables: variables(job.chat_id) }),
    })
    const payload = (await response.json().catch(() => null)) as {
      data?: Record<string, unknown>
      errors?: Array<{ message?: string }>
    } | null
    if (!response.ok || payload?.errors?.length || !payload?.data) {
      lastError = payload?.errors?.[0]?.message || `HTTP ${response.status}`
      continue
    }
    type Node = { id?: string; text?: string; createdAt?: string; user?: { username?: string } | null }
    const root = (payload.data.chatMessages ?? (payload.data.chat as Record<string, unknown> | null)?.messages) as
      | { edges?: Array<{ node?: Node }> }
      | undefined
    const buyer = job.buyer_username?.trim().toLowerCase()
    return (root?.edges ?? [])
      .map((edge) => edge.node)
      .filter(
        (n): n is Node =>
          // Require the buyer's own name: the seller's replies must never be read as login details.
          Boolean(n?.text && buyer && n.user?.username?.trim().toLowerCase() === buyer),
      )
      .map((n) => ({
        id: n.id || randomUUID(),
        text: n.text!,
        createdAtMs: Date.parse(n.createdAt ?? "") || 0,
      }))
  }
  throw new Error(`PlayerOK chat: ${lastError}`)
}

async function readGameboostChat(job: JobWithOrder): Promise<BuyerMessage[]> {
  const [session, apiKey] = await Promise.all([getLatestGameboostSession(), getGameboostApiKey()])
  if (job.chat_id && session && isGameboostTalkjsTokenUsable(session)) {
    try {
      return fromTalkjs(await fetchGameboostTalkjsMessages(session.talkjsToken!, session.sellerChatUid, job.chat_id), [
        session.sellerChatUid,
        session.sellerId,
      ])
    } catch {
      // Fall through to the official API.
    }
  }
  if (!apiKey) throw new Error("GameBoost needs a v2 API key in Settings.")
  const [order, messages] = await Promise.all([
    fetchGameboostV2CurrencyOrder(apiKey.key, job.external_order_id ?? ""),
    fetchGameboostV2CurrencyOrderMessages(apiKey.key, job.external_order_id ?? ""),
  ])
  if (!messages.ok) throw new Error(`GameBoost chat: ${messages.error}`)
  if (!order.ok) throw new Error(`GameBoost order: ${order.error}`)
  const buyerId = String(order.order.buyer?.id ?? "")
  return messages.messages.flatMap((m) => {
    const text = [m.text, m.message, m.body, m.content].find((v): v is string => typeof v === "string") ?? ""
    const senderId = String(m.sender?.id ?? m.sender_id ?? m.user_id ?? "")
    if (!text || m.type === "system_message" || !buyerId || senderId !== buyerId) return []
    const at = Number(m.sent_at ?? 0)
    return [{ id: String(m.id ?? text), text, createdAtMs: at > 1e12 ? at : at * 1000 }]
  })
}

async function readU7buyChat(job: JobWithOrder): Promise<BuyerMessage[]> {
  const session = await getLatestU7buySession()
  if (!session) throw new Error("U7BUY is not signed in on the Ledger.")
  if (!isTalkjsTokenUsable(session)) throw new Error("U7BUY chat sign-in expired. Open Marketplace sign-in on the PC.")
  if (!job.chat_id) throw new Error("No buyer chat is linked to this order. Sync the order on the Ledger.")
  return fromTalkjs(
    await fetchU7buyTalkjsMessages(session.talkjsToken!, job.chat_id, { sellerChatUid: session.sellerChatUid }),
    [session.sellerChatUid, session.sellerId],
  )
}

export function readBuyerMessages(job: JobWithOrder): Promise<BuyerMessage[]> {
  if (job.platform === "gameboost") return readGameboostChat(job)
  if (job.platform === "u7buy") return readU7buyChat(job)
  return readPlayerokChat(job)
}

const PLAYEROK_FIELD_SELECTIONS = [
  "commentFromBuyer obtainingFields { id label value }",
  "obtainingFields { id label value }",
  "obtainingFields { value field { label name } }",
  "inputFields { id label value }",
]

async function readPlayerokCheckout(session: PlayerokSessionRecord, dealId: string): Promise<LoginField[]> {
  let lastError = "not available"
  for (const selection of PLAYEROK_FIELD_SELECTIONS) {
    const response = await playerokFetch(session, PLAYEROK_GRAPHQL_URL, {
      method: "POST",
      headers: buildPlayerokRequestHeaders(session.cookies, {
        op: "deal",
        path: "/deal/[id]",
        referer: `https://playerok.com/deal/${dealId}`,
        userAgent: session.userAgent,
      }),
      body: JSON.stringify({
        operationName: "deal",
        query: `query deal($id: UUID!) { deal(id: $id) { id ${selection} } }`,
        variables: { id: dealId },
      }),
    })
    const payload = (await response.json().catch(() => null)) as {
      data?: { deal?: Record<string, unknown> | null }
      errors?: Array<{ message?: string }>
    } | null
    const deal = payload?.data?.deal
    if (response.ok && deal && !payload?.errors?.length) {
      const comment = typeof deal.commentFromBuyer === "string" ? deal.commentFromBuyer.trim() : ""
      return [...collectLoginFields(deal), ...(comment ? [{ label: "comment", value: comment.slice(0, 400) }] : [])]
    }
    lastError = payload?.errors?.[0]?.message || `HTTP ${response.status}`
  }
  throw new Error(`PlayerOK order: ${lastError}`)
}

async function readCheckoutFields(job: JobWithOrder): Promise<LoginField[]> {
  const orderId = job.external_order_id ?? ""
  if (job.platform === "gameboost") {
    const apiKey = await getGameboostApiKey()
    if (apiKey) {
      const res = await fetchGameboostV2CurrencyOrder(apiKey.key, orderId)
      if (!res.ok) throw new Error(`GameBoost order: ${res.error}`)
      return Object.entries((res.order.credentials as Record<string, unknown> | null) ?? {}).flatMap(([label, value]) =>
        typeof value === "string" || typeof value === "number"
          ? [{ label, value: String(value) }]
          : collectLoginFields({ [label]: value }),
      )
    }
    const session = await getLatestGameboostSession()
    if (!session) throw new Error("GameBoost needs a v2 API key in Settings.")
    const res = await fetchGameboostOrderDetail(session, orderId)
    return collectLoginFields({ login: res.order?.credentials, ...(res.order?.credentials ?? {}) })
  }
  if (job.platform === "u7buy") {
    const session = await getLatestU7buySession()
    if (!session) throw new Error("U7BUY is not signed in on the Ledger.")
    const res = await fetchU7buyOrderDetail(session, orderId)
    if (!res.ok) throw new Error(`U7BUY order: ${res.error || "not available"}`)
    return collectLoginFields(res.data)
  }
  const session = await getLatestPlayerokSession()
  if (!session) throw new Error("PlayerOK is not signed in on the Ledger.")
  return readPlayerokCheckout(session, orderId)
}

/** Login details for one job. Sent straight to the PC and never written to the database. */
export async function buildLoginContext(job: JobWithOrder) {
  const [fields, messages] = await Promise.allSettled([readCheckoutFields(job), readBuyerMessages(job)])
  if (fields.status === "rejected" && messages.status === "rejected") throw fields.reason
  return {
    fields: fields.status === "fulfilled" ? fields.value : [],
    messages: messages.status === "fulfilled" ? messages.value : [],
    warnings: [fields, messages].flatMap((r) =>
      r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : [],
    ),
  }
}
