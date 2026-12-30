import { getRubPerUsd } from "@/lib/exchange-rate"
import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { desc, eq, sql } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries, presets } from "@/lib/db/schema"
import { parseVbucksAmount } from "@/lib/bot-status"
import {
  PLAYEROK_FEE_PERCENT,
  findMatchingPreset,
  getPresetCost,
  mergePlayerokOrderUpdate,
  normalizeItemTitle,
  sanitizeUuid,
  type ExistingPlayerokEntry,
} from "@/lib/playerok-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-webhook-secret",
}

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: corsHeaders })
}

const EXISTING_ENTRY_SELECTION = {
  id: entries.id,
  externalOrderId: entries.externalOrderId,
  service: entries.service,
  orderStatus: entries.orderStatus,
  orderAmount: entries.orderAmount,
  orderCost: entries.orderCost,
  orderFee: entries.orderFee,
  earned: entries.earned,
  paid: entries.paid,
  feeAmt: entries.feeAmt,
  profit: entries.profit,
  vbucksAmount: entries.vbucksAmount,
  buyerUsername: entries.buyerUsername,
  chatId: entries.chatId,
  waitingSince: entries.waitingSince,
  date: entries.date,
  originalCurrency: entries.originalCurrency,
  exchangeRate: entries.exchangeRate,
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}

