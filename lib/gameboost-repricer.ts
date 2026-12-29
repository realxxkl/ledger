import crypto from "node:crypto"
import { pool } from "@/lib/db"
import {
  fetchGameboostV2CompetingOffers,
  fetchGameboostV2OwnOffers,
  getGameboostApiKey,
  readGameboostOfferPrice,
  updateGameboostV2OfferPrice,
  type GameboostV2CurrencyOffer,
  type GameboostV2Failure,
} from "@/lib/gameboost-api"
import { comparableRivals, decidePrice, type BelowMinimum, type Decision, type PricingRules } from "@/lib/gameboost-pricing"

/** GameBoost allows 5 changes a minute and 10 an hour per offer. The rest is left for changes made by hand. */
const MAX_CHANGES_PER_HOUR = 8
const MAX_CHANGES_PER_MINUTE = 3
const PARALLEL_CHECKS = 5
const TIME_BUDGET_MS = 40_000
const LEASE_SECONDS = 58

let setup: Promise<void> | null = null

export async function ensureRepricerSchema() {
  if (!setup) {
    setup = pool
      .query(`
        CREATE TABLE IF NOT EXISTS gb_repricer (
          id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          enabled boolean NOT NULL DEFAULT false,
          interval_sec integer NOT NULL DEFAULT 60,
          undercut double precision NOT NULL DEFAULT 0.01,
          max_drop_percent double precision NOT NULL DEFAULT 15,
          ignored_sellers text NOT NULL DEFAULT '',
          lease_id text,
          lease_until timestamptz,
          blocked_until timestamptz,
          last_run_at timestamptz,
          last_error text
        );
        INSERT INTO gb_repricer (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
        CREATE TABLE IF NOT EXISTS gb_reprice_offers (
          offer_id text PRIMARY KEY,
          title text NOT NULL DEFAULT '',
          listed boolean NOT NULL DEFAULT true,
          price_eur double precision,
          price_usd double precision,
          stock integer,
          enabled boolean NOT NULL DEFAULT false,
          min_eur double precision,
          max_eur double precision,
          below_minimum text NOT NULL DEFAULT 'keep',
          rival text,
          same_delivery boolean NOT NULL DEFAULT false,
          parked boolean NOT NULL DEFAULT false,
          drop_allowed_until timestamptz,
          drop_allowed_to double precision,
          lowest_eur double precision,
          lowest_seller text,
          rival_count integer,
          state text,
          next_eur double precision,
          reason text,
          checked_at timestamptz
        );
        CREATE TABLE IF NOT EXISTS gb_reprice_log (
          id bigserial PRIMARY KEY,
          offer_id text NOT NULL,
          at timestamptz NOT NULL DEFAULT now(),
          from_eur double precision,
          to_eur double precision,
          reason text,
          error text
        );
        CREATE INDEX IF NOT EXISTS gb_reprice_log_offer ON gb_reprice_log (offer_id, at);
      `)
      .then(() => undefined)
      .catch((error: unknown) => {
        setup = null
        throw error
      })
  }
  await setup
}

type OfferRow = {
  offer_id: string
  enabled: boolean
  min_eur: number | null
  max_eur: number | null
  below_minimum: BelowMinimum
  rival: string | null
  same_delivery: boolean
  parked: boolean
  drop_allowed_to: number | null
}

type Settings = { enabled: boolean; undercut: number; max_drop_percent: number; ignored_sellers: string }

const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const splitSellers = (value: string) => value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)

/** Stops the whole round: the key was refused, or GameBoost asked us to slow down. */
class StopRound extends Error {
  constructor(message: string, readonly waitSeconds = 0) {
    super(message)
  }
}

function raiseIfFatal(res: GameboostV2Failure) {
  if (res.status === 429) {
    throw new StopRound("GameBoost asked for a pause. Continuing by itself.", Math.min(3600, Math.max(10, res.retryAfterSec ?? 60)))
  }
  if (res.status === 401) throw new StopRound("GameBoost refused the API key. Check it in Settings.", 300)
}

/**
 * One round of auto-pricing. "auto" only runs when it is switched on and due, and only for offers that
 * are switched on. "manual" checks every offer to show the market, but changes prices under the same
 * rules: never for an offer, or a repricer, that is off.
 */
