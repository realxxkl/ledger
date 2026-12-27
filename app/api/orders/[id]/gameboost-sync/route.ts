import { NextRequest, NextResponse } from "next/server"
import { and, eq, ne, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, feeConfig, presets } from "@/lib/db/schema"
import { resolveOrderPlatformFee } from "@/lib/platform-fees"
import {
  fetchGameboostV2Conversations,
  fetchGameboostV2CurrencyOrder,
  fetchGameboostV2CurrencySalePayments,
  findGameboostV2OrderByNumber,
  getGameboostApiKey,
  normalizeGameboostV2OrderForLedger,
} from "@/lib/gameboost-api"
import { fetchGameboostOrderDetail } from "@/lib/gameboost-fulfillment"
import {
  extractGameboostOrderFinancials,
  formatGameboostExternalOrderId,
  isGameboostOrderRecord,
  mergeGameboostOrderUpdate,
  normalizeGameboostOrderId,
  parseGameboostTimestamp,
} from "@/lib/gameboost-order-utils"
import { isUntypedGameboostOrderId, parseGameboostOrderRef } from "@/lib/gameboost-order-ref"
import { getLatestGameboostSession } from "@/lib/gameboost-session"
import { maybeSendGameboostGreeting } from "@/lib/marketplace-greeting"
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
    const [gbSession, apiKeyInfo, savedPresets, savedFees] = await Promise.all([
      getLatestGameboostSession(),
      getGameboostApiKey(),
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
    ])

    let eurToUsdRate: number | null = gbSession?.eurToUsdRate ?? null
    let cleanNumericId = normalizeGameboostOrderId(extId)
    let linkedOrderId: string | null = null

    let mergeInput: Parameters<typeof mergeGameboostOrderUpdate>[0] | null = null
    let rawStatusForGreeting: string | null = null
    let sellerIdForGreeting: string | null = null

    if (body?.order && typeof body.order === "object" && !Array.isArray(body.order)) {
      const providedOrder = body.order as Record<string, unknown>
      if (
        providedOrder.id !== undefined &&
        providedOrder.id !== null &&
        String(providedOrder.id).trim() !== ""
      ) {
        const providedId = normalizeGameboostOrderId(String(providedOrder.id))
        if (providedId !== cleanNumericId) {
          return NextResponse.json(
            { error: `GameBoost order ID mismatch (expected ${cleanNumericId}, got ${providedId}).` },
            { status: 400 },
          )
        }
      }
      const bodyRate = Number(body.eurToUsdRate)
      if (Number.isFinite(bodyRate) && bodyRate > 0) {
        eurToUsdRate = bodyRate
      }
      const buyerObj =
        providedOrder.buyer && typeof providedOrder.buyer === "object"
          ? (providedOrder.buyer as Record<string, unknown>)
          : null
      const financials = extractGameboostOrderFinancials(providedOrder, eurToUsdRate)
      const resolvedFee = resolveOrderPlatformFee("gameboost", financials.amountUsd, savedFees, financials)
      const ts = parseGameboostTimestamp(providedOrder.sold_at ?? providedOrder.created_at)
      const waitingSince = ts.toISOString()
      rawStatusForGreeting = typeof providedOrder.status === "string" ? providedOrder.status : null

      mergeInput = {
        existing,
        incomingTitle: typeof providedOrder.title === "string" ? providedOrder.title : null,
        incomingAmountUsd: financials.amountUsd,
        incomingFeeUsd: resolvedFee.feeUsd,
        incomingFeePercent: resolvedFee.feePercent,
        incomingBuyerUsername: typeof buyerObj?.username === "string" ? buyerObj.username : null,
        incomingBuyerExternalId:
          buyerObj?.id !== undefined && buyerObj?.id !== null ? String(buyerObj.id) : null,
        incomingChatId: sanitizePlatformChatId(
          providedOrder.conversation_id !== undefined && providedOrder.conversation_id !== null
            ? String(providedOrder.conversation_id)
            : null,
        ),
        incomingDate: waitingSince.slice(0, 10),
        incomingWaitingSince: waitingSince,
        incomingCurrency: financials.currency,
        incomingStatus: rawStatusForGreeting,
        savedPresets,
      }
    } else if (apiKeyInfo) {
      const orderRes = isUntypedGameboostOrderId(extId)
        ? await findGameboostV2OrderByNumber(apiKeyInfo.key, cleanNumericId, existing.vbucksAmount)
        : await fetchGameboostV2CurrencyOrder(apiKeyInfo.key, cleanNumericId)

      if (!orderRes.ok) {
        return NextResponse.json(
          { error: orderRes.error || "Could not load GameBoost v2 order detail." },
          { status: [401, 403, 404, 409].includes(orderRes.status) ? orderRes.status : 502 },
        )
      }

      if (isUntypedGameboostOrderId(extId)) {
        cleanNumericId = normalizeGameboostOrderId(orderRes.order.id)
        linkedOrderId = formatGameboostExternalOrderId(cleanNumericId)
        const duplicates = await db
          .select({ id: entries.id })
          .from(entries)
          .where(
            and(
              ne(entries.id, orderId),
              sql`(LOWER(${entries.externalOrderId}) = LOWER(${linkedOrderId}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${linkedOrderId}))`,
            ),
          )
          .limit(1)
        if (duplicates[0]) {
          return NextResponse.json(
            {
              error: `This GameBoost order is already in the ledger as entry #${duplicates[0].id}. Delete one of the two copies.`,
            },
            { status: 409 },
          )
        }
      }

      const [paymentsRes, convsRes] = await Promise.all([
        fetchGameboostV2CurrencySalePayments(apiKeyInfo.key, {
          kind: parseGameboostOrderRef(cleanNumericId).kind,
          perPage: 50,
        }),
        !sanitizePlatformChatId(existing.chatId)
          ? fetchGameboostV2Conversations(apiKeyInfo.key, { limit: 50 })
          : Promise.resolve(null),
      ])

      const v2Normalized = normalizeGameboostV2OrderForLedger(orderRes.order, {
        payment: paymentsRes.ok ? paymentsRes.paymentsByOrderId.get(cleanNumericId) ?? null : null,
        conversationId: convsRes?.ok ? convsRes.conversationsByOrderId.get(cleanNumericId) ?? null : existing.chatId,
        eurToUsdRate,
      })

      if (!v2Normalized) {
        return NextResponse.json({ error: "GameBoost order data is invalid." }, { status: 502 })
      }

      const resolvedFee = resolveOrderPlatformFee("gameboost", v2Normalized.amountUsd, savedFees, {
        feeUsd: 0,
        feePercent: 0,
      })
      rawStatusForGreeting = v2Normalized.statusRaw
      sellerIdForGreeting = v2Normalized.sellerId

      mergeInput = {
        existing,
        incomingTitle: v2Normalized.title,
        incomingAmountUsd: v2Normalized.amountUsd,
        incomingFeeUsd: resolvedFee.feeUsd,
        incomingFeePercent: resolvedFee.feePercent,
        incomingBuyerUsername: v2Normalized.buyerUsername,
        incomingBuyerExternalId: v2Normalized.buyerExternalId,
        incomingChatId: v2Normalized.chatId,
        incomingDate: v2Normalized.date,
        incomingWaitingSince: v2Normalized.waitingSince,
        incomingCurrency: v2Normalized.currency,
        incomingStatus: v2Normalized.statusRaw,
        preserveExistingAmount: v2Normalized.amountIsGrossOnly,
        savedPresets,
      }
    } else {
      if (!gbSession) {
        return NextResponse.json(
          {
            error:
              "No GameBoost v2 API key or extension session saved on Ledger. Add an API key in Settings or click [Sync GameBoost] in the extension.",
          },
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

      const ord = detail.order as Record<string, unknown>
      eurToUsdRate = detail.eurToUsdRate
      const buyerObj =
        ord.buyer && typeof ord.buyer === "object" ? (ord.buyer as Record<string, unknown>) : null
      const financials = extractGameboostOrderFinancials(ord, eurToUsdRate)
      const resolvedFee = resolveOrderPlatformFee("gameboost", financials.amountUsd, savedFees, financials)
      const ts = parseGameboostTimestamp(ord.sold_at ?? ord.created_at)
      const waitingSince = ts.toISOString()
      rawStatusForGreeting = typeof ord.status === "string" ? ord.status : null

      mergeInput = {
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
        incomingStatus: rawStatusForGreeting,
        savedPresets,
      }
    }

    const { updates } = mergeGameboostOrderUpdate(mergeInput)

    await db
      .update(entries)
      .set(linkedOrderId ? { ...updates, externalOrderId: linkedOrderId, u7buyOrderId: linkedOrderId } : updates)
      .where(eq(entries.id, orderId))

    await maybeSendGameboostGreeting({
      entryId: orderId,
      numericOrderId: cleanNumericId,
      chatId: updates.chatId ?? existing.chatId,
      orderStatus: updates.orderStatus ?? existing.orderStatus,
      statusRaw: rawStatusForGreeting,
      waitingSince: updates.waitingSince ?? existing.waitingSince,
      date: updates.date ?? existing.date,
      buyerExternalId: updates.buyerExternalId ?? existing.buyerExternalId,
      sellerId: sellerIdForGreeting,
      greetingMessageSent: existing.greetingMessageSent,
      playerokAuthMessageSent: existing.playerokAuthMessageSent,
      playerokMessageSent: existing.playerokMessageSent,
      playerokDealCompleted: existing.playerokDealCompleted,
      gbSession,
      apiKey: apiKeyInfo?.key ?? null,
    }).catch(() => {})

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
