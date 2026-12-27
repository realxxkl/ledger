"use client"

import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react"
import { STATUS_LABELS, type LiveJob } from "@/components/live-board"

const DRAG_THRESHOLD = 0.012
const btn =
  "min-h-11 border-2 border-border px-3 text-sm font-bold uppercase tracking-wider transition-colors hover:border-primary hover:text-primary disabled:opacity-50"

export function LiveScreen({ job, onClose }: { job: LiveJob; onClose: () => void }) {
  const [src, setSrc] = useState<string | null>(null)
  const [text, setText] = useState("")
  const [error, setError] = useState("")
  const [zoom, setZoom] = useState(false)
  const [panning, setPanning] = useState(false)
  const [mark, setMark] = useState<{ x: number; y: number; key: number } | null>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const stroke = useRef<Array<[number, number, number]>>([])

  useEffect(() => {
    let stopped = false
    let after = 0
    let current: string | null = null
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const res = await fetch(`/api/live/frame?job=${job.id}&after=${after}`)
        if (res.status === 200) {
          const url = URL.createObjectURL(await res.blob())
          if (stopped) return URL.revokeObjectURL(url)
          after = Number(res.headers.get("X-Frame-Seq")) || after
          const previous = current
          current = url
          setSrc(url)
          if (previous) setTimeout(() => URL.revokeObjectURL(previous), 1000)
        }
      } catch {
        // The next attempt will catch up.
      }
      if (!stopped) timer = setTimeout(load, 700)
    }
    void load()
    return () => {
      stopped = true
      clearTimeout(timer)
      if (current) URL.revokeObjectURL(current)
    }
  }, [job.id])

  const send = useCallback(
    async (event: Record<string, unknown>) => {
      setError("")
      const res = await fetch("/api/live/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: job.id, ...event }),
      }).catch(() => null)
      if (!res?.ok) setError("That did not reach the PC. Try again.")
    },
    [job.id],
  )

  const point = (event: PointerEvent<HTMLElement>): [number, number, number] => {
    const box = event.currentTarget.getBoundingClientRect()
    const clamp = (n: number) => Math.min(1, Math.max(0, n))
    return [clamp((event.clientX - box.left) / box.width), clamp((event.clientY - box.top) / box.height), Math.round(event.timeStamp)]
  }

  const finish = (event: PointerEvent<HTMLElement>) => {
    const points = stroke.current
    stroke.current = []
    if (points.length === 0) return
    points.push(point(event))
    const [first] = points
    const [x, y] = points[points.length - 1]
    // The browser can change height after this picture was taken, so say which shape was touched.
    const image = imageRef.current
    const ratio = image?.naturalWidth ? image.naturalHeight / image.naturalWidth : undefined
    setMark({ x, y, key: Date.now() })
    const moved = points.some((p) => Math.hypot(p[0] - first[0], p[1] - first[1]) > DRAG_THRESHOLD)
    if (!moved) return void send({ kind: "tap", x: first[0], y: first[1], ratio })
    const step = Math.max(1, Math.ceil(points.length / 200))
    const kept = points.filter((_, i) => i % step === 0 || i === points.length - 1)
    void send({ kind: "drag", ratio, points: kept.map((p) => [p[0], p[1], p[2] - first[2]]) })
  }

  return (
    <section aria-label={`Browser for ${job.service}`} className="border-2 border-primary bg-card p-3">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0 text-sm">
          <p className="break-words font-bold">{job.service}</p>
          <p className="text-muted-foreground">
            {job.buyer} · {STATUS_LABELS[job.status]}
            {job.detail && ` · ${job.detail}`}
          </p>
        </div>
        <button type="button" className={btn} onClick={onClose}>
          Close
        </button>
      </div>

      <div className="max-h-[75vh] overflow-auto border-2 border-border bg-background">
        {src ? (
          <div className={`relative ${zoom ? "w-[200%]" : "w-full"}`}>
            <img ref={imageRef} src={src} alt="Live view of the browser on your PC" draggable={false} className="block w-full select-none" />
            <div
              className={`absolute inset-0 cursor-crosshair touch-none ${panning ? "pointer-events-none" : ""}`}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId)
                stroke.current = [point(event)]
              }}
              onPointerMove={(event) => {
                if (stroke.current.length > 0) stroke.current.push(point(event))
              }}
              onPointerUp={finish}
              onPointerCancel={() => {
                stroke.current = []
              }}
            />
            {mark && (
              <span
                key={mark.key}
                aria-hidden="true"
                className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 animate-ping border-2 border-primary motion-reduce:animate-none"
                style={{ left: `${mark.x * 100}%`, top: `${mark.y * 100}%`, animationIterationCount: 1, animationFillMode: "forwards" }}
              />
            )}
          </div>
        ) : (
          <p className="p-8 text-center text-sm text-muted-foreground">
            {job.sleeping ? "This browser is asleep or closed. Press Wake to see it." : "Waiting for a picture from the PC…"}
          </p>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-2 text-sm font-bold text-negative">
          {error}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={btn} aria-pressed={zoom} onClick={() => {
          setZoom((value) => !value)
          setPanning(false)
        }}>
          {zoom ? "Fit" : "Zoom"}
        </button>
        {zoom && (
          <button type="button" className={btn} aria-pressed={panning} onClick={() => setPanning((value) => !value)}>
            {panning ? "Tap in browser" : "Move picture"}
          </button>
        )}
        {job.sleeping && (
          <button type="button" className={btn} onClick={() => send({ kind: "wake" })}>
            Wake
          </button>
        )}
        <button type="button" className={btn} onClick={() => send({ kind: "scroll", dy: -400 })}>
          Scroll up
        </button>
        <button type="button" className={btn} onClick={() => send({ kind: "scroll", dy: 400 })}>
          Scroll down
        </button>
      </div>
      <form
        className="mt-3 flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (!text) return
          void send({ kind: "text", text })
          setText("")
        }}
      >
        <label htmlFor="live-text" className="sr-only">
          Text to type in the browser
        </label>
        <input
          id="live-text"
          value={text}
          maxLength={300}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => setText(event.target.value)}
          placeholder="Tap a field above, then type here"
          className="min-h-11 min-w-0 flex-1 basis-52 border-2 border-input bg-background px-3 text-base outline-none focus:border-primary"
        />
        <button type="submit" className={btn} disabled={!text}>
          Type
        </button>
        <button type="button" className={btn} onClick={() => send({ kind: "key", key: "Backspace" })}>
          Delete
        </button>
        <button type="button" className={btn} onClick={() => send({ kind: "key", key: "Enter" })}>
          Enter
        </button>
      </form>
    </section>
  )
}
