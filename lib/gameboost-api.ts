import crypto from "node:crypto"
import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureBotSchema } from "@/lib/db/ensure-bot-schema"
import { botSettings } from "@/lib/db/schema"
import { parseVbucksAmount } from "@/lib/bot-status"
import {
  formatGameboostExternalOrderId,
  mapGameboostStatus,
  normalizeGameboostOrderId,
  parseGameboostTimestamp,
} from "@/lib/gameboost-order-utils"
import {
  parseGameboostOrderRef,
  toGameboostOrderRef,
  type GameboostOrderKind,
} from "@/lib/gameboost-order-ref"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

export const GAMEBOOST_V2_API_BASE = "https://api.gameboost.com"

export type GameboostV2CurrencyOrderStatus = "pending" | "in_delivery" | "delivered" | "refunded"

export type GameboostV2CurrencyOrder = {
  id: number | string
  status?: string | null
  title?: string | null
  name?: string | null
  description?: string | null
  price_usd?: number | string | null
  price_eur?: number | string | null
  amount?: number | string | null
  quantity?: number | string | null
  currency?: string | { code?: string | null; name?: string | null } | null
  currency_amount?: number | string | null
  currency_name?: string | null
  created_at?: string | number | null
  updated_at?: string | number | null
  buyer?: {
    id?: number | string | null
    username?: string | null
    name?: string | null
    chat_uid?: string | null
    talkjs_id?: string | null
  } | null
  seller?: {
    id?: number | string | null
    username?: string | null
    name?: string | null
    chat_uid?: string | null
    talkjs_id?: string | null
  } | null
  offer?: {
    id?: number | string | null
    title?: string | null
    name?: string | null
  } | null
  game?: {
    id?: number | string | null
    name?: string | null
    slug?: string | null
  } | null
  [key: string]: unknown
}

export type GameboostV2Message = {
  id?: number | string | null
  message?: string | null
  body?: string | null
  content?: string | null
  sender_id?: number | string | null
  user_id?: number | string | null
  sender_type?: string | null
  role?: string | null
  is_seller?: boolean | null
  is_system?: boolean | null
  user?: { id?: number | string | null; username?: string | null; role?: string | null } | null
  sender?: { id?: number | string | null; username?: string | null; role?: string | null } | null
  created_at?: string | number | null
  [key: string]: unknown
}

export type GameboostV2Conversation = {
  id: string
  order_id?: number | string | null
  order_type?: string | null
  last_message?: unknown
  unread_count?: number | null
  [key: string]: unknown
}

export type GameboostV2Payment = {
  id?: number | string | null
  order_id?: number | string | null
  order_type?: string | null
  type?: string | null
  amount_usd?: number | string | null
  amount_eur?: number | string | null
  created_at?: string | number | null
  [key: string]: unknown
}

export type GameboostV2PaginationMeta = {
  current_page?: number
  last_page?: number
  per_page?: number
  total?: number
  next_cursor?: string | null
}

function getGameboostEncryptionKey(): Buffer {
  const secret =
    process.env.BETTER_AUTH_SECRET ||
    process.env.WEBHOOK_SECRET ||
    process.env.DATABASE_URL ||
    "ledger-gameboost-secret"
  return crypto.createHash("sha256").update(secret).digest()
}

export function normalizeGameboostApiKey(rawKey?: string | null): string {
  if (typeof rawKey !== "string") return ""
  return rawKey.trim().replace(/^Bearer\s+/i, "").trim()
}

export function maskGameboostApiKey(rawKey?: string | null): string {
  const clean = normalizeGameboostApiKey(rawKey)
  if (!clean) return ""
  if (clean.length <= 8) {
    return `${"*".repeat(Math.max(2, clean.length - 2))}${clean.slice(-2)}`
  }
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`
}

export function encryptGameboostApiKey(plainKey: string): string {
  const clean = normalizeGameboostApiKey(plainKey)
  if (!clean) {
    throw new Error("GameBoost API key cannot be empty.")
  }
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", getGameboostEncryptionKey(), iv)
  const ct = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`
}

