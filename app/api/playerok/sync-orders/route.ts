import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, inArray, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, playerokSession, presets } from "@/lib/db/schema"
import { parseVbucksAmount } from "@/lib/bot-status"
import {
  PLAYEROK_FEE_PERCENT,
  RUB_PER_USD,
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

type DealItemNode = {
  id?: string
  name?: string
  title?: string
  price?: unknown
  rawPrice?: unknown
}

type DealTransactionNode = {
  id?: string
  value?: unknown
  createdAt?: string
}

type DealChatNode = {
  id?: string
}

type DealUserNode = {
  id?: string
  username?: string
}

type DealNode = {
  id?: string
  __typename?: string
  direction?: string
  status?: string
  createdAt?: string
  isRefunded?: boolean
  isRolledBack?: boolean
  rolledBackAt?: unknown
  refundedAt?: unknown
  item?: DealItemNode | null
  transaction?: DealTransactionNode | null
  user?: DealUserNode | null
  chat?: DealChatNode | null
  chatId?: string | null
  obtainingFields?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

const GET_DEAL_DETAILS_QUERY = `
  query getDealDetails($id: ID!) {
    deal(id: $id) {
      id
      direction
      status
      createdAt
      item {
        id
        name
        price
        rawPrice
      }
      user {
        id
        username
      }
      chat {
        id
      }
      transaction {
        id
        value
        createdAt
      }
    }
  }
`

const GET_DEAL_DETAILS_MINIMAL_QUERY = `
  query getDealDetails($id: ID!) {
    deal(id: $id) {
      id
      direction
      status
      createdAt
      item {
        id
        name
        price
      }
      user {
        id
        username
      }
      chat {
        id
      }
      transaction {
        id
        value
        createdAt
      }
    }
  }
`

function isPlayerokDealRefunded(val: DealNode | null | undefined): boolean {
  if (!val) return false
  const status = String(val.status || "").toUpperCase()
  return (
    status === "REFUNDED" ||
    status === "REFUND" ||
    status === "ROLLED_BACK" ||
    status === "ROLLEDBACK" ||
    status === "ROLLED-BACK" ||
    status === "CANCELLED" ||
    status === "CANCELED" ||
    status === "DISPUTE_REFUNDED" ||
    status === "VOID" ||
    val.isRefunded === true ||
    val.isRolledBack === true ||
    Boolean(val.rolledBackAt || val.refundedAt)
  )
}

function isCompleteDealNode(deal: DealNode | null | undefined): boolean {
  if (!deal) return false
  if (isPlayerokDealRefunded(deal)) return true
  const title = deal.item?.name || deal.item?.title || ""
  const price = extractDealPriceRub(deal)
  const chatId = sanitizeUuid(
    deal.chat?.id ? String(deal.chat.id) : deal.chatId ? String(deal.chatId) : null,
  )
  const buyer = typeof deal.user?.username === "string" && deal.user.username.trim().length > 0
  return !isPlaceholderPlayerokTitle(title) && price > 0 && Boolean(chatId) && buyer
}

async function fetchPlayerokDealDetails(
  dealId: string,
  graphqlUrl: string,
  baseHeaders: Record<string, string>,
): Promise<DealNode | null> {
  const queries = [GET_DEAL_DETAILS_QUERY, GET_DEAL_DETAILS_MINIMAL_QUERY]
  const detailHeaders: Record<string, string> = {
    ...baseHeaders,
    "x-gql-op": "getDealDetails",
    "x-gql-path": "/deal/[id]",
    Referer: `https://playerok.com/deal/${encodeURIComponent(dealId)}`,
  }

  for (const query of queries) {
    try {
      const resp = await fetch(graphqlUrl, {
        method: "POST",
        headers: detailHeaders,
        body: JSON.stringify({
          operationName: "getDealDetails",
          query,
          variables: { id: dealId },
        }),
      })
      if (!resp.ok) continue
      const payload = (await resp.json().catch(() => null)) as { data?: { deal?: DealNode | null } } | null
      if (payload?.data?.deal?.id) {
        return payload.data.deal
      }
    } catch {
      // Try next fallback query or give up cleanly.
    }
  }
  return null
}

function findPageInfo(obj: unknown): { hasNextPage: boolean; cursor: string | null } | null {
  if (!obj || typeof obj !== "object") return null
  if (Array.isArray(obj)) {
    for (const child of obj) {
      const found = findPageInfo(child)
      if (found) return found
    }
    return null
  }

  const record = obj as Record<string, unknown>
  if (isRecord(record.pageInfo)) {
    const pageInfo = record.pageInfo
    const rowsRaw = record.edges ?? record.nodes ?? record.items
    const rows = Array.isArray(rowsRaw) ? rowsRaw : []
    const lastEdge = rows.length > 0 && isRecord(rows[rows.length - 1]) ? (rows[rows.length - 1] as Record<string, unknown>) : null
    const cursor = pageInfo.endCursor ?? pageInfo.nextCursor ?? pageInfo.cursor ?? lastEdge?.cursor ?? null
    return {
      hasNextPage: Boolean(pageInfo.hasNextPage || pageInfo.hasMore),
      cursor: cursor ? String(cursor).trim() : null,
    }
  }

  for (const child of Object.values(record)) {
    const found = findPageInfo(child)
    if (found) return found
  }
  return null
}

function setNextCursor(vars: Record<string, unknown>, cursor: string, queryStr = ""): Record<string, unknown> {
  const next = JSON.parse(JSON.stringify(vars)) as Record<string, unknown>

  const header = queryStr.match(/\b(?:query|mutation|subscription)\b[\s\S]*?\(([^)]*)\)/)
  const declared = header
    ? Array.from(header[1].matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*:/g), (m) => m[1])
    : []
  const topLevel = [...declared, ...Object.keys(next)].find(
    (name) => /after|cursor/i.test(name) && Object.hasOwn(next, name),
  )

  if (topLevel) {
    next[topLevel] = cursor
    return next
  }

  if (isRecord(next.pagination)) {
    const p = next.pagination
    if ("cursor" in p) {
      p.cursor = cursor
    } else {
      p.after = cursor
    }
    return next
  }

  function findAndSet(target: unknown): boolean {
    if (!isRecord(target)) return false
    for (const key of Object.keys(target)) {
      if (/^(after|cursor)$/i.test(key)) {
        target[key] = cursor
        return true
      }
      if (findAndSet(target[key])) return true
    }
    return false
  }

  if (!findAndSet(next)) {
    next.after = cursor
  }

  return next
}

