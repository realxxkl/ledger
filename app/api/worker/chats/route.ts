import { NextRequest, NextResponse } from "next/server"
import { readBuyerMessages } from "@/lib/worker/marketplaces"
import { authorizeWorker, selectJobs } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function POST(request: NextRequest) {
  if (!(await authorizeWorker(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const body = (await request.json().catch(() => null)) as { jobIds?: unknown } | null
  const ids = (Array.isArray(body?.jobIds) ? body.jobIds : []).filter((id): id is number => Number.isInteger(id)).slice(0, 10)
  const jobs = await selectJobs("WHERE j.id = ANY($1)", [ids])
  const chats = await Promise.all(
    jobs.map(async (job) => {
      try {
        return { jobId: job.id, messages: await readBuyerMessages(job) }
      } catch (error) {
        return { jobId: job.id, messages: [], error: error instanceof Error ? error.message : "Chat unavailable" }
      }
    }),
  )
  return NextResponse.json({ chats })
}
