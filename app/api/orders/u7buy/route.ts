import { NextRequest, NextResponse } from "next/server"
import { desc, eq, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, feeConfig, presets } from "@/lib/db/schema"
import { isFulfilledOrCompletedStatus, parseVbucksAmount } from "@/lib/bot-status"
import { resolveOrderPlatformFee, type PlatformFeeRow } from "@/lib/platform-fees"
import {
  findMatchingPreset,
  getPresetCost,
  normalizeItemTitle,
} from "@/lib/playerok-order-utils"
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
import { isAutoGreetingEnabled, maybeSendU7buyGreeting } from "@/lib/marketplace-greeting"
import { getLatestU7buySession, type U7buySessionRecord } from "@/lib/u7buy-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-webhook-secret",
}

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: corsHeaders })
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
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

async function upsertSingleU7buyOrder(
  raw: Record<string, unknown>,
  savedPresets: Array<{ name: string; cost: string }>,
  savedFees: PlatformFeeRow[] = [],
  options?: {
    u7Session?: U7buySessionRecord | null
    autoGreetingEnabled?: boolean
  },
): Promise<{ status: "created" | "updated" | "skipped"; orderId?: string }> {
  const rawId =
    typeof raw.orderId === "string" || typeof raw.orderId === "number"
      ? String(raw.orderId)
      : typeof raw.orderNo === "string"
        ? raw.orderNo
        : ""
  const orderId = normalizeU7buyOrderId(rawId)
  if (!orderId) return { status: "skipped" }

  const rawTitle =
    typeof raw.productName === "string"
      ? raw.productName
      : typeof raw.itemTitle === "string"
        ? raw.itemTitle
        : typeof raw.title === "string"
          ? raw.title
          : ""
  const incomingTitle = rawTitle.trim()
  const buyerUsername =
    (typeof raw.memberName === "string" && raw.memberName.trim()) ||
    (typeof raw.buyerUsername === "string" && raw.buyerUsername.trim()) ||
    null
  const buyerExternalId =
    (raw.memberId !== undefined && raw.memberId !== null && String(raw.memberId).trim()) ||
    (typeof raw.buyerExternalId === "string" && raw.buyerExternalId.trim()) ||
    null
  const chatId = sanitizePlatformChatId(
    typeof raw.chatId === "string"
      ? raw.chatId
      : typeof raw.conversationId === "string"
        ? raw.conversationId
        : null,
  )
  const rawStatusCode = raw.orderStatus ?? raw.status
  const statusCode =
    rawStatusCode !== undefined && rawStatusCode !== null && String(rawStatusCode).trim() !== ""
      ? Number(rawStatusCode)
      : null
  const statusName =
    typeof raw.orderStatusName === "string"
      ? raw.orderStatusName
      : typeof raw.statusName === "string"
        ? raw.statusName
        : null
  const flags = {
    payDisputeFlag: Number(raw.payDisputeFlag ?? 0) || 0,
    disputeFlag: Number(raw.disputeFlag ?? 0) || 0,
    cancelFlag: Number(raw.cancelFlag ?? 0) || 0,
  }
  const currency =
    typeof raw.currency === "string" && raw.currency.trim()
      ? raw.currency.trim().toUpperCase()
      : "USD"
  const timestamp = parseU7buyTimestamp(pickU7buyOrderTimestamp(raw))
  const waitingSince = timestamp.toISOString()
  const date = waitingSince.slice(0, 10)

  const financials = extractU7buyOrderFinancials({
    toBeEarned: raw.toBeEarned,
    subTotal: raw.subTotal,
    amount: raw.amount,
    price: raw.price,
    quantity: raw.quantity,
    commissionFee: raw.commissionFee,
    commissionRate: raw.commissionRate,
  })
  const resolvedFee = resolveOrderPlatformFee("u7buy", financials.amountUsd, savedFees, financials)

  const existingRows = await db
    .select(EXISTING_ENTRY_SELECTION)
    .from(entries)
    .where(
      sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${orderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${orderId})`,
    )
    .orderBy(desc(entries.createdAt), desc(entries.id))
    .limit(1)

  const existing = existingRows[0]
  if (!existing && isUnpaidGhostU7buyOrder(raw)) {
    return { status: "skipped", orderId }
  }
  if (existing) {
    const { updates } = mergeU7buyOrderUpdate({
      existing,
      incomingTitle,
      incomingAmountUsd: financials.amountUsd,
      incomingFeeUsd: resolvedFee.feeUsd,
      incomingFeePercent: resolvedFee.feePercent,
      incomingBuyerUsername: buyerUsername,
      incomingBuyerExternalId: buyerExternalId,
      incomingChatId: chatId,
      incomingDate: date,
      incomingWaitingSince: waitingSince,
      incomingCurrency: currency,
      incomingStatusCode: statusCode,
      incomingStatusName: statusName,
      incomingFlags: flags,
      savedPresets,
    })
    await db.update(entries).set(updates).where(eq(entries.id, existing.id))
    await maybeSendU7buyGreeting({
      entryId: existing.id,
      orderId,
      orderNo: typeof raw.orderNo === "string" ? raw.orderNo : null,
      productName: updates.service ?? existing.service ?? incomingTitle,
      buyerExternalId: updates.buyerExternalId ?? existing.buyerExternalId ?? buyerExternalId,
      chatId: updates.chatId ?? existing.chatId ?? chatId,
      orderStatus: updates.orderStatus ?? existing.orderStatus,
      waitingSince: updates.waitingSince ?? existing.waitingSince ?? waitingSince,
      date: updates.date ?? existing.date ?? date,
      statusCode,
      greetingMessageSent: existing.greetingMessageSent,
      playerokAuthMessageSent: existing.playerokAuthMessageSent,
      playerokMessageSent: existing.playerokMessageSent,
      playerokDealCompleted: existing.playerokDealCompleted,
      session: options?.u7Session,
      autoGreetingEnabled: options?.autoGreetingEnabled,
    }).catch(() => {})
    return { status: "updated", orderId }
  }

  const normalizedTitle = !isPlaceholderU7buyTitle(incomingTitle)
    ? normalizeItemTitle(incomingTitle)
    : "U7Buy Order"
  const matchedPreset = !isPlaceholderU7buyTitle(normalizedTitle)
    ? findMatchingPreset(normalizedTitle, savedPresets)
    : undefined
  const costStr = getPresetCost(matchedPreset)
  const costNum = Number(costStr) || 0
  const statusInfo = mapU7buyStatusCode(statusCode, statusName, flags)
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
      buyerUsername: buyerUsername || null,
      buyerExternalId: buyerExternalId || null,
      chatId,
      vbucksAmount: parseVbucksAmount(normalizedTitle),
      playerokDealCompleted: statusInfo.isCompletedOnU7buy,
    })
    .returning({ id: entries.id })

  if (inserted?.id) {
    await maybeSendU7buyGreeting({
      entryId: inserted.id,
      orderId,
      orderNo: typeof raw.orderNo === "string" ? raw.orderNo : null,
      productName: normalizedTitle,
      buyerExternalId,
      chatId,
      orderStatus: statusInfo.ledgerStatus,
      waitingSince,
      date,
      statusCode,
      greetingMessageSent: false,
      playerokAuthMessageSent: false,
      playerokMessageSent: false,
      playerokDealCompleted: statusInfo.isCompletedOnU7buy,
      session: options?.u7Session,
      autoGreetingEnabled: options?.autoGreetingEnabled,
    }).catch(() => {})
  }

  return { status: "created", orderId }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!session?.user && !isWebhookAuthorized) {
      return jsonResponse({ error: "Unauthorized" }, 401)
    }

    let body: Record<string, unknown>
    try {
      const parsed = await request.json()
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ error: "Invalid JSON payload" }, 400)
      }
      body = parsed as Record<string, unknown>
    } catch {
      return jsonResponse({ error: "Invalid JSON payload" }, 400)
    }

    await ensureOrderTrackingSchema()
    const [savedPresets, savedFees, u7Session, autoGreetingEnabled] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
      getLatestU7buySession(),
      isAutoGreetingEnabled(),
    ])

    const items: Record<string, unknown>[] = Array.isArray(body.orders)
      ? body.orders.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item && typeof item === "object" && !Array.isArray(item)),
        )
      : [body]

    let created = 0
    let updated = 0
    let skipped = 0
    for (const item of items.slice(0, 100)) {
      const res = await upsertSingleU7buyOrder(item, savedPresets, savedFees, {
        u7Session,
        autoGreetingEnabled,
      })
      if (res.status === "created") created += 1
      else if (res.status === "updated") updated += 1
      else skipped += 1
    }

    return jsonResponse({ ok: true, created, updated, skipped })
  } catch (err) {
    console.error("[U7BUY] POST /api/orders/u7buy failed:", err)
    return jsonResponse({ error: "Failed to sync U7BUY order(s)" }, 500)
  }
}
