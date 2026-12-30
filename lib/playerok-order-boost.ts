import { pool } from "@/lib/db"
import { ensureOffersSchema } from "@/lib/db/ensure-offers-schema"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { getRubPerUsd } from "@/lib/exchange-rate"
import { boostPriceAt, PLAYEROK_CUT } from "@/lib/playerok-boost"
import { boostSteps, getViewer, graphql, openPlayerokSession, PlayerokOfferError } from "@/lib/playerok-offers"

/** Completed orders from before boosts were counted are left as they were. */
const COUNTED_SINCE = "2026-12-30T11:00:00Z"
const PER_RUN = 6
const MAX_TRIES = 8

const DEAL = `query deal($id: UUID!) {
  deal(id: $id) {
    id
    item { __typename id ... on MyItem { price priority priorityPrice statusPayment { value operation } } }
  }
}`

type DealItem = {
  __typename: string
  id: string
  price?: number | null
  priority?: string | null
  priorityPrice?: number | null
  statusPayment?: { value: number | null; operation: string | null } | null
}

/** Puts the boost into the order's fee, replacing an earlier one, and corrects the profit if it is already booked. */
async function setBoost(orderId: number, rub: number, onlyUnchecked: boolean) {
  const { rows } = await pool.query("SELECT exchange_rate::float8 AS rate FROM entries WHERE id = $1", [orderId])
  const rate = rows[0]?.rate > 0 ? rows[0].rate : await getRubPerUsd()
  const usd = Number((rub / rate).toFixed(2))
  const { rowCount } = await pool.query(
    `UPDATE entries SET
        order_fee = GREATEST(0, order_fee + $2::numeric - COALESCE(boost_fee, 0)),
        fee_amt = CASE WHEN earned > 0 THEN GREATEST(0, fee_amt + $2::numeric - COALESCE(boost_fee, 0)) ELSE fee_amt END,
        profit = CASE WHEN earned > 0 THEN profit - $2::numeric + COALESCE(boost_fee, 0) ELSE profit END,
        boost_fee = $2::numeric, boost_rub = $3::numeric, boost_checked_at = now()
      WHERE id = $1 ${onlyUnchecked ? "AND boost_checked_at IS NULL" : ""}`,
    [orderId, usd, rub],
  )
  return Boolean(rowCount)
}

/** The boost for an order's price, for when the seller says it was boosted. */
export async function setOrderBoosted(orderId: number, boosted: boolean): Promise<boolean> {
  await ensureOrderTrackingSchema()
  const { rows } = await pool.query(
    "SELECT order_amount::float8 AS usd, exchange_rate::float8 AS rate FROM entries WHERE id = $1 AND (source = 'playerok' OR platform = 'PO')",
    [orderId],
  )
  if (!rows[0]) return false
  // The ledger holds what is left after Playerok's cut, and the boost goes by the full price.
  const price = Math.round((rows[0].usd * (rows[0].rate || (await getRubPerUsd()))) / (1 - PLAYEROK_CUT))
  return setBoost(orderId, boosted ? boostPriceAt((await boostSteps()).steps, price) : 0, false)
}

/**
 * Every sale of a boosted offer costs one boost: the first when it is posted, the next each time Playerok relists it.
 * New orders are looked at once, using the payment Playerok shows for that offer, else its price for that bracket.
 */
export async function countOrderBoosts(): Promise<void> {
  await ensureOrderTrackingSchema()
  await ensureOffersSchema()
  const { rows } = await pool.query(
    `SELECT id, external_order_id AS deal, created_at FROM entries
      WHERE source = 'playerok' AND boost_checked_at IS NULL AND boost_tries < $1 AND order_amount > 0
        AND external_order_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        AND LOWER(COALESCE(order_status, '')) NOT IN ('refunded', 'cancelled')
        AND (created_at > $2 OR (earned = 0 AND created_at > now() - interval '30 days'))
      ORDER BY created_at DESC LIMIT $3`,
    [MAX_TRIES, COUNTED_SINCE, PER_RUN],
  )
  if (!rows.length) return
  const session = await openPlayerokSession()
  for (const row of rows) {
    try {
      const read = async () => (await graphql<{ deal: { item: DealItem | null } | null }>(session, "deal", DEAL, { id: row.deal })).deal?.item
      let item = await read()
      if (!item || item.__typename !== "MyItem") {
        await getViewer(session)
        item = await read()
      }
      if (!item || item.__typename !== "MyItem") throw new Error("not readable")
      let boosted = Boolean(item.priority && item.priority !== "DEFAULT")
      if (!boosted) {
        // A sold offer may already have lost its boost on Playerok, but the last sync still knows it.
        const known = await pool.query(
          "SELECT 1 FROM offers WHERE external_offer_id = $1 AND boost IS NOT NULL AND boost <> 'DEFAULT' AND (boost_until IS NULL OR boost_until > $2)",
          [item.id, row.created_at],
        )
        boosted = Boolean(known.rowCount)
      }
      let rub = 0
      if (boosted) {
        const paid = /PRIORITY/.test(item.statusPayment?.operation ?? "") ? Math.abs(Number(item.statusPayment?.value) || 0) : 0
        rub = paid || Math.abs(Number(item.priorityPrice) || 0) || boostPriceAt((await boostSteps()).steps, Number(item.price) || 0)
      }
      await setBoost(row.id, rub, true)
    } catch (error) {
      if (error instanceof PlayerokOfferError && (error.options.auth || error.options.rateLimited)) return
      await pool.query("UPDATE entries SET boost_tries = boost_tries + 1 WHERE id = $1", [row.id])
    }
  }
}