export async function runRepricer(mode: "auto" | "manual"): Promise<{ ran: boolean; error?: string }> {
  await ensureRepricerSchema()
  const leaseId = crypto.randomUUID()
  const claimed = await pool.query(
    `UPDATE gb_repricer SET lease_id = $1, lease_until = now() + make_interval(secs => $2)
      WHERE id = 1 AND (lease_until IS NULL OR lease_until < now()) AND (blocked_until IS NULL OR blocked_until < now())
        AND ($3 OR (enabled AND (last_run_at IS NULL OR last_run_at < now() - make_interval(secs => interval_sec))))
      RETURNING enabled, undercut, max_drop_percent, ignored_sellers`,
    [leaseId, LEASE_SECONDS, mode === "manual"],
  )
  const settings = claimed.rows[0] as Settings | undefined
  if (!settings) return { ran: false, ...(mode === "manual" ? { error: "A check is already running, or GameBoost asked for a pause. Try again in a minute." } : {}) }

  let error: string | null
  let waitSeconds = 0
  try {
    error = await runRound(settings, mode)
  } catch (err) {
    error = err instanceof Error ? err.message : "The check failed."
    if (err instanceof StopRound) waitSeconds = err.waitSeconds
  }
  await pool.query(
    `UPDATE gb_repricer SET lease_id = NULL, lease_until = NULL, last_run_at = now(), last_error = $2,
            blocked_until = CASE WHEN $3 > 0 THEN now() + make_interval(secs => $3) ELSE NULL END
      WHERE id = 1 AND lease_id = $1`,
    [leaseId, error?.slice(0, 300) ?? null, waitSeconds],
  )
  return { ran: true, ...(error ? { error } : {}) }
}

async function runRound(settings: Settings, mode: "auto" | "manual"): Promise<string | null> {
  const started = Date.now()
  const apiKey = await getGameboostApiKey()
  if (!apiKey) throw new StopRound("Add your GameBoost API key in Settings first.", 0)

  const list = await fetchGameboostV2OwnOffers(apiKey.key)
  if (!list.ok) {
    raiseIfFatal(list)
    throw new Error(`Could not read your offers: ${list.error}`)
  }
  const listed = list.offers.filter((o) => ["listed", "live", "active"].includes(String(o.status ?? "").toLowerCase()))
  const own = listed.filter((o) => readGameboostOfferPrice(o, "eur") !== null)
  const ownIds = new Set(own.map((o) => String(o.id)))
  await saveOwnOffers(own)
  // An empty result must explain itself, or it looks like nothing happened.
  if (own.length === 0) return explainNoOffers(list.offers, listed)
  const unreadable = listed.length - own.length

  const { rows } = await pool.query(
    `SELECT offer_id, enabled, min_eur, max_eur, below_minimum, rival, same_delivery, parked,
            CASE WHEN drop_allowed_until > now() THEN drop_allowed_to END AS drop_allowed_to FROM gb_reprice_offers
      WHERE listed AND (enabled OR $1) ORDER BY enabled DESC, checked_at NULLS FIRST`,
    [mode === "manual"],
  )
  const queue = (rows as OfferRow[]).filter((row) => ownIds.has(row.offer_id))
  const byId = new Map(own.map((o) => [String(o.id), o]))
  let failed = 0
  let stop: unknown = null
  await Promise.all(
    Array.from({ length: PARALLEL_CHECKS }, async () => {
      while (queue.length > 0 && !stop && Date.now() - started < TIME_BUDGET_MS) {
        const row = queue.shift()!
        try {
          if (!(await checkOffer(apiKey.key, settings, row, byId.get(row.offer_id)!, ownIds))) failed += 1
        } catch (err) {
          stop = err
        }
      }
    }),
  )
  if (stop) throw stop
  await pool.query("DELETE FROM gb_reprice_log WHERE at < now() - interval '30 days'")
  return (
    [
      failed ? `${failed} offer(s) could not be checked. See the offer for details.` : "",
      unreadable ? `${unreadable} offer(s) left out because their price could not be read.` : "",
    ]
      .filter(Boolean)
      .join(" ") || null
  )
}