function extractOperationName(queryStr: string): string | null {
  const match = queryStr.match(/\b(?:query|mutation)\s+([A-Za-z0-9_]+)/i)
  return match ? match[1] : null
}

function deduplicateGraphQLFragments(queryStr: string): string {
  let inString = false
  let stringChar = ""
  let depth = 0
  let blockStart = 0
  const blocks: string[] = []

  for (let i = 0; i < queryStr.length; i++) {
    const ch = queryStr[i]
    if (inString) {
      if (ch === "\\") {
        i++
      } else if (ch === stringChar) {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      stringChar = ch
      continue
    }

    if (ch === "#") {
      while (i < queryStr.length && queryStr[i] !== "\n") i++
      continue
    }

    if (ch === "{") {
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0) {
        const block = queryStr.slice(blockStart, i + 1).trim()
        blocks.push(block)
        blockStart = i + 1
      }
    }
  }

  if (blockStart < queryStr.length) {
    const remainder = queryStr.slice(blockStart).trim()
    if (remainder) blocks.push(remainder)
  }

  const seenFragments = new Set<string>()
  const finalBlocks: string[] = []

  for (const block of blocks) {
    const fragMatch = block.match(/^fragment\s+([A-Za-z0-9_]+)\s+on\b/i)
    if (fragMatch) {
      const fragName = fragMatch[1]
      if (seenFragments.has(fragName)) {
        continue
      }
      seenFragments.add(fragName)
    }
    finalBlocks.push(block)
  }

  return finalBlocks.join("\n\n")
}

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

    const sessionRows = await db
      .select()
      .from(playerokSession)
      .orderBy(desc(playerokSession.updatedAt))
      .limit(1)

    const cookieString = sessionRows[0]?.cookies
    if (!cookieString) {
      return NextResponse.json(
        { error: "No Playerok cookies saved on Ledger yet. Click [Sync Cookies] in the extension widget first." },
        { status: 400 },
      )
    }

    const query = sessionRows[0]?.ordersQuery
    const op = query ? extractOperationName(query) : null
    const isInvalid =
      !query ||
      op === "user" ||
      op === "profileLegacyUser" ||
      /user/i.test(op || "") ||
      /^\s*query\s+[a-zA-Z0-9_]*user\b/i.test(query)

    if (isInvalid) {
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
    if (sessionRows[0]?.ordersVariables) {
      try {
        parsedVariables = JSON.parse(sessionRows[0].ordersVariables) as Record<string, unknown>
      } catch {
        // Ignore malformed cached variables JSON.
      }
    }

    const operationName = extractOperationName(cleanQuery)
    const requestHeaders: Record<string, string> = {
      Accept: "*/*",
      "Content-Type": "application/json",
      Cookie: cookieString,
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      Origin: "https://playerok.com",
      Referer: "https://playerok.com/",
      "apollo-require-preflight": "true",
      "apollographql-client-name": "web",
      "x-timezone-offset": String(new Date().getTimezoneOffset()),
    }
    if (operationName) {
      requestHeaders["x-gql-op"] = operationName
    }

    const savedPresets = await db.select({ name: presets.name, cost: presets.cost }).from(presets)
    let accepted = 0
    let updated = 0
    let repairedCount = 0
    let alreadyLogged = 0

    const nodesById = new Map<string, DealNode>()

    function upsertDealNode(val: DealNode) {
      if (!val || typeof val !== "object" || !val.id) return
      const key = String(val.id).trim().toLowerCase()
      if (!key) return

      const prev = nodesById.get(key)
      if (!prev) {
        nodesById.set(key, val)
        return
      }

      const prevItem: DealItemNode = prev.item && typeof prev.item === "object" ? prev.item : {}
      const nextItem: DealItemNode = val.item && typeof val.item === "object" ? val.item : {}
      const nextItemName = !isPlaceholderPlayerokTitle(nextItem.name) ? nextItem.name : undefined
      const prevItemName = !isPlaceholderPlayerokTitle(prevItem.name) ? prevItem.name : undefined
      const nextItemTitle = !isPlaceholderPlayerokTitle(nextItem.title) ? nextItem.title : undefined
      const prevItemTitle = !isPlaceholderPlayerokTitle(prevItem.title) ? prevItem.title : undefined
      const nextPriceRub = extractDealPriceRub({ item: { price: nextItem.price } })
      const nextRawPriceRub = extractDealPriceRub({ item: { rawPrice: nextItem.rawPrice } })

      const mergedItem: DealItemNode = {
        ...prevItem,
        ...nextItem,
        ...(nextItemName || prevItemName ? { name: nextItemName ?? prevItemName } : {}),
        ...(nextItemTitle || prevItemTitle ? { title: nextItemTitle ?? prevItemTitle } : {}),
        price: nextPriceRub > 0 ? nextItem.price : prevItem.price ?? nextItem.price,
        rawPrice: nextRawPriceRub > 0 ? nextItem.rawPrice : prevItem.rawPrice ?? nextItem.rawPrice,
      }

      const prevTx: DealTransactionNode = prev.transaction && typeof prev.transaction === "object" ? prev.transaction : {}
      const nextTx: DealTransactionNode = val.transaction && typeof val.transaction === "object" ? val.transaction : {}
      const mergedTx: DealTransactionNode = {
        ...prevTx,
        ...nextTx,
        value: extractDealPriceRub({ transaction: nextTx }) > 0 ? nextTx.value : prevTx.value ?? nextTx.value,
        createdAt: nextTx.createdAt || prevTx.createdAt,
      }

      const validChat =
        sanitizeUuid(val.chat?.id ? String(val.chat.id) : val.chatId ? String(val.chatId) : null) ||
        sanitizeUuid(prev.chat?.id ? String(prev.chat.id) : prev.chatId ? String(prev.chatId) : null)

      const prevUser: DealUserNode = prev.user && typeof prev.user === "object" ? prev.user : {}
      const nextUser: DealUserNode = val.user && typeof val.user === "object" ? val.user : {}
      const mergedUsername =
        (typeof nextUser.username === "string" && nextUser.username.trim() ? nextUser.username : undefined) ??
        (typeof prevUser.username === "string" && prevUser.username.trim() ? prevUser.username : undefined)
      const mergedUser: DealUserNode = {
        ...prevUser,
        ...nextUser,
        ...(mergedUsername ? { username: mergedUsername } : {}),
      }

      const mergedStatus = isPlayerokDealRefunded(val)
        ? val.status || "REFUNDED"
        : isPlayerokDealRefunded(prev)
          ? prev.status || "REFUNDED"
          : val.status || prev.status

      nodesById.set(key, {
        ...prev,
        ...val,
        id: prev.id || val.id,
        status: mergedStatus,
        isRefunded: Boolean(prev.isRefunded || val.isRefunded),
        isRolledBack: Boolean(prev.isRolledBack || val.isRolledBack),
        rolledBackAt: val.rolledBackAt || prev.rolledBackAt,
        refundedAt: val.refundedAt || prev.refundedAt,
        createdAt: prev.createdAt || val.createdAt,
        item: Object.keys(mergedItem).length > 0 ? mergedItem : undefined,
        transaction: Object.keys(mergedTx).length > 0 ? mergedTx : undefined,
        user: Object.keys(mergedUser).length > 0 ? mergedUser : undefined,
        chat: validChat
          ? {
              ...(prev.chat ?? {}),
              ...(val.chat ?? {}),
              id: validChat,
            }
          : prev.chat ?? val.chat,
        chatId: validChat ?? undefined,
      })
    }

    function findDeals(val: unknown) {
      if (!val || typeof val !== "object") return
      if (Array.isArray(val)) {
        val.forEach(findDeals)
        return
      }

      const candidate = val as DealNode & { node?: DealNode }
      const hasDealIndicators =
        candidate.id &&
        (candidate.__typename === "ItemDeal" ||
          candidate.__typename === "Deal" ||
          (candidate.status && (candidate.item || candidate.obtainingFields || candidate.transaction || candidate.user)))

      const isOut = !candidate.direction || String(candidate.direction).toUpperCase() === "OUT"

      if (hasDealIndicators && isOut) {
        upsertDealNode(candidate)
        return
      }

      if (candidate.node && typeof candidate.node === "object" && candidate.node.id) {
        findDeals(candidate.node)
        return
      }

      Object.values(val).forEach(findDeals)
    }

    const graphqlUrl = "https://playerok.com/graphql"
    let currentVariables = { ...parsedVariables }
    let pageCount = 0
    const maxPages = 10
    const seenCursors = new Set<string>()
    let lastResponseData: unknown = null

    while (pageCount < maxPages) {
      pageCount++
      const response = await fetch(graphqlUrl, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          ...(operationName ? { operationName } : {}),
          query: cleanQuery,
          variables: currentVariables,
        }),
      })

      if (!response.ok) {
        if (pageCount === 1) {
          let errDetail = `HTTP ${response.status}`
          if (response.status === 403) {
            errDetail = "Cloudflare blocked the server request (403) or cookies expired. Click [Sync Cookies] in the extension."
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

      const data = (await response.json()) as { data?: unknown; errors?: Array<{ message?: string }> }
      lastResponseData = data
      if (data.errors && data.errors.length > 0) {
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

      const prevCount = nodesById.size
      findDeals(data?.data ?? data)

      const pageInfo = findPageInfo(data?.data ?? data)
      if (!pageInfo?.hasNextPage || !pageInfo.cursor || seenCursors.has(pageInfo.cursor)) {
        break
      }

      if (nodesById.size === prevCount && pageCount > 1) {
        break
      }

      seenCursors.add(pageInfo.cursor)
      currentVariables = setNextCursor(currentVariables, pageInfo.cursor, cleanQuery)
      await new Promise((r) => setTimeout(r, 100))
    }

    function buildRefundedVariables(vars: Record<string, unknown>, statusVal = "ROLLED_BACK"): Record<string, unknown> | null {
      const next = JSON.parse(JSON.stringify(vars)) as Record<string, unknown>
      let replaced = false
      function replaceStatus(obj: unknown): boolean {
        if (!isRecord(obj)) return false
        for (const key of Object.keys(obj)) {
          if (/^status(es)?$/i.test(key)) {
            if (Array.isArray(obj[key])) {
              obj[key] = [statusVal]
            } else {
              obj[key] = statusVal
            }
            replaced = true
            return true
          }
          if (replaceStatus(obj[key])) return true
        }
        return false
      }

      replaceStatus(next)
      if (!replaced && isRecord(next.filter)) {
        next.filter.status = statusVal
        replaced = true
      }
      return replaced ? next : null
    }

    const rolledBackStatusOptions = ["ROLLED_BACK", "rolled-back", "REFUNDED"]
    for (const rbStatus of rolledBackStatusOptions) {
      const rbVars = buildRefundedVariables(parsedVariables, rbStatus)
      if (!rbVars) continue
      try {
        const rbResp = await fetch(graphqlUrl, {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify({
            ...(operationName ? { operationName } : {}),
            query: cleanQuery,
            variables: rbVars,
          }),
        })
        if (rbResp.ok) {
          const rbData = (await rbResp.json()) as { data?: unknown; errors?: unknown[] }
          if (!rbData.errors || rbData.errors.length === 0) {
            findDeals(rbData?.data ?? rbData)
            const hasMore = findPageInfo(rbData?.data ?? rbData)
            if (hasMore) break
          }
        }
      } catch {
        // Non-fatal fallback query error.
      }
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
        const record = obj as Record<string, unknown>
        if (typeof record.userId === "string" && record.userId.length >= 8) return record.userId
        for (const val of Object.values(record)) {
          const found = findUserId(val)
          if (found) return found
        }
        return null
      }
      const profileUserId = findUserId(parsedVariables)
      if (profileUserId) {
        const htmlResp = await fetch(`https://playerok.com/profile/${encodeURIComponent(profileUserId)}/sales?status=rolled-back`, {
          headers: {
            Cookie: cookieString,
            "User-Agent": requestHeaders["User-Agent"] || "Mozilla/5.0",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            Referer: "https://playerok.com/",
          },
        })
        if (htmlResp.ok) {
          const html = await htmlResp.text()
          const dealIdMatches = html.matchAll(/\/deal\/([a-zA-Z0-9_-]{8,64})/g)
          for (const m of dealIdMatches) {
            upsertDealNode({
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

    // Fetch complete details via deal(id: $id) for incomplete deals, pending deals missing from active scan,
    // and ANY existing corrupted/placeholder PlayerOK orders (including FULFILLED / Completed).
    const dealIdsToFetch = new Map<string, string>()
    const MAX_DETAIL_FETCHES = 50

    function queueDealFetch(rawId: string | null | undefined) {
      if (!rawId || dealIdsToFetch.size >= MAX_DETAIL_FETCHES) return
      const trimmed = String(rawId).trim()
      if (!trimmed) return
      const key = trimmed.toLowerCase()
      if (!dealIdsToFetch.has(key)) {
        dealIdsToFetch.set(key, trimmed)
      }
    }

    for (const [key, deal] of nodesById.entries()) {
      if (!isPlayerokDealRefunded(deal) && !isCompleteDealNode(deal)) {
        queueDealFetch(String(deal.id || key))
      }
    }

    try {
      const pendingLedgerOrders = await db
        .select({
          externalOrderId: entries.externalOrderId,
        })
        .from(entries)
        .where(
          and(
            or(eq(entries.source, "playerok"), eq(entries.platform, "PO")),
            sql`${entries.externalOrderId} IS NOT NULL AND TRIM(${entries.externalOrderId}) != ''`,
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
        const extId = pendingOrder.externalOrderId?.trim()
        if (!extId) continue
        const existingNode = nodesById.get(extId.toLowerCase())
        if (existingNode && isCompleteDealNode(existingNode)) continue
        queueDealFetch(extId)
      }

      const corruptedLedgerOrders = await db
        .select({
          externalOrderId: entries.externalOrderId,
        })
        .from(entries)
        .where(
          and(
            or(eq(entries.source, "playerok"), eq(entries.platform, "PO")),
            sql`${entries.externalOrderId} IS NOT NULL AND TRIM(${entries.externalOrderId}) != ''`,
            or(
              sql`${entries.service} IS NULL OR TRIM(${entries.service}) = '' OR LOWER(TRIM(${entries.service})) = 'playerok order'`,
              sql`(${entries.orderStatus} IS NULL OR LOWER(TRIM(${entries.orderStatus})) NOT IN ('refunded', 'cancelled')) AND COALESCE(${entries.orderAmount}, 0) <= 0`,
              sql`${entries.chatId} IS NULL OR ${entries.chatId} = '' OR ${entries.chatId} !~* ${UUID_SQL_REGEX}`,
              sql`${entries.buyerUsername} IS NULL OR TRIM(${entries.buyerUsername}) = ''`,
            ),
          ),
        )
        .orderBy(desc(entries.createdAt))
        .limit(MAX_DETAIL_FETCHES)

      for (const corruptedOrder of corruptedLedgerOrders) {
        const extId = corruptedOrder.externalOrderId?.trim()
        if (!extId) continue
        const existingNode = nodesById.get(extId.toLowerCase())
        if (existingNode && isCompleteDealNode(existingNode)) continue
        queueDealFetch(extId)
      }
    } catch (err) {
      console.warn("[Playerok Sync] Could not query orders needing detail backfill:", err)
    }

    const fetchList = Array.from(dealIdsToFetch.values())
    const DETAIL_CONCURRENCY = 5
    for (let i = 0; i < fetchList.length; i += DETAIL_CONCURRENCY) {
      const batch = fetchList.slice(i, i + DETAIL_CONCURRENCY)
      const fetchedBatch = await Promise.all(
        batch.map((dealId) => fetchPlayerokDealDetails(dealId, graphqlUrl, requestHeaders)),
      )
      for (const fetchedDeal of fetchedBatch) {
        if (!fetchedDeal?.id) continue
        const isOut = !fetchedDeal.direction || String(fetchedDeal.direction).toUpperCase() === "OUT"
        if (!isOut) continue
        upsertDealNode(fetchedDeal)
      }
    }

    let refundedCount = 0

    for (const deal of nodesById.values()) {
      const orderId = String(deal.id || "").trim()
      if (!orderId) continue

      const rawItemTitle =
        typeof deal.item?.name === "string" && deal.item.name.trim()
          ? deal.item.name.trim()
          : typeof deal.item?.title === "string" && deal.item.title.trim()
            ? deal.item.title.trim()
            : ""
      const buyerUsername = typeof deal.user?.username === "string" ? deal.user.username.trim() || null : null
      const chatId = sanitizeUuid(
        deal.chat?.id ? String(deal.chat.id) : deal.chatId ? String(deal.chatId) : null,
      )
      const isRefunded = isPlayerokDealRefunded(deal)
      if (isRefunded) {
        refundedCount += 1
      }

      const price = extractDealPriceRub(deal)
      const createdAt = deal.createdAt || deal.transaction?.createdAt || new Date().toISOString()
      const parsedTimestamp = new Date(createdAt)
      const validTimestamp = Number.isNaN(parsedTimestamp.getTime()) ? new Date() : parsedTimestamp

      const incomingAmountUsd = price > 0 ? Number((price / RUB_PER_USD).toFixed(2)) : 0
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
        .where(sql`LOWER(${entries.externalOrderId}) = LOWER(${orderId})`)
        .limit(1)

      const existingRow = existing[0]
      if (!existingRow) {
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
            exchangeRate: String(RUB_PER_USD),
          })
          .onConflictDoNothing({ target: entries.externalOrderId })
        accepted += 1
      } else {
        const merged = mergePlayerokOrderUpdate({
          existing: existingRow,
          incomingTitle: rawItemTitle || null,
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

        await db.update(entries).set(merged.updates).where(eq(entries.id, existingRow.id))
        if (merged.repaired) {
          repairedCount += 1
        }
        alreadyLogged += 1
        updated += 1
      }
    }

    const debugSnippet = JSON.stringify(lastResponseData || {}).slice(0, 160)

    return NextResponse.json({
      success: true,
      totalFound: nodesById.size,
      accepted,
      updated,
      repaired: repairedCount,
      alreadyLogged,
      refunded: refundedCount,
      message:
        nodesById.size > 0
          ? `Found ${nodesById.size} order(s): ${accepted} new, ${updated} updated${repairedCount > 0 ? `, ${repairedCount} repaired` : ""}${refundedCount > 0 ? `, ${refundedCount} refunded` : ""}.`
          : `Found 0 order(s) (op: ${operationName || "none"}, data: ${debugSnippet})`,
    })
  } catch (error) {
    console.error("[Playerok Sync] Error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Server order sync failed" },
      { status: 500 },
    )
  }
}
