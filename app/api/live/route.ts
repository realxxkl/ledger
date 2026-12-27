import { NextRequest, NextResponse } from "next/server"
import { pool } from "@/lib/db"
import { isOwner } from "@/lib/worker/session"
import { getWorkerState, selectJobs } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const watch = Number(request.nextUrl.searchParams.get("watch"))
  // Tells the PC someone is looking, so it only sends pictures while the page is open.
  await pool.query("UPDATE worker_state SET watch_until = now() + interval '12 seconds', watch_job_id = $1 WHERE id = 1", [
    Number.isInteger(watch) && watch > 0 ? watch : null,
  ])
  const [state, jobs, frames] = await Promise.all([
    getWorkerState(),
    selectJobs(
      `WHERE j.status NOT IN ('done', 'cancelled') OR j.updated_at > now() - interval '12 hours'
       ORDER BY (j.status IN ('done', 'cancelled')), (j.status <> 'captcha'), j.updated_at DESC LIMIT 60`,
    ),
    pool.query("SELECT job_id, seq FROM live_frames"),
  ])
  const seqByJob = new Map(frames.rows.map((row) => [row.job_id, Number(row.seq)]))
  return NextResponse.json({
    now: Date.now(),
    paired: Boolean(state.token_hash),
    online: Boolean(state.last_seen_at && Date.now() - state.last_seen_at.getTime() < 45_000),
    lastSeenAt: state.last_seen_at,
    lastPollAt: state.last_poll_at,
    enabled: state.enabled,
    linkSendEnabled: state.link_send_enabled,
    linkMessageEn: state.link_message_en,
    linkMessageRu: state.link_message_ru,
    pollStatus: state.poll_status,
    jobs: jobs.map((job) => ({
      id: job.id,
      entryId: job.entry_id,
      platform: job.platform,
      mode: job.mode,
      status: job.status,
      detail: job.detail,
      pcState: job.pc_state,
      sleeping: job.sleeping,
      service: job.service,
      buyer: job.buyer_username,
      orderId: job.external_order_id,
      updatedAt: job.updated_at,
      frameSeq: seqByJob.get(job.id) ?? null,
    })),
  })
}
