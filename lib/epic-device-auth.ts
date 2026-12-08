import {
  DEVICE_AUTH_CLIENT_ORDER,
  extractHtmlErrorSummary,
  fetchEpicAccount,
  getEpicClientBasicToken,
  isEpicDeviceAuthClientKey,
  type EpicDeviceAuthClientKey,
} from "@/lib/epic-clients"
import {
  acquireEpicRefreshLease,
  releaseEpicRefreshLease,
  updateEpicSessionTokens,
} from "@/lib/epic-sessions"

export type ProvisionedDeviceAuth = {
  deviceAuthId: string
  deviceAuthSecret: string
  deviceAuthClient: EpicDeviceAuthClientKey
  accessToken: string
  refreshToken: string | null
  expiresIn?: number
  tokenClient: EpicDeviceAuthClientKey
}

export type DeviceAuthTokenResult =
  | {
      ok: true
      accessToken: string
      refreshToken: string | null
      expiresIn?: number
    }
  | {
      ok: false
      isAuthFailure: boolean
      isClientUnauthorized: boolean
      status?: number
      errorCode?: string
      message: string
    }

export async function requestDeviceAuthToken(input: {
  accountId: string
  deviceAuthId: string
  deviceAuthSecret: string
  client: EpicDeviceAuthClientKey
}): Promise<DeviceAuthTokenResult> {
  const basicToken = getEpicClientBasicToken(input.client)
  if (!basicToken) {
    return {
      ok: false,
      isAuthFailure: false,
      isClientUnauthorized: true,
      message: `No Basic token configured for Epic client ${input.client}`,
    }
  }

  try {
    const { response, raw, data, isJson, host } = await fetchEpicAccount("/account/api/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "device_auth",
        account_id: input.accountId,
        device_id: input.deviceAuthId,
        secret: input.deviceAuthSecret,
      }),
    })

    if (!response.ok || !isJson || typeof data.access_token !== "string" || !data.access_token) {
      const htmlSummary = !isJson ? extractHtmlErrorSummary(raw) : null
      const errorCode = isJson && typeof data.errorCode === "string" ? data.errorCode : undefined
      const errorName = isJson && typeof data.error === "string" ? data.error : ""
      const combined = `${errorCode ?? ""} ${errorName}`.toLowerCase()
      const isClientUnauthorized =
        isJson &&
        (combined.includes("unauthorized_client") ||
          combined.includes("invalid_client") ||
          combined.includes("unsupported_grant_type"))
      const isAuthFailure = isJson && (response.status === 400 || response.status === 401 || response.status === 403)
      const message = !isJson
        ? `Epic device auth blocked upstream (HTTP ${response.status}${htmlSummary ? `: ${htmlSummary}` : ""})`
        : (typeof data.errorMessage === "string" && data.errorMessage) ||
          errorName ||
          `Epic device auth failed with HTTP ${response.status}`

      console.error(`[Epic] Device auth login failed (${input.client}) for ${input.accountId}:`, {
        host,
        status: response.status,
        isJson,
        error: data.error,
        errorCode,
        errorMessage: data.errorMessage,
        htmlSummary: htmlSummary ?? undefined,
      })

      return {
        ok: false,
        isAuthFailure,
        isClientUnauthorized,
        status: response.status,
        errorCode,
        message,
      }
    }

    console.log(
      `[Epic] Device auth login succeeded (${input.client}) for ${input.accountId}, expires_in=${data.expires_in}`,
    )

    return {
      ok: true,
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : null,
      expiresIn: typeof data.expires_in === "number" ? data.expires_in : undefined,
    }
  } catch (error) {
    console.error(`[Epic] Device auth login error (${input.client}) for ${input.accountId}:`, error)
    return {
      ok: false,
      isAuthFailure: false,
      isClientUnauthorized: false,
      message: error instanceof Error ? error.message : "Device auth network error",
    }
  }
}

