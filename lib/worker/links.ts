import { createEpicAuthLink } from "@/lib/epic-auth-link"
import { readBuyerMessages } from "@/lib/worker/marketplaces"
import { callRoute } from "@/lib/worker/routes"
import { selectJobs, setJob, type JobWithOrder, type WorkerState } from "@/lib/worker/store"

const MAX_LINK_SENDS = 6
const LINK_CHECKS_PER_POLL = 8

export async function sendApprovalLink(job: JobWithOrder, state: WorkerState): Promise<{ ok: boolean; error?: string }> {
  const fail = async (error: string) => {
    await setJob(job.id, { status: "failed", detail: error.slice(0, 200) })
    return { ok: false, error }
  }
  if (!job.chat_id && job.platform !== "gameboost") return fail("No buyer chat is linked to this order yet.")

  let link: string | undefined
  try {
    link = (await createEpicAuthLink(job.entry_id)).verification_uri_complete
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Epic did not create a link.")
  }
  if (!link) return fail("Epic did not create a link.")

  const template = job.platform === "playerok" ? state.link_message_ru : state.link_message_en
  // Count the send before making it, so a crash cannot turn into repeated messages.
  await setJob(job.id, { attempts: job.attempts + 1, link_sent_at: new Date() })
  const { data } = await callRoute(`/api/${job.platform}/messages`, {
    recipients: [
      {
        buyerUsername: job.buyer_username ?? "",
        orderId: job.external_order_id ?? undefined,
        chatId: job.chat_id ?? undefined,
      },
    ],
    messageText: template.replaceAll("{link}", link),
  })
  const result = (data.results as Array<{ status?: string; detail?: string }> | undefined)?.[0]
  if (result?.status === "sent" || result?.status === "uncertain") {
    await setJob(job.id, {
      status: "waiting",
      detail: result.status === "sent" ? "Approval link sent" : "Link probably sent. Check the chat before resending.",
    })
    return { ok: true }
  }
  return fail(`Message not sent: ${result?.detail || data.error || "unknown error"}`)
}

async function advance(job: JobWithOrder, state: WorkerState) {
  if (job.status === "queued") {
    if (state.enabled && state.link_send_enabled) await sendApprovalLink(job, state)
    return
  }
  if (job.status === "waiting") {
    const { data } = await callRoute("/api/epic/status", { orderId: job.entry_id })
    if (data.status === "completed") {
      await setJob(job.id, { status: "done", detail: `Approved by ${data.displayName || "buyer"}` })
    } else if (data.status === "expired") {
      await setJob(job.id, { status: "expired", detail: "Link expired. A new one is sent when the buyer replies." })
    } else if (data.status === "error") {
      await setJob(job.id, { status: "failed", detail: String(data.error || "Epic rejected the approval").slice(0, 200) })
    }
    return
  }
  // Expired: a reply since the last link means the buyer is there and needs a fresh one.
  if (!state.enabled || !state.link_send_enabled) return
  if (job.attempts >= MAX_LINK_SENDS) {
    await setJob(job.id, { status: "failed", detail: `Sent ${job.attempts} links without approval.` })
    return
  }
  const since = job.link_sent_at?.getTime() ?? 0
  const messages = await readBuyerMessages(job)
  if (messages.some((m) => m.createdAtMs > since)) await sendApprovalLink(job, state)
}

export async function processLinkJobs(state: WorkerState) {
  const jobs = await selectJobs(
    `WHERE j.mode = 'link' AND j.status IN ('queued', 'waiting', 'expired') ORDER BY j.updated_at LIMIT ${LINK_CHECKS_PER_POLL}`,
  )
  for (const job of jobs) {
    try {
      await advance(job, state)
      // Touch the row so every job gets its turn when there are many.
      await setJob(job.id, { pc_state: null })
    } catch (error) {
      await setJob(job.id, { detail: error instanceof Error ? error.message.slice(0, 200) : "Check failed" })
    }
  }
}
