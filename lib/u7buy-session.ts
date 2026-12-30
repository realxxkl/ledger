import { desc, eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { u7buySession } from "@/lib/db/schema"

export const U7BUY_API_BASE = "https://www.u7buy.com/prod-api"
export const U7BUY_DEFAULT_CLIENT_ID = "94f670c954182e9c30535fa9cad35983"
export const U7BUY_TALKJS_APP_ID = "U87CBGdq"
export const DEFAULT_U7BUY_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"

export type U7buySessionRecord = {
  id: number
  accessToken: string
  refreshToken: string | null
  cookies: string | null
  clientId: string
  sellerId: string | null
  sellerChatUid: string | null
  talkjsToken: string | null
  talkjsTokenExp: number | null
  userAgent: string | null
  updatedAt: Date
}

export function decodeJwtExp(token?: string | null): number | null {
  if (!token || typeof token !== "string") return null
  const clean = token.replace(/^u7buy_/i, "").trim()
  const parts = clean.split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as {
      exp?: unknown
    }
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp : null
  } catch {
    return null
  }
}

export function isTalkjsTokenUsable(session: Pick<U7buySessionRecord, "talkjsToken" | "talkjsTokenExp"> | null): boolean {
  if (!session?.talkjsToken?.trim()) return false
  const exp = session.talkjsTokenExp ?? decodeJwtExp(session.talkjsToken)
  if (!exp) return true
  const expMs = exp < 1e12 ? exp * 1000 : exp
  return expMs > Date.now() + 30_000
}

export function cleanAccessToken(raw?: string | null): string {
  if (typeof raw !== "string") return ""
  return raw.replace(/^Bearer\s+/i, "").trim()
}

export async function getLatestU7buySession(): Promise<U7buySessionRecord | null> {
  await ensureOrderTrackingSchema()
  const rows = await db
    .select()
    .from(u7buySession)
    .orderBy(desc(u7buySession.updatedAt), desc(u7buySession.id))
    .limit(1)

  const row = rows[0]
  if (!row || !row.accessToken?.trim()) return null
  const parsedExp = row.talkjsTokenExp ? Number(row.talkjsTokenExp) : decodeJwtExp(row.talkjsToken)
  return {
    id: row.id,
    accessToken: row.accessToken.trim(),
    refreshToken: row.refreshToken?.trim() || null,
    cookies: row.cookies?.trim() || null,
    clientId: row.clientId?.trim() || U7BUY_DEFAULT_CLIENT_ID,
    sellerId: row.sellerId?.trim() || null,
    sellerChatUid: row.sellerChatUid?.trim() || null,
    talkjsToken: row.talkjsToken?.trim() || null,
    talkjsTokenExp: parsedExp !== null && Number.isFinite(parsedExp) ? parsedExp : null,
    userAgent: row.userAgent?.trim() || null,
    updatedAt: row.updatedAt,
  }
}

export async function saveU7buySession(input: {
  accessToken?: string | null
  refreshToken?: string | null
  cookies?: string | null
  clientId?: string | null
  sellerId?: string | null
  sellerChatUid?: string | null
  talkjsToken?: string | null
  talkjsTokenExp?: number | string | null
  userAgent?: string | null
}): Promise<U7buySessionRecord | null> {
  await ensureOrderTrackingSchema()
  const existingRows = await db
    .select()
    .from(u7buySession)
    .orderBy(desc(u7buySession.updatedAt), desc(u7buySession.id))
    .limit(1)
  const existing = existingRows[0] ?? null

  const accessToken = cleanAccessToken(input.accessToken) || existing?.accessToken?.trim() || ""
  if (!accessToken) return null

  const nextTalkjsToken =
    typeof input.talkjsToken === "string" && input.talkjsToken.trim()
      ? input.talkjsToken.trim()
      : existing?.talkjsToken?.trim() || null
  const rawExp =
    input.talkjsTokenExp !== undefined && input.talkjsTokenExp !== null && String(input.talkjsTokenExp).trim()
      ? Number(input.talkjsTokenExp)
      : nextTalkjsToken
        ? decodeJwtExp(nextTalkjsToken)
        : null
  const nextTalkjsTokenExp =
    rawExp !== null && Number.isFinite(rawExp) && rawExp > 0
      ? String(Math.floor(rawExp))
      : existing?.talkjsTokenExp || null

  const patch = {
    accessToken,
    refreshToken:
      typeof input.refreshToken === "string" && input.refreshToken.trim()
        ? input.refreshToken.trim()
        : existing?.refreshToken || null,
    cookies:
      typeof input.cookies === "string" && input.cookies.trim()
        ? input.cookies.trim()
        : existing?.cookies || null,
    clientId:
      typeof input.clientId === "string" && input.clientId.trim()
        ? input.clientId.trim()
        : existing?.clientId || U7BUY_DEFAULT_CLIENT_ID,
    sellerId:
      typeof input.sellerId === "string" && input.sellerId.trim()
        ? input.sellerId.trim()
        : existing?.sellerId || null,
    sellerChatUid:
      typeof input.sellerChatUid === "string" && input.sellerChatUid.trim()
        ? input.sellerChatUid.trim()
        : existing?.sellerChatUid || null,
    talkjsToken: nextTalkjsToken,
    talkjsTokenExp: nextTalkjsTokenExp,
    userAgent:
      typeof input.userAgent === "string" && input.userAgent.trim()
        ? input.userAgent.trim()
        : existing?.userAgent || null,
    updatedAt: new Date(),
  }

  if (existing) {
    await db.update(u7buySession).set(patch).where(eq(u7buySession.id, existing.id))
  } else {
    await db.insert(u7buySession).values(patch)
  }

  return getLatestU7buySession()
}

