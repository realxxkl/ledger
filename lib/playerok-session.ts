import { desc, eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { playerokSession } from "@/lib/db/schema"

export const DEFAULT_PLAYEROK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"

export type PlayerokSessionRecord = {
  id: number
  cookies: string
  ordersQuery: string | null
  ordersVariables: string | null
  userAgent: string | null
  updatedAt: Date
  refreshAttempted?: boolean
}

export type PlayerokFetchInit = RequestInit & {
  skipAutoRefresh?: boolean
  retryBodyFactory?: () => BodyInit | null | undefined
}

export function parseCookieHeader(cookieString: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const part of cookieString.split(";")) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf("=")
    if (eqIdx <= 0) continue
    const name = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!name || !value) continue
    map.set(name, value)
  }
  return map
}

export function serializeCookieMap(map: ReadonlyMap<string, string>): string {
  return Array.from(map.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

export function normalizeCookieString(cookieString: string): string {
  return serializeCookieMap(parseCookieHeader(cookieString))
}

function getSetCookieLines(response: Response): string[] {
  const headersWithGetSetCookie = response.headers as Headers & {
    getSetCookie?: () => string[]
  }
  if (typeof headersWithGetSetCookie.getSetCookie === "function") {
    return headersWithGetSetCookie.getSetCookie()
  }
  const combined = response.headers.get("set-cookie")
  if (!combined) return []
  return combined.split(/,(?=[^;,=\s]+=[^;,]+)/g).map((item) => item.trim()).filter(Boolean)
}

export function mergeSetCookieHeaders(
  currentCookieString: string,
  response: Response,
): { cookies: string; changed: boolean } {
  const cookieMap = parseCookieHeader(currentCookieString)
  const setCookieLines = getSetCookieLines(response)
  if (setCookieLines.length === 0) {
    return { cookies: serializeCookieMap(cookieMap), changed: false }
  }

  let changed = false
  const nowMs = Date.now()

  for (const line of setCookieLines) {
    const parts = line
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
    if (parts.length === 0) continue

    const nameVal = parts[0]
    const eqIdx = nameVal.indexOf("=")
    if (eqIdx <= 0) continue
    const name = nameVal.slice(0, eqIdx).trim()
    const value = nameVal.slice(eqIdx + 1).trim()
    if (!name || !value) continue

    let skipCookie = false
    for (const attr of parts.slice(1)) {
      const attrEq = attr.indexOf("=")
      const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase()
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : ""

      if (attrName === "domain" && attrVal) {
        const normalizedDomain = attrVal.replace(/^\.+/, "").toLowerCase()
        if (normalizedDomain !== "playerok.com" && !normalizedDomain.endsWith(".playerok.com")) {
          skipCookie = true
          break
        }
      } else if (attrName === "max-age" && attrVal) {
        const maxAgeSec = Number(attrVal)
        if (Number.isFinite(maxAgeSec) && maxAgeSec <= 0) {
          skipCookie = true
          break
        }
      } else if (attrName === "expires" && attrVal) {
        const expiresMs = Date.parse(attrVal)
        if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
          skipCookie = true
          break
        }
      }
    }

    if (skipCookie) continue
    if (cookieMap.get(name) !== value) {
      cookieMap.set(name, value)
      changed = true
    }
  }

  return {
    cookies: serializeCookieMap(cookieMap),
    changed,
  }
}

export function isPlayerokGraphqlAuthError(
  errors?: Array<{ message?: string; extensions?: { code?: string } | null }> | null,
): boolean {
  if (!Array.isArray(errors) || errors.length === 0) return false
  return errors.some((err) => {
    const code = typeof err?.extensions?.code === "string" ? err.extensions.code : ""
    const message = typeof err?.message === "string" ? err.message : ""
    return (
      /unauthenticated|unauthorized|forbidden|token/i.test(code) ||
      /unauthenticated|unauthorized|not authorized|invalid token|token expired|jwt|не авториз|авторизац/i.test(
        message,
      )
    )
  })
}

export async function getLatestPlayerokSession(): Promise<PlayerokSessionRecord | null> {
  await ensureOrderTrackingSchema()
  const rows = await db
    .select({
      id: playerokSession.id,
      cookies: playerokSession.cookies,
      ordersQuery: playerokSession.ordersQuery,
      ordersVariables: playerokSession.ordersVariables,
      userAgent: playerokSession.userAgent,
      updatedAt: playerokSession.updatedAt,
    })
    .from(playerokSession)
    .orderBy(desc(playerokSession.updatedAt))
    .limit(1)

  const row = rows[0]
  const rawCookies = row?.cookies?.trim()
  if (!row || !rawCookies) return null

  return {
    id: row.id,
    cookies: normalizeCookieString(rawCookies),
    ordersQuery: row.ordersQuery ?? null,
    ordersVariables: row.ordersVariables ?? null,
    userAgent: row.userAgent?.trim() || null,
    updatedAt: row.updatedAt,
  }
}

export async function persistPlayerokCookies(sessionId: number, cookies: string): Promise<void> {
  try {
    await db
      .update(playerokSession)
      .set({ cookies, updatedAt: new Date() })
      .where(eq(playerokSession.id, sessionId))
  } catch (err) {
    console.warn("[Playerok Session] Failed to persist updated cookies:", err)
  }
}

export async function applyResponseSetCookies(
  session: PlayerokSessionRecord,
  response: Response,
): Promise<boolean> {
  const merged = mergeSetCookieHeaders(session.cookies, response)
  if (!merged.changed) return false
  session.cookies = merged.cookies
  session.updatedAt = new Date()
  await persistPlayerokCookies(session.id, merged.cookies)
  return true
}

export async function refreshPlayerokSessionCookies(
  session: PlayerokSessionRecord,
): Promise<boolean> {
  if (session.refreshAttempted) return false
  session.refreshAttempted = true

  let refreshed = false

  async function tryRefreshGet(targetUrl: string): Promise<Response | null> {
    try {
      const resp = await fetch(targetUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          Cookie: session.cookies,
          "User-Agent": session.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          Referer: "https://playerok.com/",
        },
        cache: "no-store",
      })
      if (await applyResponseSetCookies(session, resp)) {
        refreshed = true
      }
      return resp
    } catch {
      return null
    }
  }

  const chatsResp = await tryRefreshGet("https://playerok.com/chats")
  if (chatsResp && chatsResp.status >= 300 && chatsResp.status < 400) {
    const location = chatsResp.headers.get("location")
    if (location) {
      try {
        const nextUrl = new URL(location, "https://playerok.com/chats")
        if (nextUrl.origin === "https://playerok.com") {
          await tryRefreshGet(nextUrl.toString())
        }
      } catch {
        // Ignore malformed redirect location header.
      }
    }
  }

  if (!refreshed) {
    await tryRefreshGet("https://playerok.com/")
  }

  return refreshed
}

