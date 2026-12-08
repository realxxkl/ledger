import {
  DEVICE_AUTH_CLIENT_ORDER,
  extractHtmlErrorSummary,
  fetchEpicAccount,
  getEpicClientBasicToken,
  isEpicDeviceAuthClientKey,
  normalizeTokenClient,
  OAUTH_BASE,
  type EpicDeviceAuthClientKey,
  type EpicFetchResult,
} from "@/lib/epic-clients"
import {
  provisionDeviceAuthFromAccessToken,
  requestDeviceAuthToken,
} from "@/lib/epic-device-auth"
import {
  acquireEpicRefreshLease,
  getEpicSession,
  releaseEpicRefreshLease,
  updateEpicSessionTokens,
} from "@/lib/epic-sessions"

type RefreshedEpicSession = {
  accessToken: string
  refreshToken: string
  expiresIn?: number
}

export class EpicRefreshError extends Error {
  constructor(message: string, readonly isAuthFailure: boolean) {
    super(message)
    this.name = "EpicRefreshError"
  }
}

export async function refreshEpicSession(
  orderId: number,
  options: { force?: boolean; rejectedAccessToken?: string } = {},
): Promise<RefreshedEpicSession> {
  const leaseId = crypto.randomUUID()
  let current = await acquireEpicRefreshLease(orderId, leaseId)
  for (let attempt = 0; !current && attempt < 6; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
    current = await acquireEpicRefreshLease(orderId, leaseId)
  }
  if (!current) {
    const latest = await getEpicSession(orderId)
    if (
      latest?.accessToken &&
      latest.expiresAt &&
      latest.expiresAt.getTime() > Date.now() + 30_000 &&
      (!options.force || !options.rejectedAccessToken || latest.accessToken !== options.rejectedAccessToken)
    ) {
      return {
        accessToken: latest.accessToken,
        refreshToken: latest.refreshToken || "",
        expiresIn: Math.floor((latest.expiresAt.getTime() - Date.now()) / 1000),
      }
    }
    throw new EpicRefreshError(
      "Epic refresh is already in progress and no renewed access token is available yet",
      false,
    )
  }

  try {
    const refreshToken = current.refreshToken
    const expiresAt = current.expiresAt
    const currentAccessValid = Boolean(
      current.accessToken && expiresAt && expiresAt.getTime() > Date.now() + 30_000,
    )
    const anotherRequestRefreshed =
      currentAccessValid &&
      Boolean(options.rejectedAccessToken) &&
      current.accessToken !== options.rejectedAccessToken
    if (current.accessToken && expiresAt && currentAccessValid && (!options.force || anotherRequestRefreshed)) {
      return {
        accessToken: current.accessToken,
        refreshToken: refreshToken || "",
        expiresIn: Math.floor((expiresAt.getTime() - Date.now()) / 1000),
      }
    }

    // ── Strategy 1: Device Auth (preferred — credentials never expire) ──
    let deviceAuthFailure: { isAuthFailure: boolean; message: string } | null = null
    if (current.deviceAuthId && current.deviceAuthSecret && current.accountId) {
      const boundClient = isEpicDeviceAuthClientKey(current.deviceAuthClient) ? current.deviceAuthClient : null
      const clientsToTry: EpicDeviceAuthClientKey[] = boundClient
        ? [boundClient, ...DEVICE_AUTH_CLIENT_ORDER.filter((c) => c !== boundClient)]
        : [...DEVICE_AUTH_CLIENT_ORDER]

      for (const client of clientsToTry) {
        console.log(`[Epic] Order ${orderId}: using device auth (${client}) for refresh`)
        const deviceResult = await requestDeviceAuthToken({
          accountId: current.accountId,
          deviceAuthId: current.deviceAuthId,
          deviceAuthSecret: current.deviceAuthSecret,
          client,
        })

        if (deviceResult.ok) {
          const sameTokenClient = normalizeTokenClient(current.tokenClient) === client
          const nextRefreshToken = deviceResult.refreshToken
            ? deviceResult.refreshToken
            : sameTokenClient
              ? undefined
              : null
          await updateEpicSessionTokens(orderId, leaseId, {
            accessToken: deviceResult.accessToken,
            refreshToken: nextRefreshToken,
            expiresIn: deviceResult.expiresIn,
            tokenClient: client,
            deviceAuthClient: client,
          })
          return {
            accessToken: deviceResult.accessToken,
            refreshToken: deviceResult.refreshToken || (sameTokenClient ? refreshToken || "" : ""),
            expiresIn: deviceResult.expiresIn,
          }
        }

        deviceAuthFailure = {
          isAuthFailure: deviceResult.isAuthFailure,
          message: deviceResult.message,
        }
        if (boundClient && !deviceResult.isClientUnauthorized) {
          break
        }
      }
      console.warn(`[Epic] Order ${orderId}: device auth failed, falling back to refresh token`)
    }

    // ── Strategy 2: Refresh Token fallback (+ auto-upgrade legacy sessions) ──
    if (!refreshToken) {
      if (deviceAuthFailure) {
        throw new EpicRefreshError(deviceAuthFailure.message, deviceAuthFailure.isAuthFailure)
      }
      throw new EpicRefreshError(
        "No Epic refresh token or device auth credentials stored for this order",
        true,
      )
    }

    const refreshClient = normalizeTokenClient(current.tokenClient)
    const refreshBasicToken = getEpicClientBasicToken(refreshClient)
    if (!refreshBasicToken) {
      throw new EpicRefreshError("EPIC_BASIC_TOKEN is not configured", false)
    }

    let result: EpicFetchResult
    try {
      result = await fetchEpicAccount("/account/api/oauth/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${refreshBasicToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      })
    } catch (error) {
      throw new EpicRefreshError(
        error instanceof Error ? error.message : "Epic refresh network error",
        false,
      )
    }

    const { response, raw, isJson, host } = result
    const data = result.data as {
      access_token?: string
      refresh_token?: string
      expires_in?: number
      error?: string
      errorMessage?: string
      errorCode?: string
    }
    if (!response.ok || !isJson || !data.access_token) {
      const htmlSummary = !isJson ? extractHtmlErrorSummary(raw) : null
      console.error(`[Epic] Refresh rejected for order ${orderId}`, {
        host,
        status: response.status,
        client: refreshClient,
        isJson,
        error: data.error,
        errorCode: data.errorCode,
        htmlSummary: htmlSummary ?? undefined,
      })
      const isAuthFailure = isJson && (response.status === 400 || response.status === 401 || response.status === 403)
      const message = !isJson
        ? `Epic refresh blocked upstream (HTTP ${response.status}${htmlSummary ? `: ${htmlSummary}` : ""})`
        : data.errorMessage || data.error || `Epic refresh failed with HTTP ${response.status}`
      throw new EpicRefreshError(message, isAuthFailure)
    }

    const nextRefreshToken = data.refresh_token || refreshToken

    if (!isEpicDeviceAuthClientKey(current.deviceAuthClient) && current.accountId) {
      try {
        const provisioned = await provisionDeviceAuthFromAccessToken(current.accountId, data.access_token)
        if (provisioned) {
          await updateEpicSessionTokens(orderId, leaseId, {
            accessToken: provisioned.accessToken,
            refreshToken: provisioned.refreshToken,
            expiresIn: provisioned.expiresIn,
            tokenClient: provisioned.tokenClient,
            deviceAuthId: provisioned.deviceAuthId,
            deviceAuthSecret: provisioned.deviceAuthSecret,
            deviceAuthClient: provisioned.deviceAuthClient,
          })
          console.log(`[Epic] Upgraded order ${orderId} to persistent ${provisioned.deviceAuthClient} deviceAuth during refresh`)
          return {
            accessToken: provisioned.accessToken,
            refreshToken: provisioned.refreshToken || "",
            expiresIn: provisioned.expiresIn,
          }
        }
      } catch (upgradeError) {
        console.warn(`[Epic] Opportunistic deviceAuth upgrade during refresh failed for order ${orderId}:`, upgradeError)
      }
    }

    await updateEpicSessionTokens(orderId, leaseId, {
      accessToken: data.access_token,
      refreshToken: nextRefreshToken,
      expiresIn: data.expires_in,
      tokenClient: refreshClient,
    })
    return {
      accessToken: data.access_token,
      refreshToken: nextRefreshToken,
      expiresIn: data.expires_in,
    }
  } finally {
    await releaseEpicRefreshLease(orderId, leaseId)
  }
}

export { OAUTH_BASE }
