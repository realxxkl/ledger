import { NextRequest, NextResponse } from "next/server"
import { eq } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { EpicBalanceError, getEpicVBucksBalance } from "@/lib/epic-balance"
import { EpicRefreshError, refreshEpicSession } from "@/lib/epic-refresh"
import { getEpicSession } from "@/lib/epic-sessions"
import { entries } from "@/lib/db/schema"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const userSession = await auth.api.getSession({ headers: request.headers })
    if (!userSession?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const { id: rawId } = await params
    const orderId = Number(rawId)
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: "Invalid order ID" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()

    const orderRows = await db
      .select({ id: entries.id })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)
    if (!orderRows[0]) return NextResponse.json({ error: "Order not found" }, { status: 404 })

    const epicSession = await getEpicSession(orderId)
    if (!epicSession?.accountId) {
      return NextResponse.json({ error: "No authenticated Epic account for this order" }, { status: 404 })
    }

    let accessToken = epicSession.accessToken ?? ""
    const hasRefreshCapability = Boolean(
      epicSession.refreshToken ||
        (epicSession.deviceAuthId && epicSession.deviceAuthSecret && epicSession.accountId),
    )

    if (
      hasRefreshCapability &&
      (!accessToken || (epicSession.expiresAt && epicSession.expiresAt.getTime() <= Date.now() + 30_000))
    ) {
      try {
        const refreshed = await refreshEpicSession(orderId, { force: !accessToken })
        accessToken = refreshed.accessToken
      } catch (error) {
        if (!accessToken) {
          if (error instanceof EpicRefreshError && error.isAuthFailure) {
            return NextResponse.json(
              { error: "Epic session expired and could not be refreshed; re-authenticate this order" },
              { status: 409 },
            )
          }
          throw error
        }
      }
    }

    if (!accessToken) {
      return NextResponse.json({ error: "Epic access token is unavailable; re-authenticate this order" }, { status: 409 })
    }

    let balance
    try {
      balance = await getEpicVBucksBalance(epicSession.accountId, accessToken)
    } catch (error) {
      const rejected = error instanceof EpicBalanceError && (error.status === 401 || error.status === 403)
      if (!rejected || !hasRefreshCapability) {
        throw error
      }
      try {
        const refreshed = await refreshEpicSession(orderId, {
          force: true,
          rejectedAccessToken: accessToken,
        })
        accessToken = refreshed.accessToken
        balance = await getEpicVBucksBalance(epicSession.accountId, accessToken)
      } catch (refreshError) {
        if (refreshError instanceof EpicRefreshError && refreshError.isAuthFailure) {
          return NextResponse.json(
            { error: "Epic session expired and could not be refreshed; re-authenticate this order" },
            { status: 409 },
          )
        }
        throw refreshError
      }
    }

    await db.update(entries).set({ vbucksBefore: balance.totalVBucks }).where(eq(entries.id, orderId))
    return NextResponse.json(balance)
  } catch (error) {
    console.error("[Epic] Failed to sync VBucks balance:", error)
    return NextResponse.json({ error: "Could not retrieve the Epic VBucks balance" }, { status: 502 })
  }
}
