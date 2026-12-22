import { NextRequest, NextResponse } from "next/server"
import { eq } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, feeConfig, presets } from "@/lib/db/schema"
import { resolveOrderPlatformFee } from "@/lib/platform-fees"
import { fetchU7buyOrderDetail } from "@/lib/u7buy-fulfillment"
import {
  extractU7buyOrderFinancials,
  isU7buyOrderRecord,
  mergeU7buyOrderUpdate,
  normalizeU7buyOrderId,
  parseU7buyTimestamp,
  pickU7buyOrderTimestamp,
  sanitizePlatformChatId,
} from "@/lib/u7buy-order-utils"
import { getLatestU7buySession } from "@/lib/u7buy-session"
import { resolveU7buyConversationId } from "@/lib/u7buy-talkjs"
import { maybeSendU7buyGreeting } from "@/lib/marketplace-greeting"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    if (!sessionUser?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { id: rawId } = await params
    const orderId = Number(rawId)
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: "Invalid order ID" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()
    const rows = await db
      .select({
        id: entries.id,
        source: entries.source,
        platform: entries.platform,
        externalOrderId: entries.externalOrderId,
        u7buyOrderId: entries.u7buyOrderId,
        service: entries.service,
        orderStatus: entries.orderStatus,
        orderAmount: entries.orderAmount,
        orderCost: entries.orderCost,
        orderFee: entries.orderFee,
        earned: entries.earned,
        paid: entries.paid,
        feeAmt: entries.feeAmt,
        profit: entries.profit,
        vbucksAmount: entries.vbucksAmount,
        buyerUsername: entries.buyerUsername,
        buyerExternalId: entries.buyerExternalId,
        chatId: entries.chatId,
        waitingSince: entries.waitingSince,
        date: entries.date,
        originalCurrency: entries.originalCurrency,
        exchangeRate: entries.exchangeRate,
        playerokDealCompleted: entries.playerokDealCompleted,
        playerokMessageSent: entries.playerokMessageSent,
        playerokAuthMessageSent: entries.playerokAuthMessageSent,
        greetingMessageSent: entries.greetingMessageSent,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const existing = rows[0]
    if (!existing) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }
    if (!isU7buyOrderRecord(existing.source, existing.platform)) {
      return NextResponse.json({ error: "This order is not a U7BUY order." }, { status: 400 })
    }

    const u7OrderId = normalizeU7buyOrderId(existing.externalOrderId || existing.u7buyOrderId)
    if (!u7OrderId) {
      return NextResponse.json({ error: "No U7BUY order ID linked to this entry." }, { status: 400 })
    }

    const u7Session = await getLatestU7buySession()
    if (!u7Session) {
      return NextResponse.json(
        { error: "No U7BUY session saved on Ledger. Click [Sync U7BUY] in the extension first." },
        { status: 400 },
      )
    }

    const detailRes = await fetchU7buyOrderDetail(u7Session, u7OrderId)
    if (!detailRes.ok || !detailRes.data) {
      return NextResponse.json(
        { error: detailRes.error || "Could not fetch U7BUY order details." },
        { status: detailRes.authError ? 401 : 502 },
      )
    }

    const detail = detailRes.data
    let chatId = sanitizePlatformChatId(existing.chatId)
    const buyerMemberId = detail.memberId ? String(detail.memberId).trim() : existing.buyerExternalId?.trim() || ""
    if (!chatId && buyerMemberId) {
      const conv = await resolveU7buyConversationId(u7Session, {
        orderId: u7OrderId,
        orderNo: detail.orderNo || null,
        productName: detail.productName || existing.service,
        buyerMemberId,
      })
      if (conv.ok) chatId = conv.conversationId
    }

    const financials = extractU7buyOrderFinancials({
      toBeEarned: detail.toBeEarned,
      subTotal: detail.subTotal,
      price: detail.price,
      quantity: detail.quantity,
      commissionFee: detail.commissionFee,
      commissionRate: detail.commissionRate,
    })
    const timestamp = parseU7buyTimestamp(pickU7buyOrderTimestamp(detail as Record<string, unknown>))
    const [savedPresets, savedFees] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
    ])
    const resolvedFee = resolveOrderPlatformFee("u7buy", financials.amountUsd, savedFees, financials)

    const { updates } = mergeU7buyOrderUpdate({
      existing,
      incomingTitle: detail.productName || null,
      incomingAmountUsd: financials.amountUsd,
      incomingFeeUsd: resolvedFee.feeUsd,
      incomingFeePercent: resolvedFee.feePercent,
      incomingBuyerUsername: detail.memberName?.trim() || null,
      incomingBuyerExternalId: buyerMemberId || null,
      incomingChatId: chatId,
      incomingDate: timestamp.toISOString().slice(0, 10),
      incomingWaitingSince: timestamp.toISOString(),
      incomingCurrency: detail.currency?.trim().toUpperCase() || "USD",
      incomingStatusCode: detail.orderStatus ?? null,
      incomingStatusName: detail.orderStatusName ?? null,
      incomingFlags: {
        payDisputeFlag: Number(detail.payDisputeFlag ?? 0) || 0,
        disputeFlag: Number(detail.disputeFlag ?? 0) || 0,
        cancelFlag: Number(detail.cancelFlag ?? 0) || 0,
      },
      savedPresets,
    })

    await db.update(entries).set(updates).where(eq(entries.id, orderId))

    await maybeSendU7buyGreeting({
      entryId: orderId,
      orderId: u7OrderId,
      orderNo: detail.orderNo || null,
      productName: updates.service ?? existing.service ?? detail.productName,
      buyerExternalId: updates.buyerExternalId ?? existing.buyerExternalId ?? buyerMemberId,
      chatId: updates.chatId ?? existing.chatId ?? chatId,
      orderStatus: updates.orderStatus ?? existing.orderStatus,
      waitingSince: updates.waitingSince ?? existing.waitingSince,
      date: updates.date ?? existing.date,
      statusCode: detail.orderStatus ?? null,
      greetingMessageSent: existing.greetingMessageSent,
      playerokAuthMessageSent: existing.playerokAuthMessageSent,
      playerokMessageSent: existing.playerokMessageSent,
      playerokDealCompleted: existing.playerokDealCompleted,
      session: u7Session,
    }).catch(() => {})

    return NextResponse.json({
      ok: true,
      message: "Order details synced from U7BUY.",
      buyerUsername: updates.buyerUsername ?? existing.buyerUsername,
      chatId: updates.chatId ?? existing.chatId,
      orderStatus: updates.orderStatus ?? existing.orderStatus,
    })
  } catch (err) {
    console.error("[U7BUY] POST /api/orders/[id]/u7buy-sync failed:", err)
    return NextResponse.json({ error: "Failed to sync order from U7BUY" }, { status: 500 })
  }
}
