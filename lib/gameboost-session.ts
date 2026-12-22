import { desc, eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { gameboostSession } from "@/lib/db/schema"

export const GAMEBOOST_PARTNER_BASE = "https://partner.gameboost.com"
export const GAMEBOOST_TALKJS_APP_ID = "MIukUCyw"
export const DEFAULT_GAMEBOOST_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"

export type GameboostSessionRecord = {
  id: number
  cookies: string
  inertiaVersion: string | null
  sellerId: string | null
  sellerUsername: string | null
  sellerChatUid: string | null
  talkjsToken: string | null
  talkjsTokenExp: number | null
  eurToUsdRate: number | null
  userAgent: string | null
  updatedAt: Date
}

export function extractXsrfTokenFromCookies(cookies?: string | null): string | null {
  if (!cookies || typeof cookies !== "string") return null
  const parts = cookies.split(";")
  for (const part of parts) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    if (key === "XSRF-TOKEN") {
      const val = part.slice(idx + 1).trim()
      if (!val) return null
      try {
        return decodeURIComponent(val)
      } catch {
        return val
      }
    }
  }
  return null
}

export function mergeSetCookies(existingCookies: string, setCookieHeaders: string[]): string {
  const map = new Map<string, string>()
  for (const pair of (existingCookies || "").split(";")) {
    const idx = pair.indexOf("=")
    if (idx === -1) continue
    const k = pair.slice(0, idx).trim()
    const v = pair.slice(idx + 1).trim()
    if (k) map.set(k, v)
  }
  for (const hdr of setCookieHeaders) {
    const firstPart = String(hdr || "").split(";")[0] || ""
    const idx = firstPart.indexOf("=")
    if (idx === -1) continue
    const k = firstPart.slice(0, idx).trim()
    const v = firstPart.slice(idx + 1).trim()
    if (k) {
      if (!v || /^deleted$/i.test(v)) {
        map.delete(k)
      } else {
        map.set(k, v)
      }
    }
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("; ")
}

export function decodeJwtPayload(token?: string | null): { exp?: number; sub?: string; iss?: string } | null {
  if (!token || typeof token !== "string") return null
  const clean = token.replace(/^Bearer\s+/i, "").trim()
  const parts = clean.split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Record<string, unknown>
    return {
      exp: Number.isFinite(Number(parsed.exp)) ? Number(parsed.exp) : undefined,
      sub: typeof parsed.sub === "string" ? parsed.sub : undefined,
      iss: typeof parsed.iss === "string" ? parsed.iss : undefined,
    }
  } catch {
    return null
  }
}

export function isGameboostTalkjsTokenUsable(
  session: Pick<GameboostSessionRecord, "talkjsToken" | "talkjsTokenExp"> | null,
): boolean {
  if (!session?.talkjsToken?.trim()) return false
  const exp = session.talkjsTokenExp ?? decodeJwtPayload(session.talkjsToken)?.exp ?? null
  if (!exp) return true
  const expMs = exp < 1e12 ? exp * 1000 : exp
  return expMs > Date.now() + 30_000
}

function unescapeHtmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

