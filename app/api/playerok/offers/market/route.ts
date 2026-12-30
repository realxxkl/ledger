import { NextRequest, NextResponse } from "next/server"
import { PlayerokOfferError, scanMarket } from "@/lib/playerok-offers"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/** Looks up the cheapest competitors for each of these V-Bucks amounts. */
export async function POST(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const body = (await request.json().catch(() => null)) as { amounts?: unknown } | null
  const amounts = Array.isArray(body?.amounts) ? [...new Set(body.amounts)].filter((value): value is number => Number.isInteger(value) && Number(value) >= 100 && Number(value) <= 1_000_000) : []
  if (!amounts.length || amounts.length > 40) return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  try {
    return NextResponse.json(await scanMarket(amounts))
  } catch (error) {
    if (error instanceof PlayerokOfferError) return NextResponse.json({ error: error.message, auth: Boolean(error.options.auth) }, { status: 502 })
    console.error("[Playerok] market:", error)
    return NextResponse.json({ error: "Could not read the market." }, { status: 500 })
  }
}
