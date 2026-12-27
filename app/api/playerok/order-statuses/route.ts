import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { isFulfilledOrCompletedStatus, isTerminalOrderStatus } from "@/lib/bot-status"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import {
  normalizeU7buyOrderId,
  sanitizePlatformChatId,
} from "@/lib/u7buy-order-utils"
import {
  formatGameboostExternalOrderId,
  normalizeGameboostOrderId,
} from "@/lib/gameboost-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const MAX_BATCH_ITEMS = 200

const ENTRY_STATUS_SELECT = {
  id: entries.id,
  externalOrderId: entries.externalOrderId,
  chatId: entries.chatId,
  buyerUsername: entries.buyerUsername,
  orderStatus: entries.orderStatus,
}

type StatusLookupRow = {
  id: number
  externalOrderId: string | null
  chatId: string | null
  buyerUsername: string | null
  orderStatus: string | null
}

type StatusQueryItem = {
  key?: unknown
  orderId?: unknown
  dealId?: unknown
  chatId?: unknown
  buyerUsername?: unknown
  platform?: unknown
}

type OrderStatusResult = {
  key: string
  matched: boolean
  orderId: number | null
  dealId: string | null
  chatId: string | null
  buyerUsername: string | null
  orderStatus: string | null
  completed: boolean
}

function buildResultFromRows(key: string, rows: StatusLookupRow[]): OrderStatusResult {
  const activeRow = rows.find((row) => !isTerminalOrderStatus(row.orderStatus))
  if (activeRow) {
    return {
      key,
      matched: true,
      orderId: activeRow.id,
      dealId: activeRow.externalOrderId ?? null,
      chatId: activeRow.chatId ?? null,
      buyerUsername: activeRow.buyerUsername ?? null,
      orderStatus: activeRow.orderStatus ?? null,
      completed: false,
    }
  }

  const latest = rows[0]
  return {
    key,
    matched: true,
    orderId: latest.id,
    dealId: latest.externalOrderId ?? null,
    chatId: latest.chatId ?? null,
    buyerUsername: latest.buyerUsername ?? null,
    orderStatus: latest.orderStatus ?? null,
    completed: isFulfilledOrCompletedStatus(latest.orderStatus),
  }
}

function emptyResult(
  key: string,
  fallback: { orderId?: number | null; dealId?: string | null; chatId?: string | null; buyerUsername?: string | null },
): OrderStatusResult {
  return {
    key,
    matched: false,
    orderId: fallback.orderId ?? null,
    dealId: fallback.dealId ?? null,
    chatId: fallback.chatId ?? null,
    buyerUsername: fallback.buyerUsername ?? null,
    orderStatus: null,
    completed: false,
  }
}