export function decryptGameboostApiKey(encoded: string): string {
  const parts = String(encoded || "").split(":")
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Stored GameBoost API key format is invalid.")
  }
  const iv = Buffer.from(parts[1], "base64")
  const tag = Buffer.from(parts[2], "base64")
  const ct = Buffer.from(parts[3], "base64")
  const decipher = crypto.createDecipheriv("aes-256-gcm", getGameboostEncryptionKey(), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8")
}

export async function getGameboostApiKey(): Promise<{
  key: string
  source: "settings" | "env"
  hint: string
} | null> {
  await ensureBotSchema()
  const rows = await db
    .select({
      gameboostApiKeyEnc: botSettings.gameboostApiKeyEnc,
      gameboostApiKeyHint: botSettings.gameboostApiKeyHint,
    })
    .from(botSettings)
    .where(eq(botSettings.id, 1))
    .limit(1)

  const row = rows[0]
  if (row?.gameboostApiKeyEnc?.trim()) {
    try {
      const decrypted = decryptGameboostApiKey(row.gameboostApiKeyEnc.trim())
      if (decrypted) {
        return {
          key: decrypted,
          source: "settings",
          hint: row.gameboostApiKeyHint?.trim() || maskGameboostApiKey(decrypted),
        }
      }
    } catch {
      // Ignore corrupt key and check env fallback
    }
  }

  const envKey = normalizeGameboostApiKey(process.env.GAMEBOOST_API_KEY)
  if (envKey) {
    return {
      key: envKey,
      source: "env",
      hint: "Environment variable",
    }
  }

  return null
}

export async function getGameboostApiStatus(): Promise<{
  configured: boolean
  source: "settings" | "env" | null
  hint: string | null
}> {
  await ensureBotSchema()
  const rows = await db
    .select({
      gameboostApiKeyEnc: botSettings.gameboostApiKeyEnc,
      gameboostApiKeyHint: botSettings.gameboostApiKeyHint,
    })
    .from(botSettings)
    .where(eq(botSettings.id, 1))
    .limit(1)

  const row = rows[0]
  if (row?.gameboostApiKeyEnc?.trim()) {
    return {
      configured: true,
      source: "settings",
      hint: row.gameboostApiKeyHint?.trim() || null,
    }
  }

  if (normalizeGameboostApiKey(process.env.GAMEBOOST_API_KEY)) {
    return {
      configured: true,
      source: "env",
      hint: "Environment variable",
    }
  }

  return {
    configured: false,
    source: null,
    hint: null,
  }
}

export async function saveGameboostApiKey(plainKey: string): Promise<{ hint: string }> {
  await ensureBotSchema()
  const clean = normalizeGameboostApiKey(plainKey)
  if (!clean) {
    throw new Error("GameBoost API key is required.")
  }
  const encrypted = encryptGameboostApiKey(clean)
  const hint = maskGameboostApiKey(clean)
  const now = new Date()

  await db
    .insert(botSettings)
    .values({
      id: 1,
      gameboostApiKeyEnc: encrypted,
      gameboostApiKeyHint: hint,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: botSettings.id,
      set: {
        gameboostApiKeyEnc: encrypted,
        gameboostApiKeyHint: hint,
        updatedAt: now,
      },
    })

  return { hint }
}

export async function deleteGameboostApiKey(): Promise<void> {
  await ensureBotSchema()
  const now = new Date()
  await db
    .insert(botSettings)
    .values({
      id: 1,
      gameboostApiKeyEnc: null,
      gameboostApiKeyHint: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: botSettings.id,
      set: {
        gameboostApiKeyEnc: null,
        gameboostApiKeyHint: null,
        updatedAt: now,
      },
    })
}

