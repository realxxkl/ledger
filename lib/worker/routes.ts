import { NextRequest, type NextResponse } from "next/server"
import { POST as epicGenerate } from "@/app/api/epic/generate/route"
import { POST as epicStatus } from "@/app/api/epic/status/route"
import { POST as gameboostMessages } from "@/app/api/gameboost/messages/route"
import { POST as gameboostSync } from "@/app/api/gameboost/sync-orders/route"
import { POST as playerokOrder } from "@/app/api/orders/playerok/route"
import { POST as playerokMessages } from "@/app/api/playerok/messages/route"
import { POST as orderStatuses } from "@/app/api/playerok/order-statuses/route"
import { POST as playerokSession } from "@/app/api/playerok/session/route"
import { POST as u7buyMessages } from "@/app/api/u7buy/messages/route"
import { POST as u7buySession } from "@/app/api/u7buy/session/route"
import { POST as u7buySync } from "@/app/api/u7buy/sync-orders/route"

type Handler = (request: NextRequest) => Promise<NextResponse>

const HANDLERS = {
  "/api/epic/generate": epicGenerate,
  "/api/epic/status": epicStatus,
  "/api/gameboost/messages": gameboostMessages,
  "/api/gameboost/sync-orders": gameboostSync,
  "/api/orders/playerok": playerokOrder,
  "/api/playerok/messages": playerokMessages,
  "/api/playerok/order-statuses": orderStatuses,
  "/api/playerok/session": playerokSession,
  "/api/u7buy/messages": u7buyMessages,
  "/api/u7buy/session": u7buySession,
  "/api/u7buy/sync-orders": u7buySync,
} satisfies Record<string, Handler>

export type InternalPath = keyof typeof HANDLERS

/** The only routes the paired PC may reach through /api/worker/rpc. */
export const WORKER_RPC_PATHS: ReadonlySet<string> = new Set<InternalPath>([
  "/api/epic/generate",
  "/api/epic/status",
  "/api/gameboost/messages",
  "/api/playerok/messages",
  "/api/playerok/order-statuses",
  "/api/playerok/session",
  "/api/u7buy/messages",
  "/api/u7buy/session",
])

/** Runs an existing route in-process, so the shared secret never leaves the server. */
export async function callRoute(
  path: InternalPath,
  body: unknown = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const secret = process.env.WEBHOOK_SECRET
  if (!secret) return { status: 500, data: { error: "WEBHOOK_SECRET is not set on the Ledger." } }
  const response = await HANDLERS[path](
    new NextRequest(`http://ledger.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-secret": secret },
      body: JSON.stringify(body),
    }),
  )
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
  return { status: response.status, data }
}
