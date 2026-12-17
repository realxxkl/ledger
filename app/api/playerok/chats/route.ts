import { NextRequest, NextResponse } from "next/server"
import { sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { sanitizeUuid } from "@/lib/playerok-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type ChatMapping = {
  buyerUsername?: string
  chatId: string
  dealId?: string
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )

    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json()
    const mappings = body?.mappings as ChatMapping[]
    if (!Array.isArray(mappings) || mappings.length === 0) {
      return NextResponse.json({ error: "Mappings array is required" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()

    let updatedCount = 0
    for (const m of mappings) {
      const chatId = sanitizeUuid(typeof m?.chatId === "string" ? m.chatId : null)
      if (!chatId) continue

      const rawBuyer = typeof m.buyerUsername === "string" ? m.buyerUsername.trim() : ""
      const buyerUsername =
        rawBuyer && rawBuyer.toLowerCase() !== "buyer" ? rawBuyer : ""
      const dealId = typeof m.dealId === "string" ? m.dealId.trim() : ""

      if (dealId) {
        await db
          .update(entries)
          .set({
            chatId,
            ...(buyerUsername
              ? {
                  buyerUsername: sql`COALESCE(NULLIF(TRIM(${entries.buyerUsername}), ''), ${buyerUsername})`,
                }
              : {}),
          })
          .where(sql`LOWER(${entries.externalOrderId}) = LOWER(${dealId})`)
        updatedCount += 1
      } else if (buyerUsername) {
        await db
          .update(entries)
          .set({ chatId })
          .where(sql`LOWER(${entries.buyerUsername}) = LOWER(${buyerUsername})`)
        await db
          .update(entries)
          .set({ buyerUsername })
          .where(
            sql`LOWER(${entries.chatId}) = LOWER(${chatId}) AND (${entries.buyerUsername} IS NULL OR TRIM(${entries.buyerUsername}) = '')`,
          )
        updatedCount += 1
      }
    }

    return NextResponse.json({
      success: true,
      processed: mappings.length,
      updated: updatedCount,
    })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to sync chat mappings" },
      { status: 500 },
    )
  }
}
