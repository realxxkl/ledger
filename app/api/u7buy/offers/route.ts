import { NextRequest, NextResponse } from "next/server"
import { desc, eq, inArray } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOffersSchema } from "@/lib/db/ensure-offers-schema"
import { offers } from "@/lib/db/schema"
import { getLatestU7buySession, u7buyApiFetch } from "@/lib/u7buy-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type U7buyOfferRow = {
  offerId?: string | number
  id?: string | number
  spuId?: string | number
  skuId?: string | number
  entityName?: string
  businessName?: string
  deliveryName?: string
  originalPrice?: string | number
  priceUsd?: string | number
  areaName?: string
  faceValue?: string
  inventory?: number | string
  onSale?: number
  lowestSellingPrice?: string | number
  updateTime?: string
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

function buildOfferTitle(row: U7buyOfferRow): string {
  const parts = [row.entityName, row.areaName, row.faceValue, row.deliveryName]
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter(Boolean)
  return parts.length > 0 ? parts.join(" · ") : `U7BUY Offer ${row.offerId ?? row.id ?? ""}`.trim()
}

export async function GET(request: NextRequest) {
  try {
    if (!(await isAuthorized(request))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOffersSchema()
    const shouldSync = request.nextUrl.searchParams.get("sync") === "1"
    let syncError: string | null = null
    let syncedCount = 0

    if (shouldSync) {
      const u7Session = await getLatestU7buySession()
      if (!u7Session) {
        return NextResponse.json(
          { error: "No U7BUY session saved on Ledger. Open u7buy.com and click [Sync U7BUY] in the extension first." },
          { status: 400 },
        )
      }

      const rows: U7buyOfferRow[] = []
      for (let page = 1; page <= 10; page++) {
        const res = await u7buyApiFetch<{ total?: number; rows?: U7buyOfferRow[] }>(
          u7Session,
          `/product/topUp/B2C/supplier/getPageList?pageNum=${page}&pageSize=100`,
          {
            method: "GET",
            referer: "https://www.u7buy.com/member/supply-management",
          },
        )

        if (!res.ok) {
          return NextResponse.json(
            { error: res.error || "Failed to fetch U7BUY offers." },
            { status: res.authError ? 401 : 502 },
          )
        }

        const pageRows = Array.isArray(res.data?.rows) ? res.data.rows : []
        rows.push(...pageRows)
        if (pageRows.length < 100 || rows.length >= Number(res.data?.total ?? 0)) break
      }
      const now = new Date()
      for (const row of rows) {
        const offerId = String(row.offerId ?? row.id ?? "").trim()
        if (!offerId) continue
        const externalOfferId = `u7buy:${offerId}`
        const isOnSale = Number(row.onSale) === 1
        const priceNum = Number(row.priceUsd ?? 0)
        const rawPriceNum = Number(row.originalPrice ?? row.priceUsd ?? 0)
        const lowestNum =
          row.lowestSellingPrice !== undefined && row.lowestSellingPrice !== null && String(row.lowestSellingPrice).trim() !== ""
            ? Number(row.lowestSellingPrice)
            : null
        const inventoryNum =
          row.inventory !== undefined && row.inventory !== null && String(row.inventory).trim() !== ""
            ? Math.max(0, Math.floor(Number(row.inventory)))
            : null

        const values = {
          externalOfferId,
          platform: "u7buy",
          currency: "USD",
          title: buildOfferTitle(row),
          description: [row.businessName, row.deliveryName].filter(Boolean).join(" · ") || null,
          imageUrl: null,
          price: Number.isFinite(priceNum) ? priceNum.toFixed(2) : "0.00",
          rawPrice: Number.isFinite(rawPriceNum) ? rawPriceNum.toFixed(2) : "0.00",
          lowestPrice: lowestNum !== null && Number.isFinite(lowestNum) ? lowestNum.toFixed(2) : null,
          inventory: inventoryNum !== null && Number.isFinite(inventoryNum) ? inventoryNum : null,
          skuId: row.skuId !== undefined && row.skuId !== null ? String(row.skuId).trim() : null,
          spuId: row.spuId !== undefined && row.spuId !== null ? String(row.spuId).trim() : null,
          deliveryType: typeof row.deliveryName === "string" ? row.deliveryName.trim() : null,
          categoryId: typeof row.businessName === "string" && row.businessName.trim() ? row.businessName.trim() : "Top Up",
          gameId: typeof row.entityName === "string" && row.entityName.trim() ? row.entityName.trim() : "Fortnite",
          status: isOnSale ? "APPROVED" : "PAUSED",
          keepInSale: isOnSale,
          onSale: isOnSale,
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
              lowestPrice: values.lowestPrice,
              inventory: values.inventory,
              skuId: values.skuId,
              spuId: values.spuId,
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
      .where(eq(offers.platform, "u7buy"))
      .orderBy(desc(offers.updatedAt), desc(offers.id))

    return NextResponse.json({
      offers: storedOffers,
      syncedCount,
      ...(syncError ? { syncError } : {}),
    })
  } catch (err) {
    console.error("[U7BUY] GET /api/u7buy/offers failed:", err)
    return NextResponse.json({ error: "Failed to load U7BUY offers" }, { status: 500 })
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

    const u7Session = await getLatestU7buySession()
    if (!u7Session) {
      return NextResponse.json(
        { error: "No U7BUY session saved on Ledger. Click [Sync U7BUY] in the extension first." },
        { status: 400 },
      )
    }

    const action = typeof body.action === "string" ? body.action.trim() : ""

    if (action === "onSale") {
      const rawIds = Array.isArray(body.offerIds) ? body.offerIds : []
      const offerIds = rawIds
        .map((id) => String(id ?? "").replace(/^u7buy:/i, "").trim())
        .filter(Boolean)
      const onSale = Number(body.onSale) === 1 ? 1 : 0
      if (offerIds.length === 0) {
        return NextResponse.json({ error: "Provide at least one offerId." }, { status: 400 })
      }

      const res = await u7buyApiFetch(u7Session, "/product/topUp/B2C/supplier/onSale", {
        method: "POST",
        body: JSON.stringify({ offerIds, onSale }),
        referer: "https://www.u7buy.com/member/supply-management",
      })
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || "U7BUY failed to update offer status." },
          { status: res.authError ? 401 : 502 },
        )
      }

      const externalIds = offerIds.map((id) => `u7buy:${id}`)
      const isOnSale = onSale === 1
      await db
        .update(offers)
        .set({
          onSale: isOnSale,
          keepInSale: isOnSale,
          status: isOnSale ? "APPROVED" : "PAUSED",
          syncStatus: "SYNCED",
          updatedAt: new Date(),
        })
        .where(inArray(offers.externalOfferId, externalIds))

      return NextResponse.json({ ok: true, offerIds, onSale })
    }

    if (action === "updateData") {
      const offerId = String(body.offerId ?? "").replace(/^u7buy:/i, "").trim()
      const skuId = String(body.skuId ?? "").trim()
      const priceUsdNum = Number(body.priceUsd)
      const inventoryNum = Math.max(0, Math.floor(Number(body.inventory)))
      const onSale = Number(body.onSale) === 1 ? 1 : 0

      if (!offerId || !skuId || !Number.isFinite(priceUsdNum) || priceUsdNum < 0 || !Number.isFinite(inventoryNum)) {
        return NextResponse.json(
          { error: "Invalid updateData fields (offerId, skuId, priceUsd, inventory required)." },
          { status: 400 },
        )
      }

      const priceUsd = priceUsdNum.toFixed(2)
      const res = await u7buyApiFetch(u7Session, "/product/topUp/B2C/supplier/updateData", {
        method: "POST",
        body: JSON.stringify({
          offerId,
          skuId,
          priceUsd,
          onSale,
          inventory: inventoryNum,
        }),
        referer: "https://www.u7buy.com/member/supply-management",
      })
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || "U7BUY failed to update offer data." },
          { status: res.authError ? 401 : 502 },
        )
      }

      const isOnSale = onSale === 1
      await db
        .update(offers)
        .set({
          price: priceUsd,
          inventory: inventoryNum,
          onSale: isOnSale,
          keepInSale: isOnSale,
          status: isOnSale ? "APPROVED" : "PAUSED",
          syncStatus: "SYNCED",
          updatedAt: new Date(),
        })
        .where(eq(offers.externalOfferId, `u7buy:${offerId}`))

      return NextResponse.json({ ok: true, offerId, priceUsd, inventory: inventoryNum, onSale })
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
  } catch (err) {
    console.error("[U7BUY] POST /api/u7buy/offers failed:", err)
    return NextResponse.json({ error: "Failed to update U7BUY offer" }, { status: 500 })
  }
}
