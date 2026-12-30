"use client"

import { ChevronDown, CopyPlus, ExternalLink, LoaderCircle, Power, PowerOff, RefreshCw, Rocket, Search, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { PlayerokRepostDialog } from "@/components/playerok-repost-dialog"
import { betterBoostPrice, boostPriceAt, offerProfit, VBUCKS_BOOST_STEPS, type BoostStep, type OfferMoney } from "@/lib/playerok-boost"
import { currency } from "@/lib/types"
import { requestExtensionCookieSync } from "@/lib/playerok-extension-bridge"

export type PlayerokOffer = {
  id: string
  slug: string | null
  title: string
  image: string | null
  price: number
  rawPrice: number
  status: string
  remoteStatus: string | null
  keepInSale: boolean
  onSale: boolean
  amount: number | null
  category: string | null
  fee: number | null
  boost: string | null
  boostUntil: string | null
  sold: number | null
  views: number | null
  listedAt: string | null
  syncedAt: string | null
  /** Dollars from the matching service preset. */
  cost: number | null
  /** Price of the live offer that was posted to replace this one. */
  replacedBy: number | null
}

export type Competitor = { price: number; title: string; url: string; seller: string; rating: number | null; reviews: number | null; turkey: boolean }
export type Market = { amount: number; at: string; offers: Competitor[] }
/** The price to compare with: Turkey-only offers serve other buyers and are cheaper, so they only count when there is nothing else. */
export const lowest = (market?: Market) => market?.offers.find((offer) => !offer.turkey) ?? market?.offers[0]

export const rub = (value: number) => `${Math.round(value).toLocaleString("en-US")} ₽`
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export const buttonClass =
  "inline-flex min-h-9 items-center justify-center gap-2 border-2 border-border px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
export const mainButtonClass =
  "inline-flex min-h-9 items-center justify-center gap-2 border-2 border-primary bg-primary px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"

/** Calls the Ledger, and when Playerok's sign-in ran out renews it through the extension and tries once more. */
export async function askLedger<T>(url: string, init?: RequestInit): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, init)
    const data = await response.json().catch(() => ({}))
    if (response.ok) return data as T
    if (data.auth && attempt === 0 && (await requestExtensionCookieSync({ refreshFirst: true })).ok) continue
    throw new Error(data.error || "Could not reach the Ledger.")
  }
}

const VIEWS = [
  ["sale", "On sale"],
  ["off", "Not on sale"],
  ["finished", "Sold / removed"],
] as const
type View = (typeof VIEWS)[number][0]
const viewOf = (offer: PlayerokOffer): View => (offer.status === "DELETED" ? "finished" : offer.onSale ? "sale" : "off")

const STATUS: Record<string, [label: string, tone: string]> = {
  APPROVED: ["On sale", "border-positive/50 text-positive"],
  PENDING_MODERATION: ["In review", "border-amber-500/50 text-amber-300"],
  PENDING_APPROVAL: ["In review", "border-amber-500/50 text-amber-300"],
  PENDING_STATUS_PAYMENT: ["Boost not paid", "border-amber-500/50 text-amber-300"],
  DRAFT: ["Draft", "border-border text-muted-foreground"],
  DISCONTINUED: ["Off sale", "border-border text-muted-foreground"],
  EXPIRED: ["Expired", "border-border text-muted-foreground"],
  DECLINED: ["Declined", "border-negative/50 text-negative"],
  BLOCKED: ["Blocked", "border-negative/50 text-negative"],
  SOLD: ["Sold", "border-border text-muted-foreground"],
  REMOVED: ["Removed", "border-border text-muted-foreground"],
}

const SYNC_AFTER_MS = 10 * 60_000
const MARKET_AFTER_MS = 30 * 60_000
const ago = (at: number) => {
  const minutes = Math.floor((Date.now() - at) / 60_000)
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} d ago`
}

/** Profit per sale in dollars, with what is taken off on hover and for screen readers. */
export function Profit({ money, offer, price, boostRub }: { money: OfferMoney; offer: PlayerokOffer; price: number; boostRub: number }) {
  const sum = offerProfit(money, { price, cut: offer.fee, boostRub, cost: offer.cost })
  const parts = `${currency(sum.payout)} payout after Playerok's cut, minus ${currency(sum.fee)} platform fee${sum.boost ? `, ${currency(sum.boost)} boost` : ""}${sum.cost === null ? ". Add a cost for this amount in Settings to see the profit" : ` and ${currency(sum.cost)} cost`}.`
  return (
    <span title={parts} className={`text-xs font-bold tabular-nums ${sum.cost === null ? "text-muted-foreground" : sum.profit >= 0 ? "text-positive" : "text-negative"}`}>
      {currency(sum.profit)} {sum.cost === null ? "before cost" : "profit"}
      <span className="sr-only">: {parts}</span>
    </span>
  )
}