async function resolveItemStatus(rawItem: StatusQueryItem): Promise<OrderStatusResult | null> {
  const key = typeof rawItem?.key === "string" ? rawItem.key.trim() : ""
  if (!key) return null

  const numericOrderId = Number(rawItem?.orderId)
  const hasOrderId = Number.isInteger(numericOrderId) && numericOrderId > 0
  const dealId =
    typeof rawItem?.dealId === "string" && rawItem.dealId.trim() ? rawItem.dealId.trim() : null
  const requestedPlatform =
    typeof rawItem?.platform === "string" ? rawItem.platform.trim().toLowerCase() : ""
  const normalizedGbId =
    dealId && (requestedPlatform === "gameboost" || /^gb:/i.test(dealId))
      ? formatGameboostExternalOrderId(normalizeGameboostOrderId(dealId))
      : ""
  const normalizedU7Id = dealId ? normalizeU7buyOrderId(dealId) : null
  const cleanChatId = sanitizePlatformChatId(typeof rawItem?.chatId === "string" ? rawItem.chatId : null)
  const rawBuyer =
    typeof rawItem?.buyerUsername === "string" ? rawItem.buyerUsername.trim() : ""
  const buyerUsername = rawBuyer && rawBuyer.toLowerCase() !== "buyer" ? rawBuyer : null

  if (hasOrderId) {
    const rows = await db
      .select(ENTRY_STATUS_SELECT)
      .from(entries)
      .where(eq(entries.id, numericOrderId))
      .limit(1)
    if (rows.length > 0) {
      return buildResultFromRows(key, rows)
    }
    return emptyResult(key, { orderId: numericOrderId, dealId, chatId: cleanChatId, buyerUsername })
  }

  if (dealId) {
    const rows = await db
      .select(ENTRY_STATUS_SELECT)
      .from(entries)
      .where(
        sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${dealId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${dealId}) OR (${normalizedGbId} <> '' AND (LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${normalizedGbId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${normalizedGbId}))) OR (${normalizedU7Id || ""} <> '' AND (LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${normalizedU7Id || ""}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${normalizedU7Id || ""})))`,
      )
      .orderBy(
        desc(
          sql`CASE WHEN LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${dealId}) THEN 2 WHEN (${normalizedGbId} <> '' AND LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${normalizedGbId})) THEN 1 ELSE 0 END`,
        ),
        desc(entries.createdAt),
        desc(entries.id),
      )
      .limit(1)
    if (rows.length > 0) {
      return buildResultFromRows(key, rows)
    }
    return emptyResult(key, { dealId, chatId: cleanChatId, buyerUsername })
  }

  if (cleanChatId) {
    const rows = await db
      .select(ENTRY_STATUS_SELECT)
      .from(entries)
      .where(sql`LOWER(COALESCE(${entries.chatId}, '')) = LOWER(${cleanChatId})`)
      .orderBy(desc(entries.createdAt), desc(entries.id))
      .limit(20)
    if (rows.length > 0) {
      return buildResultFromRows(key, rows)
    }
  }

  if (buyerUsername) {
    const platformFilter =
      requestedPlatform === "gameboost"
        ? or(eq(entries.source, "gameboost"), eq(entries.platform, "GameBoost"))
        : requestedPlatform === "u7buy"
          ? or(eq(entries.source, "u7buy"), eq(entries.platform, "U7Buy"))
          : requestedPlatform === "playerok"
            ? or(eq(entries.source, "playerok"), eq(entries.platform, "PO"))
            : or(
                eq(entries.source, "playerok"),
                eq(entries.platform, "PO"),
                eq(entries.source, "u7buy"),
                eq(entries.platform, "U7Buy"),
                eq(entries.source, "gameboost"),
                eq(entries.platform, "GameBoost"),
              )
    let rows = await db
      .select(ENTRY_STATUS_SELECT)
      .from(entries)
      .where(
        and(
          platformFilter,
          sql`LOWER(TRIM(COALESCE(${entries.buyerUsername}, ''))) = LOWER(${buyerUsername})`,
        ),
      )
      .orderBy(desc(entries.createdAt), desc(entries.id))
      .limit(20)

    if (rows.length === 0 && buyerUsername.includes("_")) {
      rows = await db
        .select(ENTRY_STATUS_SELECT)
        .from(entries)
        .where(
          and(
            platformFilter,
            sql`REPLACE(LOWER(TRIM(COALESCE(${entries.buyerUsername}, ''))), ' ', '_') = LOWER(${buyerUsername})`,
          ),
        )
        .orderBy(desc(entries.createdAt), desc(entries.id))
        .limit(20)
    }

    if (rows.length > 0) {
      return buildResultFromRows(key, rows)
    }
  }

  return emptyResult(key, { dealId, chatId: cleanChatId, buyerUsername })
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = isInternalRequest(request) || Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )

    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const rawBody: unknown = await request.json().catch(() => null)
    const body =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as { items?: unknown })
        : {}

    if (!Array.isArray(body.items)) {
      return NextResponse.json({ error: "items array is required" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()

    const results: OrderStatusResult[] = []
    for (const rawItem of body.items.slice(0, MAX_BATCH_ITEMS)) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue
      const resolved = await resolveItemStatus(rawItem as StatusQueryItem)
      if (resolved) {
        results.push(resolved)
      }
    }

    return NextResponse.json({ ok: true, results })
  } catch (error) {
    console.error("[Playerok] POST /api/playerok/order-statuses failed:", error)
    return NextResponse.json(
      { error: "Failed to check order statuses" },
      { status: 500 },
    )
  }
}
