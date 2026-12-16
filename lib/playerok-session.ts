import { desc, eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { playerokSession } from "@/lib/db/schema"

export const DEFAULT_PLAYEROK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"

export const PLAYEROK_AUTH_REFRESH_URL = "https://sapi.playerok.com/auth/v1/auth/refresh"

const inFlightRefreshBySessionId = new Map<number, Promise<boolean>>()

export type PlayerokSessionRecord = {
  id: number
  cookies: string
  authCookies: string | null
  ordersQuery: string | null
  ordersVariables: string | null
  userAgent: string | null
  updatedAt: Date
  refreshAttempted?: boolean
}

export type PlayerokCookieSourceHost = "playerok.com" | "sapi.playerok.com"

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

function doesCookiePathMatch(cookiePath: string | null, requestPath: string): boolean {
  if (!cookiePath) return true
  const p = cookiePath.trim()
  if (!p || p === "/") return true
  if (requestPath === p) return true
  if (requestPath.startsWith(p)) {
    return p.endsWith("/") || requestPath[p.length] === "/"
  }
  return false
}

export function mergeScopedSetCookieHeaders(
  currentMainCookies: string,
  currentAuthCookies: string | null,
  response: Response,
  sourceHost: PlayerokCookieSourceHost = "playerok.com",
): {
  cookies: string
  authCookies: string | null
  mainChanged: boolean
  authChanged: boolean
} {
  const mainMap = parseCookieHeader(currentMainCookies)
  const authMap = parseCookieHeader(currentAuthCookies ?? currentMainCookies)
  const setCookieLines = getSetCookieLines(response)
  if (setCookieLines.length === 0) {
    return {
      cookies: serializeCookieMap(mainMap),
      authCookies: currentAuthCookies ? serializeCookieMap(authMap) : null,
      mainChanged: false,
      authChanged: false,
    }
  }

  let mainChanged = false
  let authChanged = false
  let explicitAuthUpdated = false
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

    let normalizedDomain: string | null = null
    let pathAttr: string | null = null
    let skipCookie = false

    for (const attr of parts.slice(1)) {
      const attrEq = attr.indexOf("=")
      const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase()
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : ""

      if (attrName === "domain" && attrVal) {
        normalizedDomain = attrVal.replace(/^\.+/, "").toLowerCase()
        if (normalizedDomain !== "playerok.com" && !normalizedDomain.endsWith(".playerok.com")) {
          skipCookie = true
          break
        }
      } else if (attrName === "path" && attrVal) {
        pathAttr = attrVal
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

    const appliesToMainHost =
      normalizedDomain === "playerok.com" || (!normalizedDomain && sourceHost === "playerok.com")
    const appliesToAuthHost =
      normalizedDomain === "playerok.com" ||
      normalizedDomain === "sapi.playerok.com" ||
      (!normalizedDomain && sourceHost === "sapi.playerok.com")

    if (appliesToMainHost && doesCookiePathMatch(pathAttr, "/graphql")) {
      if (mainMap.get(name) !== value) {
        mainMap.set(name, value)
        mainChanged = true
      }
    }

    if (appliesToAuthHost && doesCookiePathMatch(pathAttr, "/auth/v1/auth/refresh")) {
      if (authMap.get(name) !== value) {
        authMap.set(name, value)
        if (currentAuthCookies !== null) {
          authChanged = true
        } else if (
          normalizedDomain === "sapi.playerok.com" ||
          (!normalizedDomain && sourceHost === "sapi.playerok.com") ||
          (Boolean(pathAttr) && pathAttr !== "/")
        ) {
          explicitAuthUpdated = true
        }
      }
    }
  }

  if (currentAuthCookies === null && explicitAuthUpdated) {
    authChanged = true
  }

  return {
    cookies: serializeCookieMap(mainMap),
    authCookies: currentAuthCookies !== null || authChanged ? serializeCookieMap(authMap) : null,
    mainChanged,
    authChanged,
  }
}

export async function getLatestPlayerokSession(): Promise<PlayerokSessionRecord | null> {
  await ensureOrderTrackingSchema()
  const rows = await db
    .select({
      id: playerokSession.id,
      cookies: playerokSession.cookies,
      authCookies: playerokSession.authCookies,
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

  const rawAuthCookies = row.authCookies?.trim()
  const normalizedAuthCookies = rawAuthCookies ? normalizeCookieString(rawAuthCookies) : null

  return {
    id: row.id,
    cookies: normalizeCookieString(rawCookies),
    authCookies: normalizedAuthCookies || null,
    ordersQuery: row.ordersQuery ?? null,
    ordersVariables: row.ordersVariables ?? null,
    userAgent: row.userAgent?.trim() || null,
    updatedAt: row.updatedAt,
  }
}

export async function persistPlayerokCookies(
  sessionId: number,
  cookies: string,
  authCookies?: string | null,
): Promise<void> {
  try {
    await db
      .update(playerokSession)
      .set({
        cookies,
        ...(authCookies !== undefined ? { authCookies } : {}),
        updatedAt: new Date(),
      })
      .where(eq(playerokSession.id, sessionId))
  } catch (err) {
    console.warn("[Playerok Session] Failed to persist updated cookies:", err)
  }
}

export async function applyResponseSetCookies(
  session: PlayerokSessionRecord,
  response: Response,
  sourceHost: PlayerokCookieSourceHost = "playerok.com",
): Promise<{ mainChanged: boolean; authChanged: boolean; anyChanged: boolean }> {
  const merged = mergeScopedSetCookieHeaders(
    session.cookies,
    session.authCookies,
    response,
    sourceHost,
  )
  const anyChanged = merged.mainChanged || merged.authChanged
  if (!anyChanged) {
    return { mainChanged: false, authChanged: false, anyChanged: false }
  }

  session.cookies = merged.cookies
  if (session.authCookies !== null || merged.authChanged) {
    session.authCookies = merged.authCookies
  }
  session.updatedAt = new Date()
  await persistPlayerokCookies(
    session.id,
    session.cookies,
    session.authCookies !== null ? session.authCookies : undefined,
  )
  return {
    mainChanged: merged.mainChanged,
    authChanged: merged.authChanged,
    anyChanged: true,
  }
}

export async function refreshPlayerokSessionCookies(
  session: PlayerokSessionRecord,
): Promise<boolean> {
  if (session.refreshAttempted) return false
  session.refreshAttempted = true

  const existingRefresh = inFlightRefreshBySessionId.get(session.id)
  if (existingRefresh) {
    const ok = await existingRefresh
    if (ok) {
      const fresh = await getLatestPlayerokSession()
      if (fresh) {
        session.cookies = fresh.cookies
        session.authCookies = fresh.authCookies
        session.userAgent = fresh.userAgent
        session.updatedAt = fresh.updatedAt
      }
    }
    return ok
  }

  const refreshPromise = (async () => {
    try {
      // If Chrome extension or another concurrent worker already refreshed DB cookies, adopt them first
      // without consuming PlayerOK's single-use refresh token.
      const latestInDb = await getLatestPlayerokSession()
      if (
        latestInDb &&
        (latestInDb.cookies !== session.cookies || latestInDb.authCookies !== session.authCookies)
      ) {
        session.cookies = latestInDb.cookies
        session.authCookies = latestInDb.authCookies
        session.userAgent = latestInDb.userAgent
        session.updatedAt = latestInDb.updatedAt
        return true
      }

      const resp = await fetch(PLAYEROK_AUTH_REFRESH_URL, {
        method: "POST",
        headers: {
          Cookie: session.authCookies || session.cookies,
          Origin: "https://playerok.com",
          Referer: "https://playerok.com/",
          Accept: "*/*",
          "User-Agent": session.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
        },
        cache: "no-store",
      })

      if (resp.status === 204 || resp.ok) {
        const applied = await applyResponseSetCookies(session, resp, "sapi.playerok.com")
        if (resp.status === 204 || applied.mainChanged) {
          return true
        }
      }

      console.warn(
        `[Playerok Session] Auth refresh returned HTTP ${resp.status} (x-auth-refresh=${resp.headers.get("x-auth-refresh") || "none"}, hasAuthCookies=${Boolean(session.authCookies)})`,
      )
      return false
    } catch (err) {
      console.warn(
        `[Playerok Session] Auth refresh error: ${err instanceof Error ? err.message : "Network error"}`,
      )
      return false
    }
  })()

  inFlightRefreshBySessionId.set(session.id, refreshPromise)
  try {
    return await refreshPromise
  } finally {
    if (inFlightRefreshBySessionId.get(session.id) === refreshPromise) {
      inFlightRefreshBySessionId.delete(session.id)
    }
  }
}

export async function formatPlayerokAuthHttpError(
  response: Response,
  rawBody?: string,
): Promise<string> {
  const text = rawBody !== undefined ? rawBody : await response.text().catch(() => "")
  const trimmed = text.trim()
  let detail = ""

  if (trimmed) {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as {
          errors?: Array<{ message?: string }>
          message?: string
        }
        if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
          detail = parsed.errors
            .map((e) => (typeof e?.message === "string" ? e.message.trim() : ""))
            .filter(Boolean)
            .join("; ")
        } else if (typeof parsed?.message === "string" && parsed.message.trim()) {
          detail = parsed.message.trim()
        }
      } catch {
        // Fallback below if malformed JSON.
      }
    }

    if (!detail) {
      if (/<(!doctype|html|head|body)/i.test(trimmed)) {
        const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
        const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : ""
        if (response.headers.get("cf-mitigated") || /cloudflare/i.test(trimmed)) {
          detail = title || "Cloudflare challenge"
        } else if (/ddos-guard/i.test(trimmed)) {
          detail = title || "DDoS-Guard check"
        } else if (title) {
          detail = title
        }
      } else {
        detail = trimmed.replace(/\s+/g, " ")
      }
    }
  }

  if (detail.length > 140) {
    detail = `${detail.slice(0, 140)}…`
  }

  const server = response.headers.get("server")?.trim()
  if (response.status === 401) {
    return `Playerok session expired (HTTP 401${detail ? `: ${detail}` : ""}). Click [Sync Cookies] in the extension and retry.`
  }
  if (response.status === 403) {
    return `Playerok blocked the request (HTTP 403${server ? ` via ${server}` : ""}${detail ? `: ${detail}` : ""}). Click [Sync Cookies] in the extension and retry.`
  }
  return detail || `HTTP ${response.status}`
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
  await applyResponseSetCookies(session, response, "playerok.com")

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
      await applyResponseSetCookies(session, retryResp, "playerok.com")
      return retryResp
    }
  }

  return response
}
