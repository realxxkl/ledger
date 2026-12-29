"use client"

import { ChevronDown, LoaderCircle, RefreshCw, Save } from "lucide-react"
import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import useSWR from "swr"

type Offer = {
  offer_id: string
  title: string
  price_eur: number | null
  price_usd: number | null
  enabled: boolean
  min_eur: number | null
  max_eur: number | null
  below_minimum: "keep" | "minimum" | "maximum"
  rival: string | null
  same_delivery: boolean
  lowest_eur: number | null
  lowest_seller: string | null
  rival_count: number | null
  state: string | null
  next_eur: number | null
  reason: string | null
  checked_at: string | null
  changes_last_hour: number
}

type View = {
  hasApiKey: boolean
  maxChangesPerHour: number
  settings: {
    enabled: boolean
    interval_sec: number
    undercut: number
    max_drop_percent: number
    ignored_sellers: string
    last_run_at: string | null
    last_error: string | null
    blocked: boolean
    stale: boolean
  }
  offers: Offer[]
  log: Array<{ id: string; title: string | null; offer_id: string; at: string; from_eur: number; to_eur: number; reason: string; error: string | null }>
}

const field = "h-9 w-full min-w-0 border-2 border-input bg-background px-2 text-sm font-bold text-foreground outline-none focus:border-primary"
const labelCls = "flex min-w-0 flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground"
const btn =
  "inline-flex min-h-9 items-center justify-center gap-2 border-2 border-border px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
const primaryBtn =
  "inline-flex min-h-9 items-center justify-center gap-2 border-2 border-primary bg-primary px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"

const eur = (value: number | null) => (value === null ? "–" : `€${value.toFixed(value < 1 ? 4 : 2)}`)
const time = (value: string) => new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })

function ago(value: string | null) {
  if (!value) return "never"
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1000))
  if (seconds < 90) return `${seconds}s ago`
  return seconds < 5400 ? `${Math.round(seconds / 60)} min ago` : time(value)
}

async function call(body?: Record<string, unknown>): Promise<View> {
  const res = await fetch(
    "/api/gameboost/repricer",
    body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  )
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || "Could not reach the Ledger.")
  return data as View
}

export function GameboostRepricer({ onPricesChanged }: { onPricesChanged: () => void }) {
  const { data, mutate, error: loadError } = useSWR("gameboost-repricer", () => call(), { refreshInterval: 10_000 })
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")

  async function act(name: string, body: Record<string, unknown>): Promise<boolean> {
    setBusy(name)
    setError("")
    try {
      await mutate(await call(body), { revalidate: false })
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.")
      return false
    } finally {
      setBusy("")
    }
  }

  // While this page is open it also keeps the rounds going, in case the PC is off.
  const on = data?.settings.enabled ?? false
  useEffect(() => {
    if (!on) return
    const timer = setInterval(() => void call({ action: "tick" }).then((view) => mutate(view, { revalidate: false }), () => undefined), 30_000)
    return () => clearInterval(timer)
  }, [on, mutate])

  // Lets the offer list below show new prices.
  const newest = data?.log[0]?.id
  const seen = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!data) return
    if (seen.current !== undefined && seen.current !== (newest ?? "")) onPricesChanged()
    seen.current = newest ?? ""
  }, [data, newest, onPricesChanged])

  if (!data) {
    return (
      <p className="border-b-2 border-border px-5 py-4 text-sm text-muted-foreground" role={loadError ? "alert" : undefined}>
        {loadError ? "Auto-pricing could not be loaded." : "Loading auto-pricing…"}
      </p>
    )
  }

  const { settings, offers, log } = data
  const active = offers.filter((o) => o.enabled).length
  const asking = offers.filter((o) => o.state === "ask" && o.enabled).length
  return (
    <section aria-label="Auto-pricing" className="border-b-2 border-border bg-background/40">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <div className="min-w-0">
          <h3 className="text-sm font-black uppercase tracking-wider">
            Auto-pricing <span className={on ? "text-positive" : "text-muted-foreground"}>· {on ? "on" : "off"}</span>
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {active} of {offers.length} offers switched on · last check {ago(settings.last_run_at)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} disabled={Boolean(busy) || !data.hasApiKey} onClick={() => act("check", { action: "check" })}>
            {busy === "check" ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw className="size-4" aria-hidden="true" />}
            {busy === "check" ? "Checking…" : "Check prices now"}
          </button>
          <button type="button" className={on ? btn : primaryBtn} disabled={Boolean(busy) || (!on && !data.hasApiKey)} onClick={() => act("power", { action: "settings", enabled: !on })}>
            {on ? "Turn off" : "Turn on"}
          </button>
        </div>
      </div>

      {!data.hasApiKey && (
        <p className="px-5 pb-4 text-sm font-bold text-fee">
          Auto-pricing needs your GameBoost API key.{" "}
          <Link href="/?tab=settings" className="underline">
            Add it in Settings
          </Link>
          .
        </p>
      )}
      {(error || settings.last_error) && (
        <p role="alert" className="px-5 pb-4 text-sm font-bold text-negative">
          {error || settings.last_error}
        </p>
      )}
      {settings.stale && !settings.blocked && (
        <p className="px-5 pb-4 text-sm font-bold text-fee">Checks have stopped. Keep the Epic Manager running on your PC, or leave this page open.</p>
      )}
      {asking > 0 && <p className="px-5 pb-4 text-sm font-bold text-fee">{asking} offer(s) need your OK for a big price drop.</p>}

      {offers.length === 0 ? (
        data.hasApiKey && <p className="px-5 pb-5 text-sm text-muted-foreground">Press “Check prices now” to load your listed offers and their rivals. Nothing is changed while auto-pricing is off.</p>
      ) : (
        <ul className="divide-y divide-border border-t border-border">
          {offers.map((offer) => (
            <OfferRow
              key={`${offer.offer_id}:${offer.enabled}:${offer.min_eur}:${offer.max_eur}:${offer.below_minimum}:${offer.rival}:${offer.same_delivery}`}
              offer={offer}
              on={on}
              limit={data.maxChangesPerHour}
              busy={Boolean(busy)}
              act={act}
            />
          ))}
        </ul>
      )}

      <RoundSettings key={`${settings.interval_sec}:${settings.undercut}:${settings.max_drop_percent}:${settings.ignored_sellers}`} settings={settings} busy={Boolean(busy)} act={act} />

      <details className="border-t border-border">
        <summary className="cursor-pointer px-5 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground hover:text-primary">Price changes ({log.length})</summary>
        {log.length === 0 ? (
          <p className="px-5 pb-4 text-sm text-muted-foreground">No price has been changed yet.</p>
        ) : (
          <ul className="max-h-72 divide-y divide-border overflow-y-auto border-t border-border text-xs">
            {log.map((row) => (
              <li key={row.id} className="px-5 py-2.5">
                <p className="break-words font-bold">
                  {eur(row.from_eur)} → {eur(row.to_eur)} · {row.title ?? `Offer #${row.offer_id}`}
                </p>
                <p className={`mt-0.5 [overflow-wrap:anywhere] ${row.error ? "text-negative" : "text-muted-foreground"}`}>
                  {time(row.at)} · {row.error ? `Failed: ${row.error}` : row.reason}
                </p>
              </li>
            ))}
          </ul>
        )}
      </details>
    </section>
  )
}

