"use client"

import Link from "next/link"
import { useState } from "react"

const btn =
  "border border-border px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
const MAX_BATCH = 10

type Result = { orderId: number; ok: boolean; message: string }

/** Adds one order, or a selection of orders, to the login queue. */
export function AuthQueueButton({ orderIds, bulk = false }: { orderIds: string[]; bulk?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  async function enqueue(mode: "login" | "link") {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch("/api/live/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enqueue", orderIds: orderIds.map(Number), mode }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; pcOnline?: boolean; results?: Result[] }
      if (!res.ok || !data.results) throw new Error(data.error || "Could not add to the queue.")
      const added = data.results.filter((r) => r.ok)
      const skipped = data.results.filter((r) => !r.ok)
      const offline = mode === "login" && added.length > 0 && !data.pcOnline ? " It starts when your PC connects." : ""
      setNotice({
        ok: added.length > 0,
        text: !bulk
          ? `${data.results[0].message}${offline}`
          : `${added.length} added.${skipped.length ? ` ${skipped.length} skipped: ${[...new Set(skipped.map((r) => r.message))].join(" ")}` : ""}${offline}`,
      })
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : "Could not add to the queue." })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" className={btn} disabled={busy || orderIds.length === 0 || orderIds.length > MAX_BATCH} onClick={() => enqueue("login")}>
        {busy ? "Adding…" : bulk ? `Add selected to login queue (${orderIds.length})` : "Add to login queue"}
      </button>
      {!bulk && (
        <button type="button" className={btn} disabled={busy} onClick={() => enqueue("link")} title="Messages the buyer a link to approve on Epic Games">
          Send approval link
        </button>
      )}
      {bulk && orderIds.length > MAX_BATCH && <span className="text-xs text-muted-foreground">Select up to {MAX_BATCH} at a time.</span>}
      {notice && (
        <span role="status" className={`text-xs font-bold ${notice.ok ? "text-positive" : "text-negative"}`}>
          {notice.text}{" "}
          <Link href="/live" className="underline underline-offset-2">
            Live logins
          </Link>
        </span>
      )}
    </div>
  )
}
