import { NextRequest, NextResponse } from "next/server"
import { desc, eq, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, playerokSession, presets } from "@/lib/db/schema"
import {
  type DealFetchContext,
  type DealNode,
  fetchPlayerokDealDetails,
  isCompleteDealNode,
  isInvalidOrdersQuery,
  isPlayerokDealRefunded,
  mergeDealNodes,
  scanOrdersQueryForDeals,
} from "@/lib/playerok-deal-fetch"
import {
  RUB_PER_USD,
  UUID_SQL_REGEX,
  extractDealPriceRub,
  isPlaceholderPlayerokTitle,
  mergePlayerokOrderUpdate,
  sanitizeUuid,
} from "@/lib/playerok-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )

    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { id: rawId } = await params
    const orderId = Number(rawId)
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ ok: false, error: "Invalid order ID" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()

    const orderRows = await db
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
        chatId: entries.chatId,
        waitingSince: entries.waitingSince,
        date: entries.date,
        originalCurrency: entries.originalCurrency,
        exchangeRate: entries.exchangeRate,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const entry = orderRows[0]
    if (!entry) {
      return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 })
    }

    const dealId = (entry.externalOrderId || entry.u7buyOrderId || "").trim()
    const isPlayerok = entry.source === "playerok" || entry.platform === "PO"
    if (!isPlayerok || !dealId) {
      return NextResponse.json(
        { ok: false, error: "This order is not linked to a PlayerOK deal." },
        { status: 400 },
      )
    }

    const sessionRows = await db
      .select({
        cookies: playerokSession.cookies,
        ordersQuery: playerokSession.ordersQuery,
        ordersVariables: playerokSession.ordersVariables,
      })
      .from(playerokSession)
      .orderBy(desc(playerokSession.updatedAt))
      .limit(1)

    const cookieString = sessionRows[0]?.cookies?.trim()
    if (!cookieString) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "No Playerok cookies saved on Ledger yet. Click [Sync Cookies] in the extension widget first.",
        },
        { status: 400 },
      )
    }

    let parsedVariables: Record<string, unknown> = {}
    if (sessionRows[0]?.ordersVariables) {
      try {
        parsedVariables = JSON.parse(sessionRows[0].ordersVariables) as Record<string, unknown>
      } catch {
        // Ignore malformed cached variables JSON.
      }
    }

    const fetchCtx: DealFetchContext = {
      preferredVariantIndex: null,
      authFailedError: null,
    }

    const directResult = await fetchPlayerokDealDetails(dealId, cookieString, fetchCtx)
    let resolvedDeal: DealNode | null = directResult.deal
    let source = directResult.source
    let authError = directResult.authError
    const errors = [...directResult.errors]

    const savedOrdersQuery = sessionRows[0]?.ordersQuery
    if (
      (!resolvedDeal || !isCompleteDealNode(resolvedDeal)) &&
      !authError &&
      savedOrdersQuery &&
      !isInvalidOrdersQuery(savedOrdersQuery)
    ) {
      const scanResult = await scanOrdersQueryForDeals({
        cookieString,
        ordersQuery: savedOrdersQuery,
        ordersVariables: parsedVariables,
        neededIds: new Set([dealId.toLowerCase()]),
        includeDefaultVariables: true,
        includeRefunded: true,
        maxPagesPerVariant: 5,
      })

      const matched = scanResult.dealsById.get(dealId.toLowerCase())
      if (matched?.id) {
        resolvedDeal = resolvedDeal
          ? mergeDealNodes(resolvedDeal, matched)
          : mergeDealNodes(undefined, matched)
        source = source ? `${source}+ordersQuery` : "ordersQuery"
      }
      if (scanResult.authError) {
        authError = scanResult.authError
      }
      errors.push(...scanResult.errors)
    }

    if (!resolvedDeal?.id) {
      const reason =
        authError ||
        errors[0] ||
        "Playerok did not return details for this deal. Try clicking [Sync Cookies] on Playerok."
      return NextResponse.json(
        { ok: false, error: reason },
        { status: authError ? 400 : 502 },
      )
    }

    const rawItemTitle =
      typeof resolvedDeal.item?.name === "string" && resolvedDeal.item.name.trim()
        ? resolvedDeal.item.name.trim()
        : typeof resolvedDeal.item?.title === "string" && resolvedDeal.item.title.trim()
          ? resolvedDeal.item.title.trim()
          : ""
    const effectiveIncomingTitle = isPlaceholderPlayerokTitle(rawItemTitle) ? null : rawItemTitle
    const buyerUsername =
      typeof resolvedDeal.user?.username === "string" ? resolvedDeal.user.username.trim() || null : null

    let chatId = sanitizeUuid(
      resolvedDeal.chat?.id
        ? String(resolvedDeal.chat.id)
        : resolvedDeal.chatId
          ? String(resolvedDeal.chatId)
          : null,
    )

    const lookupBuyer = buyerUsername || entry.buyerUsername?.trim() || null
    if (!chatId && lookupBuyer) {
      const sameBuyerRows = await db
        .select({ chatId: entries.chatId })
        .from(entries)
        .where(
          sql`LOWER(${entries.buyerUsername}) = LOWER(${lookupBuyer}) AND ${entries.chatId} IS NOT NULL AND ${entries.chatId} ~* ${UUID_SQL_REGEX}`,
        )
        .orderBy(desc(entries.createdAt))
        .limit(1)
      chatId = sanitizeUuid(sameBuyerRows[0]?.chatId)
    }

    const isRefunded = isPlayerokDealRefunded(resolvedDeal)
    const price = extractDealPriceRub(resolvedDeal)
    const incomingAmountUsd = price > 0 ? Number((price / RUB_PER_USD).toFixed(2)) : 0
    const createdAt =
      resolvedDeal.createdAt || resolvedDeal.transaction?.createdAt || new Date().toISOString()
    const parsedTimestamp = new Date(createdAt)
    const validTimestamp = Number.isNaN(parsedTimestamp.getTime()) ? new Date() : parsedTimestamp

    const savedPresets = await db.select({ name: presets.name, cost: presets.cost }).from(presets)
    const merged = mergePlayerokOrderUpdate({
      existing: entry,
      incomingTitle: effectiveIncomingTitle,
      incomingAmountUsd,
      incomingBuyerUsername: buyerUsername,
      incomingChatId: chatId,
      incomingDate: validTimestamp.toISOString().slice(0, 10),
      incomingWaitingSince: validTimestamp.toISOString(),
      incomingCurrency: "RUB",
      incomingExchangeRate: String(RUB_PER_USD),
      savedPresets,
      isRefunded,
    })

    let updatePayload = merged.updates
    if (!entry.externalOrderId?.trim()) {
      const conflictRows = await db
        .select({ id: entries.id })
        .from(entries)
        .where(sql`LOWER(${entries.externalOrderId}) = LOWER(${dealId})`)
        .limit(1)
      if (!conflictRows[0]) {
        updatePayload = { ...merged.updates, externalOrderId: dealId }
      }
    }

    await db.update(entries).set(updatePayload).where(eq(entries.id, entry.id))

    return NextResponse.json({
      ok: true,
      orderId,
      dealId,
      repaired: merged.repaired,
      source,
      message: merged.repaired
        ? "Order details synced and repaired from PlayerOK."
        : "Order details synced from PlayerOK (already up to date).",
    })
  } catch (err) {
    console.error("[Playerok] POST /api/orders/[id]/playerok-sync failed:", err)
    return NextResponse.json(
      { ok: false, error: "Failed to sync order details from PlayerOK" },
      { status: 500 },
    )
  }
}