type Act = (name: string, body: Record<string, unknown>) => Promise<boolean>

function OfferRow({ offer, on, limit, busy, act }: { offer: Offer; on: boolean; limit: number; busy: boolean; act: Act }) {
  const [min, setMin] = useState(offer.min_eur?.toString() ?? "")
  const [max, setMax] = useState(offer.max_eur?.toString() ?? "")
  const [below, setBelow] = useState(offer.below_minimum)
  const [rival, setRival] = useState(offer.rival ?? "")
  const [sameDelivery, setSameDelivery] = useState(offer.same_delivery)
  const dirty =
    min !== (offer.min_eur?.toString() ?? "") ||
    max !== (offer.max_eur?.toString() ?? "") ||
    below !== offer.below_minimum ||
    rival !== (offer.rival ?? "") ||
    sameDelivery !== offer.same_delivery
  const save = (enabled: boolean) =>
    act(`offer:${offer.offer_id}`, { action: "offer", offerId: offer.offer_id, enabled, min, max, belowMinimum: below, rival, sameDelivery })

  const rate = offer.price_usd && offer.price_eur ? offer.price_usd / offer.price_eur : null
  const usd = (value: string) => (rate && Number(value) > 0 ? `≈ $${(Number(value) * rate).toFixed(2)}` : "")
  const needsOk = offer.state === "ask" && offer.next_eur !== null
  const status =
    offer.state === "preview" && offer.next_eur !== null
      ? `Would change to ${eur(offer.next_eur)}. ${offer.reason}`
      : (offer.reason ?? "Not checked yet")
  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-60">
          <p className="break-words font-bold">{offer.title}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Yours <strong className="text-foreground">{eur(offer.price_eur)}</strong>
            {offer.price_usd !== null && ` ($${offer.price_usd.toFixed(2)})`} · Lowest rival{" "}
            <strong className="text-foreground">{eur(offer.lowest_eur)}</strong>
            {offer.lowest_seller && ` by ${offer.lowest_seller}`}
            {offer.rival_count !== null && ` · ${offer.rival_count} rival offer${offer.rival_count === 1 ? "" : "s"}`}
          </p>
          <p
            className={`mt-1 text-xs [overflow-wrap:anywhere] ${
              offer.state === "error" ? "font-bold text-negative" : needsOk ? "font-bold text-fee" : offer.state === "changed" ? "text-positive" : "text-muted-foreground"
            }`}
          >
            {status}
            {offer.changes_last_hour > 0 && ` · ${offer.changes_last_hour} of ${limit} changes this hour`}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={offer.enabled}
          aria-label={`Auto-price ${offer.title}`}
          disabled={busy}
          onClick={() => save(!offer.enabled)}
          className={offer.enabled ? primaryBtn : btn}
        >
          {offer.enabled ? (on ? "Auto on" : "Ready") : "Auto off"}
        </button>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)_auto] md:items-start">
        <label className={labelCls}>
          Minimum €
          <input type="number" inputMode="decimal" min="0" step="any" value={min} onChange={(e) => setMin(e.target.value)} placeholder="Required" className={field} />
          <span className="min-h-4 normal-case tracking-normal">{usd(min)}</span>
        </label>
        <label className={labelCls}>
          Maximum €
          <input type="number" inputMode="decimal" min="0" step="any" value={max} onChange={(e) => setMax(e.target.value)} placeholder="Optional" className={field} />
          <span className="min-h-4 normal-case tracking-normal">{usd(max)}</span>
        </label>
        <label className={`${labelCls} col-span-2 md:col-span-1`}>
          If rivals go below my minimum
          <select value={below} onChange={(e) => setBelow(e.target.value as Offer["below_minimum"])} className={field}>
            <option value="keep">Keep my price</option>
            <option value="minimum">Go to my minimum</option>
            <option value="maximum">Go up to my maximum</option>
          </select>
        </label>
        <div className="col-span-2 flex flex-wrap gap-2 md:col-span-1 md:pt-[1.15rem]">
          {needsOk && !dirty && on && offer.enabled && (
            <button type="button" className={primaryBtn} disabled={busy} onClick={() => act("allow", { action: "allowDrop", offerId: offer.offer_id })}>
              Allow {eur(offer.next_eur)}
            </button>
          )}
          <button type="button" className={dirty ? primaryBtn : btn} disabled={busy || !dirty} onClick={() => save(offer.enabled)}>
            <Save className="size-3.5" aria-hidden="true" />
            Save
          </button>
        </div>
      </div>

      <details className="group mt-2" open={Boolean(offer.rival || offer.same_delivery) || undefined}>
        <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-xs font-bold text-muted-foreground hover:text-primary [&::-webkit-details-marker]:hidden">
          <ChevronDown className="size-3.5 transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
          Which rivals to beat
        </summary>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelCls}>
            Only this seller
            <input value={rival} onChange={(e) => setRival(e.target.value)} placeholder="Everyone" autoComplete="off" className={field} />
          </label>
          <label className="flex items-center gap-2 text-sm sm:pt-4">
            <input type="checkbox" checked={sameDelivery} onChange={(e) => setSameDelivery(e.target.checked)} className="size-4 accent-primary" />
            Only offers delivered the same way as mine
          </label>
        </div>
      </details>
    </li>
  )
}

