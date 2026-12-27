import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { desc, eq, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, feeConfig, presets } from "@/lib/db/schema"
import { isFulfilledOrCompletedStatus, parseVbucksAmount } from "@/lib/bot-status"
import { resolveOrderPlatformFee } from "@/lib/platform-fees"
import {
  findMatchingPreset,
  getPresetCost,
  normalizeItemTitle,
} from "@/lib/playerok-order-utils"
import { fetchU7buyOrderDetail, type U7buyOrderDetail } from "@/lib/u7buy-fulfillment"
import {
  U7BUY_PLATFORM,
  U7BUY_SOURCE,
  extractU7buyOrderFinancials,
  isPlaceholderU7buyTitle,
  isUnpaidGhostU7buyOrder,
  mapU7buyStatusCode,
  mergeU7buyOrderUpdate,
  normalizeU7buyOrderId,
  parseU7buyTimestamp,
  pickU7buyOrderTimestamp,
  sanitizePlatformChatId,
} from "@/lib/u7buy-order-utils"
import { getLatestU7buySession, u7buyApiFetch } from "@/lib/u7buy-session"
import { resolveU7buyConversationId } from "@/lib/u7buy-talkjs"
import { isAutoGreetingEnabled, maybeSendU7buyGreeting } from "@/lib/marketplace-greeting"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const MAX_DETAIL_ENRICHMENTS = 15

type U7buyListRow = {
  orderId?: string | number
  orderNo?: string
  productName?: string
  status?: number
  statusName?: string
  price?: string | number
  quantity?: number
  amount?: string | number
  currency?: string
  placedTime?: number | string
  memberId?: string | number
  memberName?: string
  viewFlag?: number
  payDisputeFlag?: number
  disputeFlag?: number
  cancelFlag?: number
}

const EXISTING_ENTRY_SELECTION = {
  id: entries.id,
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
}

