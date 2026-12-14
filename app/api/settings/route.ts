import { type NextRequest, NextResponse } from "next/server"
import { eq } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { botSettings } from "@/lib/db/schema"
import { ensureBotSchema } from "@/lib/db/ensure-bot-schema"
import { isOrderSortOption, normalizeOrderSort, ORDER_SORT_OPTIONS } from "@/lib/order-sort"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureBotSchema()
    const rows = await db
      .select({ nextOrderSort: botSettings.nextOrderSort })
      .from(botSettings)
      .where(eq(botSettings.id, 1))
      .limit(1)

    return NextResponse.json({
      nextOrderSort: normalizeOrderSort(rows[0]?.nextOrderSort),
    })
  } catch (err) {
    console.error("[Ledger] GET /api/settings failed:", err)
    return NextResponse.json({ error: "Failed to load settings" }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Settings object is required" }, { status: 400 })
    }

    const nextOrderSort = (body as Record<string, unknown>).nextOrderSort
    if (!isOrderSortOption(nextOrderSort)) {
      return NextResponse.json(
        { error: `nextOrderSort must be one of: ${ORDER_SORT_OPTIONS.join(", ")}` },
        { status: 400 },
      )
    }

    await ensureBotSchema()
    const now = new Date()
    await db
      .insert(botSettings)
      .values({
        id: 1,
        nextOrderSort,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: botSettings.id,
        set: {
          nextOrderSort,
          updatedAt: now,
        },
      })

    return NextResponse.json({ nextOrderSort })
  } catch (err) {
    console.error("[Ledger] PATCH /api/settings failed:", err)
    return NextResponse.json({ error: "Failed to save settings" }, { status: 500 })
  }
}
