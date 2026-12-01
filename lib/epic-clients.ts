export const OAUTH_BASE = "https://account-public-service-prod.ol.epicgames.com/account/api/oauth"
export const ACCOUNT_BASE = "https://account-public-service-prod.ol.epicgames.com/account/api/public/account"

export type EpicDeviceAuthClientKey = "android" | "ios"
export type EpicOAuthClientKey = "switch" | EpicDeviceAuthClientKey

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
