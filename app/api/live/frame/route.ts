import { NextRequest, NextResponse } from "next/server"
import { pool } from "@/lib/db"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const jobId = Number(request.nextUrl.searchParams.get("job"))
  const after = Number(request.nextUrl.searchParams.get("after")) || 0
  const { rows } = await pool.query("SELECT image, seq FROM live_frames WHERE job_id = $1 AND seq > $2", [jobId || 0, after])
  if (!rows[0]) return new NextResponse(null, { status: 204 })
  return new NextResponse(new Uint8Array(rows[0].image as Buffer), {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Seq": String(rows[0].seq),
    },
  })
}
