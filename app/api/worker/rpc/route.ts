import { NextRequest, NextResponse } from "next/server"
import { WORKER_RPC_PATHS, callRoute, type InternalPath } from "@/lib/worker/routes"
import { authorizeWorker } from "@/lib/worker/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function POST(request: NextRequest) {
  if (!(await authorizeWorker(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const body = (await request.json().catch(() => null)) as { path?: string; payload?: unknown } | null
  if (!body?.path || !WORKER_RPC_PATHS.has(body.path)) {
    return NextResponse.json({ error: "Not allowed" }, { status: 403 })
  }
  const { status, data } = await callRoute(body.path as InternalPath, body.payload ?? {})
  return NextResponse.json(data, { status })
}
