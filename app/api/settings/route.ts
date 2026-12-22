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
      .select({
        nextOrderSort: botSettings.nextOrderSort,
        autoReceiptEnabled: botSettings.autoReceiptEnabled,
      })
      .from(botSettings)
      .where(eq(botSettings.id, 1))
      .limit(1)

    return NextResponse.json({
      nextOrderSort: normalizeOrderSort(rows[0]?.nextOrderSort),
      autoReceiptEnabled: rows[0]?.autoReceiptEnabled ?? true,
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

    const record = body as Record<string, unknown>
    const hasNextOrderSort = Object.prototype.hasOwnProperty.call(record, "nextOrderSort")
    const hasAutoReceiptEnabled = Object.prototype.hasOwnProperty.call(record, "autoReceiptEnabled")

    if (!hasNextOrderSort && !hasAutoReceiptEnabled) {
      return NextResponse.json(
        { error: "Provide nextOrderSort and/or autoReceiptEnabled to update." },
        { status: 400 },
      )
    }

    let nextOrderSort: string | undefined
    if (hasNextOrderSort) {
      if (!isOrderSortOption(record.nextOrderSort)) {
        return NextResponse.json(
          { error: `nextOrderSort must be one of: ${ORDER_SORT_OPTIONS.join(", ")}` },
          { status: 400 },
        )
      }
      nextOrderSort = record.nextOrderSort
    }

    let autoReceiptEnabled: boolean | undefined
    if (hasAutoReceiptEnabled) {
      if (typeof record.autoReceiptEnabled !== "boolean") {
        return NextResponse.json(
          { error: "autoReceiptEnabled must be a boolean." },
          { status: 400 },
        )
      }
      autoReceiptEnabled = record.autoReceiptEnabled
    }

    await ensureBotSchema()
    const now = new Date()
    const [saved] = await db
      .insert(botSettings)
      .values({
        id: 1,
        ...(nextOrderSort !== undefined ? { nextOrderSort } : {}),
        ...(autoReceiptEnabled !== undefined ? { autoReceiptEnabled } : {}),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: botSettings.id,
        set: {
          ...(nextOrderSort !== undefined ? { nextOrderSort } : {}),
          ...(autoReceiptEnabled !== undefined ? { autoReceiptEnabled } : {}),
          updatedAt: now,
        },
      })
      .returning({
        nextOrderSort: botSettings.nextOrderSort,
        autoReceiptEnabled: botSettings.autoReceiptEnabled,
      })

    return NextResponse.json({
      nextOrderSort: normalizeOrderSort(saved?.nextOrderSort),
      autoReceiptEnabled: saved?.autoReceiptEnabled ?? true,
    })
  } catch (err) {
    console.error("[Ledger] PATCH /api/settings failed:", err)
    return NextResponse.json({ error: "Failed to save settings" }, { status: 500 })
  }
}