function explainNoOffers(all: GameboostV2CurrencyOffer[], listed: GameboostV2CurrencyOffer[]): string {
  if (all.length === 0) {
    return "Your GameBoost API key works, but GameBoost says this account has no top-up offers. Check that the key in Settings belongs to the account with your offers."
  }
  if (listed.length === 0) {
    const counts = new Map<string, number>()
    for (const o of all) counts.set(String(o.status ?? "no status"), (counts.get(String(o.status ?? "no status")) ?? 0) + 1)
    return `GameBoost returned ${all.length} offer(s), but none are listed (${[...counts].map(([s, n]) => `${n} ${s}`).join(", ")}). List them first.`
  }
  // Field names only: enough to see what changed on GameBoost's side.
  const sample = listed[0] as Record<string, unknown>
  const shape = Object.keys(sample)
    .filter((key) => /price/i.test(key))
    .map((key) => {
      const value = sample[key]
      return `${key}: ${value && typeof value === "object" ? `{${Object.keys(value).join(", ")}}` : value === null ? "empty" : typeof value}`
    })
  return `GameBoost returned ${listed.length} listed offer(s), but their prices could not be read (${shape.join("; ") || "no price field"}).`
}

async function saveOwnOffers(own: GameboostV2CurrencyOffer[]) {
  await pool.query(
    `INSERT INTO gb_reprice_offers (offer_id, title, listed, price_eur, price_usd, stock)
     SELECT x.id, x.title, true, x.eur, x.usd, x.stock
       FROM jsonb_to_recordset($1::jsonb) AS x(id text, title text, eur double precision, usd double precision, stock integer)
     ON CONFLICT (offer_id) DO UPDATE SET title = excluded.title, listed = true, price_eur = excluded.price_eur,
       price_usd = excluded.price_usd, stock = excluded.stock`,
    [
      JSON.stringify(
        own.map((o) => ({
          id: String(o.id),
          title: o.title?.trim() || `Offer #${o.id}`,
          eur: readGameboostOfferPrice(o, "eur"),
          usd: readGameboostOfferPrice(o, "usd"),
          stock: num(o.stock) === null ? null : Math.min(2_000_000_000, Math.floor(num(o.stock)!)),
        })),
      ),
    ],
  )
  await pool.query("UPDATE gb_reprice_offers SET listed = false WHERE listed AND NOT (offer_id = ANY($1))", [own.map((o) => String(o.id))])
}