/**
 * Executes a server-side PlayerOK HTTP request using the session's live cookies and User-Agent,
 * persists any Set-Cookie rotation back to Postgres, and attempts one silent refresh on 401.
 */
export async function playerokFetch(
  session: PlayerokSessionRecord,
  url: string,
  init?: PlayerokFetchInit,
): Promise<Response> {
  const { skipAutoRefresh, retryBodyFactory, ...fetchInit } = init ?? {}
  const headers = new Headers(fetchInit.headers)
  if (session.cookies) headers.set("Cookie", session.cookies)
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", session.userAgent || DEFAULT_PLAYEROK_USER_AGENT)
  }

  const response = await fetch(url, {
    ...fetchInit,
    headers,
    cache: "no-store",
  })
  await applyResponseSetCookies(session, response)

  if (response.status === 401 && !skipAutoRefresh && !session.refreshAttempted) {
    const refreshed = await refreshPlayerokSessionCookies(session)
    if (refreshed) {
      const retryHeaders = new Headers(fetchInit.headers)
      if (session.cookies) retryHeaders.set("Cookie", session.cookies)
      if (!retryHeaders.has("User-Agent")) {
        retryHeaders.set("User-Agent", session.userAgent || DEFAULT_PLAYEROK_USER_AGENT)
      }
      const retryResp = await fetch(url, {
        ...fetchInit,
        headers: retryHeaders,
        body: retryBodyFactory ? retryBodyFactory() : fetchInit.body,
        cache: "no-store",
      })
      await applyResponseSetCookies(session, retryResp)
      return retryResp
    }
  }

  return response
}
