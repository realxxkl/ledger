import { NextRequest, NextResponse } from "next/server"
import { db, pool } from "@/lib/db"
import { ensureOffersSchema } from "@/lib/db/ensure-offers-schema"
import { presets } from "@/lib/db/schema"
import { getRubPerUsd } from "@/lib/exchange-rate"
import { findMatchingPreset, PLAYEROK_FEE_PERCENT } from "@/lib/playerok-order-utils"
import { boostQuote, boostSteps, getViewer, offerAmount, openPlayerokSession, PlayerokOfferError, readOwnItem, savedMarkets, syncOwnOffers } from "@/lib/playerok-offers"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const failed = (error: unknown) => {
  if (error instanceof PlayerokOfferError) {
    return NextResponse.json({ error: error.message, auth: Boolean(error.options.auth) }, { status: error.options.rateLimited ? 429 : 502 })
  }
  console.error("[Playerok] offers:", error)
  return NextResponse.json({ error: "Could not read your Playerok offers." }, { status: 500 })
}

export async function GET(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const params = request.nextUrl.searchParams
  try {
    const id = params.get("id")
    if (id && !/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Invalid offer" }, { status: 400 })
    const price = params.get("price")
    if (id && !price) {
      const item = await readOwnItem(await openPlayerokSession(), id)
      return NextResponse.json({
        name: item.name,
        description: item.description ?? "",
        images: (item.attachments ?? []).map((file) => file.url),
        fee: item.feeMultiplier,
        keepInSaleAvailable: item.keepInSaleAvailable ?? true,
      })
    }
    if (id && price) {
      const value = Number(price)
      if (!Number.isInteger(value) || value < 1 || value > 1_000_000) return NextResponse.json({ error: "Invalid price" }, { status: 400 })
      return NextResponse.json(await boostQuote(await openPlayerokSession(), value, id))
    }
    if (params.get("steps")) return NextResponse.json(await boostSteps())
    if (params.get("balance")) return NextResponse.json({ available: (await getViewer(await openPlayerokSession())).available })

    await ensureOffersSchema()
    const { rows } = await pool.query(
      `SELECT external_offer_id AS id, slug, title, image_url AS image, price::float8 AS price, raw_price::float8 AS "rawPrice", status, remote_status AS "remoteStatus",
              keep_in_sale AS "keepInSale", on_sale AS "onSale", amount, category_name AS category, fee::float8 AS fee, boost, boost_until AS "boostUntil",
              sold_count AS sold, views,
              CASE WHEN on_sale THEN (
                SELECT n.price::float8 FROM playerok_reposts r JOIN offers n ON n.external_offer_id = r.new_id
                 WHERE r.source_id = offers.external_offer_id AND r.state = 'done' AND n.on_sale AND n.price <> offers.price
                 ORDER BY r.created_at DESC LIMIT 1) END AS "replacedBy", listed_at AS "listedAt", last_synced_at AS "syncedAt"
         FROM offers WHERE platform = 'playerok' ORDER BY price, id`,
    )
    // Offers saved by the older extension scan have no amount yet.
    const [savedPresets, rate, markets] = await Promise.all([db.select({ name: presets.name, cost: presets.cost }).from(presets), getRubPerUsd(), savedMarkets()])
    const list = rows.map((row) => {
      const amount: number | null = row.amount ?? offerAmount(row.title, null)
      const cost = Number(findMatchingPreset(amount ? `${amount} V-Bucks` : row.title, savedPresets)?.cost)
      return { ...row, amount, cost: cost > 0 ? cost : null }
    })
    return NextResponse.json({ offers: list, markets, money: { rate, feePercent: PLAYEROK_FEE_PERCENT } })
  } catch (error) {
    return failed(error)
  }
}

/** Reads everything again from Playerok. */
export async function POST(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  try {
    return NextResponse.json(await syncOwnOffers())
  } catch (error) {
    return failed(error)
  }
}
