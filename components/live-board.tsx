"use client"

import Link from "next/link"
import { useCallback, useEffect, useRef, useState } from "react"
import useSWR from "swr"
import { LiveScreen } from "@/components/live-screen"
import { PhoneSetup } from "@/components/phone-setup"

type PollInfo = { ok: boolean; error?: string | null; note?: string | null; at: number }
export type LiveJob = {
  id: number
  entryId: number
  platform: "playerok" | "u7buy" | "gameboost"
  mode: "login" | "link"
  status: "queued" | "active" | "waiting" | "captcha" | "expired" | "done" | "failed" | "cancelled"
  detail: string | null
  pcState: string | null
  sleeping: boolean
  service: string
  buyer: string | null
  orderId: string | null
  updatedAt: string
  frameSeq: number | null
}
type LiveState = {
  now: number
  paired: boolean
  online: boolean
  lastSeenAt: string | null
  lastPollAt: string | null
  enabled: boolean
  linkSendEnabled: boolean
  linkMessageEn: string
  linkMessageRu: string
  pollStatus: Partial<Record<LiveJob["platform"], PollInfo>>
  jobs: LiveJob[]
}

const PLATFORM_NAMES = { playerok: "PlayerOK", u7buy: "U7BUY", gameboost: "GameBoost" } as const
export const STATUS_LABELS: Record<LiveJob["status"], string> = {
  queued: "Queued",
  active: "Logging in",
  waiting: "Waiting for buyer",
  captcha: "Needs you: captcha",
  expired: "Link expired",
  done: "Done",
  failed: "Stopped",
  cancelled: "Closed",
}
const btn =
  "min-h-11 border-2 border-border px-3 text-sm font-bold uppercase tracking-wider transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
const primaryBtn = "min-h-11 border-2 border-primary bg-primary px-3 text-sm font-bold uppercase tracking-wider text-primary-foreground disabled:opacity-50"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(res.status === 401 ? "Sign in to the Ledger again." : "Could not reach the Ledger.")
  return (await res.json()) as LiveState
}