function RoundSettings({ settings, busy, act }: { settings: View["settings"]; busy: boolean; act: Act }) {
  const [undercut, setUndercut] = useState(String(settings.undercut))
  const [maxDropPercent, setMaxDrop] = useState(String(settings.max_drop_percent))
  const [intervalSec, setIntervalSec] = useState(String(settings.interval_sec))
  const [ignoredSellers, setIgnored] = useState(settings.ignored_sellers)
  return (
    <details className="border-t border-border">
      <summary className="cursor-pointer px-5 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground hover:text-primary">Pricing settings</summary>
      <form
        className="grid grid-cols-1 gap-3 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(event) => {
          event.preventDefault()
          void act("settings", { action: "settings", undercut, maxDropPercent, intervalSec, ignoredSellers })
        }}
      >
        <label className={labelCls}>
          Undercut by €
          <input type="number" min="0.000001" step="any" required value={undercut} onChange={(e) => setUndercut(e.target.value)} className={field} />
        </label>
        <label className={labelCls}>
          Ask before a drop over %
          <input type="number" min="1" max="90" step="any" required value={maxDropPercent} onChange={(e) => setMaxDrop(e.target.value)} className={field} />
        </label>
        <label className={labelCls}>
          Check every (seconds)
          <input type="number" min="30" max="3600" required value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} className={field} />
        </label>
        <label className={labelCls}>
          Sellers to ignore
          <input value={ignoredSellers} onChange={(e) => setIgnored(e.target.value)} placeholder="Name, name" autoComplete="off" className={field} />
        </label>
        <button type="submit" disabled={busy} className={`${btn} sm:justify-self-start`}>
          Save settings
        </button>
      </form>
    </details>
  )
}
