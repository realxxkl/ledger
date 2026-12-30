import { NextRequest, NextResponse } from "next/server"
import { setOrderBoosted } from "@/lib/playerok-order-boost"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 30

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const id = Number((await params).id)
  const body = (await request.json().catch(() => null)) as { boosted?: unknown } | null
  if (!Number.isInteger(id) || id <= 0 || typeof body?.boosted !== "boolean") return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  if (!(await setOrderBoosted(id, body.boosted))) return NextResponse.json({ error: "This is not a Playerok order." }, { status: 404 })
  return NextResponse.json({ ok: true })
}
