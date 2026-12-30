import { pool } from "@/lib/db"
import { VBUCKS_BOOST_STEPS, type BoostStep } from "@/lib/playerok-boost"
import { ensureOffersSchema } from "@/lib/db/ensure-offers-schema"
import { buildPlayerokRequestHeaders, PLAYEROK_GRAPHQL_URL } from "@/lib/playerok-deal-fetch"
import {
  formatPlayerokAuthHttpError,
  getLatestPlayerokSession,
  isPlayerokGraphqlAuthError,
  playerokFetch,
  refreshPlayerokSessionCookies,
  type PlayerokSessionRecord,
} from "@/lib/playerok-session"

/** `sure` is false when Playerok may have done the work even though no answer came back. */
export class PlayerokOfferError extends Error {
  constructor(
    message: string,
    readonly options: { auth?: boolean; rateLimited?: boolean; sure?: boolean } = {},
  ) {
    super(message)
    this.name = "PlayerokOfferError"
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const SIGN_IN = "Playerok session expired. Open playerok.com in your browser, press Sync Cookies in the extension, then try again."

export async function openPlayerokSession(): Promise<PlayerokSessionRecord> {
  const session = await getLatestPlayerokSession()
  if (!session) throw new PlayerokOfferError(SIGN_IN, { auth: true })
  return session
}

type Picture = { bytes: Buffer; mime: string }

export async function graphql<T>(
  session: PlayerokSessionRecord,
  op: string,
  query: string,
  variables: Record<string, unknown>,
  pictures?: Picture[],
): Promise<T> {
  const headers = buildPlayerokRequestHeaders(session.cookies, { op, userAgent: session.userAgent })
  headers["x-apollo-operation-name"] = op
  const body = () => {
    if (!pictures) return JSON.stringify({ operationName: op, query, variables })
    const form = new FormData()
    form.append("operations", JSON.stringify({ operationName: op, query, variables: { ...variables, attachments: pictures.map(() => null) } }))
    form.append("map", JSON.stringify(Object.fromEntries(pictures.map((_, i) => [String(i + 1), [`variables.attachments.${i}`]]))))
    pictures.forEach((picture, i) => {
      const ext = picture.mime.split("/")[1]?.replace("jpeg", "jpg") || "jpg"
      form.append(String(i + 1), new Blob([new Uint8Array(picture.bytes)], { type: picture.mime }), `item${i + 1}.${ext}`)
    })
    return form
  }
  if (pictures) delete headers["Content-Type"]

  let response: Response
  let text: string
  try {
    response = await playerokFetch(session, PLAYEROK_GRAPHQL_URL, {
      method: "POST",
      headers,
      body: body(),
      retryBodyFactory: body,
      signal: AbortSignal.timeout(25_000),
    })
    text = await response.text()
  } catch {
    throw new PlayerokOfferError("Playerok did not answer.", { sure: false })
  }
  if (response.status === 429) throw new PlayerokOfferError("Playerok says there were too many requests. Wait a minute, then try again.", { rateLimited: true })
  if (response.status === 401 || response.status === 403) {
    throw new PlayerokOfferError(await formatPlayerokAuthHttpError(response, text), { auth: true })
  }
  let payload: { data?: T; errors?: Array<{ message?: string; extensions?: { code?: string } }> } | null = null
  try {
    payload = JSON.parse(text)
  } catch {
    throw new PlayerokOfferError(`Playerok gave an unreadable answer (HTTP ${response.status}).`, { sure: response.ok ? false : response.status < 500 })
  }
  if (payload?.errors?.length) {
    const vague = payload.errors.every((error) => error.extensions?.code === "INTERNAL_SERVER_ERROR")
    if (isPlayerokGraphqlAuthError(payload.errors)) throw new PlayerokOfferError(SIGN_IN, { auth: true })
    const message = payload.errors.map((error) => error.message?.trim()).filter(Boolean).join("; ").slice(0, 300)
    throw new PlayerokOfferError(`Playerok: ${message || "unknown error"}`, { sure: !vague })
  }
  if (!payload?.data) throw new PlayerokOfferError("Playerok gave an empty answer.", { sure: false })
  return payload.data
}

// ---------- Reading ----------

export type Viewer = { id: string; username: string; available: number | null }

export async function getViewer(session: PlayerokSessionRecord): Promise<Viewer> {
  type Answer = { viewer: { id: string; username: string; balance: { available: number | null } | null } | null }
  const ask = () => graphql<Answer>(session, "viewer", "query viewer { viewer { id username balance { value available } } }", {})
  let { viewer } = await ask()
  // Playerok answers an expired sign-in with nobody instead of an error, so it is renewed here.
  if (!viewer && (await refreshPlayerokSessionCookies(session))) viewer = (await ask()).viewer
  if (!viewer) throw new PlayerokOfferError(SIGN_IN, { auth: true })
  const available = Number(viewer.balance?.available ?? Number.NaN)
  return { id: viewer.id, username: viewer.username, available: Number.isFinite(available) ? available : null }
}

const ACTIVE = ["APPROVED", "PENDING_MODERATION", "PENDING_APPROVAL", "PENDING_STATUS_PAYMENT", "DRAFT", "DECLINED", "BLOCKED", "EXPIRED", "DISCONTINUED"]
/** Playerok refuses bigger pages. */
const PAGE = 24
const MAX_PAGES = 40
const SOLD_PAGES = 2

const LIST = `query items($filter: ItemFilter, $pagination: Pagination) {
  items(filter: $filter, pagination: $pagination) {
    edges { node {
      __typename id slug name price rawPrice status priority feeMultiplier attributes createdAt viewsCounter
      attachment { url } category { id name } game { id }
      ... on MyItemProfile { keepInSale statusExpirationDate dealsCounter }
    } }
    pageInfo { hasNextPage endCursor }
  }
}`

type ListNode = {
  id: string
  slug: string | null
  name: string
  price: number
  rawPrice: number | null
  status: string
  priority: string | null
  feeMultiplier: number | null
  attributes: Record<string, unknown> | null
  createdAt: string | null
  viewsCounter: number | null
  attachment: { url: string } | null
  category: { id: string; name: string } | null
  game: { id: string } | null
  keepInSale?: boolean | null
  statusExpirationDate?: string | null
  dealsCounter?: number | null
}

/** Playerok writes the amount as "12500" or "12500 в-баксов". The title is only used for "Другое". */
export function offerAmount(title: string, attributes: Record<string, unknown> | null): number | null {
  const picked = typeof attributes?.amount === "string" ? attributes.amount.replace(/[\s,]/g, "").match(/^\d{2,6}/)?.[0] : null
  if (picked) return Number(picked)
  const named = title.match(/(\d{1,3}(?:[ ,.\u00a0]\d{3})+|\d{3,6})(?:\s*\+\s*\d+[^\d+]{0,8}?)?\s*-?\s*(?:v[\s-]*bucks?|в[\s-]*бакс)/i)?.[1]
  return named ? Number(named.replace(/\D/g, "")) : null
}

const localStatus = (status: string) =>
  status === "APPROVED" ? "APPROVED" : status === "SOLD" || status === "REMOVED" ? "DELETED" : status.startsWith("PENDING") ? "PENDING" : "PAUSED"

async function saveListed(node: ListNode) {
  await pool.query(
    `INSERT INTO offers (external_offer_id, platform, currency, title, image_url, price, raw_price, category_id, game_id, status, keep_in_sale, on_sale,
        sync_status, last_synced_at, slug, amount, remote_status, category_name, fee, boost, boost_until, sold_count, views, listed_at)
     VALUES ($1, 'playerok', 'RUB', $2, $3, $4, $5, $6, $7, $8, $9, $10, 'SYNCED', now(), $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
     ON CONFLICT (external_offer_id) DO UPDATE SET title = EXCLUDED.title, image_url = COALESCE(EXCLUDED.image_url, offers.image_url),
        price = EXCLUDED.price, raw_price = EXCLUDED.raw_price, category_id = EXCLUDED.category_id, game_id = EXCLUDED.game_id,
        status = EXCLUDED.status, keep_in_sale = EXCLUDED.keep_in_sale, on_sale = EXCLUDED.on_sale, sync_status = 'SYNCED',
        last_synced_at = now(), updated_at = now(), slug = EXCLUDED.slug, amount = EXCLUDED.amount, remote_status = EXCLUDED.remote_status,
        category_name = EXCLUDED.category_name, fee = EXCLUDED.fee, boost = EXCLUDED.boost, boost_until = EXCLUDED.boost_until,
        sold_count = EXCLUDED.sold_count, views = EXCLUDED.views, listed_at = EXCLUDED.listed_at`,
    [
      node.id,
      node.name,
      node.attachment?.url ?? null,
      node.price,
      node.rawPrice ?? node.price,
      node.category?.id ?? "default",
      node.game?.id ?? "default",
      localStatus(node.status),
      Boolean(node.keepInSale),
      node.status === "APPROVED",
      node.slug,
      offerAmount(node.name, node.attributes),
      node.status,
      node.category?.name ?? null,
      node.feeMultiplier,
      node.priority,
      node.statusExpirationDate ?? null,
      node.dealsCounter ?? null,
      node.viewsCounter ?? null,
      node.createdAt,
    ],
  )
}

async function listOwn(session: PlayerokSessionRecord, userId: string, status: string[], pages: number) {
  const nodes: ListNode[] = []
  let after: string | null = null
  for (let page = 0; page < pages; page++) {
    type Answer = { items: { edges: Array<{ node: ListNode }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }
    const ask: () => Promise<Answer> = () =>
      graphql<Answer>(session, "items", LIST, { filter: { userId, status }, pagination: { first: PAGE, ...(after ? { after } : {}) } })
    let answer: Answer
    try {
      answer = await ask()
    } catch (error) {
      if (!(error instanceof PlayerokOfferError) || error.options.auth) throw error
      await pause(error.options.rateLimited ? 6000 : 1200)
      answer = await ask()
    }
    nodes.push(...answer.items.edges.map((edge) => edge.node).filter((node) => node?.id && node.name))
    after = answer.items.pageInfo.endCursor
    if (!answer.items.pageInfo.hasNextPage || !after) return { nodes, complete: true }
    await pause(150)
  }
  return { nodes, complete: false }
}

/** Reads the seller's own listings straight from Playerok, so no Playerok tab has to be open. */
export async function syncOwnOffers(): Promise<{ count: number; sold: number }> {
  await ensureOffersSchema()
  const started = (await pool.query("SELECT now() AS at")).rows[0].at as Date
  const session = await openPlayerokSession()
  const viewer = await getViewer(session)
  const active = await listOwn(session, viewer.id, ACTIVE, MAX_PAGES)
  const sold = await listOwn(session, viewer.id, ["SOLD"], SOLD_PAGES).catch(() => ({ nodes: [] as ListNode[], complete: false }))
  for (const node of [...sold.nodes, ...active.nodes]) await saveListed(node)
  // Whatever Playerok no longer lists is gone there; it moves to the finished ones instead of looking active.
  if (active.complete) {
    await pool.query(
      `UPDATE offers SET status = 'DELETED', on_sale = false, remote_status = 'REMOVED'
        WHERE platform = 'playerok' AND status <> 'DELETED' AND (last_synced_at IS NULL OR last_synced_at < $1)`,
      [started],
    )
  }
  await stopReplacedOffers().catch((error) => console.warn("[Playerok] replaced offers:", error instanceof Error ? error.message : error))
  return { count: active.nodes.length, sold: sold.nodes.length }
}

const ITEM = `query item($id: UUID!) {
  item(id: $id) {
    __typename id slug name description price rawPrice status priority feeMultiplier keepInSale attributes createdAt viewsCounter
    game { id } category { id name } attachments { id url } obtainingType { id name }
    dataFields { id type label value }
    dataMask { masked canReveal } quantity { step }
    ... on MyItem { statusDescription keepInSaleAvailable statusExpirationDate dealsCounter }
  }
}`

type Item = Omit<ListNode, "attachment"> & {
  __typename: string
  description: string | null
  attachments: Array<{ url: string }> | null
  obtainingType: { id: string; name: string } | null
  dataFields: Array<{ id: string; type: string; label: string | null; value: string | null }> | null
  dataMask: { masked: boolean; canReveal: boolean } | null
  quantity: object | null
  statusDescription?: string | null
  keepInSaleAvailable?: boolean | null
}

async function readItem(session: PlayerokSessionRecord, id: string): Promise<Item | null> {
  return (await graphql<{ item: Item | null }>(session, "item", ITEM, { id })).item
}

export async function readOwnItem(session: PlayerokSessionRecord, id: string): Promise<Item> {
  let item = await readItem(session, id)
  if (item && item.__typename !== "MyItem") {
    // Signed out, Playerok shows the seller's own listing like anybody else's.
    await getViewer(session)
    item = await readItem(session, id)
  }
  if (!item) throw new PlayerokOfferError("This listing no longer exists on Playerok.")
  if (item.__typename !== "MyItem") throw new PlayerokOfferError("This listing does not belong to the connected Playerok account.")
  return item
}

export type Boost = { id: string; name: string; type: string; price: number; period: number | null; min: number; max: number | null }

/** What Playerok asks for each way of listing an item at this price. The free one is type DEFAULT. */
export async function boostOptions(session: PlayerokSessionRecord, price: number, itemId?: string): Promise<Boost[]> {
  type Answer = { itemPriorityStatuses: Array<{ id: string; name: string; type: string; price: number; period: number | null; priceRange: { min: number | null; max: number | null } | null }> | null }
  const answer = await graphql<Answer>(
    session,
    "itemPriorityStatuses",
    "query itemPriorityStatuses($itemId: UUID, $price: NonNegativeFloat!) { itemPriorityStatuses(itemId: $itemId, price: $price) { id name type price period priceRange { min max } } }",
    { price, ...(itemId ? { itemId } : {}) },
  )
  return (answer.itemPriorityStatuses ?? []).map((option) => ({
    id: option.id,
    name: option.name,
    type: option.type,
    price: Number(option.price),
    period: option.period,
    min: option.priceRange?.min ?? 0,
    max: option.priceRange?.max ?? null,
  }))
}

/**
 * The price a new copy of this offer will pay. Playerok charges less in some categories, which it only shows for a
 * real listing, and less again for one that is already boosted, which a new copy is not. So an unboosted listing
 * from the same category is asked about. Without one the answer is Playerok's highest price, and `exact` is false.
 */
export async function boostQuote(session: PlayerokSessionRecord, price: number, sourceId: string) {
  await ensureOffersSchema()
  const { rows } = await pool.query(
    `SELECT o.external_offer_id AS id FROM offers o JOIN offers s ON s.external_offer_id = $1 AND s.category_id = o.category_id
      WHERE o.platform = 'playerok' AND o.boost = 'DEFAULT' AND o.status <> 'DELETED'
      ORDER BY o.external_offer_id = $1 DESC, o.last_synced_at DESC NULLS LAST LIMIT 1`,
    [sourceId],
  )
  const like: string | undefined = rows[0]?.id
  return { options: await boostOptions(session, price, like), exact: Boolean(like) }
}

const readCache = async <T>(key: string, maxAge: string) =>
  (await pool.query("SELECT data FROM playerok_cache WHERE key = $1 AND at > now() - $2::interval", [key, maxAge])).rows[0]?.data as T | undefined
const writeCache = (key: string, data: unknown) =>
  pool.query("INSERT INTO playerok_cache (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()", [key, JSON.stringify(data)])

/** Every boost price for a new V-Bucks offer, read from Playerok once a day. */
export async function boostSteps(): Promise<{ steps: BoostStep[]; live: boolean }> {
  await ensureOffersSchema()
  const saved = await readCache<BoostStep[]>("steps", "1 day")
  if (saved) return { steps: saved, live: true }
  try {
    const { rows } = await pool.query(
      "SELECT external_offer_id AS id FROM offers WHERE platform = 'playerok' AND boost = 'DEFAULT' AND status <> 'DELETED' AND amount IS NOT NULL AND fee = 0.1 ORDER BY last_synced_at DESC LIMIT 1",
    )
    if (rows[0]) {
      const session = await openPlayerokSession()
      const steps: BoostStep[] = []
      let price: number | null = 100
      while (price !== null && steps.length < 15) {
        const paid: Boost | undefined = (await boostOptions(session, price, rows[0].id)).find((option) => option.price > 0)
        if (!paid) break
        if (steps.at(-1)?.price !== paid.price) steps.push({ min: paid.min, price: paid.price })
        price = paid.max !== null && paid.max > price ? paid.max : null
      }
      if (steps.length > 2) {
        await writeCache("steps", steps)
        return { steps, live: true }
      }
    }
  } catch (error) {
    console.warn("[Playerok] boost prices:", error instanceof Error ? error.message : error)
  }
  return { steps: VBUCKS_BOOST_STEPS, live: false }
}

// ---------- Market ----------

export type Competitor = { price: number; title: string; url: string; seller: string; rating: number | null; reviews: number | null; turkey: boolean }
export type Market = { amount: number; at: string; offers: Competitor[] }

const VBUCKS_CATEGORY = "1ecc48ce-5345-6380-cfaf-eba11ae78a24"
const MARKET = `query items($filter: ItemFilter, $pagination: Pagination, $sort: Sort) {
  items(filter: $filter, pagination: $pagination, sort: $sort) {
    edges { node { id slug name price attributes user { id username rating testimonialCounter } } }
  }
}`

/** The cheapest offers of other sellers for exactly this V-Bucks amount. */
async function scanAmount(session: PlayerokSessionRecord, amount: number, ownId: string): Promise<Competitor[]> {
  type Node = { id: string; slug: string | null; name: string; price: number; attributes: Record<string, unknown> | null; user: { id: string; username: string; rating: number | null; testimonialCounter: number | null } | null }
  // Playerok stores this one amount with words, and some sellers' offers without.
  const values = amount === 9000 ? ["9000 в-баксов", "9000"] : [String(amount)]
  const pages = await Promise.all(
    values.map((value) =>
      graphql<{ items: { edges: Array<{ node: Node }> } }>(session, "items", MARKET, {
        filter: { gameCategoryId: VBUCKS_CATEGORY, status: ["APPROVED"], attributes: [{ field: "amount", type: "SELECTOR", value }] },
        pagination: { first: PAGE },
        sort: { field: "price", direction: "ASC" },
      }),
    ),
  )
  return pages
    .flatMap((page) => page.items.edges.map((edge) => edge.node))
    .filter((node) => node?.user && node.user.id !== ownId && node.price > 0)
    .filter((node) => {
      // A few sellers pick the wrong amount to show up here; their title says what it really is.
      const digits = node.name.replace(/(\d)[ ,.\u00a0](?=\d{3}(?!\d))/g, "$1")
      const named = offerAmount(node.name, null)
      return named === null || named === amount || new RegExp(`(?<!\\d)${amount}(?!\\d)`).test(digits)
    })
    .sort((a, b) => a.price - b.price)
    .map((node) => ({
      price: node.price,
      title: node.name,
      url: productUrl(node.slug, node.id),
      seller: node.user!.username,
      rating: node.user!.rating,
      reviews: node.user!.testimonialCounter,
      turkey: node.attributes?.region === "tr" || /турц|турец|turk|türk|🇹🇷/i.test(node.name),
    }))
    .slice(0, 12)
}

export async function scanMarket(amounts: number[]): Promise<{ markets: Market[]; failed: number }> {
  await ensureOffersSchema()
  const session = await openPlayerokSession()
  const { id } = await getViewer(session)
  const markets: Market[] = []
  let failed = 0
  const queue = [...amounts]
  const work = async () => {
    for (let amount = queue.shift(); amount !== undefined; amount = queue.shift()) {
      try {
        const offers = await scanAmount(session, amount, id)
        await writeCache(`market:${amount}`, offers)
        markets.push({ amount, at: new Date().toISOString(), offers })
      } catch (error) {
        failed += 1
        if (error instanceof PlayerokOfferError && (error.options.auth || error.options.rateLimited)) queue.length = 0
      }
    }
  }
  await Promise.all([work(), work(), work()])
  if (!markets.length && failed) throw new PlayerokOfferError("Playerok did not show the market right now. Try again in a minute.")
  return { markets, failed }
}

export async function savedMarkets(): Promise<Market[]> {
  const { rows } = await pool.query("SELECT split_part(key, ':', 2)::int AS amount, at, data AS offers FROM playerok_cache WHERE key LIKE 'market:%' AND at > now() - interval '3 days'")
  return rows.map((row) => ({ ...row, at: new Date(row.at).toISOString() }))
}

// ---------- Unlisting replaced offers ----------

async function stopSelling(session: PlayerokSessionRecord, id: string): Promise<boolean> {
  const stopped = await playerokFetch(session, `https://playerok.com/rest-api/public/item/${encodeURIComponent(id)}/discontinue`, {
    method: "POST",
    headers: { Accept: "*/*", Origin: "https://playerok.com", Referer: "https://playerok.com/" },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null)
  if (stopped?.ok) await pool.query("UPDATE offers SET on_sale = false, status = 'PAUSED', remote_status = 'DISCONTINUED' WHERE external_offer_id = $1", [id])
  return Boolean(stopped?.ok)
}

/** Takes the copied offer off sale, but only when its replacement can really be bought. Gives a message if it is still up. */
async function stopOldOffer(session: PlayerokSessionRecord, key: string, oldId: string, newStatus: string): Promise<string | null> {
  if (newStatus === "APPROVED") {
    if (!(await stopSelling(session, oldId))) return "The old offer could not be taken off sale yet. The Ledger tries again on the next sync."
    await patch(key, "stop_old = false", [])
    return null
  }
  if (!newStatus.startsWith("PENDING")) await patch(key, "stop_old = false", [])
  return "The old offer stays up until Playerok approves the new one, then it is taken off sale by itself."
}

/** Finishes replacements whose new offer was still being checked by Playerok. */
export async function stopReplacedOffers(): Promise<void> {
  await ensureOffersSchema()
  const { rows } = await pool.query(
    `SELECT r.key, r.source_id, r.new_id FROM playerok_reposts r
      WHERE r.state = 'done' AND r.stop_old AND (r.stop_next IS NULL OR r.stop_next < now()) AND r.created_at > now() - interval '7 days' AND (r.busy_until IS NULL OR r.busy_until < now())
      ORDER BY r.created_at LIMIT 5`,
  )
  if (!rows.length) return
  const session = await openPlayerokSession()
  for (const row of rows) {
    // Every minute at first, then less often, so a long check by Playerok is still followed to its end.
    await patch(row.key, "stop_tries = stop_tries + 1, stop_next = now() + make_interval(mins => LEAST(stop_tries + 1, 30))", [])
    try {
      const old = await readItem(session, row.source_id)
      // Sold, stopped or removed meanwhile: nothing left to take down.
      if (old?.status !== "APPROVED") await patch(row.key, "stop_old = false", [])
      else await stopOldOffer(session, row.key, row.source_id, (await readOwnItem(session, row.new_id)).status)
    } catch (error) {
      if (!(error instanceof PlayerokOfferError) || error.options.auth || error.options.rateLimited) throw error
      console.warn("[Playerok] replaced offer:", error.message)
    }
  }
}

// ---------- Posting ----------

export type RepostRequest = {
  key: string
  itemId: string
  price: number
  /** Only when changed; otherwise the copy is exact. */
  name?: string
  description?: string
  keepInSale: boolean
  /** The boost the seller agreed to, with the price that was on the screen. */
  boost: { type: string; name: string; price: number } | null
  stopOld: boolean
}

export type RepostResult = {
  state: "done" | "continue" | "failed" | "unknown"
  /** The same request may be sent again; it goes on where it stopped. */
  retry?: boolean
  auth?: boolean
  error?: string
  newId?: string
  url?: string
  status?: string
  warning?: string
}

const productUrl = (slug: string | null, id: string) => `https://playerok.com/products/${encodeURIComponent(slug || id)}`

function pickBoost(options: Boost[], wanted: RepostRequest["boost"]): Boost {
  const found = wanted
    ? options.find((option) => option.type === wanted.type && option.name === wanted.name)
    : options.find((option) => option.type === "DEFAULT" && option.price === 0)
  if (!found) throw new PlayerokOfferError(wanted ? `Playerok does not offer “${wanted.name}” at this price.` : "Playerok did not offer free listing for this item.")
  if (wanted && found.price > wanted.price) {
    throw new PlayerokOfferError(`The boost now costs ${found.price} ₽ instead of ${wanted.price} ₽. Nothing was charged.`)
  }
  return found
}

async function loadPictures(session: PlayerokSessionRecord, urls: string[]): Promise<Picture[]> {
  return Promise.all(
    urls.map(async (value) => {
      const url = new URL(value)
      if (url.protocol !== "https:" || !(url.hostname === "playerok.com" || url.hostname.endsWith(".playerok.com"))) {
        throw new PlayerokOfferError("The listing photo has an unexpected address.")
      }
      const response = await fetch(url, {
        headers: { Referer: "https://playerok.com/", "User-Agent": session.userAgent || "Mozilla/5.0" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null)
      const mime = response?.headers.get("content-type")?.split(";")[0] ?? ""
      if (!response?.ok || !mime.startsWith("image/")) throw new PlayerokOfferError("The listing photo could not be downloaded.")
      return { bytes: Buffer.from(await response.arrayBuffer()), mime }
    }),
  )
}

async function dataFields(session: PlayerokSessionRecord, item: Item) {
  let fields = item.dataFields ?? []
  if (item.dataMask?.masked) {
    // Playerok hides these even from the seller until asked, and a copy must not contain the stars.
    if (!item.dataMask.canReveal) throw new PlayerokOfferError("Playerok hides part of this listing, so it cannot be copied exactly.")
    const shown = await graphql<{ revealItemData: { dataFields: Item["dataFields"] } }>(
      session,
      "revealItemData",
      "mutation revealItemData($input: RevealItemDataInput!) { revealItemData(input: $input) { dataFields { id type label value } } }",
      { input: { itemId: item.id, page: "ITEM", section: "ITEM_DATA" } },
    )
    fields = shown.revealItemData.dataFields ?? []
  }
  return fields
    .filter((field) => field.type === "ITEM_DATA" && field.value !== null && field.value !== "")
    .map((field) => ({ fieldId: field.id, value: String(field.value) }))
}

const RESULT = "id slug status"
const patch = (key: string, set: string, values: unknown[]) => pool.query(`UPDATE playerok_reposts SET ${set} WHERE key = $1`, [key, ...values])

/**
 * Posts an exact copy of a listing as a new one. Every step is remembered under the request's key, so calling
 * again continues where it stopped and can neither create a second listing nor pay for a boost twice.
 */
export async function repostOffer(request: RepostRequest): Promise<RepostResult> {
  await ensureOffersSchema()
  const { key } = request
  const stopAt = Date.now() + 38_000
  await pool.query("INSERT INTO playerok_reposts (key, source_id, request, state) VALUES ($1, $2, $3, 'new') ON CONFLICT (key) DO UPDATE SET request = EXCLUDED.request WHERE playerok_reposts.state = 'new'", [
    key,
    request.itemId,
    JSON.stringify(request),
  ])
  const { rows } = await pool.query(
    `UPDATE playerok_reposts SET busy_until = now() + interval '70 seconds' WHERE key = $1 AND (busy_until IS NULL OR busy_until < now()) RETURNING *`,
    [key],
  )
  const job = rows[0]
  if (!job) return { state: "continue" }
  const wanted = job.request as RepostRequest

  let newId: string | null = job.new_id
  let slug: string | null = job.new_slug
  const link = () => (newId ? { newId, url: productUrl(slug, newId) } : {})
  try {
    if (job.state === "done") return { state: "done", ...link() }
    if (job.state === "failed") return { state: "failed", error: job.error, ...link() }
    // The server stopped in the middle of creating: it may or may not exist, so never create again.
    if (job.state === "creating") return { state: "unknown", error: UNSURE_CREATE }

    const session = await openPlayerokSession()

    if (!newId) {
      const source = await readOwnItem(session, wanted.itemId)
      if (source.quantity) throw new PlayerokOfferError("This listing is sold by quantity, which cannot be copied yet.")
      if (!source.category || !source.obtainingType) throw new PlayerokOfferError("Playerok did not say which category this listing is in.")
      // All checks that can fail come before anything is created.
      const boost = pickBoost((await boostQuote(session, wanted.price, source.id)).options, wanted.boost)
      if (boost.price > 0) {
        const { available } = await getViewer(session)
        if (available !== null && available < boost.price) {
          throw new PlayerokOfferError(`Your Playerok balance is ${available} ₽ and the boost costs ${boost.price} ₽. Nothing was posted.`)
        }
      }
      // A copy of a copy uses the first listing's photo, so Playerok's watermark is not stamped on again and again.
      const first = await pool.query("SELECT image_urls FROM playerok_reposts WHERE new_id = $1 AND image_urls IS NOT NULL", [source.id])
      const own = (source.attachments ?? []).map((file) => file.url)
      let urls: string[] = first.rows[0]?.image_urls ?? own
      const pictures = await loadPictures(session, urls).catch((error) => {
        if (urls === own) throw error
        urls = own
        return loadPictures(session, own)
      })
      const input = {
        gameCategoryId: source.category.id,
        obtainingTypeId: source.obtainingType.id,
        name: wanted.name ?? source.name,
        description: wanted.description ?? source.description ?? "",
        price: wanted.price,
        attributes: source.attributes ?? {},
        dataFields: await dataFields(session, source),
        keepInSale: wanted.keepInSale,
      }
      await patch(key, "state = 'creating', image_urls = $2", [JSON.stringify(urls)])
      try {
        const { createItem } = await graphql<{ createItem: { id: string; slug: string | null } }>(
          session,
          "createItem",
          `mutation createItem($input: CreateItemInput!, $attachments: [Upload!]) { createItem(input: $input, attachments: $attachments) { ${RESULT} } }`,
          { input },
          pictures,
        )
        if (!createItem?.id) throw new PlayerokOfferError(UNSURE_CREATE, { sure: false })
        newId = createItem.id
        slug = createItem.slug
      } catch (error) {
        if (error instanceof PlayerokOfferError && error.options.sure === false) return { state: "unknown", error: UNSURE_CREATE }
        throw error
      }
      await patch(key, "state = 'created', new_id = $2, new_slug = $3", [newId, slug])
    }

    // Playerok needs a moment before a new listing can be published.
    let item: Item | null = null
    for (;;) {
      item = await readItem(session, newId).catch((error) => {
        if (error instanceof PlayerokOfferError && error.options.auth) throw error
        return null
      })
      if (item) break
      if (Date.now() > stopAt) return { state: "continue", ...link() }
      await pause(1500)
    }

    if (item.status === "DRAFT") {
      const boost = pickBoost(await boostOptions(session, wanted.price, newId), wanted.boost)
      try {
        await graphql(session, "publishItem", `mutation publishItem($input: PublishItemInput!) { publishItem(input: $input) { ${RESULT} } }`, {
          input: { itemId: newId, priorityStatuses: [boost.id], transactionProviderId: "LOCAL", keepInSale: wanted.keepInSale },
        })
      } catch (error) {
        if (!(error instanceof PlayerokOfferError) || error.options.sure !== false) throw error
        // No clear answer: the listing itself says below whether it went through.
      }
      for (let i = 0; i < 4; i++) {
        await pause(700)
        item = (await readItem(session, newId).catch(() => null)) ?? item
        if (item.status !== "DRAFT") break
      }
      if (item.status === "DRAFT") throw new PlayerokOfferError("Playerok did not publish it. It is saved there as a draft.")
    }

    await patch(key, "state = 'done', error = NULL, stop_old = $2", [wanted.stopOld])
    await saveListed({ ...item, attachment: item.attachments?.[0] ?? null })
    let warning: string | undefined
    if (["DECLINED", "BLOCKED"].includes(item.status)) warning = `Playerok declined it${item.statusDescription ? `: ${item.statusDescription}` : "."}`
    else if (wanted.boost && item.status === "PENDING_STATUS_PAYMENT") warning = "Playerok is still waiting for the boost payment. Check it on Playerok."
    else if (wanted.stopOld) warning = (await stopOldOffer(session, key, wanted.itemId, item.status)) ?? undefined
    return { state: "done", status: item.status, warning, ...link() }
  } catch (error) {
    const known = error instanceof PlayerokOfferError
    if (!known) console.error("[Playerok] repost failed:", error)
    const message = known ? error.message : "Something went wrong while posting."
    // Nothing exists yet, or a draft does: a sign-in or speed problem may be tried again with the same key.
    const retry = known && Boolean(error.options.auth || error.options.rateLimited)
    if (!retry) await patch(key, "state = 'failed', error = $2", [message])
    else if (!newId) await patch(key, "state = 'new'", [])
    return { state: "failed", retry, auth: known && error.options.auth, error: message, ...link() }
  } finally {
    await patch(key, "busy_until = NULL", []).catch(() => undefined)
  }
}

const UNSURE_CREATE = "Playerok did not confirm the new listing. Look at your drafts on Playerok before you post this one again."
