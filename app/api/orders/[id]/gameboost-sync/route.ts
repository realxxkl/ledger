import { NextRequest, NextResponse } from "next/server"
import { eq } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, feeConfig, presets } from "@/lib/db/schema"
import { resolveOrderPlatformFee } from "@/lib/platform-fees"
import { fetchGameboostOrderDetail } from "@/lib/gameboost-fulfillment"
import {
  extractGameboostOrderFinancials,
  isGameboostOrderRecord,
  mergeGameboostOrderUpdate,
  normalizeGameboostOrderId,
  parseGameboostTimestamp,
} from "@/lib/gameboost-order-utils"
import { getLatestGameboostSession } from "@/lib/gameboost-session"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!sessionUser?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { id: rawId } = await params
    const orderId = Number(rawId)
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: "Invalid order ID" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()
    const existingRows = await db
      .select()
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)
    const existing = existingRows[0]
    if (!existing) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }
    if (!isGameboostOrderRecord(existing.source, existing.platform)) {
      return NextResponse.json({ error: "Order is not a GameBoost order" }, { status: 400 })
    }

    const extId = existing.externalOrderId || existing.u7buyOrderId
    if (!extId) {
      return NextResponse.json({ error: "Missing GameBoost order ID on entry" }, { status: 400 })
    }

    const body = (await request.json().catch(() => null)) as {
      order?: unknown
      eurToUsdRate?: number | string | null
    } | null
    const gbSession = await getLatestGameboostSession()

    let ord: Record<string, unknown>
    let eurToUsdRate: number | null = gbSession?.eurToUsdRate ?? null

    if (body?.order && typeof body.order === "object" && !Array.isArray(body.order)) {
      const providedOrder = body.order as Record<string, unknown>
      if (
        providedOrder.id !== undefined &&
        providedOrder.id !== null &&
        String(providedOrder.id).trim() !== ""
      ) {
        const providedId = normalizeGameboostOrderId(String(providedOrder.id))
        const expectedId = normalizeGameboostOrderId(extId)
        if (providedId !== expectedId) {
          return NextResponse.json(
            { error: `GameBoost order ID mismatch (expected ${expectedId}, got ${providedId}).` },
            { status: 400 },
          )
        }
      }
      ord = providedOrder
      const bodyRate = Number(body.eurToUsdRate)
      if (Number.isFinite(bodyRate) && bodyRate > 0) {
        eurToUsdRate = bodyRate
      }
    } else {
      if (!gbSession) {
        return NextResponse.json(
          { error: "No GameBoost session saved on Ledger. Click [Sync GameBoost] in the extension first." },
          { status: 400 },
        )
      }

      const detail = await fetchGameboostOrderDetail(gbSession, extId)
      if (!detail.ok || !detail.order) {
        return NextResponse.json(
          { error: detail.error || "Could not load GameBoost order detail." },
          { status: detail.authError ? 401 : 502 },
        )
      }

      ord = detail.order as Record<string, unknown>
      eurToUsdRate = detail.eurToUsdRate
    }

    const buyerObj =
      ord.buyer && typeof ord.buyer === "object" ? (ord.buyer as Record<string, unknown>) : null
    const [savedPresets, savedFees] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
    ])
    const financials = extractGameboostOrderFinancials(ord, eurToUsdRate)
    const resolvedFee = resolveOrderPlatformFee("gameboost", financials.amountUsd, savedFees, financials)
    const ts = parseGameboostTimestamp(ord.sold_at ?? ord.created_at)
    const waitingSince = ts.toISOString()

    const { updates } = mergeGameboostOrderUpdate({
      existing,
      incomingTitle: typeof ord.title === "string" ? ord.title : null,
      incomingAmountUsd: financials.amountUsd,
      incomingFeeUsd: resolvedFee.feeUsd,
      incomingFeePercent: resolvedFee.feePercent,
      incomingBuyerUsername: typeof buyerObj?.username === "string" ? buyerObj.username : null,
      incomingBuyerExternalId:
        buyerObj?.id !== undefined && buyerObj?.id !== null ? String(buyerObj.id) : null,
      incomingChatId: sanitizePlatformChatId(
        ord.conversation_id !== undefined && ord.conversation_id !== null
          ? String(ord.conversation_id)
          : null,
      ),
      incomingDate: waitingSince.slice(0, 10),
      incomingWaitingSince: waitingSince,
      incomingCurrency: financials.currency,
      incomingStatus: typeof ord.status === "string" ? ord.status : null,
      savedPresets,
    })

    await db.update(entries).set(updates).where(eq(entries.id, orderId))

    return NextResponse.json({
      ok: true,
      message: "Order details synced from GameBoost.",
      status: updates.orderStatus,
    })
  } catch (err) {
    console.error("[GameBoost] POST /api/orders/[id]/gameboost-sync failed:", err)
    return NextResponse.json({ error: "Failed to sync GameBoost order" }, { status: 500 })
  }
}
