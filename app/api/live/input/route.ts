import { NextRequest, NextResponse } from "next/server"
import { pool } from "@/lib/db"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"])
const unit = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1

/** Rebuilds the event from known fields only, so nothing unexpected reaches the PC. */
function parseEvent(raw: Record<string, unknown>): Record<string, unknown> | null {
  const ratio = typeof raw.ratio === "number" && raw.ratio > 0.1 && raw.ratio < 10 ? raw.ratio : null
  if (raw.kind === "wake") return { kind: "wake" }
  if (raw.kind === "tap" && unit(raw.x) && unit(raw.y)) return { kind: "tap", x: raw.x, y: raw.y, ratio }
  if (raw.kind === "drag" && Array.isArray(raw.points) && raw.points.length >= 2 && raw.points.length <= 240) {
    const points = raw.points.map((p) => (Array.isArray(p) && unit(p[0]) && unit(p[1]) ? [p[0], p[1], Math.max(0, Number(p[2]) || 0)] : null))
    return points.every(Boolean) ? { kind: "drag", points, ratio } : null
  }
  if (raw.kind === "scroll" && typeof raw.dy === "number" && Math.abs(raw.dy) <= 2000) return { kind: "scroll", dy: raw.dy }
  if (raw.kind === "key" && typeof raw.key === "string" && KEYS.has(raw.key)) return { kind: "key", key: raw.key }
  if (raw.kind === "text" && typeof raw.text === "string" && raw.text && raw.text.length <= 300) return { kind: "text", text: raw.text }
  return null
}

export async function POST(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const event = body ? parseEvent(body) : null
  if (!event || !Number.isInteger(body?.jobId)) return NextResponse.json({ error: "Invalid input" }, { status: 400 })
  const { rowCount } = await pool.query(
    "INSERT INTO live_inputs (job_id, event) SELECT id, $2 FROM auth_jobs WHERE id = $1 AND mode = 'login'",
    [body!.jobId, JSON.stringify(event)],
  )
  return NextResponse.json({ ok: Boolean(rowCount) }, { status: rowCount ? 200 : 404 })
}
