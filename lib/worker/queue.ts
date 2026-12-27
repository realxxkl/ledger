import { pool } from "@/lib/db"
import { isFulfilledOrCompletedStatus } from "@/lib/bot-status"
import { getEpicSession, hasUsableEpicSession } from "@/lib/epic-sessions"
import { sendApprovalLink } from "@/lib/worker/links"
import { getWorkerState, selectJobs, type JobMode, type Platform } from "@/lib/worker/store"

export type EnqueueResult = { orderId: number; ok: boolean; message: string }

export function platformOf(source?: string | null, platform?: string | null): Platform | null {
  const origin = [source, platform].map((v) => (v ?? "").trim().toLowerCase())
  if (origin.some((v) => v === "gameboost" || v === "gb")) return "gameboost"
  if (origin.some((v) => v === "u7buy" || v === "u7")) return "u7buy"
  if (origin.some((v) => v === "playerok" || v === "po")) return "playerok"
  return null
}

/** Adds one order the owner picked. The automatic filters (gifts, age) do not apply to it. */
export async function enqueueOrder(orderId: number, mode: JobMode): Promise<EnqueueResult> {
  const result = (ok: boolean, message: string) => ({ orderId, ok, message })
  const { rows } = await pool.query(
    "SELECT source, platform, order_status, external_order_id FROM entries WHERE id = $1",
    [orderId],
  )
  const entry = rows[0]
  if (!entry) return result(false, "Order not found.")
  const platform = platformOf(entry.source, entry.platform)
  if (!platform) return result(false, "Only PlayerOK, U7BUY and GameBoost orders can be queued.")
  if (!entry.external_order_id?.trim()) return result(false, "Sync this order from the marketplace first.")
  if (isFulfilledOrCompletedStatus(entry.order_status) || /refund|cancel/i.test(entry.order_status ?? "")) {
    return result(false, `This order is ${entry.order_status.toLowerCase()}.`)
  }
  if (hasUsableEpicSession(await getEpicSession(orderId))) return result(false, "Already authenticated.")

  const { rows: queued } = await pool.query(
    `INSERT INTO auth_jobs (entry_id, platform, mode, detail, manual) VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (entry_id) DO UPDATE
       SET platform = $2, mode = $3, detail = $4, manual = true, status = 'queued', attempts = 0,
           pc_state = NULL, sleeping = false, link_sent_at = NULL, updated_at = now()
     WHERE auth_jobs.status NOT IN ('active', 'waiting', 'captcha', 'expired')
     RETURNING id`,
    [orderId, platform, mode, mode === "link" ? "Approval link ready to send" : "Waiting for the PC"],
  )
  if (!queued[0]) return result(false, "Already in progress. See Live logins.")
  if (mode === "login") return result(true, "Added to the login queue.")

  const [job] = await selectJobs("WHERE j.id = $1", [queued[0].id])
  const sent = await sendApprovalLink(job, await getWorkerState())
  return sent.ok ? result(true, "Approval link sent to the buyer.") : result(false, sent.error ?? "Could not send the link.")
}
