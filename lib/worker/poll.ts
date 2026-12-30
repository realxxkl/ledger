import { countOrderBoosts } from "@/lib/playerok-order-boost"
import { stopReplacedOffers } from "@/lib/playerok-offers"
import { pool } from "@/lib/db"
import { parseVbucksAmount } from "@/lib/bot-status"
import { getEpicSession, hasUsableEpicSession } from "@/lib/epic-sessions"
import { fetchGameboostV2CurrencyOrders, getGameboostApiKey } from "@/lib/gameboost-api"
import { formatGameboostExternalOrderId } from "@/lib/gameboost-order-utils"
import {
  PLAYEROK_GRAPHQL_URL,
  buildPlayerokRequestHeaders,
  buildStatusVariantVariables,
  clearPaginationCursor,
  deduplicateGraphQLFragments,
  extractOperationName,
  fetchPlayerokDealDetails,
  findDealsInObject,
  isInvalidOrdersQuery,
  isPlayerokDealConfirmed,
  isPlayerokDealRefunded,
  mergeDealNodes,
  type DealNode,
} from "@/lib/playerok-deal-fetch"
import { extractDealPriceRub, isPlaceholderPlayerokTitle } from "@/lib/playerok-order-utils"
import { getLatestPlayerokSession, isPlayerokGraphqlAuthError, playerokFetch, refreshPlayerokSessionCookies } from "@/lib/playerok-session"
import { normalizeU7buyOrderId } from "@/lib/u7buy-order-utils"
import { isRecentActiveOrderTimestamp } from "@/lib/marketplace-greeting"
import { getLatestU7buySession, isTalkjsTokenUsable, u7buyApiFetch } from "@/lib/u7buy-session"
import { processLinkJobs } from "@/lib/worker/links"
import { callRoute, type InternalPath } from "@/lib/worker/routes"
import { getWorkerState, hasOpenManualJobs, type Platform, type PlatformPollStatus, type WorkerState } from "@/lib/worker/store"

const FULL_SYNC_EVERY_MS = 5 * 60 * 1000
const MAX_ORDER_AGE = "48 hours"

async function unknownIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const { rows } = await pool.query(
    "SELECT LOWER(external_order_id) AS a, LOWER(u7buy_order_id) AS b FROM entries WHERE LOWER(external_order_id) = ANY($1) OR LOWER(u7buy_order_id) = ANY($1)",
    [ids.map((id) => id.toLowerCase())],
  )
  const known = new Set(rows.flatMap((row) => [row.a, row.b]))
  return ids.filter((id) => !known.has(id.toLowerCase()))
}

async function fullSync(path: InternalPath) {
  const { status, data } = await callRoute(path)
  if (status >= 400) throw new Error(String(data.error || `HTTP ${status}`))
  return data
}

type PollResult = { note?: string | null; full?: boolean }

async function pollPlayerok(): Promise<PollResult> {
  const session = await getLatestPlayerokSession()
  if (!session) throw new Error("Not signed in")
  if (!session.ordersQuery || isInvalidOrdersQuery(session.ordersQuery)) {
    throw new Error("The PlayerOK sales query has not been captured yet. Open your Sales page with the extension once.")
  }
  const query = deduplicateGraphQLFragments(session.ordersQuery)
  const operationName = extractOperationName(query)
  let saved: Record<string, unknown> = {}
  try {
    saved = JSON.parse(session.ordersVariables || "{}")
  } catch {
    // Fall back to an unfiltered request.
  }
  const variables = buildStatusVariantVariables(saved, ["PAID"]) ?? clearPaginationCursor(saved)

  const request = () =>
    playerokFetch(session, PLAYEROK_GRAPHQL_URL, {
      method: "POST",
      headers: buildPlayerokRequestHeaders(session.cookies, { op: operationName, userAgent: session.userAgent }),
      body: JSON.stringify({ ...(operationName ? { operationName } : {}), query, variables }),
    })
  type Payload = { data?: unknown; errors?: Array<{ message?: string; extensions?: { code?: string } }> } | null
  let response = await request()
  let payload = (await response.json().catch(() => null)) as Payload
  if (payload?.errors?.length && isPlayerokGraphqlAuthError(payload.errors) && !session.refreshAttempted) {
    if (await refreshPlayerokSessionCookies(session)) {
      response = await request()
      payload = (await response.json().catch(() => null)) as Payload
    }
  }
  if (response.status === 401 || response.status === 403) throw new Error(`Signed out (HTTP ${response.status})`)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  if (payload?.errors?.length) throw new Error(payload.errors.map((e) => e.message).join("; "))

  const deals = new Map<string, DealNode>()
  findDealsInObject(payload?.data ?? payload, deals)
  const fresh = await unknownIds(
    [...deals].filter(([, d]) => !isPlayerokDealRefunded(d) && !isPlayerokDealConfirmed(d)).map(([id]) => id),
  )
  let incomplete = 0
  for (const id of fresh) {
    let deal = deals.get(id)!
    const title = (d: DealNode) => d.item?.name || d.item?.title || ""
    if (isPlaceholderPlayerokTitle(title(deal)) || !deal.chat?.id || !deal.user?.username || extractDealPriceRub(deal) <= 0) {
      const details = await fetchPlayerokDealDetails(id, session, { preferredVariantIndex: null, authFailedError: null })
      if (details.deal) deal = mergeDealNodes(deal, details.deal)
    }
    const createdAt = Date.parse(deal.createdAt || deal.transaction?.createdAt || "")
    if (isPlaceholderPlayerokTitle(title(deal)) || !Number.isFinite(createdAt)) {
      incomplete += 1
      continue
    }
    const res = await callRoute("/api/orders/playerok", {
      orderId: id,
      status: "PAID",
      itemTitle: title(deal),
      price: extractDealPriceRub(deal),
      currency: "RUB",
      buyerUsername: deal.user?.username ?? "",
      chatId: deal.chat?.id ?? deal.chatId ?? null,
      timestamp: new Date(createdAt).toISOString(),
    })
    if (res.status >= 400) incomplete += 1
  }
  await stopReplacedOffers().catch((error) => console.warn("[Playerok] replaced offers:", error instanceof Error ? error.message : error))
  await countOrderBoosts().catch((error) => console.warn("[Playerok] boosts:", error instanceof Error ? error.message : error))
  return { note: incomplete ? `${incomplete} new order(s) could not be read yet` : null }
}

