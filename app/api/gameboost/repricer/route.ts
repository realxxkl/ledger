import { NextRequest, NextResponse } from "next/server"
import {
  allowRepricerDrop,
  getRepricerView,
  RepricerInputError,
  runRepricer,
  saveRepricerOffer,
  saveRepricerSettings,
} from "@/lib/gameboost-repricer"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function GET(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  return NextResponse.json(await getRepricerView())
}

export async function POST(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>
  try {
    switch (body.action) {
      case "settings":
        await saveRepricerSettings(body)
        break
      case "offer":
        await saveRepricerOffer(body)
        break
      case "allowDrop":
        await allowRepricerDrop(String(body.offerId ?? ""))
        await runRepricer("auto")
        break
      case "check": {
        const result = await runRepricer("manual")
        if (!result.ran) return NextResponse.json({ error: result.error }, { status: 409 })
        break
      }
      case "tick":
        // An open dashboard keeps prices up to date too, for when the PC is off.
        await runRepricer("auto")
        break
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 })
    }
    return NextResponse.json(await getRepricerView())
  } catch (error) {
    if (error instanceof RepricerInputError) return NextResponse.json({ error: error.message }, { status: 400 })
    console.error("[Repricer] request failed:", error)
    return NextResponse.json({ error: "That did not work. Try again." }, { status: 500 })
  }
}
