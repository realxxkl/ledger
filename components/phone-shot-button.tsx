"use client"

import { LoaderCircle, Smartphone } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

const WAIT_MS = 30_000
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function read(res: Response) {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || "Could not reach the Ledger.")
  return data
}

/** Asks the connected phone for a screenshot of whatever it is showing. */
export function PhoneShotButton({ auto = false, disabled = false, onShot }: { auto?: boolean; disabled?: boolean; onShot: (file: File) => void }) {
  const [phone, setPhone] = useState<{ paired: boolean; online: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const alive = useRef(true)
  const running = useRef(false)

  // Keeps the phone checking often while this window is open, and shows if it is ready.
  useEffect(() => {
    alive.current = true
    const ping = () =>
      fetch("/api/live/phone?ready=1")
        .then(read)
        .then((data) => alive.current && setPhone(data))
        .catch(() => undefined)
    void ping()
    const timer = setInterval(ping, 5000)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [])

  const snap = useCallback(async () => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError("")
    try {
      const { id } = await read(
        await fetch("/api/live/phone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "shoot" }),
        }),
      )
      const deadline = Date.now() + WAIT_MS
      let picture: Blob | null = null
      while (!picture) {
        // The answer is the picture itself, held back until the phone has sent it.
        const res = await fetch(`/api/live/phone?shot=${id}&wait=1`)
        if (!alive.current) return
        if (res.ok && res.headers.get("content-type")?.startsWith("image/")) {
          picture = await res.blob()
          break
        }
        const shot = await read(res)
        if (shot.status === "failed") throw new Error(shot.error || "The phone could not take a screenshot.")
        if (Date.now() > deadline) throw new Error("The phone did not answer. Check that Ledger Snap is on and the phone is unlocked.")
        await pause(100)
      }
      const file = new File([picture], `phone-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.jpg`, { type: "image/jpeg" })
      if (alive.current) onShot(file)
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : "Could not take a screenshot.")
    } finally {
      running.current = false
      if (alive.current) setBusy(false)
    }
  }, [onShot])

  const autoStarted = useRef(false)
  useEffect(() => {
    if (!auto || autoStarted.current) return
    // Delayed one tick so a remount in development does not ask twice.
    const timer = setTimeout(() => {
      autoStarted.current = true
      void snap()
    }, 0)
    return () => clearTimeout(timer)
  }, [auto, snap])

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => void snap()}
        className="inline-flex min-h-9 items-center gap-1.5 border border-primary/70 bg-primary/10 px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary hover:bg-primary/20 disabled:opacity-50"
      >
        {busy ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Smartphone className="size-3" aria-hidden="true" />}
        {busy ? "Taking screenshot…" : "Take from phone"}
      </button>
      {!error && !busy && phone && (
        <span className={`min-w-0 text-[10px] font-bold ${phone.online ? "text-positive" : "text-muted-foreground"}`}>
          {phone.online ? "Phone ready" : phone.paired ? "Phone off. Turn on Ledger Snap." : "No phone connected. Set it up on the Live page."}
        </span>
      )}
      {error && (
        <p role="alert" className="basis-full text-xs font-bold text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