async function pollU7buy(fullDue: boolean): Promise<PollResult> {
  const session = await getLatestU7buySession()
  if (!session) throw new Error("Not signed in")
  const note = isTalkjsTokenUsable(session) ? null : "Orders work, but the chat sign-in expired"
  if (!fullDue) {
    const list = await u7buyApiFetch<{ rows?: Array<{ orderId?: string | number; orderNo?: string }> }>(
      session,
      "/api/order/seller/list?pageNum=1&pageSize=20",
      { method: "GET" },
    )
    if (!list.ok) throw new Error(list.authError ? "Signed out" : list.error || "Order list failed")
    const ids = (list.data?.rows ?? []).flatMap((row) => {
      const id = normalizeU7buyOrderId(row.orderId !== undefined ? String(row.orderId) : row.orderNo)
      return id ? [id] : []
    })
    if ((await unknownIds(ids)).length === 0) return { note }
  }
  await fullSync("/api/u7buy/sync-orders")
  return { note, full: true }
}

async function pollGameboost(fullDue: boolean): Promise<PollResult> {
  const apiKey = await getGameboostApiKey()
  if (apiKey && !fullDue) {
    const lists = await Promise.all(
      (["currency", "item"] as const).flatMap((kind) =>
        (["pending", "in_delivery"] as const).map((status) =>
          fetchGameboostV2CurrencyOrders(apiKey.key, { kind, status, perPage: 20, sort: "-created_at" }),
        ),
      ),
    )
    const failed = lists.find((list) => !list.ok)
    if (failed && !failed.ok) throw new Error(failed.error)
    const ids = lists.flatMap((list) => (list.ok ? list.orders.map((o) => formatGameboostExternalOrderId(o.id)) : []))
    if ((await unknownIds(ids)).length === 0) return {}
  } else if (!apiKey && !fullDue) {
    return { note: "Checked every 5 minutes, without item orders. Add a GameBoost API key in Settings." }
  }
  const data = await fullSync("/api/gameboost/sync-orders")
  if (data.itemOrdersError) throw new Error(`Item orders: ${data.itemOrdersError}`)
  return { full: true, note: apiKey ? null : "Item orders need a GameBoost API key" }
}

const LINK_TITLE = /(?:log\s*-?\s*in|sign\s*-?\s*in|login|вход)\s*(?:via|by|with|through|по|через)\s*(?:a\s+)?(?:link|url|ссылк)|(?:via|by|по)\s*(?:link|ссылк)/i
const FORTNITE_TITLE = /fortnite|v[\s-]*bucks|фортнайт|в-?бакс/i

// Gifts are sent to the buyer's username, so they never need a login unless the title asks for one.
const GIFT_TITLE = /gift|подар|гифт/i
const LOGIN_TITLE = /log\s*-?\s*in|sign\s*-?\s*in|вход/i

export function isGiftOrder(title: string): boolean {
  return GIFT_TITLE.test(title) && !LOGIN_TITLE.test(title)
}

