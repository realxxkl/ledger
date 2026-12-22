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
  GAMEBOOST_PLATFORM,
  GAMEBOOST_SOURCE,
  extractGameboostOrderFinancials,
  formatGameboostExternalOrderId,
  isPlaceholderGameboostTitle,
  mapGameboostStatus,
  mergeGameboostOrderUpdate,
  normalizeGameboostOrderId,
  parseGameboostTimestamp,
} from "@/lib/gameboost-order-utils"
import { getLatestGameboostSession } from "@/lib/gameboost-session"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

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
}

export async function upsertSingleGameboostOrder(
  raw: Record<string, unknown>,
  savedPresets: Array<{ name: string; cost: string }>,
  eurToUsdRate?: number | null,
  savedFees: PlatformFeeRow[] = [],
): Promise<{ status: "created" | "updated" | "skipped"; externalOrderId?: string }> {
  const rawId =
    raw.id !== undefined && raw.id !== null
      ? String(raw.id)
      : raw.orderId !== undefined && raw.orderId !== null
        ? String(raw.orderId)
        : ""
  const cleanId = normalizeGameboostOrderId(rawId)
  if (!cleanId) return { status: "skipped" }
  const externalOrderId = formatGameboostExternalOrderId(cleanId)

  const incomingTitle =
    (typeof raw.title === "string" && raw.title.trim()) ||
    (typeof raw.itemTitle === "string" && raw.itemTitle.trim()) ||
    ""
  const buyerObj =
    raw.buyer && typeof raw.buyer === "object" ? (raw.buyer as Record<string, unknown>) : null
  const buyerUsername =
    (typeof buyerObj?.username === "string" && buyerObj.username.trim()) ||
    (typeof raw.buyerUsername === "string" && raw.buyerUsername.trim()) ||
    null
  const buyerExternalId =
    (buyerObj?.id !== undefined && buyerObj?.id !== null && String(buyerObj.id).trim()) ||
    (typeof raw.buyerExternalId === "string" && raw.buyerExternalId.trim()) ||
    null
  const chatId = sanitizePlatformChatId(
    raw.conversation_id !== undefined && raw.conversation_id !== null
      ? String(raw.conversation_id)
      : typeof raw.chatId === "string"
        ? raw.chatId
        : null,
  )
  const incomingStatus = typeof raw.status === "string" ? raw.status.trim() : null
  const timestamp = parseGameboostTimestamp(raw.sold_at ?? raw.created_at ?? raw.timestamp)
  const waitingSince = timestamp.toISOString()
  const date = waitingSince.slice(0, 10)

  const financials = extractGameboostOrderFinancials(raw, eurToUsdRate)
  const resolvedFee = resolveOrderPlatformFee("gameboost", financials.amountUsd, savedFees, financials)

  const existingRows = await db
    .select(EXISTING_ENTRY_SELECTION)
    .from(entries)
    .where(
      sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${externalOrderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${externalOrderId})`,
    )
    .orderBy(desc(entries.createdAt), desc(entries.id))
    .limit(1)

  const existing = existingRows[0]
  if (existing) {
    const { updates } = mergeGameboostOrderUpdate({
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
      incomingCurrency: financials.currency,
      incomingStatus,
      savedPresets,
    })
    await db.update(entries).set(updates).where(eq(entries.id, existing.id))
    return { status: "updated", externalOrderId }
  }

  const normalizedTitle = !isPlaceholderGameboostTitle(incomingTitle)
    ? normalizeItemTitle(incomingTitle)
    : "GameBoost Order"
  const matchedPreset = !isPlaceholderGameboostTitle(normalizedTitle)
    ? findMatchingPreset(normalizedTitle, savedPresets)
    : undefined
  const costStr = getPresetCost(matchedPreset)
  const costNum = Number(costStr) || 0
  const statusInfo = mapGameboostStatus(incomingStatus)
  const amountStr = financials.amountUsd.toFixed(2)
  const feeStr = resolvedFee.feeUsd.toFixed(2)
  const isCompleted = isFulfilledOrCompletedStatus(statusInfo.ledgerStatus)

  await db.insert(entries).values({
    service: normalizedTitle,
    platform: GAMEBOOST_PLATFORM,
    source: GAMEBOOST_SOURCE,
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
    originalCurrency: financials.currency,
    exchangeRate: "1",
    orderStatus: statusInfo.ledgerStatus,
    externalOrderId,
    u7buyOrderId: externalOrderId,
    buyerUsername: buyerUsername || null,
    buyerExternalId: buyerExternalId || null,
    chatId,
    vbucksAmount: parseVbucksAmount(normalizedTitle),
    playerokDealCompleted: statusInfo.isCompletedOnGameboost,
  })

  return { status: "created", externalOrderId }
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
    const [savedPresets, savedFees, gbSession] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
      getLatestGameboostSession(),
    ])
    const bodyRate = Number(body.eurToUsdRate)
    const eurToUsdRate =
      Number.isFinite(bodyRate) && bodyRate > 0 ? bodyRate : gbSession?.eurToUsdRate ?? null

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
      const res = await upsertSingleGameboostOrder(item, savedPresets, eurToUsdRate, savedFees)
      if (res.status === "created") created += 1
      else if (res.status === "updated") updated += 1
      else skipped += 1
    }

    return jsonResponse({ ok: true, created, updated, skipped })
  } catch (err) {
    console.error("[GameBoost] POST /api/orders/gameboost failed:", err)
    return jsonResponse({ error: "Failed to sync GameBoost order(s)" }, 500)
  }
}