function extractV2ErrorMessage(data: unknown, rawText: string, status: number): string {
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>
    if (typeof rec.message === "string" && rec.message.trim()) {
      return rec.message.trim()
    }
    if (typeof rec.error === "string" && rec.error.trim()) {
      return rec.error.trim()
    }
    if (rec.errors && typeof rec.errors === "object") {
      const firstErr = Object.values(rec.errors as Record<string, unknown>)
        .flat()
        .find((v) => typeof v === "string" && v.trim())
      if (typeof firstErr === "string") return firstErr.trim()
    }
  }
  const trimmed = rawText.trim()
  if (/<!doctype html|<html/i.test(trimmed)) {
    return status === 403
      ? "GameBoost v2 API returned Cloudflare 403 challenge."
      : `GameBoost v2 API returned unexpected HTML (HTTP ${status}).`
  }
  if (trimmed && trimmed.length <= 240) {
    return `${trimmed} (HTTP ${status})`
  }
  if (status === 401) {
    return "GameBoost v2 API key rejected (401 Unauthorized). Check your API token in Settings."
  }
  if (status === 403) {
    return "GameBoost v2 API forbidden (403). Check API token permissions in Settings."
  }
  return `GameBoost v2 API request failed (HTTP ${status}).`
}

function gameboostV2OrderPath(orderRef: string | number): string {
  const { kind, id } = parseGameboostOrderRef(orderRef)
  return `/v2/${kind}-orders/${encodeURIComponent(id)}`
}

/** Tags item orders with their "item-" ref so every later lookup reaches the right endpoint. */
function withGameboostOrderRef(
  kind: GameboostOrderKind,
  order: GameboostV2CurrencyOrder,
): GameboostV2CurrencyOrder {
  return kind === "item" ? { ...order, id: toGameboostOrderRef("item", order.id) } : order
}

/** Accepts both documented spellings: "item_order" (conversations) and "ItemOrder" (payments). */
function gameboostOrderKindFromType(orderType: unknown): GameboostOrderKind | "other" | null {
  if (typeof orderType !== "string" || !orderType.trim()) return null
  const compact = orderType.toLowerCase().replace(/[^a-z]/g, "")
  if (compact.endsWith("currencyorder")) return "currency"
  if (compact.endsWith("itemorder")) return "item"
  return "other"
}

