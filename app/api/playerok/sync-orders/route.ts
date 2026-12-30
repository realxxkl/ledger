import { getRubPerUsd } from "@/lib/exchange-rate"
import { countOrderBoosts } from "@/lib/playerok-order-boost"
import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, inArray, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, presets } from "@/lib/db/schema"
import { parseVbucksAmount } from "@/lib/bot-status"
import {
  DEFAULT_PLAYEROK_USER_AGENT,
  formatPlayerokAuthHttpError,
  getLatestPlayerokSession,
  isPlayerokGraphqlAuthError,
  playerokFetch,
  refreshPlayerokSessionCookies,
} from "@/lib/playerok-session"
import {
  PLAYEROK_GRAPHQL_URL,
  type DealFetchContext,
  type DealNode,
  buildPlayerokRequestHeaders,
  deduplicateGraphQLFragments,
  extractOperationName,
  fetchPlayerokDealDetails,
  findDealsInObject,
  findPageInfo,
  isCompleteDealNode,
  isInvalidOrdersQuery,
  isPlayerokDealConfirmed,
  isPlayerokDealRefunded,
  isRecord,
  scanOrdersQueryForDeals,
  scanRefundedDeals,
  setNextCursor,
  upsertDealIntoMap,
} from "@/lib/playerok-deal-fetch"
import {
  PLAYEROK_FEE_PERCENT,
  UUID_SQL_REGEX,
  extractDealPriceRub,
  findMatchingPreset,
  getPresetCost,
  isPlaceholderPlayerokTitle,
  mergePlayerokOrderUpdate,
  normalizeItemTitle,
  sanitizeUuid,
} from "@/lib/playerok-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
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

    await ensureOrderTrackingSchema()

    const playerokSessionRecord = await getLatestPlayerokSession()
    if (!playerokSessionRecord) {
      return NextResponse.json(
        { error: "No Playerok cookies saved on Ledger yet. Click [Sync Cookies] in the extension widget first." },
        { status: 400 },
      )
    }

    const query = playerokSessionRecord.ordersQuery
    if (!query || isInvalidOrdersQuery(query)) {
      return NextResponse.json(
        {
          error:
            "Sales query template not linked yet. On your Playerok Sales page, click between the tabs (e.g. 'Завершённые' and back to 'Активные'), click [Sync Cookies] in the extension widget, then retry.",
        },
        { status: 400 },
      )
    }

    const cleanQuery = deduplicateGraphQLFragments(query)

    let parsedVariables: Record<string, unknown> = {}
    if (playerokSessionRecord.ordersVariables) {
      try {
        parsedVariables = JSON.parse(playerokSessionRecord.ordersVariables) as Record<string, unknown>
      } catch {
        // Ignore malformed cached variables JSON.
      }
    }

    const operationName = extractOperationName(cleanQuery)
    const getOrdersRequestHeaders = () =>
      buildPlayerokRequestHeaders(playerokSessionRecord.cookies, {
        op: operationName,
        referer: "https://playerok.com/",
        userAgent: playerokSessionRecord.userAgent,
      })

    const savedPresets = await db.select({ name: presets.name, cost: presets.cost }).from(presets)
    let accepted = 0
    let updated = 0
    let repairedCount = 0
    let alreadyLogged = 0

    const nodesById = new Map<string, DealNode>()
    const activeScanDealIds = new Set<string>()
    const primaryNodes = new Map<string, DealNode>()

    let currentVariables = { ...parsedVariables }
    let pageCount = 0
    const maxPages = 10
    const seenCursors = new Set<string>()
    let lastResponseData: unknown = null
    let retriedPage1Auth = false

    while (pageCount < maxPages) {
      pageCount++
      const response = await playerokFetch(playerokSessionRecord, PLAYEROK_GRAPHQL_URL, {
        method: "POST",
        headers: getOrdersRequestHeaders(),
        body: JSON.stringify({
          ...(operationName ? { operationName } : {}),
          query: cleanQuery,
          variables: currentVariables,
        }),
      })

      if (!response.ok) {
        if (pageCount === 1) {
          let errDetail = `HTTP ${response.status}`
          if (response.status === 401 || response.status === 403) {
            errDetail = await formatPlayerokAuthHttpError(response)
          } else {
            try {
              const text = await response.text()
              errDetail = text.slice(0, 200)
            } catch {
              // Ignore body read error.
            }
          }
          return NextResponse.json({ error: errDetail }, { status: response.status >= 500 ? 502 : 400 })
        }
        break
      }

      const data = (await response.json()) as {
        data?: unknown
        errors?: Array<{ message?: string; extensions?: { code?: string } }>
      }
      lastResponseData = data
      if (data.errors && data.errors.length > 0) {
        if (
          pageCount === 1 &&
          !retriedPage1Auth &&
          isPlayerokGraphqlAuthError(data.errors) &&
          !playerokSessionRecord.refreshAttempted &&
          (await refreshPlayerokSessionCookies(playerokSessionRecord))
        ) {
          retriedPage1Auth = true
          pageCount = 0
          continue
        }
        if (pageCount === 1) {
          const msg = data.errors.map((e) => e.message).join("; ")
          return NextResponse.json(
            {
              error: `Playerok returned: ${msg}. Open your Playerok Sales page and click [Sync Cookies] in the extension to refresh the query template.`,
            },
            { status: 400 },
          )
        }
        break
      }

      const prevCount = primaryNodes.size
      findDealsInObject(data?.data ?? data, primaryNodes)

      const pageInfo = findPageInfo(data?.data ?? data)
      if (!pageInfo?.hasNextPage || !pageInfo.cursor || seenCursors.has(pageInfo.cursor)) {
        break
      }

      if (primaryNodes.size === prevCount && pageCount > 1) {
        break
      }

      seenCursors.add(pageInfo.cursor)
      currentVariables = setNextCursor(currentVariables, pageInfo.cursor, cleanQuery)
      await new Promise((r) => setTimeout(r, 100))
    }

    for (const [key, node] of primaryNodes.entries()) {
      activeScanDealIds.add(key)
      upsertDealIntoMap(nodesById, node)
    }

    const refundScan = await scanRefundedDeals({
      session: playerokSessionRecord,
      ordersQuery: cleanQuery,
      ordersVariables: parsedVariables,
    })
    for (const node of refundScan.dealsById.values()) {
      upsertDealIntoMap(nodesById, node)
    }

    try {
      function findUserId(obj: unknown): string | null {
        if (!obj || typeof obj !== "object") return null
        if (Array.isArray(obj)) {
          for (const val of obj) {
            const found = findUserId(val)
            if (found) return found
          }
          return null
        }
        if (!isRecord(obj)) return null
        if (typeof obj.userId === "string" && obj.userId.length >= 8) return obj.userId
        for (const val of Object.values(obj)) {
          const found = findUserId(val)
          if (found) return found
        }
        return null
      }
      const profileUserId = findUserId(parsedVariables)
      if (profileUserId && !refundScan.complete) {
        const htmlResp = await playerokFetch(
          playerokSessionRecord,
          `https://playerok.com/profile/${encodeURIComponent(profileUserId)}/sales?status=rolled-back`,
          {
            headers: {
              Cookie: playerokSessionRecord.cookies,
              "User-Agent": playerokSessionRecord.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
              Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              Referer: "https://playerok.com/",
            },
          },
        )
        if (htmlResp.ok) {
          const html = await htmlResp.text()
          const dealIdMatches = html.matchAll(/\/deal\/([a-zA-Z0-9_-]{8,64})/g)
          for (const m of dealIdMatches) {
            upsertDealIntoMap(nodesById, {
              id: m[1],
              status: "REFUNDED",
              __typename: "ItemDeal",
              direction: "OUT",
            })
          }
        }
      }
    } catch {
      // Non-fatal HTML scan fallback error.
    }

    const MAX_DETAIL_FETCHES = 50
    const corruptedOrderDealIds: string[] = []
    const pendingOrderDealIds: string[] = []
    const corruptedIds = new Set<string>()
    const neededRepairIds = new Set<string>()
    const detailErrorsSet = new Set<string>()

    try {
      const corruptedLedgerOrders = await db
        .select({
          externalOrderId: entries.externalOrderId,
          u7buyOrderId: entries.u7buyOrderId,
        })
        .from(entries)
        .where(
          and(
            or(eq(entries.source, "playerok"), eq(entries.platform, "PO")),
            sql`(NULLIF(TRIM(${entries.externalOrderId}), '') IS NOT NULL OR NULLIF(TRIM(${entries.u7buyOrderId}), '') IS NOT NULL)`,
            or(
              sql`${entries.service} IS NULL OR TRIM(${entries.service}) = '' OR LOWER(TRIM(${entries.service})) = 'playerok order'`,
              sql`(${entries.orderStatus} IS NULL OR LOWER(TRIM(${entries.orderStatus})) NOT IN ('refunded', 'cancelled')) AND COALESCE(${entries.orderAmount}, 0) <= 0`,
              sql`(${entries.orderStatus} IS NOT NULL AND LOWER(TRIM(${entries.orderStatus})) IN ('completed', 'delivered', 'fulfilled')) AND COALESCE(${entries.earned}, 0) <= 0`,
              sql`${entries.chatId} IS NULL OR ${entries.chatId} = '' OR ${entries.chatId} !~* ${UUID_SQL_REGEX}`,
              sql`${entries.buyerUsername} IS NULL OR TRIM(${entries.buyerUsername}) = ''`,
            ),
          ),
        )
        .orderBy(desc(entries.createdAt))
        .limit(MAX_DETAIL_FETCHES)

      for (const corruptedOrder of corruptedLedgerOrders) {
        const dealId = (corruptedOrder.externalOrderId || corruptedOrder.u7buyOrderId || "").trim()
        if (!dealId) continue
        corruptedOrderDealIds.push(dealId)
        const key = dealId.toLowerCase()
        const existingNode = nodesById.get(key)
        if (!existingNode || !isCompleteDealNode(existingNode)) {
          corruptedIds.add(key)
          neededRepairIds.add(key)
        }
      }

      const pendingLedgerOrders = await db
        .select({
          externalOrderId: entries.externalOrderId,
          u7buyOrderId: entries.u7buyOrderId,
        })
        .from(entries)
        .where(
          and(
            or(eq(entries.source, "playerok"), eq(entries.platform, "PO")),
            sql`(NULLIF(TRIM(${entries.externalOrderId}), '') IS NOT NULL OR NULLIF(TRIM(${entries.u7buyOrderId}), '') IS NOT NULL)`,
            inArray(entries.orderStatus, [
              "New Order Received",
              "In Progress",
              "READY_FOR_TOPUP",
              "BOT_PROCESSING",
              "USERNAME_MISMATCH",
              "HOLD_ESCALATION",
            ]),
          ),
        )

      for (const pendingOrder of pendingLedgerOrders) {
        const dealId = (pendingOrder.externalOrderId || pendingOrder.u7buyOrderId || "").trim()
        if (!dealId) continue
        pendingOrderDealIds.push(dealId)
        const key = dealId.toLowerCase()
        const existingNode = nodesById.get(key)
        if (!existingNode || !isCompleteDealNode(existingNode)) {
          neededRepairIds.add(key)
        }
      }
    } catch (err) {
      console.warn("[Playerok Sync] Could not query orders needing detail backfill:", err)
    }

    for (const [key, deal] of nodesById.entries()) {
      if (!isPlayerokDealRefunded(deal) && !isCompleteDealNode(deal)) {
        neededRepairIds.add(String(deal.id || key).trim().toLowerCase())
      }
    }

    // Strategy 1 for missing/corrupted deals: run the user's proven captured ordersQuery
    // across COMPLETED/CONFIRMED/SENT/unfiltered sales tabs (without marking them as active-tab inserts).
    let sharedAuthError: string | null = null
    if (neededRepairIds.size > 0) {
      const historyScan = await scanOrdersQueryForDeals({
        cookieString: playerokSessionRecord.cookies,
        session: playerokSessionRecord,
        ordersQuery: cleanQuery,
        ordersVariables: parsedVariables,
        neededIds: neededRepairIds,
        includeDefaultVariables: false,
        includeRefunded: false,
        maxPagesPerVariant: 5,
      })

      for (const node of historyScan.dealsById.values()) {
        upsertDealIntoMap(nodesById, node)
      }
      if (historyScan.authError) {
        sharedAuthError = historyScan.authError
        detailErrorsSet.add(historyScan.authError)
      }
      for (const errMsg of historyScan.errors) {
        if (detailErrorsSet.size < 6) detailErrorsSet.add(errMsg)
      }
    }

    // Strategy 2: direct per-deal GraphQL (UUID!/ID! + Item inline fragments) and /deal/[id] HTML fallback.
    // Corrupted orders are queued FIRST so they are never starved by pending/active entries.
    const dealIdsToFetch = new Map<string, string>()

    function queueDealFetch(rawId: string | null | undefined) {
      if (!rawId || dealIdsToFetch.size >= MAX_DETAIL_FETCHES) return
      const trimmed = String(rawId).trim()
      if (!trimmed) return
      const key = trimmed.toLowerCase()
      if (!dealIdsToFetch.has(key)) {
        dealIdsToFetch.set(key, trimmed)
      }
    }

    for (const dealId of corruptedOrderDealIds) {
      const existingNode = nodesById.get(dealId.toLowerCase())
      if (existingNode && isCompleteDealNode(existingNode)) continue
      queueDealFetch(dealId)
    }

    for (const [key, deal] of nodesById.entries()) {
      if (!isPlayerokDealRefunded(deal) && !isCompleteDealNode(deal)) {
        queueDealFetch(String(deal.id || key))
      }
    }

    for (const dealId of pendingOrderDealIds) {
      const existingNode = nodesById.get(dealId.toLowerCase())
      if (existingNode && isCompleteDealNode(existingNode)) continue
      queueDealFetch(dealId)
    }

    const fetchList = Array.from(dealIdsToFetch.values())
    const fetchCtx: DealFetchContext = {
      preferredVariantIndex: null,
      authFailedError: sharedAuthError,
    }
    const DETAIL_CONCURRENCY = 4

    for (let i = 0; i < fetchList.length; i += DETAIL_CONCURRENCY) {
      if (fetchCtx.authFailedError) break
      const batch = fetchList.slice(i, i + DETAIL_CONCURRENCY)
      const fetchedBatch = await Promise.all(
        batch.map((dealId) => fetchPlayerokDealDetails(dealId, playerokSessionRecord, fetchCtx)),
      )
      for (const res of fetchedBatch) {
        if (res.authError && !sharedAuthError) {
          sharedAuthError = res.authError
          detailErrorsSet.add(res.authError)
        }
        if (res.deal?.id) {
          const isOut = !res.deal.direction || String(res.deal.direction).toUpperCase() === "OUT"
          if (isOut) {
            upsertDealIntoMap(nodesById, res.deal)
          }
        } else if (res.errors.length > 0 && detailErrorsSet.size < 6) {
          detailErrorsSet.add(res.errors[0])
        }
      }
    }

    let refundedCount = 0
    let newlyRefunded = 0
    let refundedNotInLedger = 0

    // Look refunded deals up in bulk so a long refund history does not cost one query per deal.
    const refundedKeys = Array.from(nodesById.entries())
      .filter(([, deal]) => isPlayerokDealRefunded(deal))
      .map(([key]) => key)
    const ledgerStatusByDealId = new Map<string, string>()
    for (let i = 0; i < refundedKeys.length; i += 200) {
      const keys = refundedKeys.slice(i, i + 200)
      const externalKey = sql<string>`LOWER(${entries.externalOrderId})`
      const manualKey = sql<string>`LOWER(${entries.u7buyOrderId})`
      const rows = await db
        .select({ externalKey, manualKey, orderStatus: entries.orderStatus })
        .from(entries)
        .where(or(inArray(externalKey, keys), inArray(manualKey, keys)))
      for (const row of rows) {
        for (const key of [row.externalKey, row.manualKey]) {
          if (key) ledgerStatusByDealId.set(key, (row.orderStatus ?? "").trim().toLowerCase())
        }
      }
    }
    const incompleteKeys = new Set(corruptedOrderDealIds.map((id) => id.toLowerCase()))

    const rubPerUsd = await getRubPerUsd()
    for (const deal of nodesById.values()) {
      const orderId = String(deal.id || "").trim()
      if (!orderId) continue
      const orderKey = orderId.toLowerCase()

      const rawItemTitle =
        typeof deal.item?.name === "string" && deal.item.name.trim()
          ? deal.item.name.trim()
          : typeof deal.item?.title === "string" && deal.item.title.trim()
            ? deal.item.title.trim()
            : ""
      const buyerUsername = typeof deal.user?.username === "string" ? deal.user.username.trim() || null : null
      let chatId = sanitizeUuid(
        deal.chat?.id ? String(deal.chat.id) : deal.chatId ? String(deal.chatId) : null,
      )
      const isRefunded = isPlayerokDealRefunded(deal)
      if (isRefunded) {
        refundedCount += 1
        const ledgerStatus = ledgerStatusByDealId.get(orderKey)
        if (ledgerStatus === undefined) {
          if (!activeScanDealIds.has(orderKey)) {
            refundedNotInLedger += 1
            continue
          }
        } else if (ledgerStatus !== "refunded") {
          newlyRefunded += 1
        } else if (!incompleteKeys.has(orderKey)) {
          continue
        }
      }

      const price = extractDealPriceRub(deal)
      const createdAt = deal.createdAt || deal.transaction?.createdAt || new Date().toISOString()
      const parsedTimestamp = new Date(createdAt)
      const validTimestamp = Number.isNaN(parsedTimestamp.getTime()) ? new Date() : parsedTimestamp

      const incomingAmountUsd = price > 0 ? Number((price / rubPerUsd).toFixed(2)) : 0
      const ledgerAmount = price > 0 ? incomingAmountUsd.toFixed(2) : "0"
      const effectiveTitle = isPlaceholderPlayerokTitle(rawItemTitle) ? "Playerok Order" : rawItemTitle
      const normalizedTitle = normalizeItemTitle(effectiveTitle)
      const matchedPreset = !isPlaceholderPlayerokTitle(normalizedTitle)
        ? findMatchingPreset(normalizedTitle, savedPresets)
        : undefined
      const orderCost = getPresetCost(matchedPreset)
      const orderFee = ((Number(ledgerAmount) * PLAYEROK_FEE_PERCENT) / 100).toFixed(2)

      const existing = await db
        .select({
          id: entries.id,
          externalOrderId: entries.externalOrderId,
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
        .where(
          sql`LOWER(${entries.externalOrderId}) = LOWER(${orderId}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${orderId})`,
        )
        .orderBy(desc(sql`CASE WHEN LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${orderId}) THEN 1 ELSE 0 END`))
        .limit(1)

      const existingRow = existing[0]
      if (!existingRow) {
        // Never insert historical CONFIRMED/COMPLETED deals discovered only via repair/history scans.
        if (!activeScanDealIds.has(orderKey) || isPlayerokDealConfirmed(deal)) {
          continue
        }

        await db
          .insert(entries)
          .values({
            service: normalizedTitle,
            platform: "PO",
            date: validTimestamp.toISOString().slice(0, 10),
            earned: "0",
            feePercent: String(PLAYEROK_FEE_PERCENT),
            feeAmt: "0",
            paid: "0",
            profit: "0",
            orderStatus: isRefunded ? "Refunded" : "New Order Received",
            orderAmount: isRefunded ? "0" : ledgerAmount,
            orderCost: isRefunded ? "0" : orderCost,
            orderFee: isRefunded ? "0" : orderFee,
            externalOrderId: orderId,
            source: "playerok",
            buyerUsername,
            chatId,
            waitingSince: validTimestamp.toISOString(),
            vbucksAmount: parseVbucksAmount(normalizedTitle) ?? parseVbucksAmount(effectiveTitle),
            originalCurrency: "RUB",
            exchangeRate: String(rubPerUsd),
          })
          .onConflictDoNothing({ target: entries.externalOrderId })
        accepted += 1
      } else {
        const lookupBuyer = buyerUsername || existingRow.buyerUsername?.trim() || null
        if (!chatId && lookupBuyer) {
          const sameBuyerChatRows = await db
            .select({ chatId: entries.chatId })
            .from(entries)
            .where(
              sql`LOWER(${entries.buyerUsername}) = LOWER(${lookupBuyer}) AND ${entries.chatId} IS NOT NULL AND ${entries.chatId} ~* ${UUID_SQL_REGEX}`,
            )
            .orderBy(desc(entries.createdAt))
            .limit(1)
          chatId = sanitizeUuid(sameBuyerChatRows[0]?.chatId)
        }

        const merged = mergePlayerokOrderUpdate({
          existing: existingRow,
          incomingTitle: rawItemTitle || null,
          incomingAmountUsd,
          incomingBuyerUsername: buyerUsername,
          incomingChatId: chatId,
          incomingDate: validTimestamp.toISOString().slice(0, 10),
          incomingWaitingSince: validTimestamp.toISOString(),
          incomingCurrency: "RUB",
          incomingExchangeRate: String(rubPerUsd),
          savedPresets,
          isRefunded,
        })

        const updatePayload = !existingRow.externalOrderId?.trim()
          ? { ...merged.updates, externalOrderId: orderId }
          : merged.updates

        await db.update(entries).set(updatePayload).where(eq(entries.id, existingRow.id))
        if (merged.repaired) {
          repairedCount += 1
        }
        alreadyLogged += 1
        updated += 1
      }
    }

    await countOrderBoosts().catch((error) => console.warn("[Playerok Sync] boosts:", error instanceof Error ? error.message : error))

    let remainingCorrupted = 0
    for (const id of corruptedIds) {
      const resolved = nodesById.get(id)
      if (!resolved || !isCompleteDealNode(resolved)) {
        remainingCorrupted += 1
      }
    }

    const detailErrors = Array.from(detailErrorsSet).slice(0, 3)
    const debugSnippet = JSON.stringify(lastResponseData || {}).slice(0, 160)
    const baseMessage =
      nodesById.size > 0
        ? `Found ${nodesById.size} order(s): ${accepted} new, ${updated} updated${repairedCount > 0 ? `, ${repairedCount} repaired` : ""}${refundedCount > 0 ? `. ${refundedCount} refunded on Playerok: ${newlyRefunded} newly marked refunded here${refundedNotInLedger > 0 ? `, ${refundedNotInLedger} not in this ledger` : ""}` : ""}.`
        : `Found 0 order(s) (op: ${operationName || "none"}, data: ${debugSnippet})`
    const corruptedSuffix =
      remainingCorrupted > 0
        ? ` (${remainingCorrupted} incomplete order(s) could not be loaded: ${fetchCtx.authFailedError || detailErrors[0] || "not returned by Playerok"})`
        : ""

    const refundSuffix = refundScan.complete
      ? ""
      : ` Refund check incomplete (${refundScan.error || "unknown reason"}), so some refunds may be missing.`

    return NextResponse.json({
      success: true,
      totalFound: nodesById.size,
      accepted,
      updated,
      repaired: repairedCount,
      alreadyLogged,
      refunded: refundedCount,
      newlyRefunded,
      refundedNotInLedger,
      refundScanComplete: refundScan.complete,
      remainingCorrupted,
      detailErrors,
      message: `${baseMessage}${corruptedSuffix}${refundSuffix}`,
    })
  } catch (error) {
    console.error("[Playerok Sync] Error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Server order sync failed" },
      { status: 500 },
    )
  }
}
