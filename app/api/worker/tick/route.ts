import { after, NextRequest, NextResponse } from "next/server"
import { pool } from "@/lib/db"
import { runRepricer } from "@/lib/gameboost-repricer"
import { buildLoginContext } from "@/lib/worker/marketplaces"
import { authorizeWorker, getWorkerState, hasOpenManualJobs, selectJobs, setJob, type JobStatus } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const MAX_LOGIN_ATTEMPTS = 5

type SessionReport = { jobId?: number; state?: string; detail?: string | null; sleeping?: boolean }

function statusFromPcState(state: string): JobStatus {
  if (state === "AUTHENTICATED") return "done"
  if (state === "NEEDS_CAPTCHA") return "captcha"
  if (["WRONG_EMAIL", "WRONG_PASSWORD"].includes(state) || state.startsWith("WAITING_")) return "waiting"
  if (["AUTH_FAILED", "NO_LEDGER_ORDER", "PAUSED"].includes(state)) return "failed"
  return "active"
}

export async function POST(request: NextRequest) {
  if (!(await authorizeWorker(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const body = (await request.json().catch(() => null)) as {
    fresh?: boolean
    capacity?: number
    sessions?: SessionReport[]
    failed?: Array<{ jobId?: number; error?: string }>
  } | null
  await pool.query("UPDATE worker_state SET last_seen_at = now() WHERE id = 1")
  // The PC checks in all day, so it doubles as the clock for GameBoost auto-pricing. Runs after the reply.
  after(() => runRepricer("auto").catch((error) => console.error("[Repricer]", error)))

  // A restarted manager has no browsers left, so its unfinished logins start over.
  if (body?.fresh) {
    await pool.query(
      `UPDATE auth_jobs SET status = 'queued', pc_state = NULL, sleeping = false, detail = 'Restarting on the PC', updated_at = now()
        WHERE mode = 'login' AND status IN ('active', 'waiting', 'captcha')`,
    )
  }

  const reports = (body?.sessions ?? []).filter((s) => Number.isInteger(s.jobId) && typeof s.state === "string")
  for (const report of reports.slice(0, 50)) {
    await pool.query(
      `UPDATE auth_jobs SET status = $2, pc_state = $3, detail = $4, sleeping = $5, updated_at = now()
        WHERE id = $1 AND mode = 'login' AND status <> 'cancelled'
          AND (status, COALESCE(pc_state, ''), COALESCE(detail, ''), sleeping)
              IS DISTINCT FROM ($2::text, $3::text, COALESCE($4::text, ''), $5::boolean)`,
      [
        report.jobId,
        statusFromPcState(report.state!),
        report.state!.slice(0, 40),
        report.detail ? String(report.detail).slice(0, 200) : null,
        Boolean(report.sleeping),
      ],
    )
  }
  for (const failure of (body?.failed ?? []).slice(0, 20)) {
    if (!Number.isInteger(failure.jobId)) continue
    await setJob(failure.jobId!, { status: "failed", detail: String(failure.error || "Failed on the PC").slice(0, 200) })
  }

  const state = await getWorkerState()
  const jobs = []
  const capacity = Math.max(0, Math.min(3, Math.floor(Number(body?.capacity) || 0)))
  const manualOpen = await hasOpenManualJobs()
  if ((state.enabled || manualOpen) && capacity > 0) {
    const { rows } = await pool.query(
      `UPDATE auth_jobs SET status = 'active', attempts = attempts + 1, detail = 'Opening on the PC', updated_at = now()
        WHERE id IN (SELECT id FROM auth_jobs WHERE mode = 'login' AND status = 'queued' AND ($2 OR manual)
                       AND (attempts = 0 OR updated_at < now() - interval '30 seconds')
                      ORDER BY manual DESC, id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING id`,
      [capacity, state.enabled],
    )
    for (const job of await selectJobs("WHERE j.id = ANY($1) ORDER BY j.id", [rows.map((row) => row.id)])) {
      try {
        const context = await buildLoginContext(job)
        jobs.push({
          jobId: job.id,
          platform: job.platform,
          buyerUsername: job.buyer_username,
          chatId: job.chat_id,
          dealId: job.external_order_id,
          ...context,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not read the order"
        await setJob(job.id, {
          status: job.attempts >= MAX_LOGIN_ATTEMPTS ? "failed" : "queued",
          detail: message.slice(0, 200),
        })
      }
    }
  }

  const reportedIds = reports.map((r) => r.jobId)
  const [inputs, closed] = await Promise.all([
    pool.query("DELETE FROM live_inputs WHERE created_at > now() - interval '20 seconds' RETURNING id, job_id, event"),
    pool.query("SELECT id FROM auth_jobs WHERE id = ANY($1) AND (status = 'cancelled' OR mode = 'link')", [reportedIds]),
  ])
  const watching = Boolean(state.watch_until && state.watch_until.getTime() > Date.now())
  return NextResponse.json({
    // "enabled" keeps the PC awake and checking; orders added by hand need that too.
    enabled: state.enabled || manualOpen,
    autoAuth: state.enabled,
    jobs,
    inputs: inputs.rows
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((row) => ({ jobId: row.job_id, event: row.event })),
    close: closed.rows.map((row) => row.id),
    watching,
    watchJobId: watching ? state.watch_job_id : null,
    pollStatus: state.poll_status,
  })
}
