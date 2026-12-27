import {
  extractDealPriceRub,
  isPlaceholderPlayerokTitle,
  sanitizeUuid,
} from "@/lib/playerok-order-utils"
import {
  DEFAULT_PLAYEROK_USER_AGENT,
  formatPlayerokAuthHttpError,
  isPlayerokGraphqlAuthError,
  playerokFetch,
  refreshPlayerokSessionCookies,
  type PlayerokSessionRecord,
} from "@/lib/playerok-session"

export type DealItemNode = {
  id?: string
  name?: string
  title?: string
  price?: unknown
  rawPrice?: unknown
}

export type DealTransactionNode = {
  id?: string
  value?: unknown
  createdAt?: string
}

export type DealChatNode = {
  id?: string
}

export type DealUserNode = {
  id?: string
  username?: string
}

export type DealNode = {
  id?: string
  __typename?: string
  direction?: string
  status?: string
  createdAt?: string
  price?: unknown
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

export type DealFetchContext = {
  preferredVariantIndex: number | null
  authFailedError: string | null
}

export type DealFetchResult = {
  deal: DealNode | null
  source: string | null
  errors: string[]
  authError: string | null
}

export const PLAYEROK_GRAPHQL_URL = "https://playerok.com/graphql"

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

export function isPlayerokDealRefunded(val: DealNode | null | undefined): boolean {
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

export function isPlayerokDealConfirmed(val: DealNode | null | undefined): boolean {
  if (!val) return false
  const status = String(val.status || "").trim().toUpperCase()
  return status === "CONFIRMED" || status === "COMPLETED"
}

export function isCompleteDealNode(deal: DealNode | null | undefined): boolean {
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

export function buildPlayerokRequestHeaders(
  cookieString: string,
  opts?: { op?: string | null; path?: string; referer?: string; userAgent?: string | null },
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "*/*",
    "Content-Type": "application/json",
    Cookie: cookieString,
    "User-Agent": opts?.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
    Origin: "https://playerok.com",
    Referer: opts?.referer || "https://playerok.com/",
    "apollo-require-preflight": "true",
    "apollographql-client-name": "web",
    "x-timezone-offset": String(new Date().getTimezoneOffset()),
  }
  if (opts?.op) {
    headers["x-gql-op"] = opts.op
  }
  if (opts?.path) {
    headers["x-gql-path"] = opts.path
  }
  return headers
}

export function extractOperationName(queryStr: string): string | null {
  const match = queryStr.match(/\b(?:query|mutation)\s+([A-Za-z0-9_]+)/i)
  return match ? match[1] : null
}

export function isInvalidOrdersQuery(query: string | null | undefined): boolean {
  if (!query || typeof query !== "string" || !query.trim()) return true
  const op = extractOperationName(query)
  return Boolean(
    op === "user" ||
      op === "profileLegacyUser" ||
      /user/i.test(op || "") ||
      /^\s*query\s+[a-zA-Z0-9_]*user\b/i.test(query),
  )
}

export function deduplicateGraphQLFragments(queryStr: string): string {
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

export function mergeDealNodes(prev: DealNode | undefined, val: DealNode): DealNode {
  if (!prev) {
    const validChat = sanitizeUuid(
      val.chat?.id ? String(val.chat.id) : val.chatId ? String(val.chatId) : null,
    )
    return {
      ...val,
      ...(validChat
        ? {
            chat: { ...(val.chat ?? {}), id: validChat },
            chatId: validChat,
          }
        : {}),
    }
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

  const prevTx: DealTransactionNode =
    prev.transaction && typeof prev.transaction === "object" ? prev.transaction : {}
  const nextTx: DealTransactionNode =
    val.transaction && typeof val.transaction === "object" ? val.transaction : {}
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

  return {
    ...prev,
    ...val,
    id: prev.id || val.id,
    status: mergedStatus,
    isRefunded: Boolean(prev.isRefunded || val.isRefunded),
    isRolledBack: Boolean(prev.isRolledBack || val.isRolledBack),
    rolledBackAt: val.rolledBackAt || prev.rolledBackAt,
    refundedAt: val.refundedAt || prev.refundedAt,
    createdAt: prev.createdAt || val.createdAt,
    price: extractDealPriceRub({ price: val.price }) > 0 ? val.price : prev.price ?? val.price,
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
  }
}

export function upsertDealIntoMap(map: Map<string, DealNode>, val: DealNode): void {
  if (!val || typeof val !== "object" || !val.id) return
  const key = String(val.id).trim().toLowerCase()
  if (!key) return
  map.set(key, mergeDealNodes(map.get(key), val))
}

function resolveApolloRef(value: unknown, cache?: Record<string, unknown>): unknown {
  if (!cache || !isRecord(value)) return value
  const ref = value.__ref
  if (typeof ref === "string" && isRecord(cache[ref])) {
    return cache[ref]
  }
  return value
}

function normalizeDealNodeWithCache(
  raw: Record<string, unknown>,
  cache?: Record<string, unknown>,
): DealNode {
  const itemRaw = resolveApolloRef(raw.item, cache)
  const userRaw = resolveApolloRef(raw.user, cache)
  const txRaw = resolveApolloRef(raw.transaction, cache)
  const chatRaw = resolveApolloRef(raw.chat, cache)

  return {
    id: typeof raw.id === "string" ? raw.id : undefined,
    __typename: typeof raw.__typename === "string" ? raw.__typename : undefined,
    direction: typeof raw.direction === "string" ? raw.direction : undefined,
    status: typeof raw.status === "string" ? raw.status : undefined,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
    price: raw.price,
    isRefunded: raw.isRefunded === true,
    isRolledBack: raw.isRolledBack === true,
    rolledBackAt: raw.rolledBackAt,
    refundedAt: raw.refundedAt,
    item: isRecord(itemRaw) ? (itemRaw as DealItemNode) : null,
    transaction: isRecord(txRaw) ? (txRaw as DealTransactionNode) : null,
    user: isRecord(userRaw) ? (userRaw as DealUserNode) : null,
    chat: isRecord(chatRaw) ? (chatRaw as DealChatNode) : null,
    chatId: typeof raw.chatId === "string" ? raw.chatId : null,
    obtainingFields: raw.obtainingFields,
  }
}

export function findDealsInObject(
  val: unknown,
  targetMap: Map<string, DealNode>,
  cache?: Record<string, unknown>,
): void {
  const seen = new WeakSet<object>()

  function visit(current: unknown, depth: number) {
    if (!current || typeof current !== "object" || depth > 25) return
    if (seen.has(current)) return
    seen.add(current)

    if (Array.isArray(current)) {
      for (const child of current) {
        visit(child, depth + 1)
      }
      return
    }

    const candidate = resolveApolloRef(current, cache)
    if (!isRecord(candidate)) return

    const candidateNormalized = normalizeDealNodeWithCache(candidate, cache)
    const hasDealIndicators = Boolean(
      candidateNormalized.id &&
        (candidateNormalized.__typename === "ItemDeal" ||
          candidateNormalized.__typename === "Deal" ||
          (candidateNormalized.status &&
            (candidateNormalized.item ||
              candidateNormalized.obtainingFields ||
              candidateNormalized.transaction ||
              candidateNormalized.user))),
    )

    const isOut =
      !candidateNormalized.direction ||
      String(candidateNormalized.direction).toUpperCase() === "OUT"

    if (hasDealIndicators && isOut) {
      upsertDealIntoMap(targetMap, candidateNormalized)
    }

    if (candidate.node && isRecord(candidate.node)) {
      visit(candidate.node, depth + 1)
    }

    for (const child of Object.values(candidate)) {
      if (child && typeof child === "object") {
        visit(child, depth + 1)
      }
    }
  }

  visit(val, 0)
}

export function findPageInfo(obj: unknown): { hasNextPage: boolean; cursor: string | null } | null {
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
    const lastEdge =
      rows.length > 0 && isRecord(rows[rows.length - 1])
        ? (rows[rows.length - 1] as Record<string, unknown>)
        : null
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

export function clearPaginationCursor(vars: Record<string, unknown>): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(vars)) as Record<string, unknown>
  function clearRecursive(target: unknown) {
    if (!isRecord(target)) return
    for (const key of Object.keys(target)) {
      if (/^(after|cursor)$/i.test(key)) {
        target[key] = null
      } else if (isRecord(target[key])) {
        clearRecursive(target[key])
      }
    }
  }
  clearRecursive(cloned)
  return cloned
}

export function setNextCursor(
  vars: Record<string, unknown>,
  cursor: string,
  queryStr = "",
): Record<string, unknown> {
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

export function buildStatusVariantVariables(
  vars: Record<string, unknown>,
  statusValues: string[],
): Record<string, unknown> | null {
  if (statusValues.length === 0) return null
  const next = clearPaginationCursor(vars)
  let replaced = false

  function replaceStatus(obj: unknown) {
    if (!isRecord(obj)) return
    for (const key of Object.keys(obj)) {
      if (/^status(es)?$/i.test(key)) {
        const isPluralOrArray = Array.isArray(obj[key]) || /statuses/i.test(key)
        obj[key] = isPluralOrArray ? [...statusValues] : statusValues[0]
        replaced = true
      } else if (isRecord(obj[key])) {
        replaceStatus(obj[key])
      }
    }
  }

  replaceStatus(next)
  if (!replaced && isRecord(next.filter)) {
    next.filter.status = statusValues[0]
    replaced = true
  }
  return replaced ? next : null
}

export function buildUnfilteredStatusVariables(
  vars: Record<string, unknown>,
): Record<string, unknown> | null {
  const next = clearPaginationCursor(vars)
  let removed = false

  function deleteStatus(obj: unknown) {
    if (!isRecord(obj)) return
    for (const key of Object.keys(obj)) {
      if (/^status(es)?$/i.test(key)) {
        delete obj[key]
        removed = true
      } else if (isRecord(obj[key])) {
        deleteStatus(obj[key])
      }
    }
  }

  deleteStatus(next)
  return removed ? next : null
}

type DealQueryVariant = {
  name: string
  operationName: string
  rootField: "deal" | "itemDeal"
  query: string
}

const DEAL_QUERY_VARIANTS: DealQueryVariant[] = [
  {
    name: "deal(UUID)+fragments",
    operationName: "deal",
    rootField: "deal",
    query: `
      query deal($id: UUID!) {
        deal(id: $id) {
          id
          direction
          status
          createdAt
          item {
            __typename
            ... on MyItem {
              id
              name
              price
              rawPrice
            }
            ... on ForeignItem {
              id
              name
              price
              rawPrice
            }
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
    `,
  },
  {
    name: "deal(UUID)+flat",
    operationName: "deal",
    rootField: "deal",
    query: `
      query deal($id: UUID!) {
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
    `,
  },
  {
    name: "deal(ID)+fragments",
    operationName: "deal",
    rootField: "deal",
    query: `
      query deal($id: ID!) {
        deal(id: $id) {
          id
          direction
          status
          createdAt
          item {
            __typename
            ... on MyItem {
              id
              name
              price
              rawPrice
            }
            ... on ForeignItem {
              id
              name
              price
              rawPrice
            }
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
    `,
  },
  {
    name: "deal(ID)+flat",
    operationName: "deal",
    rootField: "deal",
    query: `
      query deal($id: ID!) {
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
    `,
  },
  {
    name: "deal(UUID)+minimal",
    operationName: "deal",
    rootField: "deal",
    query: `
      query deal($id: UUID!) {
        deal(id: $id) {
          id
          status
          createdAt
          item {
            ... on MyItem {
              id
              name
              price
            }
            ... on ForeignItem {
              id
              name
              price
            }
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
          }
        }
      }
    `,
  },
  {
    name: "itemDeal(UUID)+fragments",
    operationName: "itemDeal",
    rootField: "itemDeal",
    query: `
      query itemDeal($id: UUID!) {
        itemDeal(id: $id) {
          id
          direction
          status
          createdAt
          item {
            __typename
            ... on MyItem {
              id
              name
              price
              rawPrice
            }
            ... on ForeignItem {
              id
              name
              price
              rawPrice
            }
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
    `,
  },
]

function extractBalancedJsonObjectsAt(source: string, startBraceIndex: number): string | null {
  if (source[startBraceIndex] !== "{") return null
  let depth = 0
  let inString = false
  let escaped = false
  const limit = Math.min(source.length, startBraceIndex + 250000)

  for (let i = startBraceIndex; i < limit; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }

    if (ch === "{") {
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0) {
        return source.slice(startBraceIndex, i + 1)
      }
    }
  }
  return null
}

function scanStringForDealObjects(
  text: string,
  dealIdLower: string,
  targetMap: Map<string, DealNode>,
): void {
  const lower = text.toLowerCase()
  let searchFrom = 0

  while (searchFrom < lower.length) {
    const idx = lower.indexOf(dealIdLower, searchFrom)
    if (idx === -1) break
    searchFrom = idx + dealIdLower.length

    // Walk backward to locate up to 3 enclosing opening braces so we can catch either the deal node or its wrapper.
    const candidateStarts: number[] = []
    let balance = 0
    const minPos = Math.max(0, idx - 60000)
    for (let pos = idx; pos >= minPos && candidateStarts.length < 3; pos--) {
      const ch = text[pos]
      if (ch === "}") {
        balance++
      } else if (ch === "{") {
        if (balance === 0) {
          candidateStarts.push(pos)
        } else {
          balance--
        }
      }
    }

    for (const startPos of candidateStarts) {
      const jsonSlice = extractBalancedJsonObjectsAt(text, startPos)
      if (!jsonSlice) continue
      try {
        const parsed = JSON.parse(jsonSlice) as unknown
        findDealsInObject(parsed, targetMap)
      } catch {
        // Non-JSON slice or contains RSC tokens; try outer brace candidate.
      }
    }
  }
}

function extractChatIdFromText(text: string): string | null {
  const explicitPatterns = [
    /"chat"\s*:\s*\{\s*"id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    /"chatId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    /\\"chat\\"\s*:\s*\{\s*\\"id\\"\s*:\s*\\"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\"/i,
    /\\"chatId\\"\s*:\s*\\"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\"/i,
  ]

  for (const pattern of explicitPatterns) {
    const match = text.match(pattern)
    const candidate = sanitizeUuid(match?.[1] ?? null)
    if (candidate) return candidate
  }

  const routeMatches = new Set<string>()
  for (const match of text.matchAll(/\/chats\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) {
    const candidate = sanitizeUuid(match[1])
    if (candidate) routeMatches.add(candidate.toLowerCase())
  }
  if (routeMatches.size === 1) {
    return Array.from(routeMatches)[0]
  }
  return null
}

export function extractDealFromDealPageHtml(html: string, dealId: string): DealNode | null {
  if (!html || !dealId) return null
  const targetKey = dealId.trim().toLowerCase()
  const dealsMap = new Map<string, DealNode>()

  // 1. Parse Next.js __NEXT_DATA__ JSON payload (Pages Router / Apollo SSR state).
  const nextDataMatch = html.match(/<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i)
  if (nextDataMatch?.[1]) {
    try {
      const nextData = JSON.parse(nextDataMatch[1]) as Record<string, unknown>
      const props = isRecord(nextData.props) ? nextData.props : undefined
      const pageProps = props && isRecord(props.pageProps) ? props.pageProps : undefined
      const apolloState =
        (pageProps && isRecord(pageProps.initialApolloState) ? pageProps.initialApolloState : undefined) ||
        (pageProps && isRecord(pageProps.apolloState) ? pageProps.apolloState : undefined) ||
        (pageProps && isRecord(pageProps.__APOLLO_STATE__) ? pageProps.__APOLLO_STATE__ : undefined)

      if (apolloState) {
        findDealsInObject(apolloState, dealsMap, apolloState)
      }
      if (pageProps) {
        findDealsInObject(pageProps, dealsMap, apolloState)
      }
      findDealsInObject(nextData, dealsMap, apolloState)
    } catch {
      // Malformed __NEXT_DATA__ JSON; continue with RSC/regex extraction.
    }
  }

  // 2. Scan Next.js App Router self.__next_f.push(...) chunks and unescaped payloads.
  const rscChunks: string[] = []
  for (const match of html.matchAll(/__next_f\.push\(\s*\[\s*\d+\s*,\s*("(?:\\.|[^"\\])*")\s*\]\s*\)/g)) {
    try {
      const decoded = JSON.parse(match[1]) as unknown
      if (typeof decoded === "string") {
        rscChunks.push(decoded)
        if (decoded.toLowerCase().includes(targetKey)) {
          scanStringForDealObjects(decoded, targetKey, dealsMap)
        }
      }
    } catch {
      // Skip unparseable RSC string literal.
    }
  }

  if (!dealsMap.has(targetKey) && html.toLowerCase().includes(targetKey)) {
    scanStringForDealObjects(html, targetKey, dealsMap)
  }

  const foundDeal = dealsMap.get(targetKey)
  const existingChatId = sanitizeUuid(
    foundDeal?.chat?.id ? String(foundDeal.chat.id) : foundDeal?.chatId ? String(foundDeal.chatId) : null,
  )

  if (foundDeal && existingChatId) {
    return foundDeal
  }

  // 3. Fallback chat UUID extraction around deal page HTML / decoded RSC chunks.
  const combinedText = rscChunks.length > 0 ? `${rscChunks.join("\n")}\n${html}` : html
  const fallbackChatId = extractChatIdFromText(combinedText)

  if (foundDeal) {
    return fallbackChatId
      ? mergeDealNodes(foundDeal, { id: foundDeal.id || dealId, chat: { id: fallbackChatId }, chatId: fallbackChatId })
      : foundDeal
  }

  if (fallbackChatId) {
    return {
      id: dealId,
      __typename: "ItemDeal",
      direction: "OUT",
      chat: { id: fallbackChatId },
      chatId: fallbackChatId,
    }
  }

  return null
}

function getOrderedVariantIndices(preferredIndex: number | null): number[] {
  const all = DEAL_QUERY_VARIANTS.map((_, idx) => idx)
  if (preferredIndex === null || preferredIndex < 0 || preferredIndex >= DEAL_QUERY_VARIANTS.length) {
    return all
  }
  return [preferredIndex, ...all.filter((idx) => idx !== preferredIndex)]
}

export async function fetchPlayerokDealDetails(
  dealId: string,
  sessionOrCookie: string | PlayerokSessionRecord,
  ctx?: DealFetchContext,
): Promise<DealFetchResult> {
  const trimmedId = dealId.trim()
  if (!trimmedId) {
    return { deal: null, source: null, errors: ["Empty deal ID"], authError: null }
  }

  if (ctx?.authFailedError) {
    return {
      deal: null,
      source: null,
      errors: [ctx.authFailedError],
      authError: ctx.authFailedError,
    }
  }

  const sessionRecord = typeof sessionOrCookie === "string" ? null : sessionOrCookie
  const getCookieString = () =>
    sessionRecord?.cookies ?? (typeof sessionOrCookie === "string" ? sessionOrCookie : "")
  const userAgent = sessionRecord?.userAgent || DEFAULT_PLAYEROK_USER_AGENT
  const performFetch = (url: string, init: RequestInit) =>
    sessionRecord ? playerokFetch(sessionRecord, url, init) : fetch(url, init)

  const errors: string[] = []
  let bestDeal: DealNode | null = null
  let bestSource: string | null = null
  let authError: string | null = null

  const order = getOrderedVariantIndices(ctx?.preferredVariantIndex ?? null)
  const referer = `https://playerok.com/deal/${encodeURIComponent(trimmedId)}`

  for (const idx of order) {
    const variant = DEAL_QUERY_VARIANTS[idx]
    try {
      const executeVariant = () =>
        performFetch(PLAYEROK_GRAPHQL_URL, {
          method: "POST",
          headers: buildPlayerokRequestHeaders(getCookieString(), {
            op: variant.operationName,
            path: "/deal/[id]",
            referer,
            userAgent,
          }),
          body: JSON.stringify({
            operationName: variant.operationName,
            query: variant.query,
            variables: { id: trimmedId },
          }),
        })

      let resp = await executeVariant()
      if (resp.status === 401 || resp.status === 403) {
        authError = await formatPlayerokAuthHttpError(resp)
        if (ctx) ctx.authFailedError = authError
        errors.push(`${variant.name}: ${authError}`)
        break
      }

      type DealGqlPayload = {
        data?: Record<string, unknown> | null
        errors?: Array<{ message?: string; extensions?: { code?: string } }>
        message?: string
      }

      const readPayload = async (r: Response): Promise<DealGqlPayload | null> => {
        const rawText = await r.text().catch(() => "")
        try {
          return rawText ? (JSON.parse(rawText) as DealGqlPayload) : null
        } catch {
          return null
        }
      }

      let payload = await readPayload(resp)

      if (
        Array.isArray(payload?.errors) &&
        payload.errors.length > 0 &&
        isPlayerokGraphqlAuthError(payload.errors) &&
        sessionRecord &&
        !sessionRecord.refreshAttempted &&
        (await refreshPlayerokSessionCookies(sessionRecord))
      ) {
        resp = await executeVariant()
        if (resp.status === 401 || resp.status === 403) {
          authError = await formatPlayerokAuthHttpError(resp)
          if (ctx) ctx.authFailedError = authError
          errors.push(`${variant.name}: ${authError}`)
          break
        }
        payload = await readPayload(resp)
      }

      if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
        const msg = payload.errors.map((e) => e?.message || "GraphQL error").join("; ")
        errors.push(`${variant.name}: ${msg}`)
      } else if (!resp.ok) {
        errors.push(
          `${variant.name}: HTTP ${resp.status}${payload?.message ? ` (${payload.message})` : ""}`,
        )
      }

      const rawNode = payload?.data?.[variant.rootField]
      if (isRecord(rawNode) && typeof rawNode.id === "string" && rawNode.id.trim()) {
        if (ctx && ctx.preferredVariantIndex === null) {
          ctx.preferredVariantIndex = idx
        }
        const normalized = normalizeDealNodeWithCache(rawNode)
        bestDeal = bestDeal ? mergeDealNodes(bestDeal, normalized) : mergeDealNodes(undefined, normalized)
        bestSource = variant.name
        if (isCompleteDealNode(bestDeal)) {
          return { deal: bestDeal, source: bestSource, errors, authError: null }
        }
      } else if (
        resp.ok &&
        (!payload?.errors || payload.errors.length === 0) &&
        payload?.data &&
        variant.rootField in payload.data &&
        payload.data[variant.rootField] === null
      ) {
        if (ctx && ctx.preferredVariantIndex === null) {
          ctx.preferredVariantIndex = idx
        }
        errors.push(`${variant.name}: deal returned null`)
        break
      }
    } catch (err) {
      errors.push(
        `${variant.name}: ${err instanceof Error ? err.message : "Network error"}`,
      )
    }
  }

  // Fallback to fetching /deal/[id] HTML (__NEXT_DATA__ / RSC chunks) if still missing or incomplete.
  if (!authError && (!bestDeal || !isCompleteDealNode(bestDeal))) {
    try {
      const htmlResp = await performFetch(referer, {
        method: "GET",
        headers: {
          Cookie: getCookieString(),
          "User-Agent": userAgent,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          Referer: "https://playerok.com/",
        },
      })

      if (htmlResp.status === 401 || htmlResp.status === 403) {
        const htmlAuthErr = await formatPlayerokAuthHttpError(htmlResp)
        if (!bestDeal) {
          authError = htmlAuthErr
          if (ctx) ctx.authFailedError = htmlAuthErr
        }
        errors.push(`html: ${htmlAuthErr}`)
      } else if (htmlResp.ok) {
        const html = await htmlResp.text()
        const htmlDeal = extractDealFromDealPageHtml(html, trimmedId)
        if (htmlDeal?.id) {
          bestDeal = bestDeal ? mergeDealNodes(bestDeal, htmlDeal) : mergeDealNodes(undefined, htmlDeal)
          bestSource = bestSource ? `${bestSource}+html` : "html"
        } else {
          errors.push("html: deal payload not found in page HTML")
        }
      } else {
        errors.push(`html: HTTP ${htmlResp.status}`)
      }
    } catch (err) {
      errors.push(`html: ${err instanceof Error ? err.message : "Network error"}`)
    }
  }

  if (!bestDeal && errors.length > 0) {
    console.warn(`[Playerok Deal Fetch] Failed for deal ${trimmedId}: ${errors.slice(0, 3).join(" | ")}`)
  }

  return {
    deal: bestDeal,
    source: bestSource,
    errors,
    authError,
  }
}

export type RefundedDealsScan = {
  dealsById: Map<string, DealNode>
  pages: number
  /** True only when Playerok confirmed there are no further pages. */
  complete: boolean
  error: string | null
}

/**
 * Reads every page of the refunded sales tab. Only deals that Playerok itself reports as refunded
 * are returned, so an ignored status filter can never mark a good order as refunded.
 */
export async function scanRefundedDeals(params: {
  session: PlayerokSessionRecord
  ordersQuery: string
  ordersVariables: Record<string, unknown>
  maxPages?: number
  timeBudgetMs?: number
}): Promise<RefundedDealsScan> {
  const query = deduplicateGraphQLFragments(params.ordersQuery)
  const operationName = extractOperationName(query)
  const maxPages = Math.max(1, params.maxPages ?? 100)
  const deadline = Date.now() + (params.timeBudgetMs ?? 45_000)
  const best: RefundedDealsScan = { dealsById: new Map(), pages: 0, complete: false, error: null }

  async function fetchPage(variables: Record<string, unknown>): Promise<{ data?: unknown; error?: string }> {
    let error = "Playerok did not respond."
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * attempt))
      try {
        const resp = await playerokFetch(params.session, PLAYEROK_GRAPHQL_URL, {
          method: "POST",
          headers: buildPlayerokRequestHeaders(params.session.cookies, {
            op: operationName,
            referer: "https://playerok.com/",
            userAgent: params.session.userAgent,
          }),
          body: JSON.stringify({ ...(operationName ? { operationName } : {}), query, variables }),
        })
        if (!resp.ok) {
          error = `HTTP ${resp.status}`
          if (resp.status === 429 || resp.status >= 500) continue
          return { error }
        }
        const payload = (await resp.json()) as { data?: unknown; errors?: Array<{ message?: string }> }
        if (Array.isArray(payload.errors) && payload.errors.length > 0) {
          return { error: payload.errors.map((e) => e?.message || "GraphQL error").join("; ") }
        }
        return { data: payload.data ?? payload }
      } catch (err) {
        error = err instanceof Error ? err.message : "Network error"
      }
    }
    return { error }
  }

  for (const status of ["ROLLED_BACK", "rolled-back", "REFUNDED"]) {
    let variables = buildStatusVariantVariables(params.ordersVariables, [status])
    if (!variables) {
      best.error = "the saved sales query has no status filter"
      break
    }

    const seenIds = new Set<string>()
    const seenCursors = new Set<string>()
    let scanError: string | null = null
    let complete = false

    for (let page = 1; ; page++) {
      if (page > maxPages || Date.now() > deadline) {
        scanError = `stopped after ${page - 1} page(s)`
        break
      }
      const res = await fetchPage(variables)
      if (res.error) {
        scanError = res.error
        break
      }
      best.pages += 1

      const pageDeals = new Map<string, DealNode>()
      findDealsInObject(res.data, pageDeals)
      const sizeBefore = seenIds.size
      let refundedOnPage = 0
      for (const [key, deal] of pageDeals) {
        seenIds.add(key)
        if (!isPlayerokDealRefunded(deal)) continue
        refundedOnPage += 1
        upsertDealIntoMap(best.dealsById, deal)
      }
      if (pageDeals.size > 0 && refundedOnPage === 0) {
        scanError = "Playerok ignored the refunded filter"
        break
      }

      const pageInfo = findPageInfo(res.data)
      if (pageInfo && !pageInfo.hasNextPage) {
        complete = true
        break
      }
      if (!pageInfo?.cursor || seenCursors.has(pageInfo.cursor) || seenIds.size === sizeBefore) {
        scanError = "Playerok did not return the next page"
        break
      }
      seenCursors.add(pageInfo.cursor)
      variables = setNextCursor(variables, pageInfo.cursor, query)
      await new Promise((r) => setTimeout(r, 100))
    }

    best.complete = complete
    // Report the first spelling's failure: later ones are only guesses at the same filter.
    best.error = complete ? null : best.error ?? scanError
    if (complete || best.dealsById.size > 0 || Date.now() > deadline) break
  }

  return best
}

export async function scanOrdersQueryForDeals(params: {
  cookieString: string
  session?: PlayerokSessionRecord
  ordersQuery: string
  ordersVariables: Record<string, unknown>
  neededIds: Set<string>
  includeDefaultVariables?: boolean
  includeRefunded?: boolean
  maxPagesPerVariant?: number
}): Promise<{
  dealsById: Map<string, DealNode>
  errors: string[]
  authError: string | null
}> {
  const dealsById = new Map<string, DealNode>()
  const errors: string[] = []
  let authError: string | null = null

  if (isInvalidOrdersQuery(params.ordersQuery)) {
    return {
      dealsById,
      errors: ["No valid Playerok ordersQuery template saved."],
      authError: null,
    }
  }

  const cleanQuery = deduplicateGraphQLFragments(params.ordersQuery)
  const operationName = extractOperationName(cleanQuery)
  const sessionRecord = params.session
  const getCookieString = () => sessionRecord?.cookies ?? params.cookieString
  const userAgent = sessionRecord?.userAgent || DEFAULT_PLAYEROK_USER_AGENT
  const performFetch = (url: string, init: RequestInit) =>
    sessionRecord ? playerokFetch(sessionRecord, url, init) : fetch(url, init)

  const defaultMaxPages = Math.max(1, params.maxPagesPerVariant ?? 5)
  const variants: Array<{ label: string; variables: Record<string, unknown>; maxPages: number }> = []
  const seenVarKeys = new Set<string>()

  function addVariant(label: string, variables: Record<string, unknown> | null, maxPages: number) {
    if (!variables) return
    const key = JSON.stringify(variables)
    if (seenVarKeys.has(key)) return
    seenVarKeys.add(key)
    variants.push({ label, variables, maxPages })
  }

  if (params.includeDefaultVariables) {
    addVariant("default", clearPaginationCursor(params.ordersVariables), 3)
  }
  addVariant("unfiltered", buildUnfilteredStatusVariables(params.ordersVariables), 3)
  addVariant("CONFIRMED", buildStatusVariantVariables(params.ordersVariables, ["CONFIRMED"]), defaultMaxPages)
  addVariant("SENT", buildStatusVariantVariables(params.ordersVariables, ["SENT"]), 3)
  addVariant("SENT+CONFIRMED", buildStatusVariantVariables(params.ordersVariables, ["SENT", "CONFIRMED"]), 3)
  if (params.includeRefunded) {
    addVariant("ROLLED_BACK", buildStatusVariantVariables(params.ordersVariables, ["ROLLED_BACK"]), 2)
    addVariant("REFUNDED", buildStatusVariantVariables(params.ordersVariables, ["REFUNDED"]), 2)
  }

  function allNeededComplete(): boolean {
    if (params.neededIds.size === 0) return false
    for (const id of params.neededIds) {
      const node = dealsById.get(id.toLowerCase())
      if (!node || !isCompleteDealNode(node)) return false
    }
    return true
  }

  type ScanGqlPayload = {
    data?: unknown
    errors?: Array<{ message?: string; extensions?: { code?: string } }>
  } | null

  for (const variant of variants) {
    if (allNeededComplete() || authError) break

    let currentVars = variant.variables
    let page = 0
    const seenCursors = new Set<string>()

    while (page < variant.maxPages) {
      page++
      try {
        const executePage = () =>
          performFetch(PLAYEROK_GRAPHQL_URL, {
            method: "POST",
            headers: buildPlayerokRequestHeaders(getCookieString(), {
              op: operationName,
              referer: "https://playerok.com/",
              userAgent,
            }),
            body: JSON.stringify({
              ...(operationName ? { operationName } : {}),
              query: cleanQuery,
              variables: currentVars,
            }),
          })

        let resp = await executePage()
        if (resp.status === 401 || resp.status === 403) {
          authError = await formatPlayerokAuthHttpError(resp)
          errors.push(`ordersQuery(${variant.label}): ${authError}`)
          break
        }

        if (!resp.ok) {
          errors.push(`ordersQuery(${variant.label}): HTTP ${resp.status}`)
          break
        }

        let payload = (await resp.json().catch(() => null)) as ScanGqlPayload

        if (
          Array.isArray(payload?.errors) &&
          payload.errors.length > 0 &&
          isPlayerokGraphqlAuthError(payload.errors) &&
          sessionRecord &&
          !sessionRecord.refreshAttempted &&
          (await refreshPlayerokSessionCookies(sessionRecord))
        ) {
          resp = await executePage()
          if (resp.status === 401 || resp.status === 403) {
            authError = await formatPlayerokAuthHttpError(resp)
            errors.push(`ordersQuery(${variant.label}): ${authError}`)
            break
          }
          if (!resp.ok) {
            errors.push(`ordersQuery(${variant.label}): HTTP ${resp.status}`)
            break
          }
          payload = (await resp.json().catch(() => null)) as ScanGqlPayload
        }

        if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
          const msg = payload.errors.map((e) => e?.message || "GraphQL error").join("; ")
          errors.push(`ordersQuery(${variant.label}): ${msg}`)
          break
        }

        const prevSize = dealsById.size
        findDealsInObject(payload?.data ?? payload, dealsById)

        if (allNeededComplete()) break

        const pageInfo = findPageInfo(payload?.data ?? payload)
        if (!pageInfo?.hasNextPage || !pageInfo.cursor || seenCursors.has(pageInfo.cursor)) {
          break
        }
        if (dealsById.size === prevSize && page > 1) {
          break
        }

        seenCursors.add(pageInfo.cursor)
        currentVars = setNextCursor(currentVars, pageInfo.cursor, cleanQuery)
        await new Promise((r) => setTimeout(r, 100))
      } catch (err) {
        errors.push(
          `ordersQuery(${variant.label}): ${err instanceof Error ? err.message : "Network error"}`,
        )
        break
      }
    }
  }

  return { dealsById, errors, authError }
}
