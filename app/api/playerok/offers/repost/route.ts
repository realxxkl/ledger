import { NextRequest, NextResponse } from "next/server"
import { repostOffer, type RepostRequest } from "@/lib/playerok-offers"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null)

function readRequest(body: Record<string, unknown> | null): RepostRequest | string {
  if (!body || typeof body.key !== "string" || !UUID.test(body.key)) return "Invalid request"
  if (typeof body.itemId !== "string" || !UUID.test(body.itemId)) return "Invalid offer"
  const price = body.price
  if (typeof price !== "number" || !Number.isInteger(price) || price < 1 || price > 1_000_000) return "Enter a price in whole rubles"
  if (typeof body.keepInSale !== "boolean" || typeof body.stopOld !== "boolean") return "Invalid request"
  const name = body.name === undefined ? undefined : text(body.name, 200)
  if (name === null) return "Enter a title"
  const description = body.description === undefined ? undefined : text(body.description, 10_000)
  if (description === null) return "Enter a description"
  let boost: RepostRequest["boost"] = null
  if (body.boost) {
    const wanted = body.boost as Record<string, unknown>
    const type = text(wanted.type, 40)
    const boostName = text(wanted.name, 100)
    if (!type || !boostName || typeof wanted.price !== "number" || !(wanted.price >= 0)) return "Invalid boost"
    boost = { type, name: boostName, price: wanted.price }
  }
  return { key: body.key, itemId: body.itemId, price, name, description, keepInSale: body.keepInSale, stopOld: body.stopOld, boost }
}

export async function POST(request: NextRequest) {
  // Posting can spend the Playerok balance, so only the signed-in owner may do it.
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const wanted = readRequest(await request.json().catch(() => null))
  if (typeof wanted === "string") return NextResponse.json({ error: wanted }, { status: 400 })
  return NextResponse.json(await repostOffer(wanted))
}
