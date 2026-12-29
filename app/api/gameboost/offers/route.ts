import { NextRequest, NextResponse } from "next/server"
import { desc, eq, inArray } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOffersSchema } from "@/lib/db/ensure-offers-schema"
import { offers } from "@/lib/db/schema"
import { fetchGameboostV2OwnOffers, getGameboostApiKey, readGameboostOfferPrice } from "@/lib/gameboost-api"
import { readGameboostMoneyValue } from "@/lib/gameboost-order-utils"
import {
  gameboostApiMutate,
  gameboostInertiaGet,
  getLatestGameboostSession,
} from "@/lib/gameboost-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type GameboostOfferRow = {
  id?: number | string
  title?: string
  description?: string | null
  status?: string
  price?: unknown
  display_price?: unknown
  stock?: number | string
  is_best_offer?: boolean
  delivery_time?: { format?: string } | null
  delivery_method?: string | null
  game?: { id?: number | string; name?: string } | null
  currency_unit?: { name?: string; symbol?: string } | null
}

async function isAuthorized(request: NextRequest): Promise<boolean> {
  const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
  if (sessionUser?.user) return true
  const webhookSecret = request.headers.get("x-webhook-secret")
  return Boolean(
    webhookSecret &&
      process.env.WEBHOOK_SECRET &&
      webhookSecret === process.env.WEBHOOK_SECRET,
  )
}

function mapOfferStatus(rawStatus?: string): { dbStatus: string; onSale: boolean } {
  const s = (rawStatus ?? "").trim().toLowerCase()
  if (s === "listed") return { dbStatus: "APPROVED", onSale: true }
  if (s === "archived") return { dbStatus: "DELETED", onSale: false }
  return { dbStatus: "PAUSED", onSale: false }
}