async function gameboostV2Request<T>(
  apiKey: string,
  path: string,
  init?: {
    method?: string
    body?: unknown
    fetchImpl?: typeof fetch
  },
): Promise<
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string; data?: unknown; retryAfterSec?: number }
> {
  const cleanKey = normalizeGameboostApiKey(apiKey)
  if (!cleanKey) {
    return { ok: false, status: 401, error: "GameBoost v2 API key is missing." }
  }

  const doFetch = init?.fetchImpl ?? fetch
  const method = (init?.method || "GET").toUpperCase()
  const hasBody = init?.body !== undefined
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${cleanKey}`,
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
  }

  let response: Response
  try {
    response = await doFetch(`${GAMEBOOST_V2_API_BASE}${path}`, {
      method,
      headers,
      body: hasBody ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    })
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : "Failed to connect to api.gameboost.com.",
    }
  }

  const rawText = await response.text().catch(() => "")
  let parsed: unknown = null
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: extractV2ErrorMessage(parsed, rawText, response.status),
      data: parsed,
      ...(response.status === 429 ? { retryAfterSec: Number(response.headers.get("retry-after")) || 60 } : {}),
    }
  }

  return {
    ok: true,
    status: response.status,
    data: (parsed ?? ({} as T)) as T,
  }
}

export async function verifyGameboostApiKey(
  apiKey: string,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; totalOrders?: number } | { ok: false; status: number; error: string }> {
  const res = await fetchGameboostV2CurrencyOrders(apiKey, {
    perPage: 1,
    fetchImpl,
  })
  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }
  return {
    ok: true,
    totalOrders: typeof res.meta?.total === "number" ? res.meta.total : res.orders.length,
  }
}

export async function fetchGameboostV2CurrencyOrders(
  apiKey: string,
  opts?: {
    kind?: GameboostOrderKind
    status?: GameboostV2CurrencyOrderStatus
    page?: number
    perPage?: number
    sort?: string
    fetchImpl?: typeof fetch
  },
): Promise<
  | { ok: true; orders: GameboostV2CurrencyOrder[]; meta?: GameboostV2PaginationMeta }
  | { ok: false; status: number; error: string }
> {
  const params = new URLSearchParams()
  if (opts?.status) params.set("filter[status]", opts.status)
  if (opts?.page && opts.page > 0) params.set("page", String(Math.floor(opts.page)))
  if (opts?.perPage && opts.perPage > 0) {
    params.set("per_page", String(Math.min(50, Math.max(1, Math.floor(opts.perPage)))))
  }
  if (opts?.sort?.trim()) params.set("sort", opts.sort.trim())
  const qs = params.toString()
  const kind = opts?.kind ?? "currency"
  const path = qs ? `/v2/${kind}-orders?${qs}` : `/v2/${kind}-orders`

  const res = await gameboostV2Request<{
    data?: GameboostV2CurrencyOrder[]
    meta?: GameboostV2PaginationMeta
  }>(apiKey, path, { method: "GET", fetchImpl: opts?.fetchImpl })

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }

  return {
    ok: true,
    orders: Array.isArray(res.data?.data)
      ? res.data.data.map((order) => withGameboostOrderRef(kind, order))
      : [],
    meta: res.data?.meta,
  }
}

export async function fetchGameboostV2CurrencyOrder(
  apiKey: string,
  orderId: string | number,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; order: GameboostV2CurrencyOrder } | { ok: false; status: number; error: string }> {
  const cleanId = normalizeGameboostOrderId(orderId)
  if (!cleanId) {
    return { ok: false, status: 400, error: "GameBoost order ID is required." }
  }
  const res = await gameboostV2Request<{ data?: GameboostV2CurrencyOrder }>(
    apiKey,
    gameboostV2OrderPath(cleanId),
    { method: "GET", fetchImpl },
  )
  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }
  const order = res.data?.data
  if (!order || typeof order !== "object") {
    return { ok: false, status: 404, error: `GameBoost order #${cleanId} returned no data.` }
  }
  return { ok: true, order: withGameboostOrderRef(parseGameboostOrderRef(cleanId).kind, order) }
}

/**
 * Finds the order behind a hand-entered number, which may be a currency or an item order.
 * The V-Bucks amount rules out an unrelated order that happens to share the number.
 */
export async function findGameboostV2OrderByNumber(
  apiKey: string,
  orderNumber: string | number,
  expectedVbucks?: number | null,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; order: GameboostV2CurrencyOrder } | { ok: false; status: number; error: string }> {
  const results = await Promise.all(
    (["currency", "item"] as const).map((kind) =>
      fetchGameboostV2CurrencyOrder(apiKey, toGameboostOrderRef(kind, orderNumber), fetchImpl),
    ),
  )
  const failure = results.find((res) => !res.ok && res.status !== 404)
  if (failure && !failure.ok) return failure

  const found = results.flatMap((res) => (res.ok ? [res.order] : []))
  const { id } = parseGameboostOrderRef(orderNumber)
  if (found.length === 0) {
    return {
      ok: false,
      status: 404,
      error: `GameBoost has no currency or item order #${id} on this account.`,
    }
  }
  const matching = found.filter((order) => {
    const vbucks = parseVbucksAmount(buildGameboostV2OrderTitle(order))
    return !expectedVbucks || !vbucks || vbucks === expectedVbucks
  })
  if (matching.length !== 1) {
    return {
      ok: false,
      status: 409,
      error:
        matching.length === 0
          ? `GameBoost order #${id} is for a different V-Bucks amount than this entry.`
          : `GameBoost has both a currency and an item order #${id}. Use "gb:${id}" or "gb:item-${id}" as the order ID.`,
    }
  }
  return { ok: true, order: matching[0] }
}

