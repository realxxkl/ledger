import { NextRequest, NextResponse } from "next/server"
import { pool } from "@/lib/db"
import { sendApprovalLink } from "@/lib/worker/links"
import { enqueueOrder } from "@/lib/worker/queue"
import { isOwner } from "@/lib/worker/session"
import { getWorkerState, pairWorker, selectJobs, setJob } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const fail = (error: string, status = 400) => NextResponse.json({ error }, { status })

export async function POST(request: NextRequest) {
  if (!(await isOwner(request))) return fail("Unauthorized", 401)
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  switch (body?.action) {
    case "pair":
      return NextResponse.json({ ok: true, token: await pairWorker() })
    case "unpair":
      await pool.query("UPDATE worker_state SET token_hash = NULL, last_seen_at = NULL WHERE id = 1")
      return NextResponse.json({ ok: true })
    case "setEnabled":
      // enabled_at marks the starting line: only orders that arrive after it are picked up.
      await pool.query(
        `UPDATE worker_state SET enabled = $1, enabled_at = CASE WHEN $1 AND NOT enabled THEN now() ELSE enabled_at END WHERE id = 1`,
        [body.value === true],
      )
      return NextResponse.json({ ok: true })
    case "setLinkSend":
      await pool.query("UPDATE worker_state SET link_send_enabled = $1 WHERE id = 1", [body.value === true])
      return NextResponse.json({ ok: true })
    case "enqueue": {
      const ids = Array.isArray(body.orderIds) ? body.orderIds : []
      if (ids.length < 1 || ids.length > 10 || !ids.every((id) => Number.isInteger(id) && id > 0)) {
        return fail("Choose between 1 and 10 orders.")
      }
      const mode = body.mode === "link" ? "link" : "login"
      const results = []
      for (const id of new Set(ids as number[])) results.push(await enqueueOrder(id, mode))
      const { last_seen_at } = await getWorkerState()
      return NextResponse.json({ results, pcOnline: Boolean(last_seen_at && Date.now() - last_seen_at.getTime() < 45_000) })
    }
    case "setLinkMessages": {
      const en = typeof body.en === "string" ? body.en.trim() : ""
      const ru = typeof body.ru === "string" ? body.ru.trim() : ""
      if (![en, ru].every((text) => text.includes("{link}") && text.length <= 1500)) {
        return fail("Both messages must contain {link} and stay under 1,500 characters.")
      }
      await pool.query("UPDATE worker_state SET link_message_en = $1, link_message_ru = $2 WHERE id = 1", [en, ru])
      return NextResponse.json({ ok: true })
    }
  }

  const [job] = Number.isInteger(body?.jobId) ? await selectJobs("WHERE j.id = $1", [body!.jobId]) : []
  if (!job) return fail("Job not found", 404)
  switch (body?.action) {
    case "sendLink": {
      if (job.mode !== "link") return fail("This order uses a browser login.")
      const result = await sendApprovalLink(job, await getWorkerState())
      return result.ok ? NextResponse.json({ ok: true }) : fail(result.error ?? "Could not send the link", 502)
    }
    case "retry":
      await pool.query("UPDATE auth_jobs SET manual = true WHERE id = $1", [job.id])
      await setJob(job.id, { status: "queued", attempts: 0, detail: job.mode === "link" ? "Approval link ready to send" : "Waiting for the PC" })
      return NextResponse.json({ ok: true })
    case "setMode": {
      const mode = body.mode === "link" ? "link" : "login"
      await setJob(job.id, {
        mode, status: "queued", attempts: 0, pc_state: null, link_sent_at: null,
        detail: mode === "link" ? "Approval link ready to send" : "Waiting for the PC",
      })
      await pool.query("DELETE FROM live_frames WHERE job_id = $1", [job.id])
      return NextResponse.json({ ok: true })
    }
    case "dismiss":
      await setJob(job.id, { status: "cancelled", detail: "Dismissed" })
      return NextResponse.json({ ok: true })
  }
  return fail("Unknown action")
}
