import { after } from "next/server"
import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { entries } from "@/lib/db/schema"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { buildFortniteLoginLink } from "@/lib/bot-status"
import { extractHtmlErrorSummary, fetchEpicAccount, isEpicDeviceAuthClientKey } from "@/lib/epic-clients"
import { ensurePersistentDeviceAuth } from "@/lib/epic-device-auth"
import { getEpicSession, hasUsableEpicSession } from "@/lib/epic-sessions"
import { EpicRefreshError, refreshEpicSession } from "@/lib/epic-refresh"

type EpicExchangeResponse = {
  code?: string
  error?: string
  errorMessage?: string
  errorCode?: string
}

export type EpicExchangeErrorOptions = {
  requiresReauthentication?: boolean
  epicStatus?: number
  epicErrorCode?: string
}

export class EpicExchangeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly options: EpicExchangeErrorOptions = {},
  ) {
    super(message)
    this.name = "EpicExchangeError"
  }
}

async function requestExchange(token: string) {
  try {
    const result = await fetchEpicAccount("/account/api/oauth/exchange", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    })
    return {
      response: result.response,
      data: result.data as EpicExchangeResponse,
      isJson: result.isJson,
      raw: result.raw,
      host: result.host,
    }
  } catch (error) {
    throw new EpicExchangeError(
      error instanceof Error ? error.message : "Unable to reach Epic exchange service",
      502,
      { requiresReauthentication: false },
    )
  }
}

/**
 * Generates a fresh single-use Epic exchange code for an order with a saved Epic session,
 * refreshing the session proactively or on 401/403 rejection.
 */
export async function createEpicExchangeCode(orderId: number): Promise<string> {
  await ensureOrderTrackingSchema()

  const account = await getEpicSession(orderId)
  if (!account || !hasUsableEpicSession(account)) {
    throw new EpicExchangeError("No authenticated Epic account for this order", 404)
  }

  let accessToken = account.accessToken ?? ""
  const hasRefreshCapability = Boolean(
    account.refreshToken || (account.deviceAuthId && account.deviceAuthSecret && account.accountId),
  )
  const shouldRefresh = Boolean(
    hasRefreshCapability &&
      (!accessToken || (account.expiresAt && account.expiresAt.getTime() <= Date.now() + 30_000)),
  )

  if (shouldRefresh) {
    try {
      const refreshed = await refreshEpicSession(orderId, { force: !accessToken })
      accessToken = refreshed.accessToken
    } catch (error) {
      const message = error instanceof Error ? error.message : "Epic session refresh failed"
      console.error(`[Epic] Order ${orderId}: proactive refresh failed`, message)
      if (!accessToken) {
        if (error instanceof EpicRefreshError && error.isAuthFailure) {
          throw new EpicExchangeError(
            "Epic session expired and could not be refreshed. Re-authenticate this order.",
            409,
            { requiresReauthentication: true },
          )
        }
        throw new EpicExchangeError(message, 502, { requiresReauthentication: false })
      }
    }
  }

  if (!accessToken) {
    throw new EpicExchangeError(
      "Epic access token is missing and cannot be refreshed. Re-authenticate this order.",
      409,
      { requiresReauthentication: true },
    )
  }

  let result = await requestExchange(accessToken)
  let tokenRejected = result.isJson && (result.response.status === 401 || result.response.status === 403)

  if (tokenRejected) {
    if (!hasRefreshCapability) {
      throw new EpicExchangeError(
        "Epic access token expired and no refresh capability is stored. Re-authenticate this order.",
        409,
        {
          requiresReauthentication: true,
          epicStatus: result.response.status,
          epicErrorCode: result.data.errorCode,
        },
      )
    }

    try {
      console.log(`[Epic] Order ${orderId}: access token rejected, refreshing session`)
      const refreshed = await refreshEpicSession(orderId, {
        force: true,
        rejectedAccessToken: accessToken,
      })
      accessToken = refreshed.accessToken
      result = await requestExchange(accessToken)
      tokenRejected = result.isJson && (result.response.status === 401 || result.response.status === 403)
    } catch (refreshError) {
      const message = refreshError instanceof Error ? refreshError.message : "Epic session refresh failed"
      console.error(`[Epic] Order ${orderId}: refresh failed`, message)
      if (refreshError instanceof EpicRefreshError && refreshError.isAuthFailure) {
        throw new EpicExchangeError(
          "Epic access token expired and the saved refresh token could not be used. Re-authenticate this order.",
          409,
          { requiresReauthentication: true },
        )
      }
      throw new EpicExchangeError(message, 502, { requiresReauthentication: false })
    }
  }

  if (tokenRejected) {
    console.error(`[Epic] Exchange rejected after refresh for order ${orderId}`, {
      host: result.host,
      status: result.response.status,
      error: result.data.error,
      errorMessage: result.data.errorMessage,
      errorCode: result.data.errorCode,
    })
    throw new EpicExchangeError(
      result.data.errorMessage || result.data.error || "Epic exchange rejected after refresh. Re-authenticate this order.",
      409,
      {
        requiresReauthentication: true,
        epicStatus: result.response.status,
        epicErrorCode: result.data.errorCode,
      },
    )
  }

  if (!result.response.ok || !result.isJson) {
    const htmlSummary = !result.isJson ? extractHtmlErrorSummary(result.raw) : null
    console.error(`[Epic] Exchange failed for order ${orderId}`, {
      host: result.host,
      status: result.response.status,
      isJson: result.isJson,
      error: result.data.error,
      errorMessage: result.data.errorMessage,
      errorCode: result.data.errorCode,
      htmlSummary: htmlSummary ?? undefined,
    })
    const message = !result.isJson
      ? `Epic exchange blocked upstream (HTTP ${result.response.status}${htmlSummary ? `: ${htmlSummary}` : ""})`
      : result.data.errorMessage || result.data.error || `Epic exchange failed with HTTP ${result.response.status}`
    throw new EpicExchangeError(
      message,
      502,
      {
        requiresReauthentication: false,
        epicStatus: result.response.status,
        epicErrorCode: result.data.errorCode,
      },
    )
  }

  if (!result.data.code) {
    throw new EpicExchangeError("Epic did not return an exchange code", 502, {
      requiresReauthentication: false,
    })
  }

  const latest = await getEpicSession(orderId)
  if (latest?.accountId && latest.accessToken && !isEpicDeviceAuthClientKey(latest.deviceAuthClient)) {
    const upgrade = async () => {
      try {
        await ensurePersistentDeviceAuth(orderId)
      } catch {
        // Non-fatal opportunistic upgrade; exchange code is already valid.
      }
    }
    try {
      // The code is ready, so nobody has to wait for this.
      after(upgrade)
    } catch {
      await upgrade()
    }
  }

  return result.data.code
}

/**
 * Generates a fresh Fortnite login link for an order and persists it onto entries.game_login_link.
 */
export async function generateFreshFortniteLoginLink(
  orderId: number,
): Promise<{ link: string; orderStatus: string | null }> {
  const code = await createEpicExchangeCode(orderId)
  const link = buildFortniteLoginLink(code)
  const updated = await db
    .update(entries)
    .set({ gameLoginLink: link })
    .where(eq(entries.id, orderId))
    .returning({ orderStatus: entries.orderStatus })

  return {
    link,
    orderStatus: updated[0]?.orderStatus ?? null,
  }
}