export async function completeGameboostV2CurrencyOrder(
  apiKey: string,
  orderId: string | number,
  fetchImpl?: typeof fetch,
): Promise<
  | { ok: true; order: GameboostV2CurrencyOrder | null; message: string | null }
  | { ok: false; status: number; error: string }
> {
  const cleanId = normalizeGameboostOrderId(orderId)
  if (!cleanId) {
    return { ok: false, status: 400, error: "GameBoost order ID is required." }
  }
  // OpenAPI spec: POST /v2/{currency,item}-orders/{id}/complete takes NO request body.
  const res = await gameboostV2Request<{
    action?: string
    message?: string
    data?: GameboostV2CurrencyOrder
  }>(apiKey, `${gameboostV2OrderPath(cleanId)}/complete`, {
    method: "POST",
    body: undefined,
    fetchImpl,
  })

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }

  return {
    ok: true,
    order: res.data?.data
      ? withGameboostOrderRef(parseGameboostOrderRef(cleanId).kind, res.data.data)
      : null,
    message: typeof res.data?.message === "string" ? res.data.message : null,
  }
}

export async function sendGameboostV2CurrencyOrderMessage(
  apiKey: string,
  orderId: string | number,
  message: string,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; message: string | null; data?: unknown } | { ok: false; status: number; error: string }> {
  const cleanId = normalizeGameboostOrderId(orderId)
  const cleanMsg = message.trim()
  if (!cleanId || !cleanMsg) {
    return { ok: false, status: 400, error: "Order ID and message are required." }
  }

  const res = await gameboostV2Request<{ message?: string; data?: unknown }>(
    apiKey,
    `${gameboostV2OrderPath(cleanId)}/messages`,
    {
      method: "POST",
      body: { message: cleanMsg },
      fetchImpl,
    },
  )

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }

  return {
    ok: true,
    message: typeof res.data?.message === "string" ? res.data.message : null,
    data: res.data?.data,
  }
}

export async function fetchGameboostV2CurrencyOrderMessages(
  apiKey: string,
  orderId: string | number,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; messages: GameboostV2Message[] } | { ok: false; status: number; error: string }> {
  const cleanId = normalizeGameboostOrderId(orderId)
  if (!cleanId) {
    return { ok: false, status: 400, error: "GameBoost order ID is required." }
  }
  const res = await gameboostV2Request<{
    data?: GameboostV2Message[]
    message?: string
  }>(apiKey, `${gameboostV2OrderPath(cleanId)}/messages`, {
    method: "GET",
    fetchImpl,
  })
  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }
  return {
    ok: true,
    messages: Array.isArray(res.data?.data) ? res.data.data : [],
  }
}

export async function fetchGameboostV2Conversations(
  apiKey: string,
  opts?: { limit?: number; cursor?: string; fetchImpl?: typeof fetch },
): Promise<
  | {
      ok: true
      conversations: GameboostV2Conversation[]
      conversationsByOrderId: Map<string, string>
      nextCursor: string | null
    }
  | { ok: false; status: number; error: string }
> {
  const params = new URLSearchParams()
  if (opts?.limit && opts.limit > 0) {
    params.set("limit", String(Math.min(50, Math.max(1, Math.floor(opts.limit)))))
  }
  if (opts?.cursor?.trim()) params.set("cursor", opts.cursor.trim())
  const qs = params.toString()
  const path = qs ? `/v2/conversations?${qs}` : "/v2/conversations"

  const res = await gameboostV2Request<{
    data?: GameboostV2Conversation[]
    meta?: GameboostV2PaginationMeta
    links?: { next?: string | null }
  }>(apiKey, path, { method: "GET", fetchImpl: opts?.fetchImpl })

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }

  const list = Array.isArray(res.data?.data) ? res.data.data : []
  const conversationsByOrderId = new Map<string, string>()
  for (const conv of list) {
    const convId = sanitizePlatformChatId(typeof conv.id === "string" ? conv.id : null)
    const kind = gameboostOrderKindFromType(conv.order_type) ?? "currency"
    if (kind === "other") continue
    const orderId = toGameboostOrderRef(kind, conv.order_id)
    if (convId && orderId) {
      conversationsByOrderId.set(orderId, convId)
    }
  }

  const nextCursor =
    typeof res.data?.meta?.next_cursor === "string" && res.data.meta.next_cursor.trim()
      ? res.data.meta.next_cursor.trim()
      : null

  return {
    ok: true,
    conversations: list,
    conversationsByOrderId,
    nextCursor,
  }
}