export async function GET(request: NextRequest) {
  try {
    if (!(await isAuthorized(request))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOffersSchema()
    const shouldSync = request.nextUrl.searchParams.get("sync") === "1"
    const gbSession = await getLatestGameboostSession()
    let eurToUsdRate: number | null = gbSession?.eurToUsdRate ?? null
    let syncedCount = 0

    if (shouldSync) {
      // The official API needs no browser sign-in, so it goes first. The Partner session is the fallback.
      const apiKey = await getGameboostApiKey()
      const viaApi = apiKey ? await fetchGameboostV2OwnOffers(apiKey.key) : null
      let rows: GameboostOfferRow[] = viaApi?.ok
        ? viaApi.offers.flatMap((o) => {
            const eur = readGameboostOfferPrice(o, "eur")
            const usd = readGameboostOfferPrice(o, "usd")
            if (eur && usd && !(eurToUsdRate && eurToUsdRate > 0)) eurToUsdRate = usd / eur
            return eur === null
              ? []
              : [{
                  id: o.id,
                  title: o.title ?? undefined,
                  description: o.description,
                  status: o.status ?? undefined,
                  price: eur,
                  display_price: usd ?? undefined,
                  stock: o.stock ?? undefined,
                  delivery_time: o.delivery_time?.format ? { format: o.delivery_time.format } : null,
                  delivery_method: o.delivery_method,
                  game: o.game?.name ? { name: o.game.name } : null,
                }]
          })
        : []
      if (rows.length === 0) {
        if (!gbSession) {
          return NextResponse.json(
            {
              error:
                viaApi && !viaApi.ok
                  ? `GameBoost API: ${viaApi.error}`
                  : "No GameBoost session saved on Ledger. Open partner.gameboost.com and click [Sync GameBoost] first.",
            },
            { status: 400 },
          )
        }

        const res = await gameboostInertiaGet<{
          currencyOffers?: { data?: GameboostOfferRow[] }
          exchange_rates?: { eur_to_usd?: number | string }
        }>(gbSession, "/top-ups/offers?page=1&per_page=100", {
          partialComponent: "dashboard/currencies/offers/index/page",
          partialData: "currencyOffers,exchange_rates",
          referer: "https://partner.gameboost.com/top-ups/offers",
        })

        if (!res.ok) {
          return NextResponse.json(
            { error: res.error || "Failed to fetch GameBoost offers." },
            { status: res.authError ? 401 : 502 },
          )
        }

        const incomingRate = Number(res.props?.exchange_rates?.eur_to_usd)
        if (Number.isFinite(incomingRate) && incomingRate > 0) {
          eurToUsdRate = incomingRate
        }

        rows = Array.isArray(res.props?.currencyOffers?.data) ? res.props!.currencyOffers!.data : []
      }
      const now = new Date()

      for (const row of rows) {
        const offerId = row.id !== undefined && row.id !== null ? String(row.id).trim() : ""
        if (!offerId) continue
        const externalOfferId = `gb:${offerId}`
        const { dbStatus, onSale } = mapOfferStatus(row.status)
        const baseEur = readGameboostMoneyValue(row.price)
        const dispUsd = readGameboostMoneyValue(row.display_price)
        const eurPrice = baseEur.value > 0 ? baseEur.value : 0
        const usdPrice =
          dispUsd.value > 0
            ? dispUsd.value
            : eurPrice > 0 && eurToUsdRate && eurToUsdRate > 0
              ? eurPrice * eurToUsdRate
              : eurPrice
        const stockNum =
          row.stock !== undefined && row.stock !== null && String(row.stock).trim() !== ""
            ? Math.max(0, Math.floor(Number(row.stock)))
            : null

        const values = {
          externalOfferId,
          platform: "gameboost",
          currency: "USD",
          title: (typeof row.title === "string" && row.title.trim()) || `GameBoost Offer #${offerId}`,
          description: typeof row.description === "string" && row.description.trim() ? row.description.trim() : null,
          imageUrl: null,
          price: Number.isFinite(usdPrice) ? usdPrice.toFixed(2) : "0.00",
          rawPrice: Number.isFinite(eurPrice) ? eurPrice.toFixed(6) : "0.00",
          lowestPrice: null,
          inventory: stockNum !== null && Number.isFinite(stockNum) ? stockNum : null,
          skuId: null,
          spuId: null,
          deliveryType: row.delivery_time?.format || row.delivery_method || null,
          categoryId: "Top Up",
          gameId: row.game?.name?.trim() || "Fortnite",
          status: dbStatus,
          keepInSale: onSale,
          onSale,
          syncStatus: "SYNCED",
          lastSyncedAt: now,
          updatedAt: now,
        }

        await db
          .insert(offers)
          .values(values)
          .onConflictDoUpdate({
            target: offers.externalOfferId,
            set: {
              platform: values.platform,
              currency: values.currency,
              title: values.title,
              description: values.description,
              price: values.price,
              rawPrice: values.rawPrice,
              inventory: values.inventory,
              deliveryType: values.deliveryType,
              categoryId: values.categoryId,
              gameId: values.gameId,
              status: values.status,
              keepInSale: values.keepInSale,
              onSale: values.onSale,
              syncStatus: values.syncStatus,
              lastSyncedAt: values.lastSyncedAt,
              updatedAt: values.updatedAt,
            },
          })
        syncedCount += 1
      }
    }

    const storedOffers = await db
      .select()
      .from(offers)
      .where(eq(offers.platform, "gameboost"))
      .orderBy(desc(offers.updatedAt), desc(offers.id))

    return NextResponse.json({
      offers: storedOffers,
      eurToUsdRate,
      syncedCount,
    })
  } catch (err) {
    console.error("[GameBoost] GET /api/gameboost/offers failed:", err)
    return NextResponse.json({ error: "Failed to load GameBoost offers" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    if (!(await isAuthorized(request))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOffersSchema()
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body) {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    const gbSession = await getLatestGameboostSession()
    if (!gbSession) {
      return NextResponse.json(
        { error: "No GameBoost session saved on Ledger. Click [Sync GameBoost] in the extension first." },
        { status: 400 },
      )
    }

    const action = typeof body.action === "string" ? body.action.trim() : ""

    if (action === "list" || action === "unlist") {
      const rawIds = Array.isArray(body.offerIds) ? body.offerIds : []
      const numericIds = rawIds
        .map((id) => Number(String(id ?? "").replace(/^gb:/i, "").trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
      if (numericIds.length === 0) {
        return NextResponse.json({ error: "Provide at least one valid numeric offerId." }, { status: 400 })
      }

      const path =
        action === "list"
          ? "/currencies/offers/bulk-list"
          : "/currencies/offers/bulk-unlist"
      const payload =
        action === "list"
          ? { currencyOffers: numericIds, availability_confirmed: true }
          : { currencyOffers: numericIds }

      const res = await gameboostApiMutate(gbSession, path, {
        method: "POST",
        inertia: true,
        referer: "https://partner.gameboost.com/top-ups/offers",
        body: payload,
      })
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || "GameBoost failed to update offer status." },
          { status: res.authError ? 401 : 502 },
        )
      }

      const externalIds = numericIds.map((id) => `gb:${id}`)
      const isListed = action === "list"
      await db
        .update(offers)
        .set({
          onSale: isListed,
          keepInSale: isListed,
          status: isListed ? "APPROVED" : "PAUSED",
          syncStatus: "SYNCED",
          updatedAt: new Date(),
        })
        .where(inArray(offers.externalOfferId, externalIds))

      return NextResponse.json({ ok: true, offerIds: numericIds, onSale: isListed })
    }

    if (action === "edit") {
      const offerIdNum = Number(String(body.offerId ?? "").replace(/^gb:/i, "").trim())
      if (!Number.isInteger(offerIdNum) || offerIdNum <= 0) {
        return NextResponse.json({ error: "Invalid GameBoost offerId." }, { status: 400 })
      }

      const eurToUsd =
        Number(body.eurToUsdRate) > 0
          ? Number(body.eurToUsdRate)
          : gbSession.eurToUsdRate && gbSession.eurToUsdRate > 0
            ? gbSession.eurToUsdRate
            : null

      const explicitEur = Number(body.priceEur)
      const explicitUsd = Number(body.priceUsd)
      let priceEur: number
      let priceUsd: number
      if (Number.isFinite(explicitEur) && explicitEur > 0) {
        priceEur = Number(explicitEur.toFixed(6))
        priceUsd = Number((eurToUsd ? priceEur * eurToUsd : priceEur).toFixed(2))
      } else if (Number.isFinite(explicitUsd) && explicitUsd > 0 && eurToUsd) {
        priceUsd = Number(explicitUsd.toFixed(2))
        priceEur = Number((priceUsd / eurToUsd).toFixed(6))
      } else {
        return NextResponse.json(
          { error: "Provide a valid priceEur (or priceUsd with synced EUR/USD rate)." },
          { status: 400 },
        )
      }

      const stockNum = Math.max(0, Math.floor(Number(body.stock)))
      if (!Number.isFinite(stockNum)) {
        return NextResponse.json({ error: "Invalid stock quantity." }, { status: 400 })
      }

      const res = await gameboostApiMutate(gbSession, "/currencies/offers/bulk-edit", {
        method: "POST",
        inertia: true,
        referer: "https://partner.gameboost.com/top-ups/offers",
        body: {
          currencyOffers: [offerIdNum],
          price: priceEur,
          stock: stockNum,
        },
      })
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || "GameBoost failed to edit offer." },
          { status: res.authError ? 401 : 502 },
        )
      }

      await db
        .update(offers)
        .set({
          price: priceUsd.toFixed(2),
          rawPrice: priceEur.toFixed(6),
          inventory: stockNum,
          syncStatus: "SYNCED",
          updatedAt: new Date(),
        })
        .where(eq(offers.externalOfferId, `gb:${offerIdNum}`))

      return NextResponse.json({ ok: true, offerId: offerIdNum, priceUsd, priceEur, stock: stockNum })
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/offers failed:", err)
    return NextResponse.json({ error: "Failed to update GameBoost offer" }, { status: 500 })
  }
}
