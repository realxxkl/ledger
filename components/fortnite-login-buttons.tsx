"use client"

import { ExternalLink, LoaderCircle, Smartphone } from "lucide-react"
import { useState } from "react"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const cls =
  "inline-flex items-center justify-center gap-1.5 border-2 border-primary px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-primary transition-colors hover:bg-primary/10 disabled:cursor-wait disabled:opacity-60"

async function read(res: Response) {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || "Could not reach the Ledger.")
  return data
}

/** Opens a buyer's Fortnite login without copying anything: on this device, or on the connected phone. */
export function FortniteLoginButtons({ orderId }: { orderId: number | string }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)

  async function send() {
    setBusy(true)
    setNote(null)
    try {
      const { id } = await read(
        await fetch("/api/live/phone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "login", orderId: Number(orderId) }),
        }),
      )
      const deadline = Date.now() + 25_000
      for (;;) {
        await pause(700)
        const link = await read(await fetch(`/api/live/phone?link=${id}`))
        if (link.status === "failed") throw new Error(link.error || "The phone could not show the login.")
        if (link.status === "shown") break
        if (Date.now() > deadline) throw new Error("The phone did not answer. Check that Ledger Snap is on and the phone is unlocked.")
      }
      setNote({ text: "Sent. Tap the notification on your phone within 5 minutes." })
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : "Could not send it to the phone.", bad: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <a href={`/api/epic/open?orderId=${encodeURIComponent(String(orderId))}`} target="_blank" rel="noopener" className={cls}>
        <ExternalLink className="size-3" aria-hidden="true" />
        Open Fortnite login here
      </a>
      <button type="button" disabled={busy} onClick={() => void send()} className={cls}>
        {busy ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Smartphone className="size-3" aria-hidden="true" />}
        {busy ? "Sending…" : "Send login to phone"}
      </button>
      {note && (
        <p role={note.bad ? "alert" : "status"} className={`basis-full text-xs font-bold ${note.bad ? "text-negative" : "text-positive"}`}>
          {note.text}
        </p>
      )}
    </div>
  )
}
