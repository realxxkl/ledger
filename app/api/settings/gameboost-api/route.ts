import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import {
  deleteGameboostApiKey,
  getGameboostApiStatus,
  normalizeGameboostApiKey,
  saveGameboostApiKey,
  verifyGameboostApiKey,
} from "@/lib/gameboost-api"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    const status = await getGameboostApiStatus()
    return NextResponse.json(status)
  } catch (err) {
    console.error("[GameBoost API Settings] GET failed:", err)
    return NextResponse.json({ error: "Failed to load GameBoost API settings" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    let body: Record<string, unknown>
    try {
      const parsed = await request.json()
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
      }
      body = parsed as Record<string, unknown>
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    const rawKey = typeof body.apiKey === "string" ? body.apiKey : ""
    const cleanKey = normalizeGameboostApiKey(rawKey)
    if (!cleanKey) {
      return NextResponse.json({ error: "GameBoost v2 API key is required." }, { status: 400 })
    }

    let totalOrders: number | undefined
    if (body.skipVerify !== true) {
      const verify = await verifyGameboostApiKey(cleanKey)
      if (!verify.ok) {
        const statusCode =
          verify.status === 401 || verify.status === 403 ? verify.status : 502
        return NextResponse.json({ error: verify.error }, { status: statusCode })
      }
      totalOrders = verify.totalOrders
    }

    const saved = await saveGameboostApiKey(cleanKey)
    return NextResponse.json({
      ok: true,
      configured: true,
      source: "settings",
      hint: saved.hint,
      ...(totalOrders !== undefined ? { totalOrders } : {}),
    })
  } catch (err) {
    console.error("[GameBoost API Settings] POST failed:", err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save GameBoost API key" },
      { status: 500 },
    )
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    await deleteGameboostApiKey()
    const status = await getGameboostApiStatus()
    return NextResponse.json({ ok: true, ...status })
  } catch (err) {
    console.error("[GameBoost API Settings] DELETE failed:", err)
    return NextResponse.json({ error: "Failed to remove GameBoost API key" }, { status: 500 })
  }
}