export async function fetchGameboostV2CurrencySalePayments(
  apiKey: string,
  opts?: { kind?: GameboostOrderKind; page?: number; perPage?: number; fetchImpl?: typeof fetch },
): Promise<
  | {
      ok: true
      payments: GameboostV2Payment[]
      paymentsByOrderId: Map<string, { amountUsd: number; amountEur: number }>
      meta?: GameboostV2PaginationMeta
    }
  | { ok: false; status: number; error: string }
> {
  const params = new URLSearchParams()
  const kind = opts?.kind ?? "currency"
  params.set("filter[type]", `${kind}_sale`)
  if (opts?.page && opts.page > 0) params.set("page", String(Math.floor(opts.page)))
  params.set("per_page", String(Math.min(50, Math.max(1, Math.floor(opts?.perPage ?? 50)))))

  const res = await gameboostV2Request<{
    data?: GameboostV2Payment[]
    meta?: GameboostV2PaginationMeta
  }>(apiKey, `/v2/payments?${params.toString()}`, {
    method: "GET",
    fetchImpl: opts?.fetchImpl,
  })

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error }
  }

  const payments = Array.isArray(res.data?.data) ? res.data.data : []
  const paymentsByOrderId = new Map<string, { amountUsd: number; amountEur: number }>()
  for (const p of payments) {
    if ((gameboostOrderKindFromType(p.order_type) ?? kind) !== kind) continue
    const orderId = toGameboostOrderRef(kind, p.order_id)
    if (!orderId) continue
    const amountUsd = Number(p.amount_usd ?? 0)
    const amountEur = Number(p.amount_eur ?? 0)
    const prev = paymentsByOrderId.get(orderId) ?? { amountUsd: 0, amountEur: 0 }
    paymentsByOrderId.set(orderId, {
      amountUsd: Number((prev.amountUsd + (Number.isFinite(amountUsd) ? amountUsd : 0)).toFixed(2)),
      amountEur: Number((prev.amountEur + (Number.isFinite(amountEur) ? amountEur : 0)).toFixed(2)),
    })
  }

  return {
    ok: true,
    payments,
    paymentsByOrderId,
    meta: res.data?.meta,
  }
}

export function buildGameboostV2OrderTitle(order: GameboostV2CurrencyOrder): string {
  const direct =
    (typeof order.title === "string" && order.title.trim()) ||
    (typeof order.offer?.title === "string" && order.offer.title.trim()) ||
    (typeof order.offer?.name === "string" && order.offer.name.trim()) ||
    (typeof order.name === "string" && order.name.trim()) ||
    ""
  if (direct) return direct

  const currencyLabel =
    (typeof order.currency_name === "string" && order.currency_name.trim()) ||
    (typeof order.currency === "string" && order.currency.trim()) ||
    (order.currency && typeof order.currency === "object" && typeof order.currency.name === "string"
      ? order.currency.name.trim()
      : "") ||
    ""
  const qty = Number(order.currency_amount ?? order.amount ?? order.quantity ?? 0)
  const gameName = typeof order.game?.name === "string" ? order.game.name.trim() : ""

  if (Number.isFinite(qty) && qty > 0 && currencyLabel) {
    return gameName ? `${gameName} · ${qty.toLocaleString("en-US")} ${currencyLabel}` : `${qty.toLocaleString("en-US")} ${currencyLabel}`
  }
  if (typeof order.description === "string" && order.description.trim()) {
    return order.description.trim().slice(0, 120)
  }
  return "GameBoost Order"
}

