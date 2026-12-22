import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { feeConfig, presets } from "@/lib/db/schema"
import { gameboostInertiaGet, getLatestGameboostSession } from "@/lib/gameboost-session"
import { upsertSingleGameboostOrder } from "@/app/api/orders/gameboost/route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  try {
    const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!sessionUser?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOrderTrackingSchema()
    const gbSession = await getLatestGameboostSession()
    if (!gbSession) {
      return NextResponse.json(
        { error: "No GameBoost session saved on Ledger. Open partner.gameboost.com and click [Sync GameBoost] in the extension." },
        { status: 400 },
      )
    }

    const res = await gameboostInertiaGet<{
      currencyOrders?: { data?: Array<Record<string, unknown>> }
      exchange_rates?: { eur_to_usd?: number | string }
    }>(gbSession, "/top-ups/orders?page=1&per_page=50&sort=-sold_at", {
      partialComponent: "dashboard/currencies/orders/index/page",
      partialData: "currencyOrders,exchange_rates",
      referer: "https://partner.gameboost.com/top-ups/orders",
    })

    if (!res.ok) {
      return NextResponse.json(
        { error: res.error || "Could not fetch GameBoost orders." },
        { status: res.authError ? 401 : 502 },
      )
    }

    const rows = Array.isArray(res.props?.currencyOrders?.data)
      ? res.props!.currencyOrders!.data
      : []
    const eurRateRaw = Number(res.props?.exchange_rates?.eur_to_usd)
    const eurToUsdRate =
      Number.isFinite(eurRateRaw) && eurRateRaw > 0 ? eurRateRaw : gbSession.eurToUsdRate

    const [savedPresets, savedFees] = await Promise.all([
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
    ])
    let created = 0
    let updated = 0
    let skipped = 0
    for (const row of rows) {
      if (!row || typeof row !== "object") continue
      const up = await upsertSingleGameboostOrder(row, savedPresets, eurToUsdRate, savedFees)
      if (up.status === "created") created += 1
      else if (up.status === "updated") updated += 1
      else skipped += 1
    }

    return NextResponse.json({
      ok: true,
      ordersFound: rows.length,
      created,
      updated,
      skipped,
    })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/sync-orders failed:", err)
    return NextResponse.json({ error: "Failed to sync GameBoost orders" }, { status: 500 })
  }
}