async function checkOffer(
  apiKey: string,
  settings: Settings,
  row: OfferRow,
  mine: GameboostV2CurrencyOffer,
  ownIds: Set<string>,
): Promise<boolean> {
  const id = row.offer_id
  const save = (state: string, reason: string, next: number | null = null, parked = row.parked, lowest?: { price: number; seller: string | null }, count?: number) =>
    pool.query(
      `UPDATE gb_reprice_offers SET state = $2, reason = $3, next_eur = $4, parked = $5, checked_at = now(),
              lowest_eur = CASE WHEN $8 THEN $6 ELSE lowest_eur END, lowest_seller = CASE WHEN $8 THEN $7 ELSE lowest_seller END,
              rival_count = COALESCE($9, rival_count)
        WHERE offer_id = $1`,
      [id, state, reason.slice(0, 300), next, parked, lowest?.price ?? null, lowest?.seller ?? null, count !== undefined, count ?? null],
    )

  const res = await fetchGameboostV2CompetingOffers(apiKey, id)
  if (!res.ok) {
    raiseIfFatal(res)
    await save("error", `Could not read rivals: ${res.error}`)
    return false
  }
  const rules: PricingRules = {
    min: row.min_eur ?? 0,
    max: row.max_eur,
    belowMinimum: row.below_minimum,
    undercut: settings.undercut,
    maxDropPercent: settings.max_drop_percent,
    rival: row.rival,
    ignoredSellers: splitSellers(settings.ignored_sellers),
    sameDeliveryOnly: row.same_delivery,
  }
  const own = { id, price: readGameboostOfferPrice(mine, "eur")!, unit: mine.currency_unit?.slug ?? null, deliveryMethod: mine.delivery_method ?? null }
  const rivals = comparableRivals(
    own,
    res.offers.map((o) => ({
      id: String(o.id),
      price: readGameboostOfferPrice(o, "eur") ?? 0,
      seller: o.seller?.username ?? null,
      stock: num(o.stock),
      minQuantity: num(o.min_quantity) ?? 1,
      unit: o.currency_unit?.slug ?? null,
      deliveryMethod: o.delivery_method ?? null,
    })),
    rules,
    ownIds,
  )
  const note = (state: string, reason: string, next: number | null = null, parked = row.parked) =>
    save(state, reason, next, parked, rivals[0], rivals.length)

  if (row.min_eur === null) {
    await note("setup", "Set a minimum price to use auto-pricing")
    return true
  }
  const decision: Decision = decidePrice({ own, rivals, rules, parked: row.parked, dropAllowedTo: row.drop_allowed_to })
  if (decision.action === "hold") {
    await note("ok", decision.reason, null, decision.parked)
    return true
  }
  if (decision.action === "ask") {
    await note("ask", decision.reason, decision.price)
    return true
  }
  if (!settings.enabled || !row.enabled) {
    await note("preview", decision.reason, decision.price)
    return true
  }

  // Reserve the change first: it counts against GameBoost's limit even if the answer never arrives. The
  // same statement checks that the owner has not switched it off or changed the limits in the meantime.
  const reserved = await pool.query(
    `INSERT INTO gb_reprice_log (offer_id, from_eur, to_eur, reason)
     SELECT o.offer_id, $2, $3, $4 FROM gb_reprice_offers o, gb_repricer r
      WHERE o.offer_id = $1 AND o.enabled AND r.id = 1 AND r.enabled
        AND o.min_eur IS NOT DISTINCT FROM $5 AND o.max_eur IS NOT DISTINCT FROM $6
        AND (SELECT count(*) FROM gb_reprice_log l WHERE l.offer_id = $1 AND l.at > now() - interval '1 hour') < $7
        AND (SELECT count(*) FROM gb_reprice_log l WHERE l.offer_id = $1 AND l.at > now() - interval '1 minute') < $8
     RETURNING id`,
    [id, own.price, decision.price, decision.reason.slice(0, 300), row.min_eur, row.max_eur, MAX_CHANGES_PER_HOUR, MAX_CHANGES_PER_MINUTE],
  )
  if (!reserved.rowCount) {
    await note("waiting", `${decision.reason}. Waiting, because GameBoost limits price changes per hour`, decision.price)
    return true
  }
  const logId = reserved.rows[0].id
  const updated = await updateGameboostV2OfferPrice(apiKey, id, decision.price)
  if (!updated.ok) {
    await pool.query("UPDATE gb_reprice_log SET error = $2 WHERE id = $1", [logId, updated.error.slice(0, 300)])
    await note("error", `Price not changed: ${updated.error}`, decision.price)
    // This limit can belong to one offer only, so the others carry on.
    if (updated.status === 401) raiseIfFatal(updated)
    return false
  }
  const eur = (updated.offer && readGameboostOfferPrice(updated.offer, "eur")) ?? decision.price
  const usdBefore = readGameboostOfferPrice(mine, "usd")
  const rate = usdBefore && own.price ? usdBefore / own.price : null
  const usd = (updated.offer && readGameboostOfferPrice(updated.offer, "usd")) ?? (rate ? eur * rate : null)
  await pool.query("UPDATE gb_reprice_log SET to_eur = $2 WHERE id = $1", [logId, eur])
  await pool.query("UPDATE gb_reprice_offers SET price_eur = $2, price_usd = COALESCE($3, price_usd), drop_allowed_until = NULL WHERE offer_id = $1", [id, eur, usd])
  await pool.query(
    "UPDATE offers SET raw_price = $2, price = COALESCE($3, price), updated_at = now() WHERE platform = 'gameboost' AND external_offer_id = $1",
    [`gb:${id}`, eur.toFixed(6), usd === null ? null : usd.toFixed(2)],
  )
  await note("changed", decision.reason, null, decision.parked)
  return true
}

// ---------- Dashboard ----------

