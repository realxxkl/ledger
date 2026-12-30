import { NextRequest, NextResponse } from "next/server"
import { authorizePhone, finishLink } from "@/lib/phone"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The phone reports that the login was opened or is showing as a notification, or why not. */
export async function POST(request: NextRequest) {
  if (!(await authorizePhone(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const id = request.nextUrl.searchParams.get("id") ?? ""
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id)) return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  await finishLink(id, request.nextUrl.searchParams.get("error"), request.nextUrl.searchParams.get("opened") === "1")
  return NextResponse.json({ ok: true })
}
