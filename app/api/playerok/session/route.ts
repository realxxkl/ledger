import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { desc, eq, ne } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { playerokSession } from "@/lib/db/schema"
import { isInvalidOrdersQuery } from "@/lib/playerok-deal-fetch"
import { normalizeCookieString } from "@/lib/playerok-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function isAuthorized(request: NextRequest, sessionUser: boolean) {
  const webhookSecret = request.headers.get("x-webhook-secret")
  return (
    sessionUser ||
    isInternalRequest(request) ||
    (Boolean(webhookSecret) &&
      Boolean(process.env.WEBHOOK_SECRET) &&
      webhookSecret === process.env.WEBHOOK_SECRET)
  )
}

export async function GET(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!isAuthorized(request, Boolean(session?.user))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    await ensureOrderTrackingSchema()
    const latest = await db
      .select({
        cookies: playerokSession.cookies,
        authCookies: playerokSession.authCookies,
        ordersQuery: playerokSession.ordersQuery,
        userAgent: playerokSession.userAgent,
        updatedAt: playerokSession.updatedAt,
      })
      .from(playerokSession)
      .orderBy(desc(playerokSession.updatedAt))
      .limit(1)

    return NextResponse.json({
      hasCookies: Boolean(latest[0]?.cookies),
      hasAuthCookies: Boolean(latest[0]?.authCookies),
      hasOrdersQuery: Boolean(latest[0]?.ordersQuery && !isInvalidOrdersQuery(latest[0].ordersQuery)),
      hasUserAgent: Boolean(latest[0]?.userAgent),
      updatedAt: latest[0]?.updatedAt || null,
    })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to get session status" },
      { status: 500 },
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!isAuthorized(request, Boolean(session?.user))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json()
    const rawCookies = typeof body.cookies === "string" ? body.cookies.trim() : ""
    const cookies = normalizeCookieString(rawCookies)
    if (!cookies) {
      return NextResponse.json({ error: "Cookies string is required" }, { status: 400 })
    }

    const rawAuthCookies = typeof body.authCookies === "string" ? body.authCookies.trim() : ""
    const incomingAuthCookies = rawAuthCookies ? normalizeCookieString(rawAuthCookies) : null
    const incomingOrdersQuery =
      typeof body.ordersQuery === "string" && body.ordersQuery.trim() ? body.ordersQuery.trim() : null
    const incomingOrdersVariables =
      typeof body.ordersVariables === "string" && body.ordersVariables.trim()
        ? body.ordersVariables.trim()
        : null
    const incomingUserAgent =
      typeof body.userAgent === "string" && body.userAgent.trim() ? body.userAgent.trim().slice(0, 512) : null

    await ensureOrderTrackingSchema()

    const existingRows = await db
      .select({
        id: playerokSession.id,
        authCookies: playerokSession.authCookies,
        ordersQuery: playerokSession.ordersQuery,
        ordersVariables: playerokSession.ordersVariables,
        userAgent: playerokSession.userAgent,
      })
      .from(playerokSession)
      .orderBy(desc(playerokSession.updatedAt))
      .limit(1)

    const existing = existingRows[0]
    const resolvedAuthCookies = incomingAuthCookies || existing?.authCookies || null
    const hasValidIncomingQuery = Boolean(incomingOrdersQuery && !isInvalidOrdersQuery(incomingOrdersQuery))
    const resolvedOrdersQuery = hasValidIncomingQuery
      ? incomingOrdersQuery
      : existing?.ordersQuery ?? null
    const resolvedOrdersVariables = hasValidIncomingQuery
      ? incomingOrdersVariables ?? existing?.ordersVariables ?? null
      : existing?.ordersVariables ?? null
    const resolvedUserAgent = incomingUserAgent || existing?.userAgent || null
    const now = new Date()

    const savedRows = existing
      ? await db
          .update(playerokSession)
          .set({
            cookies,
            authCookies: resolvedAuthCookies,
            ordersQuery: resolvedOrdersQuery,
            ordersVariables: resolvedOrdersVariables,
            userAgent: resolvedUserAgent,
            updatedAt: now,
          })
          .where(eq(playerokSession.id, existing.id))
          .returning({
            id: playerokSession.id,
            updatedAt: playerokSession.updatedAt,
            ordersQuery: playerokSession.ordersQuery,
            authCookies: playerokSession.authCookies,
          })
      : await db
          .insert(playerokSession)
          .values({
            cookies,
            authCookies: resolvedAuthCookies,
            ordersQuery: resolvedOrdersQuery,
            ordersVariables: resolvedOrdersVariables,
            userAgent: resolvedUserAgent,
            updatedAt: now,
          })
          .returning({
            id: playerokSession.id,
            updatedAt: playerokSession.updatedAt,
            ordersQuery: playerokSession.ordersQuery,
            authCookies: playerokSession.authCookies,
          })

    const saved = savedRows[0]
    if (existing && saved) {
      await db.delete(playerokSession).where(ne(playerokSession.id, existing.id))
    }

    return NextResponse.json({
      success: true,
      message: "Playerok session cookies updated successfully.",
      updatedAt: saved?.updatedAt,
      hasAuthCookies: Boolean(saved?.authCookies),
      hasOrdersQuery: Boolean(saved?.ordersQuery && !isInvalidOrdersQuery(saved.ordersQuery)),
    })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to update session cookies" },
      { status: 500 },
    )
  }
}
