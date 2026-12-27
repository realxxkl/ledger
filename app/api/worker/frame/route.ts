import { NextRequest, NextResponse } from "next/server"
import { pool } from "@/lib/db"
import { authorizeWorker } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const MAX_FRAME_BYTES = 1_500_000

export async function POST(request: NextRequest) {
  if (!(await authorizeWorker(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const jobId = Number(request.nextUrl.searchParams.get("job"))
  const image = Buffer.from(await request.arrayBuffer())
  const isJpeg = image[0] === 0xff && image[1] === 0xd8
  if (!Number.isInteger(jobId) || !isJpeg || image.byteLength > MAX_FRAME_BYTES) {
    return NextResponse.json({ error: "Invalid frame" }, { status: 400 })
  }
  await pool.query(
    `INSERT INTO live_frames (job_id, image, seq)
     SELECT id, $2, $3 FROM auth_jobs WHERE id = $1
     ON CONFLICT (job_id) DO UPDATE SET image = $2, seq = $3, updated_at = now()`,
    [jobId, image, Date.now()],
  )
  return NextResponse.json({ ok: true })
}