export type NormalizedGameboostV2Order = {
  externalOrderId: string
  numericOrderId: string
  title: string
  amountUsd: number
  amountIsGrossOnly: boolean
  currency: string
  statusRaw: string
  ledgerStatus: string
  buyerUsername: string | null
  buyerExternalId: string | null
  sellerId: string | null
  chatId: string | null
  waitingSince: string
  date: string
  raw: GameboostV2CurrencyOrder
}

export function normalizeGameboostV2OrderForLedger(
  order: GameboostV2CurrencyOrder,
  opts?: {
    payment?: { amountUsd?: number; amountEur?: number } | null
    conversationId?: string | null
    eurToUsdRate?: number | null
  },
): NormalizedGameboostV2Order | null {
  const numericOrderId = normalizeGameboostOrderId(order.id)
  if (!numericOrderId) return null
  const externalOrderId = formatGameboostExternalOrderId(numericOrderId)

  const rate =
    opts?.eurToUsdRate && Number.isFinite(opts.eurToUsdRate) && opts.eurToUsdRate > 0
      ? opts.eurToUsdRate
      : 1

  const netUsd = Number(opts?.payment?.amountUsd ?? 0)
  const netEur = Number(opts?.payment?.amountEur ?? 0)
  const grossUsd = Number(order.price_usd ?? 0)
  const grossEur = Number(order.price_eur ?? 0)

  let amountUsd = 0
  let amountIsGrossOnly = true
  let currency = "USD"

  if (Number.isFinite(netUsd) && netUsd > 0) {
    amountUsd = netUsd
    amountIsGrossOnly = false
    currency = "USD"
  } else if (Number.isFinite(netEur) && netEur > 0) {
    amountUsd = rate !== 1 ? netEur * rate : netEur
    amountIsGrossOnly = false
    currency = rate !== 1 ? "USD" : "EUR"
  } else if (Number.isFinite(grossUsd) && grossUsd > 0) {
    amountUsd = grossUsd
    amountIsGrossOnly = true
    currency = "USD"
  } else if (Number.isFinite(grossEur) && grossEur > 0) {
    amountUsd = rate !== 1 ? grossEur * rate : grossEur
    amountIsGrossOnly = true
    currency = rate !== 1 ? "USD" : "EUR"
  }

  const created = parseGameboostTimestamp(order.created_at)
  const statusRaw = typeof order.status === "string" && order.status.trim() ? order.status.trim() : "in_delivery"
  const mappedStatus = mapGameboostStatus(statusRaw)

  const buyerUsername =
    (typeof order.buyer?.username === "string" && order.buyer.username.trim()) ||
    (typeof order.buyer?.name === "string" && order.buyer.name.trim()) ||
    null
  const buyerExternalId =
    order.buyer?.id !== undefined && order.buyer?.id !== null && String(order.buyer.id).trim()
      ? String(order.buyer.id).trim()
      : null
  const sellerId =
    order.seller?.id !== undefined && order.seller?.id !== null && String(order.seller.id).trim()
      ? String(order.seller.id).trim()
      : null

  return {
    externalOrderId,
    numericOrderId,
    title: buildGameboostV2OrderTitle(order),
    amountUsd: Number(Math.max(0, amountUsd).toFixed(2)),
    amountIsGrossOnly,
    currency,
    statusRaw,
    ledgerStatus: mappedStatus.ledgerStatus,
    buyerUsername,
    buyerExternalId,
    sellerId,
    chatId: sanitizePlatformChatId(opts?.conversationId),
    waitingSince: created.toISOString(),
    date: created.toISOString().slice(0, 10),
    raw: order,
  }
}

