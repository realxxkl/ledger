import { NextRequest, NextResponse } from "next/server"
import { headers } from "next/headers"
import { auth } from "@/lib/auth"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { getEpicSession, hasUsableEpicSession } from "@/lib/epic-sessions"
import { EpicRefreshError, refreshEpicSession } from "@/lib/epic-refresh"

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: await headers() })
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const { orderId } = await request.json()
    if (!Number.isInteger(Number(orderId))) return NextResponse.json({ error: "Missing order ID" }, { status: 400 })

    await ensureOrderTrackingSchema()
    const account = await getEpicSession(Number(orderId))
    if (!account || !hasUsableEpicSession(account)) {
      return NextResponse.json({ error: "No Epic session is stored for this order" }, { status: 404 })
    }

    const refreshed = await refreshEpicSession(Number(orderId), { force: true })
    return NextResponse.json({ ok: true, expiresIn: refreshed.expiresIn })
  } catch (error) {
    console.error("[v0] Epic refresh failed:", error)
    if (error instanceof EpicRefreshError && !error.isAuthFailure) {
      return NextResponse.json({ error: error.message }, { status: 502 })
    }
    return NextResponse.json({ error: "Epic refresh token was rejected; re-authentication is required" }, { status: 409 })
  }
}
