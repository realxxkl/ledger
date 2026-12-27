import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, inArray, or, sql } from "drizzle-orm"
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
import { parseGameboostOrderRef } from "@/lib/gameboost-order-ref"
import { getGameboostApiKey, type NormalizedGameboostV2Order } from "@/lib/gameboost-api"
import { getLatestGameboostSession, type GameboostSessionRecord } from "@/lib/gameboost-session"
import { maybeSendGameboostGreeting } from "@/lib/marketplace-greeting"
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
  playerokMessageSent: entries.playerokMessageSent,
  playerokAuthMessageSent: entries.playerokAuthMessageSent,
  greetingMessageSent: entries.greetingMessageSent,
}

export async function upsertSingleGameboostOrder(
  raw: Record<string, unknown>,
  savedPresets: Array<{ name: string; cost: string }>,
  eurToUsdRate?: number | null,
  savedFees: PlatformFeeRow[] = [],
  options?: {
    v2Normalized?: NormalizedGameboostV2Order | null
    skipAutoGreeting?: boolean
    gbSession?: GameboostSessionRecord | null
    apiKey?: string | null
    autoGreetingEnabled?: boolean
    /** Do not create entries for orders already finished before this time (updates still apply). */
    skipNewFinishedBeforeMs?: number
  },
): Promise<{ status: "created" | "updated" | "skipped"; externalOrderId?: string; entryId?: number }> {
  const v2 = options?.v2Normalized ?? null
  const rawId = v2
    ? v2.numericOrderId
    : raw.id !== undefined && raw.id !== null
      ? String(raw.id)
      : raw.orderId !== undefined && raw.orderId !== null
        ? String(raw.orderId)
        : ""
  const cleanId = normalizeGameboostOrderId(rawId)
  if (!cleanId) return { status: "skipped" }
  const externalOrderId = formatGameboostExternalOrderId(cleanId)

  const incomingTitle = v2
    ? v2.title
    : (typeof raw.title === "string" && raw.title.trim()) ||
      (typeof raw.itemTitle === "string" && raw.itemTitle.trim()) ||
      ""
  const buyerObj =
    raw.buyer && typeof raw.buyer === "object" ? (raw.buyer as Record<string, unknown>) : null
  const buyerUsername = v2
    ? v2.buyerUsername
    : (typeof buyerObj?.username === "string" && buyerObj.username.trim()) ||
      (typeof raw.buyerUsername === "string" && raw.buyerUsername.trim()) ||
      null
  const buyerExternalId = v2
    ? v2.buyerExternalId
    : (buyerObj?.id !== undefined && buyerObj?.id !== null && String(buyerObj.id).trim()) ||
      (typeof raw.buyerExternalId === "string" && raw.buyerExternalId.trim()) ||
      null
  const chatId = v2
    ? v2.chatId
    : sanitizePlatformChatId(
        raw.conversation_id !== undefined && raw.conversation_id !== null
          ? String(raw.conversation_id)
          : typeof raw.chatId === "string"
            ? raw.chatId
            : null,
      )
  const incomingStatus = v2
    ? v2.statusRaw
    : typeof raw.status === "string"
      ? raw.status.trim()
      : null
  const timestamp = v2
    ? null
    : parseGameboostTimestamp(raw.sold_at ?? raw.created_at ?? raw.timestamp)
  const waitingSince = v2 ? v2.waitingSince : timestamp!.toISOString()
  const date = v2 ? v2.date : waitingSince.slice(0, 10)

  const financials = v2
    ? { amountUsd: v2.amountUsd, feeUsd: 0, feePercent: 0, currency: v2.currency }
    : extractGameboostOrderFinancials(raw, eurToUsdRate)
  const resolvedFee = resolveOrderPlatformFee("gameboost", financials.amountUsd, savedFees, financials)

  const existingRows = await db
    .select(EXISTING_ENTRY_SELECTION)
    .from(entries)
    .where(
      sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${externalOrderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${externalOrderId})`,
    )
    .orderBy(desc(entries.createdAt), desc(entries.id))
    .limit(1)

  let existing = existingRows[0]
  let linkManualEntry = false
  if (!existing && v2) {
    // Adopt a hand-entered copy (plain order number) instead of creating a duplicate.
    const { id: orderNumber } = parseGameboostOrderRef(cleanId)
    const manualIds = [orderNumber, `#${orderNumber}`]
    const manualRows = await db
      .select(EXISTING_ENTRY_SELECTION)
      .from(entries)
      .where(
        and(
          or(
            eq(entries.source, GAMEBOOST_SOURCE),
            sql`LOWER(TRIM(COALESCE(${entries.platform}, ''))) IN ('gameboost', 'gb')`,
          ),
          or(inArray(entries.externalOrderId, manualIds), inArray(entries.u7buyOrderId, manualIds)),
        ),
      )
      .limit(2)
    const incomingVbucks = parseVbucksAmount(incomingTitle)
    const manual = manualRows.length === 1 ? manualRows[0] : undefined
    // Currency and item orders can share a number, so require the same V-Bucks amount.
    if (manual && incomingVbucks && manual.vbucksAmount === incomingVbucks) {
      existing = manual
      linkManualEntry = true
    }
  }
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
      preserveExistingAmount: Boolean(v2?.amountIsGrossOnly),
      savedPresets,
    })
    await db
      .update(entries)
      .set(linkManualEntry ? { ...updates, externalOrderId, u7buyOrderId: externalOrderId } : updates)
      .where(eq(entries.id, existing.id))
    if (!options?.skipAutoGreeting) {
      await maybeSendGameboostGreeting({
        entryId: existing.id,
        numericOrderId: cleanId,
        chatId: updates.chatId ?? existing.chatId ?? chatId,
        orderStatus: updates.orderStatus ?? existing.orderStatus,
        statusRaw: incomingStatus,
        waitingSince: updates.waitingSince ?? existing.waitingSince ?? waitingSince,
        date: updates.date ?? existing.date ?? date,
        buyerExternalId: updates.buyerExternalId ?? existing.buyerExternalId ?? buyerExternalId,
        sellerId: v2?.sellerId ?? null,
        greetingMessageSent: existing.greetingMessageSent,
        playerokAuthMessageSent: existing.playerokAuthMessageSent,
        playerokMessageSent: existing.playerokMessageSent,
        playerokDealCompleted: existing.playerokDealCompleted,
        gbSession: options?.gbSession,
        apiKey: options?.apiKey,
        autoGreetingEnabled: options?.autoGreetingEnabled,
      }).catch(() => {})
    }
    return { status: "updated", externalOrderId, entryId: existing.id }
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
  if (
    options?.skipNewFinishedBeforeMs !== undefined &&
    (isCompleted || statusInfo.isRefunded) &&
    Date.parse(waitingSince) < options.skipNewFinishedBeforeMs
  ) {
    return { status: "skipped", externalOrderId }
  }

  const [inserted] = await db
    .insert(entries)
    .values({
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
    .returning({ id: entries.id })

  if (inserted?.id && !options?.skipAutoGreeting) {
    await maybeSendGameboostGreeting({
      entryId: inserted.id,
      numericOrderId: cleanId,
      chatId,
      orderStatus: statusInfo.ledgerStatus,
      statusRaw: incomingStatus,
      waitingSince,
      date,
      buyerExternalId,
      sellerId: v2?.sellerId ?? null,
      greetingMessageSent: false,
      playerokAuthMessageSent: false,
      playerokMessageSent: false,
      playerokDealCompleted: statusInfo.isCompletedOnGameboost,
      gbSession: options?.gbSession,
      apiKey: options?.apiKey,
      autoGreetingEnabled: options?.autoGreetingEnabled,
    }).catch(() => {})
  }

  return { status: "created", externalOrderId, entryId: inserted?.id }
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
    const [savedPresets, savedFees, gbSession, apiKeyInfo] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
      getLatestGameboostSession(),
      getGameboostApiKey(),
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
      const res = await upsertSingleGameboostOrder(item, savedPresets, eurToUsdRate, savedFees, {
        gbSession,
        apiKey: apiKeyInfo?.key ?? null,
      })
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
