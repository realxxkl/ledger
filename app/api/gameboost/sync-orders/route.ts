import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { feeConfig, presets } from "@/lib/db/schema"
import {
  fetchGameboostV2Conversations,
  fetchGameboostV2CurrencyOrders,
  fetchGameboostV2CurrencySalePayments,
  getGameboostApiKey,
  normalizeGameboostV2OrderForLedger,
  type GameboostV2CurrencyOrder,
} from "@/lib/gameboost-api"
import { normalizeGameboostOrderId } from "@/lib/gameboost-order-utils"
import { parseGameboostOrderRef } from "@/lib/gameboost-order-ref"
import { gameboostInertiaGet, getLatestGameboostSession } from "@/lib/gameboost-session"
import { isAutoGreetingEnabled } from "@/lib/marketplace-greeting"
import { upsertSingleGameboostOrder } from "@/app/api/orders/gameboost/route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The first item sync must not backfill old finished sales that may already be logged by hand.
const FINISHED_ITEM_ORDER_IMPORT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export async function POST(request: NextRequest) {
  try {
    const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = isInternalRequest(request) || Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!sessionUser?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOrderTrackingSchema()
    const body = (await request.json().catch(() => null)) as {
      orders?: unknown
      eurToUsdRate?: number | string | null
    } | null

    const [gbSession, apiKeyInfo, savedPresets, savedFees, autoGreetingEnabled] = await Promise.all([
      getLatestGameboostSession(),
      getGameboostApiKey(),
      db.select({ name: presets.name, cost: presets.cost }).from(presets),
      db.select().from(feeConfig),
      isAutoGreetingEnabled(),
    ])

    let eurToUsdRate: number | null = gbSession?.eurToUsdRate ?? null
    let created = 0
    let updated = 0
    let skipped = 0
    let ordersFound = 0
    let itemOrdersError: string | null = null

    if (body && Array.isArray(body.orders)) {
      const rows = body.orders.filter(
        (row): row is Record<string, unknown> => Boolean(row && typeof row === "object" && !Array.isArray(row)),
      )
      const bodyRate = Number(body.eurToUsdRate)
      if (Number.isFinite(bodyRate) && bodyRate > 0) {
        eurToUsdRate = bodyRate
      }
      ordersFound = rows.length
      for (const row of rows) {
        const up = await upsertSingleGameboostOrder(row, savedPresets, eurToUsdRate, savedFees, {
          gbSession,
          apiKey: apiKeyInfo?.key ?? null,
          autoGreetingEnabled,
        })
        if (up.status === "created") created += 1
        else if (up.status === "updated") updated += 1
        else skipped += 1
      }
    } else if (apiKeyInfo) {
      const [
        inDeliveryRes,
        pendingRes,
        recentRes,
        paymentsRes,
        convsRes,
        itemInDeliveryRes,
        itemPendingRes,
        itemRecentRes,
        itemPaymentsRes,
      ] = await Promise.all([
        fetchGameboostV2CurrencyOrders(apiKeyInfo.key, { status: "in_delivery", perPage: 50, sort: "-created_at" }),
        fetchGameboostV2CurrencyOrders(apiKeyInfo.key, { status: "pending", perPage: 50, sort: "-created_at" }),
        fetchGameboostV2CurrencyOrders(apiKeyInfo.key, { perPage: 50, sort: "-created_at" }),
        fetchGameboostV2CurrencySalePayments(apiKeyInfo.key, { perPage: 50 }),
        fetchGameboostV2Conversations(apiKeyInfo.key, { limit: 50 }),
        fetchGameboostV2CurrencyOrders(apiKeyInfo.key, { kind: "item", status: "in_delivery", perPage: 50, sort: "-created_at" }),
        fetchGameboostV2CurrencyOrders(apiKeyInfo.key, { kind: "item", status: "pending", perPage: 50, sort: "-created_at" }),
        fetchGameboostV2CurrencyOrders(apiKeyInfo.key, { kind: "item", perPage: 50, sort: "-created_at" }),
        fetchGameboostV2CurrencySalePayments(apiKeyInfo.key, { kind: "item", perPage: 50 }),
      ])
      // An item failure must not block currency orders, but it has to be visible.
      for (const res of [itemInDeliveryRes, itemPendingRes, itemRecentRes]) {
        if (!res.ok) itemOrdersError = res.error || "Could not fetch GameBoost item orders."
      }

      const firstErr = !inDeliveryRes.ok
        ? inDeliveryRes
        : !pendingRes.ok
          ? pendingRes
          : !recentRes.ok
            ? recentRes
            : null
      if (firstErr && !inDeliveryRes.ok && !pendingRes.ok && !recentRes.ok) {
        return NextResponse.json(
          { error: firstErr.error || "Could not fetch GameBoost v2 orders." },
          { status: firstErr.status === 401 || firstErr.status === 403 ? firstErr.status : 502 },
        )
      }

      const byOrderId = new Map<string, GameboostV2CurrencyOrder>()
      for (const batch of [
        inDeliveryRes,
        pendingRes,
        recentRes,
        itemInDeliveryRes,
        itemPendingRes,
        itemRecentRes,
      ]) {
        if (!batch.ok) continue
        for (const ord of batch.orders) {
          const cleanId = normalizeGameboostOrderId(ord.id)
          if (cleanId && !byOrderId.has(cleanId)) {
            byOrderId.set(cleanId, ord)
          }
        }
      }

      const paymentsByOrderId = new Map([
        ...(paymentsRes.ok ? paymentsRes.paymentsByOrderId : []),
        ...(itemPaymentsRes.ok ? itemPaymentsRes.paymentsByOrderId : []),
      ])
      const conversationsByOrderId = convsRes.ok ? convsRes.conversationsByOrderId : new Map()

      ordersFound = byOrderId.size
      for (const [cleanId, ord] of byOrderId.entries()) {
        const v2Normalized = normalizeGameboostV2OrderForLedger(ord, {
          payment: paymentsByOrderId.get(cleanId) ?? null,
          conversationId: conversationsByOrderId.get(cleanId) ?? null,
          eurToUsdRate,
        })
        if (!v2Normalized) {
          skipped += 1
          continue
        }
        const up = await upsertSingleGameboostOrder(
          ord as Record<string, unknown>,
          savedPresets,
          eurToUsdRate,
          savedFees,
          {
            v2Normalized,
            gbSession,
            apiKey: apiKeyInfo.key,
            autoGreetingEnabled,
            ...(parseGameboostOrderRef(cleanId).kind === "item"
              ? { skipNewFinishedBeforeMs: Date.now() - FINISHED_ITEM_ORDER_IMPORT_WINDOW_MS }
              : {}),
          },
        )
        if (up.status === "created") created += 1
        else if (up.status === "updated") updated += 1
        else skipped += 1
      }
    } else {
      if (!gbSession) {
        return NextResponse.json(
          {
            error:
              "No GameBoost v2 API key or session saved on Ledger. Add your API key in Settings -> GameBoost API or click [Sync GameBoost] in the extension.",
          },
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
      eurToUsdRate =
        Number.isFinite(eurRateRaw) && eurRateRaw > 0 ? eurRateRaw : gbSession.eurToUsdRate
      ordersFound = rows.length

      for (const row of rows) {
        if (!row || typeof row !== "object") continue
        const up = await upsertSingleGameboostOrder(row, savedPresets, eurToUsdRate, savedFees, {
          gbSession,
          apiKey: null,
          autoGreetingEnabled,
        })
        if (up.status === "created") created += 1
        else if (up.status === "updated") updated += 1
        else skipped += 1
      }
    }

    return NextResponse.json({
      ok: true,
      ordersFound,
      created,
      updated,
      skipped,
      ...(itemOrdersError
        ? {
            itemOrdersError,
            message: `GameBoost sync finished, but item orders may be incomplete: ${itemOrdersError}`,
          }
        : {}),
    })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/sync-orders failed:", err)
    return NextResponse.json({ error: "Failed to sync GameBoost orders" }, { status: 500 })
  }
}