export async function getRepricerView() {
  await ensureRepricerSchema()
  const [settings, offers, log, apiKey] = await Promise.all([
    pool.query(
      `SELECT enabled, interval_sec, undercut, max_drop_percent, ignored_sellers, last_run_at, last_error,
              COALESCE(blocked_until > now(), false) AS blocked, COALESCE(lease_until > now(), false) AS running,
              enabled AND (last_run_at IS NULL OR last_run_at < now() - make_interval(secs => interval_sec * 3 + 60)) AS stale
         FROM gb_repricer WHERE id = 1`,
    ),
    pool.query(
      `SELECT offer_id, title, price_eur, price_usd, stock, enabled, min_eur, max_eur, below_minimum, rival, same_delivery,
              lowest_eur, lowest_seller, rival_count, state, next_eur, reason, checked_at,
              (SELECT count(*)::int FROM gb_reprice_log l WHERE l.offer_id = o.offer_id AND l.at > now() - interval '1 hour') AS changes_last_hour
         FROM gb_reprice_offers o WHERE listed ORDER BY title, offer_id`,
    ),
    pool.query(
      `SELECT l.id, l.offer_id, o.title, l.at, l.from_eur, l.to_eur, l.reason, l.error
         FROM gb_reprice_log l LEFT JOIN gb_reprice_offers o USING (offer_id) ORDER BY l.id DESC LIMIT 30`,
    ),
    getGameboostApiKey(),
  ])
  return { hasApiKey: Boolean(apiKey), settings: settings.rows[0], offers: offers.rows, log: log.rows, maxChangesPerHour: MAX_CHANGES_PER_HOUR }
}

export type RepricerView = Awaited<ReturnType<typeof getRepricerView>>

const inRange = (value: unknown, low: number, high: number, label: string) => {
  const n = num(value)
  if (n === null || n < low || n > high) throw new RepricerInputError(`${label} must be between ${low} and ${high}.`)
  return n
}

export class RepricerInputError extends Error {}

export async function saveRepricerSettings(body: Record<string, unknown>) {
  await ensureRepricerSchema()
  if (typeof body.enabled === "boolean") {
    if (body.enabled && !(await getGameboostApiKey())) throw new RepricerInputError("Add your GameBoost API key in Settings first.")
    await pool.query("UPDATE gb_repricer SET enabled = $1, last_error = NULL WHERE id = 1", [body.enabled])
    return
  }
  await pool.query("UPDATE gb_repricer SET interval_sec = $1, undercut = $2, max_drop_percent = $3, ignored_sellers = $4 WHERE id = 1", [
    Math.round(inRange(body.intervalSec, 30, 3600, "Check every")),
    inRange(body.undercut, 0.000001, 100, "Undercut by"),
    inRange(body.maxDropPercent, 1, 90, "Ask before a drop over"),
    splitSellers(String(body.ignoredSellers ?? "")).join(", ").slice(0, 1000),
  ])
}

export async function saveRepricerOffer(body: Record<string, unknown>) {
  await ensureRepricerSchema()
  const min = num(body.min)
  const max = num(body.max)
  const below = String(body.belowMinimum ?? "keep")
  const enabled = body.enabled === true
  if (min !== null && min <= 0) throw new RepricerInputError("The minimum must be above 0.")
  if (enabled && min === null) throw new RepricerInputError("Set a minimum price before switching this offer on.")
  if (max !== null && (min === null || max < min)) throw new RepricerInputError("The maximum must be at least the minimum.")
  if (!["keep", "minimum", "maximum"].includes(below)) throw new RepricerInputError("Choose what to do below your minimum.")
  if (below === "maximum" && max === null) throw new RepricerInputError("Set a maximum price to go up to.")
  const saved = await pool.query(
    `UPDATE gb_reprice_offers SET enabled = $2, min_eur = $3, max_eur = $4, below_minimum = $5, rival = $6, same_delivery = $7,
            parked = parked AND $5 = 'maximum', drop_allowed_until = NULL, next_eur = NULL,
            state = NULL, reason = CASE WHEN $2 THEN 'Saved. Checked on the next round' ELSE NULL END
      WHERE offer_id = $1`,
    [String(body.offerId ?? ""), enabled, min, max, below, String(body.rival ?? "").trim().slice(0, 100) || null, body.sameDelivery === true],
  )
  if (!saved.rowCount) throw new RepricerInputError("This offer is no longer listed.")
}

export async function allowRepricerDrop(offerId: string) {
  await ensureRepricerSchema()
  await pool.query("UPDATE gb_reprice_offers SET drop_allowed_until = now() + interval '10 minutes', drop_allowed_to = next_eur WHERE offer_id = $1 AND state = 'ask'", [offerId])
  await pool.query("UPDATE gb_repricer SET last_run_at = NULL WHERE id = 1")
}
