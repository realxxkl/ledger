"use client"

import { useState } from "react"
import useSWR from "swr"

type Phone = { paired: boolean; online: boolean; name: string | null }
const btn =
  "inline-flex min-h-11 items-center border-2 border-border px-3 text-sm font-bold uppercase tracking-wider transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
const primaryBtn =
  "inline-flex min-h-11 items-center border-2 border-primary bg-primary px-3 text-sm font-bold uppercase tracking-wider text-primary-foreground disabled:opacity-50"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error("Could not load the phone connection.")
  return (await res.json()) as Phone
}

export function PhoneSetup() {
  const [code, setCode] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const { data, mutate } = useSWR("/api/live/phone", fetcher, { refreshInterval: code ? 3000 : 15000 })

  async function act(action: "pair" | "unpair") {
    setBusy(true)
    setError("")
    try {
      const res = await fetch("/api/live/phone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
      const payload = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      if (!res.ok) throw new Error(payload.error || "That did not work.")
      setCode(payload.code ?? null)
      await mutate()
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.")
    } finally {
      setBusy(false)
    }
  }

  const host = typeof window === "undefined" ? "" : window.location.host
  return (
    <details className="border-2 border-border bg-card p-4">
      <summary className="cursor-pointer font-bold">
        Phone screenshots{" "}
        <span className={`font-normal ${data?.online ? "text-positive" : "text-muted-foreground"}`}>
          · {!data ? "…" : data.online ? `${data.name} ready` : data.paired ? `${data.name} connected, switched off` : "no phone connected"}
        </span>
      </summary>
      <ol className="mt-3 flex list-decimal flex-col gap-3 pl-5 text-sm">
        <li>
          Open this page on your Android phone and install the app. To update it, download it again and install it over the old one.
          <div className="mt-2">
            <a href="/ledger-snap.apk" download className={btn}>
              Download Ledger Snap
            </a>
          </div>
        </li>
        <li>
          Connect it. The code works once and lasts 10 minutes.
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={data?.paired ? btn : primaryBtn} disabled={busy} onClick={() => act("pair")}>
              {data?.paired ? "Connect another phone" : "Get a code"}
            </button>
            {data?.paired && (
              <button type="button" className={btn} disabled={busy} onClick={() => act("unpair")}>
                Disconnect phone
              </button>
            )}
          </div>
          {code && (
            <div className="mt-3 border-2 border-border p-3">
              <p className="font-mono text-2xl font-black tracking-[0.2em]">{`${code.slice(0, 4)}-${code.slice(4)}`}</p>
              <p className="mt-1 break-words text-muted-foreground">Type it in the app with the address {host}, or on the phone itself:</p>
              <a href={`ledgersnap://pair?host=${encodeURIComponent(host)}&code=${code}`} className={`${primaryBtn} mt-2`}>
                Open in Ledger Snap
              </a>
            </div>
          )}
        </li>
        <li>Turn it on in the app before you play. On an order, press “Phone screenshot &amp; complete”.</li>
      </ol>
      {error && (
        <p role="alert" className="mt-3 text-sm font-bold text-negative">
          {error}
        </p>
      )}
    </details>
  )
}