/** Turns orders that arrived after auto-auth was switched on into jobs. Older orders are left alone. */
export async function createJobs(state: WorkerState): Promise<number> {
  if (!state.enabled || !state.enabled_at) return 0
  const { rows } = await pool.query(
    `SELECT e.id, e.service, e.vbucks_amount, e.source, e.platform, e.waiting_since, e.date
       FROM entries e LEFT JOIN auth_jobs j ON j.entry_id = e.id
      WHERE j.id IS NULL
        AND e.created_at >= $1 AND e.created_at > now() - interval '${MAX_ORDER_AGE}'
        AND LOWER(COALESCE(e.order_status, '')) IN ('new order received', 'in progress')
        AND NULLIF(TRIM(e.external_order_id), '') IS NOT NULL
        AND (LOWER(COALESCE(e.source, '')) IN ('playerok', 'u7buy', 'gameboost')
             OR LOWER(e.platform) IN ('po', 'u7buy', 'gameboost'))
      ORDER BY e.id LIMIT 25`,
    [state.enabled_at],
  )
  let created = 0
  for (const row of rows) {
    const title = String(row.service ?? "")
    if (isGiftOrder(title)) continue
    // An old open order can enter the Ledger late, so check when it was bought, not when it was added.
    if (!isRecentActiveOrderTimestamp(row.waiting_since, row.date)) continue
    if (!FORTNITE_TITLE.test(title) && !(row.vbucks_amount ?? parseVbucksAmount(title))) continue
    if (hasUsableEpicSession(await getEpicSession(row.id))) continue
    const origin = `${row.source ?? ""} ${row.platform ?? ""}`.toLowerCase()
    const platform: Platform = origin.includes("gameboost") ? "gameboost" : origin.includes("u7buy") ? "u7buy" : "playerok"
    const mode = LINK_TITLE.test(title) ? "link" : "login"
    const res = await pool.query(
      `INSERT INTO auth_jobs (entry_id, platform, mode, detail) VALUES ($1, $2, $3, $4) ON CONFLICT (entry_id) DO NOTHING`,
      [row.id, platform, mode, mode === "link" ? "Approval link ready to send" : "Waiting for the PC"],
    )
    created += res.rowCount ?? 0
  }
  return created
}

/** Orders finished elsewhere no longer need a login. */
export async function closeFinishedJobs() {
  await pool.query(`
    UPDATE auth_jobs j SET status = 'cancelled', detail = 'Order is ' || LOWER(e.order_status), updated_at = now()
      FROM entries e
     WHERE e.id = j.entry_id AND j.status NOT IN ('done', 'cancelled')
       AND LOWER(COALESCE(e.order_status, '')) IN ('completed', 'delivered', 'fulfilled', 'refunded', 'cancelled')`)
  // Gift orders picked up before they were recognised: closing the job also closes its browser on the PC.
  const { rows } = await pool.query(
    "SELECT j.id, e.service FROM auth_jobs j JOIN entries e ON e.id = j.entry_id WHERE NOT j.manual AND j.status NOT IN ('done', 'cancelled')",
  )
  const gifts = rows.filter((row) => isGiftOrder(String(row.service ?? ""))).map((row) => row.id)
  if (gifts.length > 0) {
    await pool.query(
      "UPDATE auth_jobs SET status = 'cancelled', detail = 'Gift order, no login needed', updated_at = now() WHERE id = ANY($1)",
      [gifts],
    )
  }
  await pool.query("DELETE FROM live_frames f USING auth_jobs j WHERE j.id = f.job_id AND j.status IN ('done', 'cancelled')")
  await pool.query("DELETE FROM live_inputs WHERE created_at < now() - interval '1 minute'")
}

export async function runPoll() {
  const lease = await pool.query(
    `UPDATE worker_state SET poll_lease_until = now() + interval '90 seconds'
      WHERE id = 1 AND (enabled OR $1) AND (poll_lease_until IS NULL OR poll_lease_until < now()) RETURNING id`,
    [await hasOpenManualJobs()],
  )
  const state = await getWorkerState()
  if (!lease.rowCount) return { ok: true, skipped: state.enabled ? "already running" : "off" }

  try {
    if (!state.enabled) {
      // Only orders added by hand: follow those up without looking for new ones.
      await closeFinishedJobs()
      await processLinkJobs(state)
      return { ok: true, created: 0 }
    }
    const previous = state.poll_status
    const run = async (platform: Platform, poll: (fullDue: boolean) => Promise<PollResult>) => {
      const now = Date.now()
      const fullAt = previous[platform]?.fullAt ?? 0
      try {
        const res = await poll(now - fullAt > FULL_SYNC_EVERY_MS)
        return { ok: true, note: res.note ?? null, at: now, fullAt: res.full ? now : fullAt } satisfies PlatformPollStatus
      } catch (error) {
        const message = error instanceof Error ? error.message : "Check failed"
        return { ok: false, error: message.slice(0, 240), at: now, fullAt } satisfies PlatformPollStatus
      }
    }
    const [playerok, u7buy, gameboost] = await Promise.all([
      run("playerok", pollPlayerok),
      run("u7buy", pollU7buy),
      run("gameboost", pollGameboost),
    ])
    const status = { playerok, u7buy, gameboost }
    await pool.query("UPDATE worker_state SET poll_status = $1, last_poll_at = now() WHERE id = 1", [JSON.stringify(status)])
    const created = await createJobs(state)
    await closeFinishedJobs()
    await processLinkJobs(await getWorkerState())
    return { ok: true, created, status }
  } finally {
    await pool.query("UPDATE worker_state SET poll_lease_until = NULL WHERE id = 1")
  }
}
