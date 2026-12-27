import { NextRequest, NextResponse } from "next/server"
import { runPoll } from "@/lib/worker/poll"
import { authorizeWorker } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function POST(request: NextRequest) {
  if (!(await authorizeWorker(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  try {
    return NextResponse.json(await runPoll())
  } catch (error) {
    console.error("[Worker] poll failed:", error)
    return NextResponse.json({ error: "Order check failed" }, { status: 500 })
  }
}