export function extractInertiaPageFromHtml(html: string): {
  version?: string
  props?: Record<string, unknown>
} | null {
  if (!html || typeof html !== "string") return null

  const scriptMatch = html.match(
    /<script[^>]*data-page=["']app["'][^>]*>([\s\S]*?)<\/script>/i,
  )
  if (scriptMatch?.[1]) {
    try {
      const parsed = JSON.parse(scriptMatch[1].trim()) as {
        version?: unknown
        props?: unknown
      }
      return {
        version: typeof parsed.version === "string" ? parsed.version : undefined,
        props:
          parsed.props && typeof parsed.props === "object" && !Array.isArray(parsed.props)
            ? (parsed.props as Record<string, unknown>)
            : undefined,
      }
    } catch {
      // fall through
    }
  }

  const divMatch = html.match(/<div[^>]*id=["']app["'][^>]*data-page=["']([^"']+)["']/i)
  if (divMatch?.[1]) {
    try {
      const parsed = JSON.parse(unescapeHtmlEntities(divMatch[1])) as {
        version?: unknown
        props?: unknown
      }
      return {
        version: typeof parsed.version === "string" ? parsed.version : undefined,
        props:
          parsed.props && typeof parsed.props === "object" && !Array.isArray(parsed.props)
            ? (parsed.props as Record<string, unknown>)
            : undefined,
      }
    } catch {
      // fall through
    }
  }

  const cssVerMatch = html.match(/\/build\/partner\/assets\/app-[^"']+\.css\?v=([a-f0-9]+)/i)
  if (cssVerMatch?.[1]) {
    return { version: cssVerMatch[1] }
  }
  return null
}

function getSetCookieHeaders(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof anyHeaders.getSetCookie === "function") {
    return anyHeaders.getSetCookie()
  }
  const single = headers.get("set-cookie")
  return single ? [single] : []
}

export async function getLatestGameboostSession(): Promise<GameboostSessionRecord | null> {
  await ensureOrderTrackingSchema()
  const rows = await db
    .select()
    .from(gameboostSession)
    .orderBy(desc(gameboostSession.updatedAt), desc(gameboostSession.id))
    .limit(1)

  const row = rows[0]
  if (!row || !row.cookies?.trim()) return null
  const parsedExp = row.talkjsTokenExp
    ? Number(row.talkjsTokenExp)
    : decodeJwtPayload(row.talkjsToken)?.exp ?? null
  const parsedRate = row.eurToUsdRate ? Number(row.eurToUsdRate) : null

  return {
    id: row.id,
    cookies: row.cookies.trim(),
    inertiaVersion: row.inertiaVersion?.trim() || null,
    sellerId: row.sellerId?.trim() || null,
    sellerUsername: row.sellerUsername?.trim() || null,
    sellerChatUid: row.sellerChatUid?.trim() || null,
    talkjsToken: row.talkjsToken?.trim() || null,
    talkjsTokenExp: parsedExp !== null && Number.isFinite(parsedExp) ? parsedExp : null,
    eurToUsdRate: parsedRate !== null && Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : null,
    userAgent: row.userAgent?.trim() || null,
    updatedAt: row.updatedAt,
  }
}

export async function saveGameboostSession(input: {
  cookies?: string | null
  inertiaVersion?: string | null
  sellerId?: string | null
  sellerUsername?: string | null
  sellerChatUid?: string | null
  talkjsToken?: string | null
  talkjsTokenExp?: number | string | null
  eurToUsdRate?: number | string | null
  userAgent?: string | null
}): Promise<GameboostSessionRecord | null> {
  await ensureOrderTrackingSchema()
  const existingRows = await db
    .select()
    .from(gameboostSession)
    .orderBy(desc(gameboostSession.updatedAt), desc(gameboostSession.id))
    .limit(1)
  const existing = existingRows[0] ?? null

  const cookies = input.cookies?.trim() || existing?.cookies?.trim() || ""
  if (!cookies) return null

  const nextTalkjsToken =
    typeof input.talkjsToken === "string" && input.talkjsToken.trim()
      ? input.talkjsToken.trim()
      : existing?.talkjsToken?.trim() || null

  const jwtPayload = nextTalkjsToken ? decodeJwtPayload(nextTalkjsToken) : null
  const rawExp =
    input.talkjsTokenExp !== undefined && input.talkjsTokenExp !== null && String(input.talkjsTokenExp).trim()
      ? Number(input.talkjsTokenExp)
      : jwtPayload?.exp ?? null
  const nextTalkjsTokenExp =
    rawExp !== null && Number.isFinite(rawExp) && rawExp > 0
      ? String(Math.floor(rawExp))
      : existing?.talkjsTokenExp || null

  const rawRate =
    input.eurToUsdRate !== undefined && input.eurToUsdRate !== null && String(input.eurToUsdRate).trim()
      ? Number(input.eurToUsdRate)
      : null
  const nextEurToUsdRate =
    rawRate !== null && Number.isFinite(rawRate) && rawRate > 0
      ? String(rawRate)
      : existing?.eurToUsdRate || null

  const patch = {
    cookies,
    inertiaVersion:
      typeof input.inertiaVersion === "string" && input.inertiaVersion.trim()
        ? input.inertiaVersion.trim()
        : existing?.inertiaVersion || null,
    sellerId:
      typeof input.sellerId === "string" && input.sellerId.trim()
        ? input.sellerId.trim()
        : existing?.sellerId || null,
    sellerUsername:
      typeof input.sellerUsername === "string" && input.sellerUsername.trim()
        ? input.sellerUsername.trim()
        : existing?.sellerUsername || null,
    sellerChatUid:
      typeof input.sellerChatUid === "string" && input.sellerChatUid.trim()
        ? input.sellerChatUid.trim()
        : jwtPayload?.sub || existing?.sellerChatUid || null,
    talkjsToken: nextTalkjsToken,
    talkjsTokenExp: nextTalkjsTokenExp,
    eurToUsdRate: nextEurToUsdRate,
    userAgent:
      typeof input.userAgent === "string" && input.userAgent.trim()
        ? input.userAgent.trim()
        : existing?.userAgent || null,
    updatedAt: new Date(),
  }

  if (existing) {
    await db.update(gameboostSession).set(patch).where(eq(gameboostSession.id, existing.id))
  } else {
    await db.insert(gameboostSession).values(patch)
  }

  return getLatestGameboostSession()
}

async function persistPropsMetadataIfPresent(
  session: GameboostSessionRecord,
  version?: string,
  props?: Record<string, unknown>,
  rotatedCookies?: string,
) {
  const authUser =
    props?.auth && typeof props.auth === "object"
      ? ((props.auth as Record<string, unknown>).user as Record<string, unknown> | undefined)
      : undefined
  const rates =
    props?.exchange_rates && typeof props.exchange_rates === "object"
      ? (props.exchange_rates as Record<string, unknown>)
      : undefined

  const sellerId =
    authUser?.id !== undefined && authUser?.id !== null ? String(authUser.id).trim() : undefined
  const sellerUsername =
    typeof authUser?.username === "string" && authUser.username.trim()
      ? authUser.username.trim()
      : undefined
  const sellerChatUid =
    authUser?.chat_id !== undefined && authUser?.chat_id !== null
      ? String(authUser.chat_id).trim()
      : undefined
  const talkjsToken =
    typeof authUser?.chat_token === "string" && authUser.chat_token.trim()
      ? authUser.chat_token.trim()
      : undefined
  const eurToUsd =
    rates?.eur_to_usd !== undefined && rates?.eur_to_usd !== null
      ? Number(rates.eur_to_usd)
      : undefined

  if (rotatedCookies || version || sellerId || sellerUsername || sellerChatUid || talkjsToken || eurToUsd) {
    await saveGameboostSession({
      cookies: rotatedCookies || session.cookies,
      inertiaVersion: version,
      sellerId,
      sellerUsername,
      sellerChatUid,
      talkjsToken,
      eurToUsdRate: eurToUsd && Number.isFinite(eurToUsd) && eurToUsd > 0 ? eurToUsd : undefined,
    }).catch(() => {})
  }
}

export type GameboostInertiaResult<T = Record<string, unknown>> = {
  ok: boolean
  status: number
  version?: string
  props: T | null
  error: string | null
  authError: boolean
}

export async function gameboostInertiaGet<T = Record<string, unknown>>(
  session: GameboostSessionRecord,
  path: string,
  opts?: {
    partialComponent?: string
    partialData?: string
    referer?: string
  },
): Promise<GameboostInertiaResult<T>> {
  const url = path.startsWith("http")
    ? path
    : `${GAMEBOOST_PARTNER_BASE}${path.startsWith("/") ? path : `/${path}`}`

  const xsrf = extractXsrfTokenFromCookies(session.cookies)
  const headers: Record<string, string> = {
    Accept: "text/html, application/xhtml+xml",
    "X-Inertia": "true",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent": session.userAgent || DEFAULT_GAMEBOOST_USER_AGENT,
    Cookie: session.cookies,
    Referer: opts?.referer || `${GAMEBOOST_PARTNER_BASE}/top-ups/orders`,
  }
  if (session.inertiaVersion) {
    headers["X-Inertia-Version"] = session.inertiaVersion
  }
  if (xsrf) {
    headers["X-XSRF-TOKEN"] = xsrf
  }
  if (opts?.partialComponent && opts?.partialData) {
    headers["X-Inertia-Partial-Component"] = opts.partialComponent
    headers["X-Inertia-Partial-Data"] = opts.partialData
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      cache: "no-store",
    })
  } catch (err) {
    return {
      ok: false,
      status: 0,
      props: null,
      error: err instanceof Error ? err.message : "Network error reaching GameBoost",
      authError: false,
    }
  }

  const setCookies = getSetCookieHeaders(response.headers)
  const rotatedCookies =
    setCookies.length > 0 ? mergeSetCookies(session.cookies, setCookies) : undefined

  if (response.status === 301 || response.status === 302 || response.status === 303) {
    const loc = response.headers.get("location") || ""
    if (/\/login\b/i.test(loc)) {
      return {
        ok: false,
        status: response.status,
        props: null,
        error: "GameBoost session expired (redirected to login). Sync GameBoost in the extension and retry.",
        authError: true,
      }
    }
  }

  if (response.status === 401 || response.status === 403) {
    const isCloudflare =
      response.status === 403 &&
      (Boolean(response.headers.get("server")?.toLowerCase().includes("cloudflare")) ||
        Boolean(response.headers.get("cf-ray")))
    return {
      ok: false,
      status: response.status,
      props: null,
      error: isCloudflare
        ? "GameBoost blocked server request via Cloudflare (403). Add your GameBoost v2 API key in Settings (recommended) or keep partner.gameboost.com open with the extension."
        : `GameBoost blocked or unauthorized (${response.status}). Check your GameBoost v2 API key in Settings or sync in the extension.`,
      authError: true,
    }
  }

  // Handle stale/missing X-Inertia-Version with a single HTML GET to extract embedded data-page + version.
  if (response.status === 409) {
    const htmlResp = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": session.userAgent || DEFAULT_GAMEBOOST_USER_AGENT,
        Cookie: rotatedCookies || session.cookies,
        Referer: opts?.referer || `${GAMEBOOST_PARTNER_BASE}/top-ups/orders`,
      },
      redirect: "manual",
      cache: "no-store",
    }).catch(() => null)

    if (!htmlResp) {
      return {
        ok: false,
        status: 409,
        props: null,
        error: "GameBoost Inertia version mismatch (409) and HTML refresh failed.",
        authError: false,
      }
    }
    const htmlLoc = htmlResp.headers.get("location") || ""
    if ((htmlResp.status === 301 || htmlResp.status === 302 || htmlResp.status === 303) && /\/login\b/i.test(htmlLoc)) {
      return {
        ok: false,
        status: htmlResp.status,
        props: null,
        error: "GameBoost session expired. Sync GameBoost in the extension and retry.",
        authError: true,
      }
    }
    if (htmlResp.status === 401 || htmlResp.status === 403) {
      return {
        ok: false,
        status: htmlResp.status,
        props: null,
        error: `GameBoost blocked by Cloudflare (${htmlResp.status}). Sync GameBoost in the extension and retry.`,
        authError: true,
      }
    }
    const htmlSetCookies = getSetCookieHeaders(htmlResp.headers)
    const nextCookies =
      htmlSetCookies.length > 0
        ? mergeSetCookies(rotatedCookies || session.cookies, htmlSetCookies)
        : rotatedCookies
    const html = await htmlResp.text().catch(() => "")
    const page = extractInertiaPageFromHtml(html)
    if (page?.props) {
      await persistPropsMetadataIfPresent(session, page.version, page.props, nextCookies)
      return {
        ok: true,
        status: htmlResp.status,
        version: page.version,
        props: page.props as T,
        error: null,
        authError: false,
      }
    }
    if (page?.version) {
      await saveGameboostSession({
        cookies: nextCookies || session.cookies,
        inertiaVersion: page.version,
      }).catch(() => {})
      return gameboostInertiaGet<T>(
        { ...session, cookies: nextCookies || session.cookies, inertiaVersion: page.version },
        path,
        opts,
      )
    }
    return {
      ok: false,
      status: htmlResp.status,
      props: null,
      error: "Could not read GameBoost Inertia page (Cloudflare or login wall).",
      authError: true,
    }
  }

  const text = await response.text().catch(() => "")
  const trimmed = text.trim()
  if (trimmed.startsWith("<")) {
    const page = extractInertiaPageFromHtml(trimmed)
    if (page?.props) {
      await persistPropsMetadataIfPresent(session, page.version, page.props, rotatedCookies)
      return {
        ok: true,
        status: response.status,
        version: page.version,
        props: page.props as T,
        error: null,
        authError: false,
      }
    }
    return {
      ok: false,
      status: response.status,
      props: null,
      error: `GameBoost returned HTML/Cloudflare page (${response.status}). Sync GameBoost in the extension and retry.`,
      authError: true,
    }
  }

  let parsed: { version?: unknown; props?: unknown; message?: unknown } | null = null
  try {
    parsed = trimmed ? (JSON.parse(trimmed) as { version?: unknown; props?: unknown; message?: unknown }) : null
  } catch {
    return {
      ok: false,
      status: response.status,
      props: null,
      error: `GameBoost returned non-JSON response (HTTP ${response.status}).`,
      authError: false,
    }
  }

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      props: null,
      error:
        (typeof parsed?.message === "string" && parsed.message) ||
        `GameBoost API error (HTTP ${response.status}).`,
      authError: false,
    }
  }

  const version = typeof parsed?.version === "string" ? parsed.version : undefined
  const props =
    parsed?.props && typeof parsed.props === "object" && !Array.isArray(parsed.props)
      ? (parsed.props as Record<string, unknown>)
      : null

  await persistPropsMetadataIfPresent(session, version, props ?? undefined, rotatedCookies)

  return {
    ok: true,
    status: response.status,
    version,
    props: props as T | null,
    error: null,
    authError: false,
  }
}