export async function POST(request: NextRequest) {
  try {
    if (!isInternalRequest(request) && process.env.WEBHOOK_SECRET && request.headers.get("x-webhook-secret") !== process.env.WEBHOOK_SECRET) {
      return jsonResponse({ error: "Unauthorized" }, 401)
    }

    let body: Record<string, unknown>
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: "Invalid JSON payload" }, 400)
    }

    const orderId = typeof body.orderId === "string" ? body.orderId.trim() : ""
    const itemTitle = typeof body.itemTitle === "string" ? body.itemTitle.trim() : ""
    const buyerUsername = typeof body.buyerUsername === "string" ? body.buyerUsername.trim() : ""
    const chatId = sanitizeUuid(typeof body.chatId === "string" ? body.chatId : null)
    const status = typeof body.status === "string" ? body.status.toUpperCase() : ""
    const isRefunded = [
      "REFUNDED",
      "REFUND",
      "ROLLED_BACK",
      "ROLLEDBACK",
      "ROLLED-BACK",
      "CANCELLED",
      "CANCELED",
      "DISPUTE_REFUNDED",
      "VOID",
    ].includes(status)
    const price = Number(body.price)
    const currency = typeof body.currency === "string" ? body.currency.toUpperCase() : "USD"
    const timestampValue = typeof body.timestamp === "string" ? body.timestamp : ""
    const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(timestampValue)
      ? new Date(timestampValue)
      : null

    if (isRefunded && orderId && (!itemTitle || !Number.isFinite(price) || !timestamp || Number.isNaN(timestamp.getTime()))) {
      await ensureOrderTrackingSchema()
      const existing = await db
        .select({ id: entries.id, source: entries.source, platform: entries.platform })
        .from(entries)
        .where(
          sql`LOWER(${entries.externalOrderId}) = LOWER(${orderId}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${orderId})`,
        )
        .limit(1)
      const entry = existing[0]
      if (!entry || (entry.source !== "playerok" && entry.platform !== "PO")) {
        return jsonResponse({ error: "Playerok order is not in the ledger yet", orderId }, 404)
      }

      await db
        .update(entries)
        .set({
          orderStatus: "Refunded",
          earned: "0",
          paid: "0",
          feeAmt: "0",
          profit: "0",
        })
        .where(eq(entries.id, entry.id))
      return jsonResponse({ success: true, orderId, alreadyLogged: true, statusUpdated: true })
    }

    const isConfirmed = status === "CONFIRMED" || status === "COMPLETED"

    if (
      !orderId ||
      !itemTitle ||
      ![
        "PAID",
        "IN_PROGRESS",
        "PENDING",
        "SENT",
        "CONFIRMED",
        "COMPLETED",
        "REFUNDED",
        "REFUND",
        "ROLLED_BACK",
        "ROLLEDBACK",
        "ROLLED-BACK",
        "CANCELLED",
        "CANCELED",
      ].includes(status) ||
      !["USD", "RUB"].includes(currency) ||
      !Number.isFinite(price) ||
      price < 0 ||
      !timestamp ||
      Number.isNaN(timestamp.getTime())
    ) {
      return jsonResponse({ error: "Invalid Playerok order payload" }, 400)
    }

    await ensureOrderTrackingSchema()
    const rubPerUsd = await getRubPerUsd()
    const ledgerAmount = currency === "RUB" ? (price / rubPerUsd).toFixed(2) : String(price)
    const incomingAmountUsd = Number(ledgerAmount)
    const savedPresets = await db.select({ name: presets.name, cost: presets.cost }).from(presets)
    const normalizedTitle = normalizeItemTitle(itemTitle)
    const matchedPreset = findMatchingPreset(normalizedTitle, savedPresets)
    const orderCost = getPresetCost(matchedPreset)
    const orderFee = ((incomingAmountUsd * PLAYEROK_FEE_PERCENT) / 100).toFixed(2)
    if (!matchedPreset) {
      console.warn(`[Playerok] No service cost preset matched order ${orderId}: ${itemTitle}`)
    }

    const existing = await db
      .select(EXISTING_ENTRY_SELECTION)
      .from(entries)
      .where(
        sql`LOWER(${entries.externalOrderId}) = LOWER(${orderId}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${orderId})`,
      )
      .orderBy(desc(sql`CASE WHEN LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${orderId}) THEN 1 ELSE 0 END`))
      .limit(1)

    let existingRow: (ExistingPlayerokEntry & { id: number; externalOrderId: string | null }) | undefined = existing[0]
    let alreadyLogged = Boolean(existingRow?.id)

    if (!existingRow && isConfirmed) {
      return jsonResponse({
        success: true,
        orderId,
        alreadyLogged: false,
        skipped: true,
        reason: "Confirmed deal not in ledger",
      })
    }

    if (!existingRow) {
      const inserted = await db
        .insert(entries)
        .values({
          service: normalizedTitle,
          platform: "PO",
          date: timestamp.toISOString().slice(0, 10),
          earned: "0",
          feePercent: String(PLAYEROK_FEE_PERCENT),
          feeAmt: "0",
          paid: "0",
          profit: "0",
          orderStatus: isRefunded ? "Refunded" : "New Order Received",
          orderAmount: ledgerAmount,
          orderCost,
          orderFee,
          externalOrderId: orderId,
          source: "playerok",
          buyerUsername: buyerUsername || null,
          chatId,
          waitingSince: timestamp.toISOString(),
          vbucksAmount: parseVbucksAmount(normalizedTitle) ?? parseVbucksAmount(itemTitle),
          originalCurrency: currency === "RUB" ? "RUB" : null,
          exchangeRate: currency === "RUB" ? String(rubPerUsd) : null,
        })
        .onConflictDoNothing({ target: entries.externalOrderId })
        .returning({ id: entries.id })

      const insertedId = inserted[0]?.id
      if (!insertedId) {
        const conflict = await db
          .select(EXISTING_ENTRY_SELECTION)
          .from(entries)
          .where(sql`LOWER(${entries.externalOrderId}) = LOWER(${orderId})`)
          .limit(1)
        existingRow = conflict[0]
        alreadyLogged = Boolean(existingRow?.id)
      }
    }

    if (alreadyLogged && existingRow) {
      const merged = mergePlayerokOrderUpdate({
        existing: existingRow,
        incomingTitle: itemTitle,
        incomingAmountUsd: Number.isFinite(incomingAmountUsd) ? incomingAmountUsd : 0,
        incomingBuyerUsername: buyerUsername || null,
        incomingChatId: chatId,
        incomingDate: timestamp.toISOString().slice(0, 10),
        incomingWaitingSince: timestamp.toISOString(),
        incomingCurrency: currency,
        incomingExchangeRate: currency === "RUB" ? String(rubPerUsd) : null,
        savedPresets,
        isRefunded,
      })

      const updatePayload = !existingRow.externalOrderId?.trim()
        ? { ...merged.updates, externalOrderId: orderId }
        : merged.updates

      await db.update(entries).set(updatePayload).where(eq(entries.id, existingRow.id))
      return jsonResponse({
        success: true,
        orderId,
        alreadyLogged: true,
        repaired: merged.repaired,
        costPresetMatched: Boolean(matchedPreset),
      })
    }

    return jsonResponse({
      success: true,
      orderId,
      alreadyLogged: false,
      costPresetMatched: Boolean(matchedPreset),
    })
  } catch (error) {
    console.error("[Playerok] Order webhook failed:", error)
    return jsonResponse({ error: "Playerok webhook processing failed" }, 500)
  }
}