function BoostFees({ steps, onClose }: { steps: BoostStep[]; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => box.current?.showModal(), [])
  return (
    <dialog ref={box} aria-labelledby="boost-fees-title" onClose={onClose} className="m-auto max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-md overflow-y-auto border-2 border-border bg-card p-0 text-foreground backdrop:bg-black/70">
      <header className="flex items-center justify-between gap-3 border-b-2 border-border px-5 py-3">
        <h3 id="boost-fees-title" className="font-display text-xl font-black">Boost fees</h3>
        <button type="button" onClick={() => box.current?.close()} aria-label="Close" className={buttonClass}>
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>
      <div className="space-y-4 px-5 py-4 text-sm">
        <table className="w-full tabular-nums">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="pb-2 font-normal">V-Bucks offer price</th>
              <th className="pb-2 text-right font-normal">Boost</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border border-t border-border">
            {steps.map((step, index) => (
              <tr key={step.min}>
                <td className="py-2">{steps[index + 1] ? `${step.min.toLocaleString("en-US")} – ${rub(steps[index + 1].min - 1)}` : `${rub(step.min)} and up`}</td>
                <td className="py-2 text-right font-bold">{rub(step.price)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-muted-foreground">With “Keep on sale” on, Playerok charges this again after every sale. The Ledger takes it off the profit of each order from a boosted offer.</p>
      </div>
    </dialog>
  )
}

export function PlayerokOffersPanel() {
  const [money, setMoney] = useState<OfferMoney | null>(null)
  const [markets, setMarkets] = useState<Map<number, Market>>(() => new Map())
  const [scanning, setScanning] = useState(false)
  const [steps, setSteps] = useState<BoostStep[]>(VBUCKS_BOOST_STEPS)
  const [showFees, setShowFees] = useState(false)
  const [rivals, setRivals] = useState<string | null>(null)
  const [offers, setOffers] = useState<PlayerokOffer[] | null>(null)
  const [view, setView] = useState<View>("sale")
  const [group, setGroup] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [closed, setClosed] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [reposting, setReposting] = useState<PlayerokOffer[] | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [working, setWorking] = useState("")
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)

  const load = useCallback(async () => {
    const data = await askLedger<{ offers: PlayerokOffer[]; markets: Market[]; money: OfferMoney }>("/api/playerok/offers")
    setOffers(data.offers)
    setMoney(data.money)
    setMarkets(new Map(data.markets.map((market) => [market.amount, market])))
    return data
  }, [])

  const scan = useCallback(async (list: PlayerokOffer[], quiet = false) => {
    const amounts = [...new Set(list.filter((offer) => offer.status !== "DELETED").map((offer) => offer.amount))].filter((amount): amount is number => amount !== null).slice(0, 40)
    if (!amounts.length) return
    setScanning(true)
    try {
      const data = await askLedger<{ markets: Market[]; failed: number }>("/api/playerok/offers/market", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amounts }),
      })
      setMarkets((current) => new Map([...current, ...data.markets.map((market) => [market.amount, market] as const)]))
      if (!quiet) {
        setNote(
          data.failed
            ? { text: `Checked ${data.markets.length} of ${amounts.length} amounts. Playerok did not answer for the rest, so try again in a minute.`, bad: true }
            : { text: `Lowest competitor prices are up to date for ${amounts.length} amount${amounts.length === 1 ? "" : "s"}.` },
        )
      }
    } catch (error) {
      if (!quiet) setNote({ text: error instanceof Error ? error.message : "Could not read the market.", bad: true })
    } finally {
      setScanning(false)
    }
  }, [])

  const sync = useCallback(
    async (quiet = false) => {
      setSyncing(true)
      if (!quiet) setNote(null)
      try {
        const { count } = await askLedger<{ count: number }>("/api/playerok/offers", { method: "POST" })
        const { offers: list, markets: known } = await load()
        void askLedger<{ steps: BoostStep[] }>("/api/playerok/offers?steps=1").then((data) => setSteps(data.steps), () => undefined)
        const fresh = new Set(known.filter((market) => Date.now() - Date.parse(market.at) < MARKET_AFTER_MS).map((market) => market.amount))
        void scan(list.filter((offer) => offer.amount !== null && !fresh.has(offer.amount)), true)
        if (!quiet) setNote({ text: `Up to date: ${count} listing${count === 1 ? "" : "s"} on Playerok.` })
      } catch (error) {
        setNote({ text: error instanceof Error ? error.message : "Could not read Playerok.", bad: true })
      } finally {
        setSyncing(false)
      }
    },
    [load, scan],
  )

  useEffect(() => {
    load().then(
      ({ offers: list, markets: known }) => {
        const newest = Math.max(0, ...list.map((offer) => (offer.syncedAt ? Date.parse(offer.syncedAt) : 0)))
        if (Date.now() - newest > SYNC_AFTER_MS) return void sync(true)
        void askLedger<{ steps: BoostStep[] }>("/api/playerok/offers?steps=1").then((data) => setSteps(data.steps), () => undefined)
        const fresh = new Set(known.filter((market) => Date.now() - Date.parse(market.at) < MARKET_AFTER_MS).map((market) => market.amount))
        void scan(list.filter((offer) => offer.amount !== null && !fresh.has(offer.amount)), true)
      },
      (error) => {
        setOffers([])
        setNote({ text: error instanceof Error ? error.message : "Could not load your offers.", bad: true })
      },
    )
  }, [load, scan, sync])

  const all = useMemo(() => offers ?? [], [offers])
  const query = search.trim().toLowerCase()
  const inView = all.filter((offer) => viewOf(offer) === view && (!query || offer.title.toLowerCase().includes(query)))

  const groups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; short: string; order: number; offers: PlayerokOffer[] }>()
    for (const offer of inView) {
      const key = offer.amount ? String(offer.amount) : `other:${offer.category ?? ""}`
      const found = map.get(key)
      if (found) found.offers.push(offer)
      else {
        const label = offer.amount ? `${offer.amount.toLocaleString("en-US")} V-Bucks` : offer.category || "Other"
        map.set(key, { key, label, short: offer.amount ? offer.amount.toLocaleString("en-US") : label, order: offer.amount ?? Number.MAX_SAFE_INTEGER, offers: [offer] })
      }
    }
    return [...map.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, view, query])
  const shown = groups.some((entry) => entry.key === group) ? groups.filter((entry) => entry.key === group) : groups

  const chosen = all.filter((offer) => selected.has(offer.id))
  const busy = Boolean(working) || syncing
  const lastSync = Math.max(0, ...all.map((offer) => (offer.syncedAt ? Date.parse(offer.syncedAt) : 0)))

  const select = (list: PlayerokOffer[], on: boolean) =>
    setSelected((current) => {
      const next = new Set(current)
      for (const offer of list) {
        if (on) next.add(offer.id)
        else next.delete(offer.id)
      }
      return next
    })

  async function setSale(list: PlayerokOffer[], onSale: boolean) {
    const todo = list.filter((offer) => offer.onSale !== onSale && offer.status !== "DELETED")
    if (!todo.length) return setNote({ text: `Nothing to change: they are already ${onSale ? "on" : "off"} sale.` })
    if (todo.length > 1 && !window.confirm(`${onSale ? "Put" : "Take"} ${todo.length} offers ${onSale ? "on" : "off"} sale on Playerok?`)) return
    setNote(null)
    const problems: string[] = []
    for (const [index, offer] of todo.entries()) {
      setWorking(`${index + 1} of ${todo.length}: ${offer.title}`)
      if (index) await pause(1600)
      let problem = "Playerok is limiting requests. Try this one again in a minute."
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await fetch("/api/playerok/offers/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemId: offer.id, action: onSale ? "republish" : "discontinue" }),
        }).catch(() => null)
        const data = await response?.json().catch(() => ({}))
        if (response?.ok && data?.success) {
          problem = ""
          break
        }
        if (response?.status === 429 || data?.rateLimited) {
          await pause(Math.max(Number(data?.retryAfterMs) || 0, 6000 * (attempt + 1)))
          continue
        }
        problem = data?.error || "Could not reach the Ledger."
        if (attempt === 0 && /cookie|session|HTTP 40[13]/i.test(problem) && (await requestExtensionCookieSync({ refreshFirst: true })).ok) continue
        break
      }
      if (problem) problems.push(`${offer.title}: ${problem}`)
    }
    setWorking("")
    setSelected(new Set())
    await load().catch(() => undefined)
    const done = todo.length - problems.length
    setNote(
      problems.length
        ? { text: `${done} changed, ${problems.length} not. ${problems.slice(0, 2).join(" · ")}`, bad: true }
        : { text: `${done} offer${done === 1 ? "" : "s"} now ${onSale ? "on" : "off"} sale.` },
    )
  }

  return (
    <>
      <header className="flex flex-wrap items-end justify-between gap-3 px-4 py-4 sm:px-5">
        <div>
          <h2 className="font-display text-2xl font-black uppercase tracking-tight">Playerok offers</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {syncing ? "Reading your listings from Playerok…" : lastSync ? `Read from Playerok ${ago(lastSync)}` : "Not read from Playerok yet"}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setShowFees(true)} className={buttonClass}>
            <Rocket className="size-3.5" aria-hidden="true" />
            Boost fees
          </button>
          <button type="button" onClick={() => void scan(all)} disabled={busy || scanning || !all.length} className={buttonClass}>
            <Search className={`size-3.5 ${scanning ? "animate-pulse motion-reduce:animate-none" : ""}`} aria-hidden="true" />
            {scanning ? "Checking market…" : "Check market"}
          </button>
          <button type="button" onClick={() => void sync()} disabled={busy} className={buttonClass}>
            <RefreshCw className={`size-3.5 ${syncing ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden="true" />
            Sync
          </button>
        </div>
      </header>

      <div className="flex flex-wrap gap-3 border-y-2 border-border px-4 py-3 sm:px-5">
        <div className="flex flex-wrap" role="group" aria-label="Which offers to show">
          {VIEWS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={view === key}
              onClick={() => setView(key)}
              className={`-ml-0.5 min-h-9 border-2 px-3 py-1.5 text-xs font-bold first:ml-0 ${view === key ? "relative border-primary text-primary" : "border-border text-muted-foreground hover:text-foreground"}`}
            >
              {label} <span className="tabular-nums">{all.filter((offer) => viewOf(offer) === key).length}</span>
            </button>
          ))}
        </div>
        <label className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <span className="sr-only">Search titles</span>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search titles"
            className="min-h-9 w-full border-2 border-input bg-background py-1.5 pl-9 pr-3 text-sm outline-none focus:border-primary"
          />
        </label>
      </div>

      {groups.length > 1 && (
        <nav aria-label="V-Bucks amount" className="sticky top-0 z-10 flex gap-1.5 overflow-x-auto border-b-2 border-border bg-card px-4 py-2.5 sm:flex-wrap sm:px-5">
          {[{ key: null, short: "All", offers: inView }, ...groups].map((entry) => {
            const on = entry.key === null ? shown === groups : shown !== groups && entry.key === group
            return (
              <button
                key={entry.key ?? "all"}
                type="button"
                aria-pressed={on}
                onClick={() => setGroup(entry.key)}
                className={`shrink-0 border-2 px-2.5 py-1 text-xs font-bold tabular-nums ${on ? "border-primary bg-primary text-primary-foreground" : "border-border hover:border-primary"}`}
              >
                {entry.short} <span className={on ? "" : "text-muted-foreground"}>· {entry.offers.length}</span>
              </button>
            )
          })}
        </nav>
      )}

      {note && (
        <p role={note.bad ? "alert" : "status"} className={`border-b-2 border-border px-4 py-3 text-sm font-bold sm:px-5 ${note.bad ? "text-negative" : "text-positive"}`}>
          {note.text}
        </p>
      )}

      {offers === null || (syncing && !all.length) ? (
        <p className="flex items-center justify-center gap-2 px-5 py-12 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          {offers === null ? "Loading your offers…" : "Reading your listings from Playerok…"}
        </p>
      ) : !shown.length ? (
        <p className="px-5 py-12 text-center text-sm text-muted-foreground">
          {query ? "No offer has that in its title." : all.length ? "No offers here." : "No offers yet. Press Sync to read them from Playerok."}
        </p>
      ) : (
        shown.map((entry) => {
          const open = !closed.has(entry.key)
          const picked = entry.offers.filter((offer) => selected.has(offer.id)).length
          const market = entry.offers[0].amount ? markets.get(entry.offers[0].amount) : undefined
          const rival = lowest(market)
          const mine = Math.min(...entry.offers.map((offer) => offer.price))
          return (
            <section key={entry.key} aria-label={entry.label} className="border-b-2 border-border last:border-b-0">
              <div className="flex items-center gap-3 bg-muted/30 px-4 py-2.5 sm:px-5">
                <input
                  type="checkbox"
                  aria-label={`Select all ${entry.label} offers`}
                  className="size-4 shrink-0 accent-primary"
                  checked={picked === entry.offers.length}
                  ref={(box) => {
                    if (box) box.indeterminate = picked > 0 && picked < entry.offers.length
                  }}
                  onChange={(event) => select(entry.offers, event.target.checked)}
                />
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() =>
                    setClosed((current) => {
                      const next = new Set(current)
                      if (!next.delete(entry.key)) next.add(entry.key)
                      return next
                    })
                  }
                  className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 text-left"
                >
                  <span className="font-display text-lg font-black tabular-nums">{entry.label}</span>
                  <span className="text-xs text-muted-foreground">
                    {entry.offers.length} offer{entry.offers.length === 1 ? "" : "s"} · from {rub(Math.min(...entry.offers.map((offer) => offer.price)))}
                  </span>
                  <ChevronDown className={`ml-auto size-4 self-center transition-transform motion-reduce:transition-none ${open ? "" : "-rotate-90"}`} aria-hidden="true" />
                </button>
              </div>
              {market && (
                <div className="border-t border-border bg-muted/30 px-4 py-2 text-sm sm:px-5">
                  {rival ? (
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span>
                        Lowest competitor{rival.turkey ? " (Turkey only)" : ""}: <b className="tabular-nums">{rub(rival.price)}</b>
                      </span>
                      {view === "sale" && (
                        <span className={`text-xs font-bold tabular-nums ${mine <= rival.price ? "text-positive" : "text-amber-300"}`}>
                          {mine < rival.price ? `you are ${rub(rival.price - mine)} cheaper` : mine === rival.price ? "same as your lowest" : `your lowest is ${rub(mine - rival.price)} more`}
                        </span>
                      )}
                      <button type="button" aria-expanded={rivals === entry.key} onClick={() => setRivals(rivals === entry.key ? null : entry.key)} className="ml-auto min-h-6 text-xs font-bold underline underline-offset-2 hover:text-primary">
                        {rivals === entry.key ? "Hide" : `Cheapest ${market.offers.length}`}
                      </button>
                    </div>
                  ) : (
                    <span className="text-muted-foreground">Nobody else sells this amount right now.</span>
                  )}
                  {rivals === entry.key && (
                    <ol className="mt-2 divide-y divide-border border-t border-border">
                      {market.offers.map((offer) => (
                        <li key={offer.url} className="flex items-baseline gap-3 py-1.5 text-xs">
                          <b className="w-16 shrink-0 text-right tabular-nums">{rub(offer.price)}</b>
                          <a href={offer.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate hover:text-primary">
                            {offer.title}
                          </a>
                          <span className="hidden shrink-0 text-muted-foreground sm:inline">
                            {offer.turkey ? "Turkey · " : ""}
                            {offer.seller}
                            {offer.reviews !== null ? ` · ${offer.reviews.toLocaleString("en-US")} reviews` : ""}
                          </span>
                        </li>
                      ))}
                      <li className="pt-1.5 text-xs text-muted-foreground">Checked {ago(Date.parse(market.at))}, without your own offers.</li>
                    </ol>
                  )}
                </div>
              )}
              {open && (
                <ul className="divide-y divide-border">
                  {entry.offers.map((offer) => {
                    const known = STATUS[offer.remoteStatus ?? ""]
                    const [label, tone] = offer.onSale ? STATUS.APPROVED : known && known !== STATUS.APPROVED ? known : STATUS.DISCONTINUED
                    return (
                      <li key={offer.id} className={`grid grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5 lg:grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] ${selected.has(offer.id) ? "bg-primary/5" : ""}`}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${offer.title}`}
                          className="size-4 accent-primary"
                          checked={selected.has(offer.id)}
                          onChange={(event) => select([offer], event.target.checked)}
                        />
                        {offer.image ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={offer.image} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-11 w-14 object-cover" />
                        ) : (
                          <span className="h-11 w-14 bg-muted" />
                        )}
                        <div className="min-w-0">
                          <a
                            href={`https://playerok.com/products/${encodeURIComponent(offer.slug || offer.id)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="line-clamp-2 text-sm font-bold [overflow-wrap:anywhere] hover:text-primary"
                          >
                            {offer.title}
                            <ExternalLink className="ml-1.5 inline size-3 text-muted-foreground" aria-hidden="true" />
                          </a>
                          <p className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                            <span className={`border px-1.5 text-[11px] font-bold ${tone}`}>{label}</span>
                            {offer.boost && offer.boost !== "DEFAULT" && (
                              <span className="inline-flex items-center gap-1 font-bold text-primary">
                                <Rocket className="size-3" aria-hidden="true" />
                                Boosted{offer.boostUntil ? ` until ${new Date(offer.boostUntil).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : ""}
                              </span>
                            )}
                            {offer.boost && offer.boost !== "DEFAULT" && offer.onSale && offer.amount !== null && betterBoostPrice(steps, offer.price) && (
                              <span className="font-bold text-amber-300">{rub(betterBoostPrice(steps, offer.price)!.price)} would leave you more</span>
                            )}
                            {offer.replacedBy !== null && (
                              <span className="font-bold text-amber-300">
                                You reposted this at {rub(offer.replacedBy)}.{" "}
                                <button type="button" disabled={busy} onClick={() => void setSale([offer], false)} className="min-h-6 text-left underline underline-offset-2">
                                  Take this one off sale
                                </button>
                              </span>
                            )}
                            {offer.keepInSale && <span>Stays after a sale</span>}
                            {offer.sold !== null && <span className="tabular-nums">{offer.sold} sold</span>}
                            {offer.views !== null && <span className="tabular-nums">{offer.views} views</span>}
                          </p>
                        </div>
                        <p className="col-span-2 col-start-1 text-right text-lg font-black tabular-nums lg:col-span-1 lg:col-start-auto">
                          {offer.rawPrice > offer.price && <s className="mr-2 block text-xs font-normal text-muted-foreground lg:mr-0">{rub(offer.rawPrice)}</s>}
                          {rub(offer.price)}
                          {money && (
                            <span className="block leading-tight">
                              <Profit money={money} offer={offer} price={offer.price} boostRub={offer.boost && offer.boost !== "DEFAULT" ? boostPriceAt(steps, offer.price) : 0} />
                            </span>
                          )}
                        </p>
                        <div className="flex flex-wrap justify-end gap-2">
                          <button type="button" disabled={busy} onClick={() => setReposting([offer])} className={mainButtonClass}>
                            <CopyPlus className="size-3.5" aria-hidden="true" />
                            Repost
                          </button>
                          {offer.status !== "DELETED" && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void setSale([offer], !offer.onSale)}
                              aria-label={`${offer.onSale ? "Take off sale" : "Put on sale"}: ${offer.title}`}
                              title={offer.onSale ? "Take off sale" : "Put on sale"}
                              className={buttonClass}
                            >
                              {offer.onSale ? <PowerOff className="size-3.5" aria-hidden="true" /> : <Power className="size-3.5" aria-hidden="true" />}
                            </button>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )
        })
      )}

      {(chosen.length > 0 || working) && (
        <div className="sticky bottom-0 z-20 flex flex-wrap items-center gap-2 border-t-2 border-primary bg-card px-4 py-3 sm:px-5">
          <p role="status" className="mr-auto min-w-0 text-sm font-bold">
            {working || `${chosen.length} selected`}
          </p>
          <button type="button" disabled={busy || !chosen.length} onClick={() => setReposting(chosen)} className={mainButtonClass}>
            <CopyPlus className="size-3.5" aria-hidden="true" />
            Repost / reprice
          </button>
          <button type="button" disabled={busy} onClick={() => void setSale(chosen, true)} className={buttonClass}>
            <Power className="size-3.5" aria-hidden="true" />
            Put on sale
          </button>
          <button type="button" disabled={busy} onClick={() => void setSale(chosen, false)} className={buttonClass}>
            <PowerOff className="size-3.5" aria-hidden="true" />
            Take off sale
          </button>
          <button type="button" disabled={busy} onClick={() => setSelected(new Set())} aria-label="Clear the selection" className={buttonClass}>
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {showFees && <BoostFees steps={steps} onClose={() => setShowFees(false)} />}
      {reposting && (
        <PlayerokRepostDialog
          offers={reposting}
          steps={steps}
          markets={markets}
          money={money}
          onClose={(posted) => {
            setReposting(null)
            if (!posted) return
            setSelected(new Set())
            void load()
          }}
        />
      )}
    </>
  )
}
