import { NextRequest, NextResponse } from "next/server"
import { authorizePhone, finishShot } from "@/lib/phone"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const MAX_BYTES = 4_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/

export async function POST(request: NextRequest) {
  if (!(await authorizePhone(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const id = request.nextUrl.searchParams.get("id") ?? ""
  if (!UUID.test(id)) return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  const error = request.nextUrl.searchParams.get("error")
  if (error) return NextResponse.json({ ok: await finishShot(id, { error }) })
  const image = Buffer.from(await request.arrayBuffer())
  if (image[0] !== 0xff || image[1] !== 0xd8 || image.byteLength > MAX_BYTES) {
    return NextResponse.json({ error: "Invalid picture" }, { status: 400 })
  }
  return NextResponse.json({ ok: await finishShot(id, { image }) })
}