export type GameboostMutateResult<T = Record<string, unknown>> = {
  ok: boolean
  status: number
  data: T | null
  error: string | null
  authError: boolean
}

export async function gameboostApiMutate<T = Record<string, unknown>>(
  session: GameboostSessionRecord,
  path: string,
  init: {
    method: "POST" | "PATCH" | "PUT"
    body?: unknown
    inertia?: boolean
    referer?: string
  },
): Promise<GameboostMutateResult<T>> {
  const url = path.startsWith("http")
    ? path
    : `${GAMEBOOST_PARTNER_BASE}${path.startsWith("/") ? path : `/${path}`}`

  const xsrf = extractXsrfTokenFromCookies(session.cookies)
  const headers: Record<string, string> = {
    Accept: init.inertia ? "text/html, application/xhtml+xml" : "application/json",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    Origin: GAMEBOOST_PARTNER_BASE,
    Referer: init.referer || `${GAMEBOOST_PARTNER_BASE}/top-ups/orders`,
    "User-Agent": session.userAgent || DEFAULT_GAMEBOOST_USER_AGENT,
    Cookie: session.cookies,
  }
  if (init.inertia) {
    headers["X-Inertia"] = "true"
    if (session.inertiaVersion) {
      headers["X-Inertia-Version"] = session.inertiaVersion
    }
  }
  if (xsrf) {
    headers["X-XSRF-TOKEN"] = xsrf
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: "manual",
      cache: "no-store",
    })
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : "Network error reaching GameBoost",
      authError: false,
    }
  }

  const setCookies = getSetCookieHeaders(response.headers)
  if (setCookies.length > 0) {
    await saveGameboostSession({ cookies: mergeSetCookies(session.cookies, setCookies) }).catch(() => {})
  }

  if (response.status === 301 || response.status === 302 || response.status === 303) {
    const loc = response.headers.get("location") || ""
    if (/\/login\b/i.test(loc)) {
      return {
        ok: false,
        status: response.status,
        data: null,
        error: "GameBoost session expired. Sync GameBoost in the extension and retry.",
        authError: true,
      }
    }
    if (/\/(?:currencies|top-ups|analytics|dashboard)/i.test(loc) || loc.startsWith("/")) {
      return {
        ok: true,
        status: response.status,
        data: null,
        error: null,
        authError: false,
      }
    }
  }

  if (response.status === 401 || response.status === 403 || response.status === 419) {
    const isCloudflare =
      response.status === 403 &&
      (Boolean(response.headers.get("server")?.toLowerCase().includes("cloudflare")) ||
        Boolean(response.headers.get("cf-ray")))
    return {
      ok: false,
      status: response.status,
      data: null,
      error:
        response.status === 419
          ? "GameBoost CSRF/XSRF token expired (419). Sync GameBoost in the extension and retry."
          : isCloudflare
            ? "GameBoost blocked server request via Cloudflare (403). Add your GameBoost v2 API key in Settings (recommended) or keep partner.gameboost.com open with the extension."
            : `GameBoost session blocked or unauthorized (${response.status}). Check your GameBoost v2 API key in Settings or sync in the extension.`,
      authError: true,
    }
  }

  const text = await response.text().catch(() => "")
  const trimmed = text.trim()
  if (trimmed.startsWith("<")) {
    return {
      ok: false,
      status: response.status,
      data: null,
      error: `GameBoost returned HTML/Cloudflare response (${response.status}). Sync GameBoost in the extension and retry.`,
      authError: true,
    }
  }

  let parsed: Record<string, unknown> | null = null
  try {
    parsed = trimmed ? (JSON.parse(trimmed) as Record<string, unknown>) : null
  } catch {
    if (response.ok) {
      return { ok: true, status: response.status, data: null, error: null, authError: false }
    }
    return {
      ok: false,
      status: response.status,
      data: null,
      error: `GameBoost returned non-JSON response (HTTP ${response.status}).`,
      authError: false,
    }
  }

  if (parsed && parsed.props && typeof parsed.props === "object") {
    const props = parsed.props as Record<string, unknown>
    const errorsObj = props.errors && typeof props.errors === "object"
      ? (props.errors as Record<string, unknown>)
      : null
    if (errorsObj && Object.keys(errorsObj).length > 0) {
      const joined = Object.values(errorsObj)
        .map((v) => (Array.isArray(v) ? v.join(", ") : String(v)))
        .filter(Boolean)
        .join("; ")
      return {
        ok: false,
        status: response.status,
        data: parsed as T,
        error: joined || "GameBoost validation failed.",
        authError: false,
      }
    }
    await persistPropsMetadataIfPresent(
      session,
      typeof parsed.version === "string" ? parsed.version : undefined,
      props,
    )
  }

  if (!response.ok) {
    const msg =
      (typeof parsed?.message === "string" && parsed.message) ||
      (typeof parsed?.error === "string" && parsed.error) ||
      `GameBoost request failed (HTTP ${response.status}).`
    return {
      ok: false,
      status: response.status,
      data: null,
      error: msg,
      authError: false,
    }
  }

  return {
    ok: true,
    status: response.status,
    data: parsed as T | null,
    error: null,
    authError: false,
  }
}
