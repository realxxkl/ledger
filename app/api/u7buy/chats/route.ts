import { NextRequest, NextResponse } from "next/server"
import { eq, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import {
  normalizeU7buyOrderId,
  sanitizePlatformChatId,
} from "@/lib/u7buy-order-utils"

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

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}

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
      return jsonResponse({ error: "Unauthorized" }, 401)
    }

    const body = (await request.json().catch(() => null)) as {
      mappings?: Array<{
        orderId?: string
        chatId?: string
        buyerUsername?: string
        buyerExternalId?: string
      }>
    } | null

    const mappings = Array.isArray(body?.mappings) ? body!.mappings : []
    if (mappings.length === 0) {
      return jsonResponse({ ok: true, updated: 0 })
    }

    await ensureOrderTrackingSchema()
    let updated = 0
    for (const item of mappings.slice(0, 100)) {
      const orderId = normalizeU7buyOrderId(item.orderId)
      const chatId = sanitizePlatformChatId(item.chatId)
      const buyerUsername = typeof item.buyerUsername === "string" ? item.buyerUsername.trim() : ""
      const buyerExternalId = typeof item.buyerExternalId === "string" ? item.buyerExternalId.trim() : ""
      if (!orderId || (!chatId && !buyerUsername && !buyerExternalId)) continue

      const rows = await db
        .select({
          id: entries.id,
          chatId: entries.chatId,
          buyerUsername: entries.buyerUsername,
          buyerExternalId: entries.buyerExternalId,
        })
        .from(entries)
        .where(
          sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${orderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${orderId})`,
        )
        .limit(1)
      const row = rows[0]
      if (!row) continue

      const patch: Partial<typeof entries.$inferInsert> = {}
      if (chatId && chatId !== row.chatId) patch.chatId = chatId
      if (buyerUsername && !row.buyerUsername?.trim()) patch.buyerUsername = buyerUsername
      if (buyerExternalId && !row.buyerExternalId?.trim()) patch.buyerExternalId = buyerExternalId
      if (Object.keys(patch).length > 0) {
        await db.update(entries).set(patch).where(eq(entries.id, row.id))
        updated += 1
      }
    }

    return jsonResponse({ ok: true, updated })
  } catch (err) {
    console.error("[U7BUY] POST /api/u7buy/chats failed:", err)
    return jsonResponse({ error: "Failed to save U7BUY chat mappings" }, 500)
  }
}
