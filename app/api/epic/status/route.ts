import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { eq } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { entries } from "@/lib/db/schema"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { getEpicVBucksBalance } from "@/lib/epic-balance"
import {
  extractHtmlErrorSummary,
  fetchEpicAccount,
  getEpicClientBasicToken,
  isEpicDeviceAuthClientKey,
  type EpicFetchResult,
} from "@/lib/epic-clients"
import { provisionDeviceAuthFromAccessToken } from "@/lib/epic-device-auth"
import { sendPlayerokAuthMessage } from "@/lib/playerok-fulfillment"
import { sendU7buyAuthMessage } from "@/lib/u7buy-fulfillment"
import { isU7buyOrderRecord } from "@/lib/u7buy-order-utils"
import { sendGameboostAuthMessage } from "@/lib/gameboost-fulfillment"
import { isGameboostOrderRecord } from "@/lib/gameboost-order-utils"
import {
  acquireEpicRefreshLease,
  clearExpiredEpicAuthLink,
  getEpicSession,
  hasUsableEpicSession,
  releaseEpicRefreshLease,
  saveEpicSession,
} from "@/lib/epic-sessions"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  try {
    const reqHeaders = request.headers
    const session = await auth.api.getSession({ headers: reqHeaders })
    const webhookSecret = reqHeaders.get("x-webhook-secret")
    const isWebhookAuthorized = isInternalRequest(request) || Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ status: "error", error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    const numericOrderId = Number(body?.orderId)
    if (!Number.isInteger(numericOrderId) || numericOrderId <= 0) {
      return NextResponse.json({ status: "error", error: "Missing order ID" }, { status: 400 })
    }

    const switchBasicToken = getEpicClientBasicToken("switch")
    if (!switchBasicToken) {
      return NextResponse.json({ status: "error", error: "Epic authentication is not configured" }, { status: 500 })
    }

    await ensureOrderTrackingSchema()

    const existing = await getEpicSession(numericOrderId)
    const leaseId = crypto.randomUUID()
    let leased: Awaited<ReturnType<typeof acquireEpicRefreshLease>> | null = null

    if (existing) {
      leased = await acquireEpicRefreshLease(numericOrderId, leaseId, 20_000)
      if (!leased) {
        return NextResponse.json({ status: "pending" })
      }
    }

    try {
      const bodyDeviceCode =
        typeof body?.deviceCode === "string" && body.deviceCode.trim() ? body.deviceCode.trim() : null

      if (bodyDeviceCode && leased?.authDeviceCode && leased.authDeviceCode !== bodyDeviceCode) {
        return NextResponse.json({ status: "superseded" })
      }

      if (bodyDeviceCode && hasUsableEpicSession(leased) && !leased?.authLink && !leased?.authDeviceCode) {
        return NextResponse.json({
          status: "completed",
          displayName: leased?.displayName || "Epic account",
          accountId: leased?.accountId ?? undefined,
          deviceAuth: isEpicDeviceAuthClientKey(leased?.deviceAuthClient) ? "created" : "legacy",
          deviceAuthClient: isEpicDeviceAuthClientKey(leased?.deviceAuthClient) ? leased.deviceAuthClient : null,
        })
      }

      const resolvedDeviceCode = bodyDeviceCode || leased?.authDeviceCode || null
      if (!resolvedDeviceCode) {
        if (hasUsableEpicSession(leased) && !leased?.authLink) {
          return NextResponse.json({
            status: "completed",
            displayName: leased?.displayName || "Epic account",
            accountId: leased?.accountId ?? undefined,
            deviceAuth: isEpicDeviceAuthClientKey(leased?.deviceAuthClient) ? "created" : "legacy",
            deviceAuthClient: isEpicDeviceAuthClientKey(leased?.deviceAuthClient) ? leased.deviceAuthClient : null,
          })
        }
        return NextResponse.json({
          status: "expired",
          error: "Epic auth link expired. Generate a new link.",
        })
      }

      let tokenResult: EpicFetchResult
      try {
        tokenResult = await fetchEpicAccount("/account/api/oauth/token", {
          method: "POST",
          headers: {
            Authorization: `Basic ${switchBasicToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ grant_type: "device_code", device_code: resolvedDeviceCode }),
        })
      } catch {
        return NextResponse.json({ status: "pending", transientError: true })
      }

      const { response: tokenResponse, raw: tokenRaw, data: tokenData, isJson, host } = tokenResult

      if (!tokenResponse.ok || !isJson) {
        const errorCode = String(tokenData.errorCode || tokenData.error || "").toLowerCase()
        if (errorCode.includes("authorization_pending") || errorCode.includes("authorization-pending")) {
          return NextResponse.json({ status: "pending" })
        }
        if (errorCode.includes("slow_down")) {
          return NextResponse.json({ status: "pending", slowDown: true })
        }
        if (tokenResponse.status >= 500 || tokenResponse.status === 429 || !isJson) {
          console.warn(`[Epic] Transient/non-JSON response while polling order ${numericOrderId}`, {
            host,
            status: tokenResponse.status,
            isJson,
            htmlSummary: !isJson ? extractHtmlErrorSummary(tokenRaw) : undefined,
          })
          return NextResponse.json({ status: "pending", transientError: true })
        }

        await clearExpiredEpicAuthLink(numericOrderId, resolvedDeviceCode)
        return NextResponse.json({
          status: "expired",
          error:
            (typeof tokenData.errorMessage === "string" && tokenData.errorMessage) ||
            "Epic authorization link expired. Generate a new one.",
        })
      }

      if (
        typeof tokenData.account_id !== "string" ||
        !tokenData.account_id ||
        typeof tokenData.access_token !== "string" ||
        !tokenData.access_token
      ) {
        console.error("[Epic] Device authorization response missing account_id or access_token")
        return NextResponse.json(
          {
            status: "error",
            error: "Epic did not return an authenticated account session. Try authorizing again.",
          },
          { status: 502 },
        )
      }

      let displayName = typeof tokenData.displayName === "string" ? tokenData.displayName : "Epic account"
      try {
        const profileResult = await fetchEpicAccount(
          `/account/api/public/account/${encodeURIComponent(tokenData.account_id)}`,
          {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
          },
        )
        if (profileResult.response.ok && profileResult.isJson) {
          const profileName = profileResult.data.displayName
          if (typeof profileName === "string" && profileName) displayName = profileName
        }
      } catch {
        // Non-fatal; fallback to displayName from tokenData
      }

      const provisioned = await provisionDeviceAuthFromAccessToken(
        tokenData.account_id,
        tokenData.access_token,
      )

      let activeAccessToken = tokenData.access_token
      if (provisioned) {
        await saveEpicSession({
          orderId: numericOrderId,
          accountId: tokenData.account_id,
          displayName,
          accessToken: provisioned.accessToken,
          refreshToken: provisioned.refreshToken,
          expiresIn: provisioned.expiresIn,
          tokenClient: provisioned.tokenClient,
          deviceAuthId: provisioned.deviceAuthId,
          deviceAuthSecret: provisioned.deviceAuthSecret,
          deviceAuthClient: provisioned.deviceAuthClient,
        })
        activeAccessToken = provisioned.accessToken
      } else {
        if (typeof tokenData.refresh_token !== "string" || !tokenData.refresh_token.trim()) {
          console.error("[Epic] Device authorization response did not contain a refreshable session and deviceAuth provisioning failed")
          return NextResponse.json(
            {
              status: "error",
              error: "Epic did not provide a refresh token. This account was not saved; try authorizing it again.",
            },
            { status: 502 },
          )
        }

        await saveEpicSession({
          orderId: numericOrderId,
          accountId: tokenData.account_id,
          displayName,
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token,
          expiresIn: typeof tokenData.expires_in === "number" ? tokenData.expires_in : undefined,
          tokenClient: "switch",
          deviceAuthId: null,
          deviceAuthSecret: null,
          deviceAuthClient: null,
        })
      }

      let vbucksBefore: number | undefined
      let balanceWarning: string | undefined
      try {
        let balance
        try {
          balance = await getEpicVBucksBalance(tokenData.account_id, activeAccessToken)
        } catch (primaryBalanceError) {
          if (provisioned && activeAccessToken !== tokenData.access_token) {
            balance = await getEpicVBucksBalance(tokenData.account_id, tokenData.access_token)
          } else {
            throw primaryBalanceError
          }
        }
        vbucksBefore = balance.totalVBucks
        await db.update(entries).set({ vbucksBefore }).where(eq(entries.id, numericOrderId))
      } catch (error) {
        console.error(`[Epic] Could not record starting VBucks balance for order ${numericOrderId}`, error)
        balanceWarning = "Epic account connected, but the starting VBucks balance could not be saved."
      }

      const [entryPlatform] = await db
        .select({ source: entries.source, platform: entries.platform })
        .from(entries)
        .where(eq(entries.id, numericOrderId))
        .limit(1)
      const isU7 = isU7buyOrderRecord(entryPlatform?.source, entryPlatform?.platform)
      const isGb = isGameboostOrderRecord(entryPlatform?.source, entryPlatform?.platform)
      const playerokAuth = isGb
        ? await sendGameboostAuthMessage(numericOrderId)
        : isU7
          ? await sendU7buyAuthMessage(numericOrderId)
          : await sendPlayerokAuthMessage(numericOrderId)
      let playerokAuthWarning: string | undefined
      if (playerokAuth.attempted && !playerokAuth.sent && playerokAuth.error) {
        const label = isGb ? "GameBoost" : isU7 ? "U7BUY" : "PlayerOK"
        console.warn(`[Epic] ${label} auth notification failed for order ${numericOrderId}: ${playerokAuth.error}`)
        playerokAuthWarning = `Epic account connected, but ${label} chat message failed: ${playerokAuth.error}`
      }

      return NextResponse.json({
        status: "completed",
        displayName,
        accountId: tokenData.account_id,
        vbucksBefore,
        balanceWarning,
        playerokAuthMessageSent: playerokAuth.sent,
        playerokAuthWarning,
        deviceAuth: provisioned ? "created" : "failed",
        deviceAuthClient: provisioned?.deviceAuthClient ?? null,
      })
    } finally {
      if (leased) {
        await releaseEpicRefreshLease(numericOrderId, leaseId).catch(() => {})
      }
    }
  } catch (error) {
    console.error("[v0] Epic authorization status failed:", error)
    return NextResponse.json({ status: "error", error: "Unable to check Epic authorization" }, { status: 500 })
  }
}