export type U7buyApiResult<T = Record<string, unknown>> = {
  ok: boolean
  status: number
  code?: number
  data: T | null
  raw: Record<string, unknown> | null
  error: string | null
  authError: boolean
}

export async function u7buyApiFetch<T = Record<string, unknown>>(
  session: U7buySessionRecord,
  path: string,
  init?: RequestInit & { referer?: string },
): Promise<U7buyApiResult<T>> {
  const url = path.startsWith("http")
    ? path
    : `${U7BUY_API_BASE}${path.startsWith("/") ? path : `/${path}`}`

  const headers = new Headers(init?.headers)
  const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData
  if (!isFormData && init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json")
  }
  if (isFormData) {
    headers.delete("Content-Type")
  }
  headers.set("Authorization", `Bearer ${cleanAccessToken(session.accessToken)}`)
  headers.set("clientid", session.clientId || U7BUY_DEFAULT_CLIENT_ID)
  headers.set("Content-Language", "en")
  headers.set("Content-Currency", "USD")
  headers.set("Accept", "application/json, text/plain, */*")
  headers.set("Origin", "https://www.u7buy.com")
  headers.set("Referer", init?.referer || "https://www.u7buy.com/member/sold-order")
  headers.set("User-Agent", session.userAgent || DEFAULT_U7BUY_USER_AGENT)
  if (session.cookies) {
    headers.set("Cookie", session.cookies)
  }

  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      headers,
      cache: "no-store",
    })
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      raw: null,
      error: err instanceof Error ? err.message : "Network error reaching U7BUY",
      authError: false,
    }
  }

  const text = await response.text().catch(() => "")
  const trimmed = text.trim()
  const looksLikeHtml = trimmed.startsWith("<") || /cloudflare|attention required|just a moment/i.test(trimmed.slice(0, 400))

  if (response.status === 401 || response.status === 403 || looksLikeHtml) {
    return {
      ok: false,
      status: response.status,
      data: null,
      raw: null,
      error: looksLikeHtml
        ? `U7BUY session blocked by Cloudflare (${response.status}). Sync U7BUY in the extension and retry.`
        : `U7BUY session expired or unauthorized (${response.status}). Sync U7BUY in the extension and retry.`,
      authError: true,
    }
  }

  let parsed: Record<string, unknown> | null = null
  try {
    const json = text ? JSON.parse(text) : null
    if (json && typeof json === "object" && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>
    }
  } catch {
    return {
      ok: false,
      status: response.status,
      data: null,
      raw: null,
      error: `U7BUY returned non-JSON response (HTTP ${response.status}).`,
      authError: false,
    }
  }

  const apiCode = typeof parsed?.code === "number" ? parsed.code : undefined
  // Lists come back with code 0 or none at all, which U7BUY's own site also takes as success.
  if (!response.ok || (apiCode && apiCode !== 200)) {
    const msg =
      (typeof parsed?.msg === "string" && parsed.msg) ||
      (typeof parsed?.message === "string" && parsed.message) ||
      `U7BUY API error (HTTP ${response.status}${apiCode ? ` / code ${apiCode}` : ""})`
    const isAuthCode = apiCode === 401 || apiCode === 403 || /log ?in|token|unauth|expired|无效|过期|登录/i.test(msg)
    return {
      ok: false,
      status: response.status,
      code: apiCode,
      data: null,
      raw: parsed,
      // U7BUY puts the sign-in token itself in this message, so it is never passed on.
      error: isAuthCode ? "U7BUY no longer accepts this sign-in. Refresh the U7BUY page, sign in again if it asks, then press Sync U7BUY." : msg,
      authError: isAuthCode,
    }
  }

  // Lists keep their rows next to data, not inside it.
  const inner = parsed && "data" in parsed && !Array.isArray(parsed.rows) ? (parsed.data as T) : (parsed as unknown as T)
  return {
    ok: true,
    status: response.status,
    code: apiCode ?? 200,
    data: inner ?? null,
    raw: parsed,
    error: null,
    authError: false,
  }
}
