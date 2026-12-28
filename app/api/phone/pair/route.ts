import { NextRequest, NextResponse } from "next/server"
import { ensurePhoneSchema, redeemPairCode } from "@/lib/phone"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { code?: unknown; name?: unknown } | null
  if (typeof body?.code !== "string" || body.code.length > 40) {
    return NextResponse.json({ error: "Enter the code from the Ledger." }, { status: 400 })
  }
  await ensurePhoneSchema()
  const token = await redeemPairCode(body.code, typeof body.name === "string" ? body.name : "")
  if (!token) return NextResponse.json({ error: "That code is wrong or has expired. Make a new one on the Live page." }, { status: 403 })
  return NextResponse.json({ token })
}