async function fetchExchangeCodeForProvisioning(sourceAccessToken: string): Promise<string | null> {
  try {
    const { response, raw, data, isJson, host } = await fetchEpicAccount("/account/api/oauth/exchange", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${sourceAccessToken}`,
        Accept: "application/json",
      },
    })
    if (!response.ok || !isJson || typeof data.code !== "string" || !data.code) {
      console.error("[Epic] Provisioning /oauth/exchange failed:", {
        host,
        status: response.status,
        isJson,
        error: data.error,
        errorCode: data.errorCode,
        htmlSummary: !isJson ? extractHtmlErrorSummary(raw) : undefined,
      })
      return null
    }
    return data.code
  } catch (error) {
    console.error("[Epic] Provisioning /oauth/exchange network error:", error)
    return null
  }
}

/**
 * Transitions a user session onto a device-auth-capable mobile client (Android, fallback iOS),
 * creates persistent deviceAuth credentials, and verifies `grant_type=device_auth` works.
 */
export async function provisionDeviceAuthFromAccessToken(
  accountId: string,
  sourceAccessToken: string,
): Promise<ProvisionedDeviceAuth | null> {
  for (const client of DEVICE_AUTH_CLIENT_ORDER) {
    const basicToken = getEpicClientBasicToken(client)
    if (!basicToken) continue

    const exchangeCode = await fetchExchangeCodeForProvisioning(sourceAccessToken)
    if (!exchangeCode) {
      return null
    }

    let mobileAccessToken: string
    let mobileRefreshToken: string | null
    let mobileExpiresIn: number | undefined

    try {
      const {
        response: exchangeResp,
        raw: exchangeRaw,
        data: exchangeData,
        isJson: exchangeIsJson,
        host: exchangeHost,
      } = await fetchEpicAccount("/account/api/oauth/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${basicToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "exchange_code",
          exchange_code: exchangeCode,
        }),
      })
      if (
        !exchangeResp.ok ||
        !exchangeIsJson ||
        typeof exchangeData.access_token !== "string" ||
        !exchangeData.access_token
      ) {
        console.warn(`[Epic] Exchange code redemption failed for ${client} (${accountId}):`, {
          host: exchangeHost,
          status: exchangeResp.status,
          isJson: exchangeIsJson,
          error: exchangeData.error,
          errorCode: exchangeData.errorCode,
          htmlSummary: !exchangeIsJson ? extractHtmlErrorSummary(exchangeRaw) : undefined,
        })
        continue
      }
      mobileAccessToken = exchangeData.access_token
      mobileRefreshToken =
        typeof exchangeData.refresh_token === "string" && exchangeData.refresh_token
          ? exchangeData.refresh_token
          : null
      mobileExpiresIn = typeof exchangeData.expires_in === "number" ? exchangeData.expires_in : undefined
    } catch (error) {
      console.warn(`[Epic] Exchange code redemption error for ${client} (${accountId}):`, error)
      continue
    }

    let deviceId: string
    let secret: string

    try {
      const {
        response: deviceAuthResp,
        raw: deviceAuthRaw,
        data: deviceAuthData,
        isJson: deviceAuthIsJson,
        host: deviceAuthHost,
      } = await fetchEpicAccount(`/account/api/public/account/${encodeURIComponent(accountId)}/deviceAuth`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mobileAccessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: "{}",
      })
      if (
        !deviceAuthResp.ok ||
        !deviceAuthIsJson ||
        typeof deviceAuthData.deviceId !== "string" ||
        !deviceAuthData.deviceId ||
        typeof deviceAuthData.secret !== "string" ||
        !deviceAuthData.secret
      ) {
        console.warn(`[Epic] Device auth creation failed for ${client} (${accountId}):`, {
          host: deviceAuthHost,
          status: deviceAuthResp.status,
          isJson: deviceAuthIsJson,
          summary: !deviceAuthIsJson
            ? extractHtmlErrorSummary(deviceAuthRaw)
            : deviceAuthRaw.slice(0, 300),
        })
        continue
      }
      deviceId = deviceAuthData.deviceId
      secret = deviceAuthData.secret
    } catch (error) {
      console.warn(`[Epic] Device auth creation error for ${client} (${accountId}):`, error)
      continue
    }

    const verified = await requestDeviceAuthToken({
      accountId,
      deviceAuthId: deviceId,
      deviceAuthSecret: secret,
      client,
    })

    if (verified.ok) {
      console.log(`[Epic] Provisioned & verified persistent deviceAuth (${client}) for ${accountId}: deviceId=${deviceId}`)
      return {
        deviceAuthId: deviceId,
        deviceAuthSecret: secret,
        deviceAuthClient: client,
        accessToken: verified.accessToken,
        refreshToken: verified.refreshToken ?? mobileRefreshToken ?? null,
        expiresIn: verified.expiresIn ?? mobileExpiresIn,
        tokenClient: client,
      }
    }

    if (!verified.isAuthFailure) {
      console.warn(
        `[Epic] Created deviceAuth (${client}) for ${accountId} but immediate verification hit transient error; saving mobile session anyway:`,
        verified.message,
      )
      return {
        deviceAuthId: deviceId,
        deviceAuthSecret: secret,
        deviceAuthClient: client,
        accessToken: mobileAccessToken,
        refreshToken: mobileRefreshToken,
        expiresIn: mobileExpiresIn,
        tokenClient: client,
      }
    }

    console.warn(`[Epic] Immediate deviceAuth verification rejected for ${client} (${accountId}):`, verified.message)
  }

  return null
}

/**
 * Opportunistically upgrades a legacy session (missing `deviceAuthClient`) to a mobile deviceAuth session
 * without blocking or throwing on failure.
 */
export async function ensurePersistentDeviceAuth(orderId: number): Promise<boolean> {
  const leaseId = crypto.randomUUID()
  let acquired = false
  try {
    const current = await acquireEpicRefreshLease(orderId, leaseId, 20_000)
    if (!current) return false
    acquired = true

    if (isEpicDeviceAuthClientKey(current.deviceAuthClient)) {
      return true
    }
    if (!current.accountId || !current.accessToken) {
      return false
    }

    const provisioned = await provisionDeviceAuthFromAccessToken(current.accountId, current.accessToken)
    if (!provisioned) {
      return false
    }

    await updateEpicSessionTokens(orderId, leaseId, {
      accessToken: provisioned.accessToken,
      refreshToken: provisioned.refreshToken,
      expiresIn: provisioned.expiresIn,
      tokenClient: provisioned.tokenClient,
      deviceAuthId: provisioned.deviceAuthId,
      deviceAuthSecret: provisioned.deviceAuthSecret,
      deviceAuthClient: provisioned.deviceAuthClient,
    })
    console.log(`[Epic] Auto-upgraded order ${orderId} to persistent ${provisioned.deviceAuthClient} deviceAuth`)
    return true
  } catch (error) {
    console.warn(`[Epic] Opportunistic persistent deviceAuth upgrade failed for order ${orderId}:`, error)
    return false
  } finally {
    if (acquired) {
      await releaseEpicRefreshLease(orderId, leaseId).catch(() => {})
    }
  }
}
