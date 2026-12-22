import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import {
  formatGameboostExternalOrderId,
  GAMEBOOST_PLATFORM,
  GAMEBOOST_SOURCE,
} from "@/lib/gameboost-order-utils"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type ChatMappingInput = {
  orderId?: string | number
  dealId?: string | number
  chatId?: string
  conversationId?: string | number
  buyerUsername?: string
  buyerExternalId?: string
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = (await request.json().catch(() => null)) as {
      mappings?: ChatMappingInput[]
    } | null
    const mappings = Array.isArray(body?.mappings) ? body!.mappings : []
    if (mappings.length === 0) {
      return NextResponse.json({ ok: true, updated: 0 })
    }

    await ensureOrderTrackingSchema()
    let updated = 0

    for (const raw of mappings.slice(0, 100)) {
      const chatId = sanitizePlatformChatId(
        typeof raw.chatId === "string"
          ? raw.chatId
          : raw.conversationId !== undefined && raw.conversationId !== null
            ? String(raw.conversationId)
            : null,
      )
      if (!chatId) continue

      const rawOrderId = raw.orderId ?? raw.dealId
      const extId =
        rawOrderId !== undefined && rawOrderId !== null
          ? formatGameboostExternalOrderId(rawOrderId)
          : ""
      const buyerUsername =
        typeof raw.buyerUsername === "string" && raw.buyerUsername.trim()
          ? raw.buyerUsername.trim()
          : null
      const buyerExternalId =
        typeof raw.buyerExternalId === "string" && raw.buyerExternalId.trim()
          ? raw.buyerExternalId.trim()
          : null

      let targetId: number | null = null
      if (extId) {
        const rows = await db
          .select({ id: entries.id })
          .from(entries)
          .where(
            sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${extId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${extId})`,
          )
          .limit(1)
        targetId = rows[0]?.id ?? null
      }

      if (!targetId && buyerUsername) {
        const rows = await db
          .select({ id: entries.id })
          .from(entries)
          .where(
            and(
              or(eq(entries.source, GAMEBOOST_SOURCE), eq(entries.platform, GAMEBOOST_PLATFORM)),
              sql`LOWER(TRIM(COALESCE(${entries.buyerUsername}, ''))) = LOWER(${buyerUsername})`,
            ),
          )
          .orderBy(desc(entries.createdAt), desc(entries.id))
          .limit(1)
        targetId = rows[0]?.id ?? null
      }

      if (!targetId) continue

      await db
        .update(entries)
        .set({
          chatId,
          ...(buyerUsername ? { buyerUsername } : {}),
          ...(buyerExternalId ? { buyerExternalId } : {}),
        })
        .where(eq(entries.id, targetId))
      updated += 1
    }

    return NextResponse.json({ ok: true, updated })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/chats failed:", err)
    return NextResponse.json({ error: "Failed to save GameBoost chat mappings" }, { status: 500 })
  }
}
