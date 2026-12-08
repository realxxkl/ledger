export const OAUTH_BASE = "https://account-public-service-prod.ol.epicgames.com/account/api/oauth"
export const ACCOUNT_BASE = "https://account-public-service-prod.ol.epicgames.com/account/api/public/account"
export const EPIC_USER_AGENT = "Fortnite/++Fortnite+Release-31.00-CL-35867160 Windows/10.0.22631.1.256.64bit"
export const EPIC_ACCOUNT_HOSTS = [
  "https://account-public-service-prod.ol.epicgames.com",
  "https://account-public-service-prod03.ol.epicgames.com",
] as const

export type EpicDeviceAuthClientKey = "android" | "ios"
export type EpicOAuthClientKey = "switch" | EpicDeviceAuthClientKey

export type EpicFetchResult = {
  response: Response
  raw: string
  data: Record<string, unknown>
  isJson: boolean
  host: string
}

export const DEVICE_AUTH_CLIENT_ORDER: readonly EpicDeviceAuthClientKey[] = ["android", "ios"]

const DEFAULT_ANDROID_BASIC_TOKEN = Buffer.from(
  "3f69e56c7649492c8cc29f1af08a8a12:b51ee9cb12234f50a69efa67ef53812e",
).toString("base64")

const DEFAULT_IOS_BASIC_TOKEN = Buffer.from(
  "3446cd72694c4a4485d81b77adbb2141:9209d4a5e25a457fb9b07489d313b41a",
).toString("base64")

export function isEpicDeviceAuthClientKey(value: unknown): value is EpicDeviceAuthClientKey {
  return value === "android" || value === "ios"
}

export function isEpicOAuthClientKey(value: unknown): value is EpicOAuthClientKey {
  return value === "switch" || isEpicDeviceAuthClientKey(value)
}

export function normalizeTokenClient(value: unknown): EpicOAuthClientKey {
  return isEpicOAuthClientKey(value) ? value : "switch"
}

export function getEpicClientBasicToken(client: EpicOAuthClientKey): string | null {
  if (client === "android") {
    return process.env.EPIC_ANDROID_BASIC_TOKEN?.trim() || DEFAULT_ANDROID_BASIC_TOKEN
  }
  if (client === "ios") {
    return process.env.EPIC_IOS_BASIC_TOKEN?.trim() || DEFAULT_IOS_BASIC_TOKEN
  }
  return process.env.EPIC_BASIC_TOKEN?.trim() || null
}

/**
 * Extracts a short human-readable summary (title or stripped text) from an HTML error page.
 */
export function extractHtmlErrorSummary(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (titleMatch?.[1]) {
    const title = titleMatch[1].replace(/\s+/g, " ").trim()
    if (title) return title.slice(0, 120)
  }

  const stripped = trimmed.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
  return stripped ? stripped.slice(0, 120) : null
}

function parseJsonObject(raw: string): { data: Record<string, unknown>; isJson: boolean } {
  if (!raw.trim()) return { data: {}, isJson: false }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { data: parsed as Record<string, unknown>, isJson: true }
    }
    return { data: {}, isJson: false }
  } catch {
    return { data: {}, isJson: false }
  }
}

function getEpicAccountHosts(): string[] {
  const override = process.env.EPIC_ACCOUNT_BASE_URL?.trim().replace(/\/+$/, "")
  const candidates = override ? [override, ...EPIC_ACCOUNT_HOSTS] : [...EPIC_ACCOUNT_HOSTS]
  return [...new Set(candidates)]
}

/**
 * Sends a request to Epic's account service with launcher-like headers, safe JSON parsing,
 * and automatic host failover when upstream returns non-JSON WAF HTML, 429, 5xx, or network errors.
 */
export async function fetchEpicAccount(path: string, init: RequestInit = {}): Promise<EpicFetchResult> {
  const headers = new Headers(init.headers)
  if (!headers.has("Accept")) headers.set("Accept", "application/json")
  if (!headers.has("User-Agent")) headers.set("User-Agent", EPIC_USER_AGENT)

  const hosts = getEpicAccountHosts()
  const normalizedPath = path.startsWith("/") ? path : `/${path}`

  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]
    const isLast = i === hosts.length - 1
    let response: Response
    try {
      response = await fetch(`${host}${normalizedPath}`, {
        ...init,
        headers,
        cache: "no-store",
      })
    } catch (error) {
      if (!isLast) {
        console.warn("[Epic] Upstream network error, retrying fallback host", {
          host,
          path: normalizedPath,
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      throw error
    }

    const raw = await response.text()
    const { data, isJson } = parseJsonObject(raw)
    if (!isLast && (!isJson || response.status >= 500 || response.status === 429)) {
      console.warn("[Epic] Upstream request failed, retrying fallback host", {
        host,
        path: normalizedPath,
        status: response.status,
        isJson,
        htmlSummary: !isJson ? extractHtmlErrorSummary(raw) : undefined,
      })
      continue
    }

    return { response, raw, data, isJson, host }
  }

  throw new Error("No Epic account hosts configured")
}
