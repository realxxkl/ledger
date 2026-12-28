import { NextRequest, NextResponse } from "next/server"
import { authorizePhone, phoneCheckIn } from "@/lib/phone"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  if (!(await authorizePhone(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  return NextResponse.json(await phoneCheckIn(request.nextUrl.searchParams.get("off") !== "1"))
}