export async function POST(request: NextRequest) {
  try {
    const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = isInternalRequest(request) || Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!sessionUser?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOrderTrackingSchema()
    const u7Session = await getLatestU7buySession()
    if (!u7Session) {
      return NextResponse.json(
        { error: "No U7BUY session saved on Ledger. Open u7buy.com and click [Sync U7BUY] in the extension first." },
        { status: 400 },
      )
    }

    const [ordersRes, disputesRes] = await Promise.all([
      u7buyApiFetch<{ total?: number; rows?: U7buyListRow[] }>(
        u7Session,
        "/api/order/seller/list?pageNum=1&pageSize=50",
        { method: "GET" },
      ),
      u7buyApiFetch<{ total?: number; rows?: U7buyListRow[] }>(
        u7Session,
        "/api/order/seller/dispute/list?pageNum=1&pageSize=30",
        { method: "GET", referer: "https://www.u7buy.com/member/sold-order?tab=afterSales" },
      ),
    ])

    if (!ordersRes.ok) {
      return NextResponse.json(
        { error: ordersRes.error || "Failed to fetch U7BUY orders." },
        { status: ordersRes.authError ? 401 : 502 },
      )
    }

    const combinedById = new Map<string, U7buyListRow>()
    for (const row of ordersRes.data?.rows ?? []) {
      const id = normalizeU7buyOrderId(row.orderId !== undefined ? String(row.orderId) : row.orderNo)
      if (id) combinedById.set(id, row)
    }
    if (disputesRes.ok) {
      for (const row of disputesRes.data?.rows ?? []) {
        const id = normalizeU7buyOrderId(row.orderId !== undefined ? String(row.orderId) : row.orderNo)
        if (id && !combinedById.has(id)) {
          combinedById.set(id, row)
        }
      }
    }

    const [savedPresets, savedFees, autoGreetingEnabled] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
      isAutoGreetingEnabled(),
    ])
    let synced = 0
    let updated = 0
    let skippedGhosts = 0
    let detailLookups = 0

    for (const [orderId, row] of combinedById.entries()) {
      const existingRows = await db
        .select(EXISTING_ENTRY_SELECTION)
        .from(entries)
        .where(
          sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${orderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${orderId})`,
        )
        .orderBy(desc(entries.createdAt), desc(entries.id))
        .limit(1)
      const existing = existingRows[0] ?? null

      if (!existing && isUnpaidGhostU7buyOrder(row as Record<string, unknown>)) {
        skippedGhosts += 1
        continue
      }

      const statusCode = row.status !== undefined && row.status !== null ? Number(row.status) : null
      const needsDetail =
        detailLookups < MAX_DETAIL_ENRICHMENTS &&
        (!existing ||
          !existing.buyerUsername?.trim() ||
          !sanitizePlatformChatId(existing.chatId) ||
          (statusCode !== null && statusCode <= 3))

      let detail: U7buyOrderDetail | null = null
      let resolvedChatId: string | null = existing?.chatId ? sanitizePlatformChatId(existing.chatId) : null

      if (needsDetail) {
        detailLookups += 1
        const detailRes = await fetchU7buyOrderDetail(u7Session, orderId)
        if (detailRes.ok && detailRes.data) {
          detail = detailRes.data
          const buyerMemberId =
            (detail.memberId ? String(detail.memberId).trim() : "") ||
            (row.memberId ? String(row.memberId).trim() : "")
          if (!resolvedChatId && buyerMemberId && (statusCode === null || statusCode <= 3 || !existing)) {
            const conv = await resolveU7buyConversationId(u7Session, {
              orderId,
              orderNo: detail.orderNo || row.orderNo || null,
              productName: detail.productName || row.productName || null,
              buyerMemberId,
            })
            if (conv.ok) {
              resolvedChatId = conv.conversationId
            }
          }
        }
      }

      const mergedRaw = {
        ...(row as Record<string, unknown>),
        ...((detail ?? {}) as Record<string, unknown>),
      }
      if (!existing && isUnpaidGhostU7buyOrder(mergedRaw)) {
        skippedGhosts += 1
        continue
      }

      const incomingTitle = (detail?.productName || row.productName || "").trim()
      const buyerUsername =
        detail?.memberName?.trim() ||
        row.memberName?.trim() ||
        null
      const buyerExternalId =
        (detail?.memberId ? String(detail.memberId).trim() : "") ||
        (row.memberId ? String(row.memberId).trim() : "") ||
        null
      const effectiveStatus = detail?.orderStatus ?? statusCode
      const effectiveStatusName = detail?.orderStatusName ?? row.statusName ?? null
      const flags = {
        payDisputeFlag: Number(detail?.payDisputeFlag ?? row.payDisputeFlag ?? 0) || 0,
        disputeFlag: Number(detail?.disputeFlag ?? row.disputeFlag ?? 0) || 0,
        cancelFlag: Number(detail?.cancelFlag ?? row.cancelFlag ?? 0) || 0,
      }
      const financials = extractU7buyOrderFinancials({
        toBeEarned: detail?.toBeEarned,
        subTotal: detail?.subTotal,
        amount: row.amount,
        price: detail?.price ?? row.price,
        quantity: detail?.quantity ?? row.quantity,
        commissionFee: detail?.commissionFee,
        commissionRate: detail?.commissionRate,
      })
      const resolvedFee = resolveOrderPlatformFee("u7buy", financials.amountUsd, savedFees, financials)
      const timestamp = parseU7buyTimestamp(pickU7buyOrderTimestamp(mergedRaw))
      const waitingSince = timestamp.toISOString()
      const date = waitingSince.slice(0, 10)
      const currency = (detail?.currency || row.currency || "USD").trim().toUpperCase()

      if (existing) {
        const { updates } = mergeU7buyOrderUpdate({
          existing,
          incomingTitle,
          incomingAmountUsd: financials.amountUsd,
          incomingFeeUsd: resolvedFee.feeUsd,
          incomingFeePercent: resolvedFee.feePercent,
          incomingBuyerUsername: buyerUsername,
          incomingBuyerExternalId: buyerExternalId,
          incomingChatId: resolvedChatId,
          incomingDate: date,
          incomingWaitingSince: waitingSince,
          incomingCurrency: currency,
          incomingStatusCode: effectiveStatus,
          incomingStatusName: effectiveStatusName,
          incomingFlags: flags,
          savedPresets,
        })
        await db.update(entries).set(updates).where(eq(entries.id, existing.id))
        updated += 1
        await maybeSendU7buyGreeting({
          entryId: existing.id,
          orderId,
          orderNo: detail?.orderNo || row.orderNo || null,
          productName: updates.service ?? existing.service ?? incomingTitle,
          buyerExternalId: updates.buyerExternalId ?? existing.buyerExternalId ?? buyerExternalId,
          chatId: updates.chatId ?? existing.chatId ?? resolvedChatId,
          orderStatus: updates.orderStatus ?? existing.orderStatus,
          waitingSince: updates.waitingSince ?? existing.waitingSince ?? waitingSince,
          date: updates.date ?? existing.date ?? date,
          statusCode: effectiveStatus,
          greetingMessageSent: existing.greetingMessageSent,
          playerokAuthMessageSent: existing.playerokAuthMessageSent,
          playerokMessageSent: existing.playerokMessageSent,
          playerokDealCompleted: existing.playerokDealCompleted,
          session: u7Session,
          autoGreetingEnabled,
        }).catch(() => {})
      } else {
        const normalizedTitle = !isPlaceholderU7buyTitle(incomingTitle)
          ? normalizeItemTitle(incomingTitle)
          : "U7Buy Order"
        const matchedPreset = !isPlaceholderU7buyTitle(normalizedTitle)
          ? findMatchingPreset(normalizedTitle, savedPresets)
          : undefined
        const costStr = getPresetCost(matchedPreset)
        const costNum = Number(costStr) || 0
        const statusInfo = mapU7buyStatusCode(effectiveStatus, effectiveStatusName, flags)
        const amountStr = financials.amountUsd.toFixed(2)
        const feeStr = resolvedFee.feeUsd.toFixed(2)
        const isCompleted = isFulfilledOrCompletedStatus(statusInfo.ledgerStatus)

        const [inserted] = await db
          .insert(entries)
          .values({
            service: normalizedTitle,
            platform: U7BUY_PLATFORM,
            source: U7BUY_SOURCE,
            date,
            waitingSince,
            earned: statusInfo.isRefunded ? "0" : isCompleted ? amountStr : "0",
            feePercent: String(resolvedFee.feePercent),
            feeAmt: statusInfo.isRefunded ? "0" : isCompleted ? feeStr : "0",
            paid: statusInfo.isRefunded ? "0" : isCompleted ? costStr : "0",
            profit: statusInfo.isRefunded
              ? "0"
              : isCompleted
                ? (financials.amountUsd - costNum - resolvedFee.feeUsd).toFixed(2)
                : "0",
            orderAmount: amountStr,
            orderCost: costStr,
            orderFee: feeStr,
            originalCurrency: currency,
            exchangeRate: "1",
            orderStatus: statusInfo.ledgerStatus,
            externalOrderId: orderId,
            u7buyOrderId: orderId,
            buyerUsername,
            buyerExternalId,
            chatId: resolvedChatId,
            vbucksAmount: parseVbucksAmount(normalizedTitle),
            playerokDealCompleted: statusInfo.isCompletedOnU7buy,
          })
          .returning({ id: entries.id })
        synced += 1
        if (inserted?.id) {
          await maybeSendU7buyGreeting({
            entryId: inserted.id,
            orderId,
            orderNo: detail?.orderNo || row.orderNo || null,
            productName: normalizedTitle,
            buyerExternalId,
            chatId: resolvedChatId,
            orderStatus: statusInfo.ledgerStatus,
            waitingSince,
            date,
            statusCode: effectiveStatus,
            greetingMessageSent: false,
            playerokAuthMessageSent: false,
            playerokMessageSent: false,
            playerokDealCompleted: statusInfo.isCompletedOnU7buy,
            session: u7Session,
            autoGreetingEnabled,
          }).catch(() => {})
        }
      }
    }

    return NextResponse.json({
      ok: true,
      synced,
      updated,
      skippedGhosts,
      total: combinedById.size,
      message: `Synced ${synced} new, updated ${updated} existing, skipped ${skippedGhosts} unpaid/ghost U7BUY order(s).`,
    })
  } catch (err) {
    console.error("[U7BUY] POST /api/u7buy/sync-orders failed:", err)
    return NextResponse.json({ error: "Failed to sync U7BUY orders" }, { status: 500 })
  }
}
