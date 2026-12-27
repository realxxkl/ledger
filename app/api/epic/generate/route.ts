import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { createEpicAuthLink, EpicAuthLinkError } from "@/lib/epic-auth-link"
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

const NON_TERMINAL_PRIORITY = sql`CASE WHEN LOWER(COALESCE(${entries.orderStatus}, '')) NOT IN ('completed', 'delivered', 'fulfilled', 'refunded', 'cancelled') THEN 1 ELSE 0 END`

async function resolveLedgerOrderId(body: Record<string, unknown>): Promise<number | null> {
  const numericOrderId = Number(body.orderId)
  if (Number.isInteger(numericOrderId) && numericOrderId > 0) {
    return numericOrderId
  }

  await ensureOrderTrackingSchema()

  const rawExternalOrderId =
    typeof body.externalOrderId === "string" && body.externalOrderId.trim()
      ? body.externalOrderId.trim()
      : typeof body.dealId === "string" && body.dealId.trim()
        ? body.dealId.trim()
        : null
  const requestedPlatform =
    typeof body.platform === "string" ? body.platform.trim().toLowerCase() : ""
  const normalizedGbId =
    rawExternalOrderId &&
    (requestedPlatform === "gameboost" || /^gb:/i.test(rawExternalOrderId))
      ? formatGameboostExternalOrderId(normalizeGameboostOrderId(rawExternalOrderId))
      : ""
  const normalizedU7Id = rawExternalOrderId ? normalizeU7buyOrderId(rawExternalOrderId) : null
  const externalOrderId = rawExternalOrderId

  if (externalOrderId) {
    const byDealRows = await db
      .select({ id: entries.id })
      .from(entries)
      .where(
        sql`LOWER(${entries.externalOrderId}) = LOWER(${externalOrderId}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${externalOrderId}) OR (${normalizedGbId} <> '' AND (LOWER(${entries.externalOrderId}) = LOWER(${normalizedGbId}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${normalizedGbId}))) OR (${normalizedU7Id || ""} <> '' AND (LOWER(${entries.externalOrderId}) = LOWER(${normalizedU7Id || ""}) OR LOWER(${entries.u7buyOrderId}) = LOWER(${normalizedU7Id || ""})))`,
      )
      .orderBy(
        desc(
          sql`CASE WHEN LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${externalOrderId}) THEN 2 WHEN (${normalizedGbId} <> '' AND LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${normalizedGbId})) THEN 1 ELSE 0 END`,
        ),
        desc(entries.createdAt),
      )
      .limit(1)

    if (byDealRows[0]?.id) {
      return byDealRows[0].id
    }
  }

  const cleanChatId = sanitizePlatformChatId(typeof body.chatId === "string" ? body.chatId : null)
  if (cleanChatId) {
    const byChatRows = await db
      .select({ id: entries.id })
      .from(entries)
      .where(sql`LOWER(${entries.chatId}) = LOWER(${cleanChatId})`)
      .orderBy(desc(NON_TERMINAL_PRIORITY), desc(entries.createdAt))
      .limit(1)

    if (byChatRows[0]?.id) {
      return byChatRows[0].id
    }
  }

  const buyerUsername =
    typeof body.buyerUsername === "string" && body.buyerUsername.trim()
      ? body.buyerUsername.trim()
      : null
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
    const byBuyerRows = await db
      .select({ id: entries.id })
      .from(entries)
      .where(
        and(
          platformFilter,
          sql`LOWER(${entries.buyerUsername}) = LOWER(${buyerUsername})`,
        ),
      )
      .orderBy(desc(NON_TERMINAL_PRIORITY), desc(entries.createdAt))
      .limit(1)

    if (byBuyerRows[0]?.id) {
      return byBuyerRows[0].id
    }
  }

  return null
}

export async function POST(request: NextRequest) {
  try {
    const reqHeaders = request.headers
    const session = await auth.api.getSession({ headers: reqHeaders })
    const webhookSecret = reqHeaders.get("x-webhook-secret")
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
        ? (rawBody as Record<string, unknown>)
        : {}

    const resolvedOrderId = await resolveLedgerOrderId(body)
    if (!resolvedOrderId) {
      return NextResponse.json(
        { error: "No matching Ledger order found for this buyer/deal. Sync orders first." },
        { status: 404 },
      )
    }

    const rawIncomingBuyer =
      typeof body.buyerUsername === "string" ? body.buyerUsername.trim() : ""
    const incomingBuyer =
      rawIncomingBuyer && rawIncomingBuyer.toLowerCase() !== "buyer" ? rawIncomingBuyer : ""
    const incomingChatId = sanitizePlatformChatId(typeof body.chatId === "string" ? body.chatId : null)
    if (incomingBuyer || incomingChatId) {
      try {
        const [current] = await db
          .select({ buyerUsername: entries.buyerUsername, chatId: entries.chatId })
          .from(entries)
          .where(eq(entries.id, resolvedOrderId))
          .limit(1)
        if (current) {
          const patch: { buyerUsername?: string; chatId?: string } = {}
          if (incomingBuyer && !current.buyerUsername?.trim()) {
            patch.buyerUsername = incomingBuyer
          }
          if (incomingChatId && !sanitizePlatformChatId(current.chatId)) {
            patch.chatId = incomingChatId
          }
          if (Object.keys(patch).length > 0) {
            await db.update(entries).set(patch).where(eq(entries.id, resolvedOrderId))
          }
        }
      } catch {
        // Non-critical metadata backfill must never block Epic auth link generation.
      }
    }

    const deviceData = await createEpicAuthLink(resolvedOrderId)
    return NextResponse.json({ ...deviceData, orderId: resolvedOrderId })
  } catch (error) {
    console.error("[v0] Epic generate auth link failed:", error)
    if (error instanceof EpicAuthLinkError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    return NextResponse.json({ error: "Unable to generate Epic auth link" }, { status: 500 })
  }
}
