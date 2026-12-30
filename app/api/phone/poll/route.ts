import { NextRequest, NextResponse } from "next/server"
import { buildFortniteLoginLink } from "@/lib/bot-status"
import { createEpicExchangeCode } from "@/lib/epic-exchange"
import { authorizePhone, claimLink, finishLink, LINK_APP_VERSION, phoneCheckIn } from "@/lib/phone"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  if (!(await authorizePhone(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const on = request.nextUrl.searchParams.get("off") !== "1"
  const version = Math.min(1000, Math.max(1, Math.floor(Number(request.nextUrl.searchParams.get("v"))) || 1))
  const work = await phoneCheckIn(on, version)
  const wanted = on && version >= LINK_APP_VERSION ? await claimLink() : null
  if (!wanted) return NextResponse.json(work)
  try {
    const link = buildFortniteLoginLink(await createEpicExchangeCode(wanted.orderId))
    return NextResponse.json(
      { ...work, link, linkId: wanted.id, linkFor: (wanted.buyer ?? "").replace(/["\\\p{Cc}]/gu, "").slice(0, 60) },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    await finishLink(wanted.id, error instanceof Error ? error.message : "Epic did not give a login link.")
    return NextResponse.json(work)
  }
}