/** Shape shared by our own offers and competing ones. Prices are per unit, always stored in EUR. */
export type GameboostV2CurrencyOffer = {
  id: number | string
  title?: string | null
  status?: string | null
  game?: { id?: number | string | null; name?: string | null } | null
  currency_unit?: { slug?: string | null; name?: string | null } | null
  seller?: { id?: number | string | null; username?: string | null } | null
  stock?: number | string | null
  min_quantity?: number | string | null
  delivery_method?: string | null
  delivery_time?: { format?: string | null } | null
  description?: string | null
  /** Documented as text, but read with readGameboostOfferPrice because other shapes have been seen. */
  price_eur?: unknown
  price_usd?: unknown
  price?: unknown
}

function readMoney(value: unknown): number | null {
  if (typeof value === "number" || typeof value === "string") {
    const n = Number(String(value).replace(/[^\d.,-]/g, "").replace(/,(?=\d{3}(\D|$))/g, "").replace(",", "."))
    return Number.isFinite(n) && n > 0 ? n : null
  }
  if (!value || typeof value !== "object") return null
  const money = value as Record<string, unknown>
  return readMoney(money.value) ?? readMoney(money.format) ?? readMoney(money.formatted) ?? readMoney(money.amount)
}

export function readGameboostOfferPrice(offer: GameboostV2CurrencyOffer, currency: "eur" | "usd"): number | null {
  return readMoney(offer[`price_${currency}`]) ?? (currency === "eur" ? readMoney(offer.price) : null)
}

export type GameboostV2Failure = { ok: false; status: number; error: string; data?: unknown; retryAfterSec?: number }

/** Every offer on the account, in any status. Fails as a whole if one page fails, so a partial list is never taken for the full one. */
export async function fetchGameboostV2OwnOffers(
  apiKey: string,
): Promise<{ ok: true; offers: GameboostV2CurrencyOffer[] } | GameboostV2Failure> {
  const offers = new Map<string, GameboostV2CurrencyOffer>()
  for (let page = 1; page <= 20; page += 1) {
    const params = new URLSearchParams({ sort: "id", per_page: "50", page: String(page) })
    const res = await gameboostV2Request<{ data?: GameboostV2CurrencyOffer[]; meta?: GameboostV2PaginationMeta }>(
      apiKey,
      `/v2/currency-offers?${params}`,
    )
    if (!res.ok) return res
    if (!Array.isArray(res.data?.data)) return { ok: false, status: 502, error: "GameBoost sent an unexpected offer list." }
    for (const offer of res.data.data) offers.set(String(offer.id), offer)
    if (res.data.data.length === 0 || page >= Number(res.data.meta?.last_page ?? 1)) break
  }
  return { ok: true, offers: [...offers.values()] }
}

export async function fetchGameboostV2CompetingOffers(
  apiKey: string,
  offerId: string,
): Promise<{ ok: true; offers: GameboostV2CurrencyOffer[] } | GameboostV2Failure> {
  const res = await gameboostV2Request<{ data?: GameboostV2CurrencyOffer[] }>(
    apiKey,
    `/v2/currency-offers/${encodeURIComponent(offerId)}/other-offers`,
  )
  if (!res.ok) return res
  if (!Array.isArray(res.data?.data)) return { ok: false, status: 502, error: "GameBoost sent an unexpected list of rivals." }
  return { ok: true, offers: res.data.data }
}

export async function updateGameboostV2OfferPrice(
  apiKey: string,
  offerId: string,
  priceEur: number,
): Promise<{ ok: true; offer: GameboostV2CurrencyOffer | null } | GameboostV2Failure> {
  const res = await gameboostV2Request<{ data?: GameboostV2CurrencyOffer }>(
    apiKey,
    `/v2/currency-offers/${encodeURIComponent(offerId)}`,
    { method: "PATCH", body: { price: Number(priceEur.toFixed(6)), currency: "EUR" } },
  )
  return res.ok ? { ok: true, offer: res.data?.data ?? null } : res
}