function ago(value: string | number | null, now: number) {
  if (!value) return "never"
  const seconds = Math.max(0, Math.round((now - new Date(value).getTime()) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`
  return `${Math.round(seconds / 3600)} h ago`
}

export function LiveBoard() {
  const [openId, setOpenId] = useState<number | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const { data, error: loadError, mutate } = useSWR(`/api/live?watch=${openId ?? ""}`, fetcher, {
    refreshInterval: 3000,
    keepPreviousData: true,
  })

  const act = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      setBusy(`${action}:${extra.jobId ?? ""}`)
      setError("")
      try {
        const res = await fetch("/api/live/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...extra }),
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(payload.error || "That did not work.")
        await mutate()
        return payload as { token?: string }
      } catch (err) {
        setError(err instanceof Error ? err.message : "That did not work.")
        return null
      } finally {
        setBusy(null)
      }
    },
    [mutate],
  )

  // Alert once per captcha, not on every refresh.
  const alerted = useRef(new Set<number>())
  const captchas = data?.jobs.filter((job) => job.status === "captcha") ?? []
  const captchaKey = captchas.map((job) => job.id).join(",")
  useEffect(() => {
    const current = new Set(captchaKey ? captchaKey.split(",").map(Number) : [])
    const isNew = [...current].some((id) => !alerted.current.has(id))
    alerted.current = current
    if (isNew) navigator.vibrate?.([200, 100, 200])
    document.title = current.size ? `(${current.size}) Captcha | The Ledger` : "Live logins | The Ledger"
  }, [captchaKey])

  if (!data) return <p className="text-sm text-muted-foreground">{loadError ? loadError.message : "Loading…"}</p>

  const open = data.jobs.filter((job) => !["done", "cancelled"].includes(job.status))
  const finished = data.jobs.filter((job) => ["done", "cancelled"].includes(job.status))
  const openJob = open.find((job) => job.id === openId) ?? null

  return (
    <div className="flex flex-col gap-5">
      {(error || loadError) && (
        <p role="alert" className="border-2 border-negative p-3 text-sm font-bold text-negative">
          {error || loadError?.message}
        </p>
      )}

      <section aria-label="Status" className="border-2 border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm">
            <span className={`font-bold ${data.online ? "text-positive" : "text-negative"}`}>
              {data.online ? "PC connected" : data.paired ? "PC offline" : "No PC connected"}
            </span>
            <span className="text-muted-foreground">
              {data.paired && !data.online && ` · last seen ${ago(data.lastSeenAt, data.now)}`}
              {data.enabled && data.lastPollAt && ` · checked ${ago(data.lastPollAt, data.now)}`}
            </span>
          </p>
          <button
            type="button"
            className={data.enabled ? btn : primaryBtn}
            disabled={busy !== null || (!data.paired && !data.enabled)}
            onClick={() => act("setEnabled", { value: !data.enabled })}
          >
            {data.enabled ? "Turn auto-auth off" : "Turn auto-auth on"}
          </button>
        </div>
        {data.enabled && (
          <ul className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
            {(Object.keys(PLATFORM_NAMES) as LiveJob["platform"][]).map((platform) => {
              const info = data.pollStatus[platform]
              return (
                <li key={platform} className="border-t-2 border-border pt-2">
                  <span className="font-bold">{PLATFORM_NAMES[platform]}</span>{" "}
                  <span className={!info ? "text-muted-foreground" : info.ok ? "text-positive" : "text-negative"}>
                    {!info ? "not checked yet" : info.ok ? "OK" : "Problem"}
                  </span>
                  {(info?.error || info?.note) && (
                    <span className="block break-words text-xs text-muted-foreground">{info.error || info.note}</span>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {openJob && <LiveScreen key={openJob.id} job={openJob} onClose={() => setOpenId(null)} />}

      <section aria-label="Orders in progress" className="flex flex-col gap-3">
        {open.length === 0 && (
          <p className="border-2 border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {data.enabled ? "No orders need a login right now. New ones appear here by themselves." : "Turn auto-auth on to start picking up new orders."}
          </p>
        )}
        {open.map((job) => (
          <article key={job.id} className={`border-2 bg-card p-4 ${job.status === "captcha" ? "border-primary" : "border-border"}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <Link href={`/orders/${job.entryId}`} className="block break-words font-bold underline-offset-4 hover:underline">
                  {job.service}
                </Link>
                <p className="text-sm text-muted-foreground">
                  {PLATFORM_NAMES[job.platform]} · {job.buyer || "buyer unknown"} · {job.mode === "link" ? "approval link" : "browser login"}
                </p>
              </div>
              <div className="text-sm sm:text-right">
                <p className={`font-bold ${job.status === "captcha" ? "text-primary" : job.status === "failed" ? "text-negative" : ""}`}>
                  {STATUS_LABELS[job.status]}
                </p>
                {job.detail && <p className="max-w-xs break-words text-muted-foreground">{job.detail}</p>}
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {job.mode === "login" && ["active", "waiting", "captcha"].includes(job.status) && (
                <button
                  type="button"
                  className={job.status === "captcha" ? primaryBtn : btn}
                  onClick={() => {
                    setOpenId(job.id)
                    window.scrollTo({ top: 0, behavior: "smooth" })
                  }}
                >
                  {job.status === "captcha" ? "Solve captcha" : "View browser"}
                </button>
              )}
              {job.mode === "link" && (
                <button type="button" className={job.status === "queued" ? primaryBtn : btn} disabled={busy !== null} onClick={() => act("sendLink", { jobId: job.id })}>
                  {job.status === "queued" ? "Send link" : "Send new link"}
                </button>
              )}
              {job.mode === "login" && job.status === "failed" && (
                <button type="button" className={btn} disabled={busy !== null} onClick={() => act("retry", { jobId: job.id })}>
                  Try again
                </button>
              )}
              <button
                type="button"
                className={btn}
                disabled={busy !== null}
                onClick={() => act("setMode", { jobId: job.id, mode: job.mode === "link" ? "login" : "link" })}
              >
                {job.mode === "link" ? "Use browser login" : "Use approval link"}
              </button>
              <button type="button" className={btn} disabled={busy !== null} onClick={() => act("dismiss", { jobId: job.id })}>
                Dismiss
              </button>
            </div>
          </article>
        ))}
      </section>

      <LinkMessages key={`${data.linkMessageEn}${data.linkMessageRu}`} data={data} busy={busy !== null} act={act} />

      <PhoneSetup />

      <details className="border-2 border-border bg-card p-4" open={!data.paired}>
        <summary className="cursor-pointer font-bold">PC connection</summary>
        <p className="mt-3 text-sm text-muted-foreground">
          Creates a private key for the manager on your PC. Creating a new key disconnects the old one.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className={data.paired ? btn : primaryBtn}
            disabled={busy !== null}
            onClick={async () => setToken((await act("pair"))?.token ?? null)}
          >
            {data.paired ? "Create new key" : "Connect a PC"}
          </button>
          {data.paired && (
            <button type="button" className={btn} disabled={busy !== null} onClick={() => act("unpair").then(() => setToken(null))}>
              Disconnect PC
            </button>
          )}
        </div>
        {token && (
          <div className="mt-3">
            <label htmlFor="pc-key" className="text-sm font-bold">
              Paste this in the manager under “Connect to Ledger”. It is shown only once.
            </label>
            <input id="pc-key" readOnly value={token} onFocus={(e) => e.currentTarget.select()} className="mt-2 w-full border-2 border-input bg-background px-3 py-2 text-sm" />
          </div>
        )}
      </details>

      {finished.length > 0 && (
        <details className="border-2 border-border bg-card p-4">
          <summary className="cursor-pointer font-bold">Finished in the last 12 hours ({finished.length})</summary>
          <ul className="mt-3 flex flex-col gap-2 text-sm">
            {finished.map((job) => (
              <li key={job.id} className="flex flex-wrap justify-between gap-2 border-t-2 border-border pt-2">
                <Link href={`/orders/${job.entryId}`} className="min-w-0 break-words hover:underline">
                  {job.service} · {job.buyer}
                </Link>
                <span className={job.status === "done" ? "text-positive" : "text-muted-foreground"}>{job.detail || STATUS_LABELS[job.status]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function LinkMessages({
  data,
  busy,
  act,
}: {
  data: LiveState
  busy: boolean
  act: (action: string, extra?: Record<string, unknown>) => Promise<unknown>
}) {
  const [en, setEn] = useState(data.linkMessageEn)
  const [ru, setRu] = useState(data.linkMessageRu)
  const area = "field-sizing-content mt-1 min-h-32 w-full border-2 border-input bg-background px-3 py-2 text-sm outline-none focus:border-primary"
  return (
    <details className="border-2 border-border bg-card p-4">
      <summary className="cursor-pointer font-bold">
        Approval link messages <span className="font-normal text-muted-foreground">· sent {data.linkSendEnabled ? "automatically" : "only when you press Send link"}</span>
      </summary>
      <label className="mt-3 block text-sm">
        <span className="font-bold">GameBoost and U7BUY</span>
        <textarea value={en} onChange={(e) => setEn(e.target.value)} className={area} />
      </label>
      <label className="mt-3 block text-sm">
        <span className="font-bold">PlayerOK</span>
        <textarea value={ru} onChange={(e) => setRu(e.target.value)} className={area} />
      </label>
      <p className="mt-1 text-xs text-muted-foreground">{"{link}"} is replaced with the Epic approval link.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={btn} disabled={busy || (en === data.linkMessageEn && ru === data.linkMessageRu)} onClick={() => act("setLinkMessages", { en, ru })}>
          Save messages
        </button>
        <button type="button" className={data.linkSendEnabled ? btn : primaryBtn} disabled={busy} onClick={() => act("setLinkSend", { value: !data.linkSendEnabled })}>
          {data.linkSendEnabled ? "Stop automatic sending" : "Send automatically"}
        </button>
      </div>
    </details>
  )
}
