import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import {
  extractHtmlErrorSummary,
  fetchEpicAccount,
  getEpicClientBasicToken,
  type EpicFetchResult,
} from "@/lib/epic-clients"
import { saveEpicAuthLink } from "@/lib/epic-sessions"

export type EpicAuthLinkResponse = {
  verification_uri_complete?: string
  device_code?: string
  user_code?: string
  expires_in?: number
  interval?: number
}

export class EpicAuthLinkError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

function createUpstreamAuthLinkError(
  logLabel: string,
  blockedPrefix: string,
  fallbackMessage: string,
  result: EpicFetchResult,
): EpicAuthLinkError {
  const htmlSummary = !result.isJson ? extractHtmlErrorSummary(result.raw) : null
  console.error(`[Epic] ${logLabel}:`, {
    host: result.host,
    status: result.response.status,
    isJson: result.isJson,
    errorCode: result.data.errorCode,
    errorMessage: result.data.errorMessage,
    htmlSummary: htmlSummary ?? undefined,
  })
  if (!result.isJson) {
    return new EpicAuthLinkError(
      `${blockedPrefix} (HTTP ${result.response.status}${htmlSummary ? `: ${htmlSummary}` : ""})`,
      502,
    )
  }
  const errorMessage =
    typeof result.data.errorMessage === "string" && result.data.errorMessage
      ? result.data.errorMessage
      : `${fallbackMessage} (HTTP ${result.response.status})`
  return new EpicAuthLinkError(errorMessage, 502)
}

export async function createEpicAuthLink(orderId: number): Promise<EpicAuthLinkResponse> {
  const basicToken = getEpicClientBasicToken("switch")
  if (!basicToken) throw new EpicAuthLinkError("Epic authentication is not configured", 500)

  let clientResult: EpicFetchResult
  try {
    clientResult = await fetchEpicAccount("/account/api/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "client_credentials" }),
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new EpicAuthLinkError(`Unable to reach Epic OAuth service: ${msg}`, 502)
  }

  const accessToken =
    clientResult.response.ok &&
    clientResult.isJson &&
    typeof clientResult.data.access_token === "string"
      ? clientResult.data.access_token
      : ""
  if (!accessToken) {
    throw createUpstreamAuthLinkError(
      "Client token request failed",
      "Epic blocked server authentication",
      "Epic client authentication failed",
      clientResult,
    )
  }

  let deviceResult: EpicFetchResult
  try {
    deviceResult = await fetchEpicAccount("/account/api/oauth/deviceAuthorization", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ prompt: "login" }),
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new EpicAuthLinkError(`Unable to reach Epic device authorization service: ${msg}`, 502)
  }

  const deviceData = deviceResult.data as EpicAuthLinkResponse
  if (
    !deviceResult.response.ok ||
    !deviceResult.isJson ||
    typeof deviceData.verification_uri_complete !== "string" ||
    !deviceData.verification_uri_complete ||
    typeof deviceData.device_code !== "string" ||
    !deviceData.device_code
  ) {
    throw createUpstreamAuthLinkError(
      "Device authorization request failed",
      "Epic blocked device authorization",
      "Epic device authorization failed",
      deviceResult,
    )
  }

  const expiresIn = Math.min(Math.max(Number(deviceData.expires_in) || 600, 60), 1800)
  await ensureOrderTrackingSchema()
  await saveEpicAuthLink(
    orderId,
    deviceData.verification_uri_complete,
    expiresIn,
    typeof deviceData.user_code === "string" ? deviceData.user_code : undefined,
    deviceData.device_code,
  )
  return { ...deviceData, expires_in: expiresIn }
}
