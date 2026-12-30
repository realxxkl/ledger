"use client"

import { ExternalLink, LoaderCircle, Smartphone } from "lucide-react"
import { useEffect, useRef, useState } from "react"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const cls =
  "inline-flex items-center justify-center gap-1.5 border-2 border-primary px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-primary transition-colors hover:bg-primary/10 disabled:cursor-wait disabled:opacity-60"

async function read(res: Response) {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || "Could not reach the Ledger.")
  return data
}

// One shared ping for the whole page, however many orders it shows. It tells the phone to listen
// closely, and rests after a while without mouse or keyboard so the phone's battery does too.
const REST_AFTER_MS = 90_000
let users = 0
let timer: ReturnType<typeof setInterval> | undefined
let lastActive = 0
const ping = () => {
  if (document.visibilityState === "visible" && Date.now() - lastActive < REST_AFTER_MS) void fetch("/api/live/phone?ready=1").catch(() => undefined)
}
const wake = () => {
  const rested = Date.now() - lastActive >= REST_AFTER_MS
  lastActive = Date.now()
  if (rested) ping()
}
const EVENTS = ["pointermove", "pointerdown", "keydown", "focus"] as const

function keepPhoneListening() {
  users += 1
  if (users === 1) {
    lastActive = Date.now()
    ping()
    timer = setInterval(ping, 5000)
    for (const name of EVENTS) window.addEventListener(name, wake, { passive: true })
  }
  return () => {
    users -= 1
    if (users > 0) return
    clearInterval(timer)
    for (const name of EVENTS) window.removeEventListener(name, wake)
  }
}

const resting = () => document.visibilityState !== "visible" || Date.now() - lastActive >= REST_AFTER_MS
function prepare(orderId: number | string) {
  void fetch("/api/live/phone", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "prepare", orderId: Number(orderId) }),
  }).catch(() => undefined)
}

/** Opens a buyer's Fortnite login without copying anything: on this device, or on the connected phone. */
export function FortniteLoginButtons({ orderId, ahead = false }: { orderId: number | string; ahead?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)

  const prepareAt = useRef(0)
  useEffect(keepPhoneListening, [])

  // On the order's own page the login is made before the press. In lists it starts when the pointer gets near.
  useEffect(() => {
    if (!ahead) return
    prepare(orderId)
    prepareAt.current = Date.now() + 45_000
    const timer = setInterval(() => {
      if (resting() || Date.now() < prepareAt.current) return
      prepareAt.current = Date.now() + 45_000
      prepare(orderId)
    }, 1000)
    return () => clearInterval(timer)
  }, [ahead, orderId])

  // The waiting login is used up. The next one waits a little, so it cannot get in the way of this one.
  const used = () => {
    prepareAt.current = Date.now() + 15_000
  }

  async function send() {
    used()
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
        await pause(300)
        const link = await read(await fetch(`/api/live/phone?link=${id}`))
        if (link.status === "failed") throw new Error(link.error || "The phone could not show the login.")
        if (link.status === "opened") {
          setNote({ text: "Opened on your phone." })
          return
        }
        if (link.status === "shown") break
        if (Date.now() > deadline) throw new Error("The phone did not answer. Check that Ledger Snap is on and the phone is unlocked.")
      }
      setNote({ text: "Sent as a notification. To open it by itself, tap “Open logins by themselves” in Ledger Snap." })
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : "Could not send it to the phone.", bad: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2" onPointerEnter={ahead ? undefined : () => prepare(orderId)}>
      <a href={`/api/epic/open?orderId=${encodeURIComponent(String(orderId))}`} target="_blank" rel="noopener" onClick={used} className={cls}>
        <ExternalLink className="size-3" aria-hidden="true" />
        Open Fortnite login here
      </a>
      <button type="button" disabled={busy} onClick={() => void send()} className={cls}>
        {busy ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Smartphone className="size-3" aria-hidden="true" />}
        {busy ? "Opening…" : "Open login on phone"}
      </button>
      {note && (
        <p role={note.bad ? "alert" : "status"} className={`basis-full text-xs font-bold ${note.bad ? "text-negative" : "text-positive"}`}>
          {note.text}
        </p>
      )}
    </div>
  )
}
