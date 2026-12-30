"use client"

import { Check, ExternalLink, LoaderCircle, Rocket, TriangleAlert, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { askLedger, buttonClass, lowest, mainButtonClass, pause, Profit, rub, type Market, type PlayerokOffer } from "@/components/playerok-offers-panel"
import { betterBoostPrice, offerProfit, type BoostStep, type OfferMoney } from "@/lib/playerok-boost"
import { currency } from "@/lib/types"
import { requestExtensionCookieSync } from "@/lib/playerok-extension-bridge"

type Option = { name: string; type: string; price: number; period: number | null; min: number; max: number | null }
type Quote = { price: number; options: Option[]; exact: boolean }
type Result = { state: "done" | "continue" | "failed" | "unknown"; retry?: boolean; auth?: boolean; error?: string; url?: string; status?: string; warning?: string }
type Row = { offer: PlayerokOffer; key: string; price: string; working?: boolean; result?: Result }

const MAX_PRICE = 1_000_000
const FALLBACK_FEE = 0.1
const field = "w-full border-2 border-input bg-background px-3 py-2 text-sm outline-none focus:border-primary"
const priceOf = (row: Row) => (/^\d+$/.test(row.price) && Number(row.price) >= 1 && Number(row.price) <= MAX_PRICE ? Number(row.price) : null)
const finished = (row: Row) => row.result?.state === "done" || row.result?.state === "unknown"

/** Copies one or many Playerok listings as new ones, with the same choices Playerok's own form has. */
export function PlayerokRepostDialog({ offers, steps, markets, money, onClose }: { offers: PlayerokOffer[]; steps: BoostStep[]; markets: Map<number, Market>; money: OfferMoney | null; onClose: (posted: boolean) => void }) {
  const box = useRef<HTMLDialogElement>(null)
  const [rows, setRows] = useState<Row[]>(() => offers.map((offer) => ({ offer, key: crypto.randomUUID(), price: String(Math.round(offer.price)) })))
  const [details, setDetails] = useState<{ name: string; description: string; images: string[] } | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [keep, setKeep] = useState(() => offers.every((offer) => offer.keepInSale))
  const [stopOld, setStopOld] = useState(true)
  const [boost, setBoost] = useState<{ type: string; name: string } | null>(null)
  const [quotes, setQuotes] = useState<Record<string, Quote[]>>({})
  const [balance, setBalance] = useState<number | null>(null)
  const [rule, setRule] = useState<{ kind: "percent" | "add" | "exact" | "under"; value: string }>({ kind: "percent", value: "" })
  const [running, setRunning] = useState(false)
  const [problem, setProblem] = useState("")
  const [asking, setAsking] = useState(false)
  const stop = useRef(false)
  const single = offers.length === 1

  useEffect(() => {
    box.current?.showModal()
    void askLedger<{ available: number | null }>("/api/playerok/offers?balance=1").then((data) => setBalance(data.available), () => undefined)
    if (offers.length !== 1) return
    askLedger<{ name: string; description: string; images: string[] }>(`/api/playerok/offers?id=${offers[0].id}`).then(
      (data) => {
        setDetails(data)
        setName(data.name)
        setDescription(data.description)
      },
      (error) => setProblem(error instanceof Error ? error.message : "Could not read this listing."),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A boost costs the same within a category and price range, so one answer covers every such offer.
  const groupOf = (row: Row) => row.offer.category ?? ""
  const quoteOf = (row: Row) => {
    const price = priceOf(row)
    if (price === null) return undefined
    return quotes[groupOf(row)]?.find((quote) => {
      const paid = quote.options.filter((option) => option.price > 0)
      return quote.price === price || (paid.length > 0 && paid.every((option) => price >= option.min && option.max !== null && price < option.max))
    })
  }
  const optionsFor = (row: Row) => quoteOf(row)?.options
  const pending = rows.find((row) => priceOf(row) !== null && !quoteOf(row))
  const missing = pending ? `id=${pending.offer.id}&price=${priceOf(pending)}` : null
  useEffect(() => {
    if (missing === null) return
    let gone = false
    const timer = setTimeout(() => {
      const group = pending ? groupOf(pending) : ""
      const price = pending ? (priceOf(pending) ?? 0) : 0
      askLedger<Omit<Quote, "price">>(`/api/playerok/offers?${missing}`).then(
        (data) => !gone && setQuotes((current) => ({ ...current, [group]: [...(current[group] ?? []), { price, ...data }] })),
        (error) => !gone && setProblem(error instanceof Error ? error.message : "Could not read the boost price."),
      )
    }, 300)
    return () => {
      gone = true
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing])

  useEffect(() => {
    if (!running) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [running])

  const open = rows.filter((row) => !finished(row))
  const boostOf = (row: Row) => (boost ? optionsFor(row)?.find((option) => option.type === boost.type && option.name === boost.name) : undefined)
  const guess = open.some((row) => quoteOf(row)?.exact === false)
  const boostTotal = open.reduce((sum, row) => sum + (boostOf(row)?.price ?? 0), 0)
  const kinds = [...new Map(rows.flatMap((row) => optionsFor(row) ?? []).filter((option) => option.price > 0).map((option) => [`${option.type}|${option.name}`, option])).values()]
  const costOf = (kind: Option) =>
    open.reduce<number | null>((sum, row) => {
      const found = optionsFor(row)?.find((option) => option.type === kind.type && option.name === kind.name)
      return sum === null || !found ? null : sum + found.price
    }, 0)
  const pricesReady = open.length > 0 && open.every((row) => priceOf(row) !== null)
  const boostReady = !boost || open.every((row) => boostOf(row))
  const textReady = !single || (details !== null && name.trim() !== "" && description.trim() !== "")
  const poor = balance !== null && boostTotal > balance
  const ready = pricesReady && boostReady && textReady && !poor && !running
  const done = rows.filter((row) => row.result?.state === "done").length

  const rivalOf = (row: Row) => (row.offer.amount ? lowest(markets.get(row.offer.amount)) : undefined)
  /** With a boost, a price just over a step leaves less than one just under it. */
  const betterFor = (row: Row) => {
    const price = priceOf(row)
    return boost && price !== null && !finished(row) && (row.offer.fee ?? FALLBACK_FEE) === FALLBACK_FEE ? betterBoostPrice(steps, price) : null
  }
  const wasteful = open.filter((row) => betterFor(row))
  const useBetter = () => {
    setAsking(false)
    setRows((current) => current.map((row) => ({ ...row, price: String(betterFor(row)?.price ?? row.price) })))
  }
  const hint = (row: Row) => {
    const better = betterFor(row)
    const rival = rivalOf(row)
    const price = priceOf(row)
    if (running || finished(row)) return null
    return (
      <>
        {better && (
          <p className="text-xs font-bold text-amber-300">
            At {rub(better.price)} the boost is cheaper and you keep {better.saves >= 1 ? `${rub(better.saves)} more` : "at least as much"}.{" "}
            <button type="button" onClick={() => setPrice(row.offer.id, String(better.price))} className="min-h-6 underline underline-offset-2">
              Use {rub(better.price)}
            </button>
          </p>
        )}
        {rival && (
          <p className="text-xs text-muted-foreground">
            Lowest competitor{rival.turkey ? " (Turkey only)" : ""}: <b className="text-foreground">{rub(rival.price)}</b>
            {price !== null && price >= rival.price && rival.price > 1 && (
              <>
                {" · "}
                <button type="button" onClick={() => setPrice(row.offer.id, String(rival.price - 1))} className="min-h-6 font-bold underline underline-offset-2 hover:text-primary">
                  Use {rub(rival.price - 1)}
                </button>
              </>
            )}
          </p>
        )}
      </>
    )
  }

  function applyRule() {
    const value = Number(rule.value.replace(",", "."))
    if (!rule.value.trim() || !Number.isFinite(value)) return
    setAsking(false)
    setRows((current) =>
      current.map((row) => {
        if (finished(row)) return row
        const old = row.offer.price
        const rival = rivalOf(row)
        if (rule.kind === "under" && !rival) return row
        const next = rule.kind === "under" ? rival!.price - value : rule.kind === "exact" ? value : rule.kind === "add" ? old + value : old * (1 + value / 100)
        return { ...row, price: String(Math.max(1, Math.round(next))) }
      }),
    )
  }

  async function postOne(row: Row): Promise<Result> {
    const agreed = boostOf(row)
    const body = JSON.stringify({
      key: row.key,
      itemId: row.offer.id,
      price: priceOf(row),
      keepInSale: keep,
      stopOld: stopOld && row.offer.onSale,
      boost: agreed ? { type: agreed.type, name: agreed.name, price: agreed.price } : null,
      // Text is only sent when it was changed, so everything else stays an exact copy.
      ...(single && details && name.trim() !== details.name.trim() ? { name: name.trim() } : {}),
      ...(single && details && description.trim() !== details.description.trim() ? { description: description.trim() } : {}),
    })
    let renewed = false
    let lost = 0
    for (let attempt = 0; attempt < 14; attempt++) {
      if (attempt) await pause(2000)
      let result: Result
      try {
        const response = await fetch("/api/playerok/offers/repost", { method: "POST", headers: { "Content-Type": "application/json" }, body })
        result = await response.json()
        if (response.status >= 400 && response.status < 500) return { state: "failed", error: (result as { error?: string }).error }
        if (!result?.state) throw new Error()
      } catch {
        // The connection broke, but the work may have gone on. Asking again with the same key finds out.
        if (++lost > 6) return { state: "unknown", error: "The connection was lost. Sync, then check whether it was posted." }
        continue
      }
      if (result.state === "continue") continue
      if (result.state === "failed" && result.auth && !renewed) {
        renewed = true
        if ((await requestExtensionCookieSync({ refreshFirst: true })).ok) continue
      }
      return result
    }
    return { state: "unknown", error: "Playerok is taking very long. Sync in a few minutes, then check whether it was posted." }
  }

  async function post(anyway = false) {
    if (wasteful.length && !anyway) return setAsking(true)
    setAsking(false)
    stop.current = false
    setRunning(true)
    setProblem("")
    let first = true
    for (const row of open) {
      if (stop.current) break
      if (!first) await pause(1500)
      first = false
      // After a real refusal nothing is pending under the old key, so the next try is a new request.
      const next: Row = row.result?.state === "failed" && !row.result.retry ? { ...row, key: crypto.randomUUID() } : row
      const show = (change: Partial<Row>) => setRows((current) => current.map((entry) => (entry.offer.id === row.offer.id ? { ...entry, key: next.key, ...change } : entry)))
      show({ working: true, result: undefined })
      const result = await postOne(next)
      show({ working: false, result })
      if (result.auth) {
        setProblem(result.error ?? "")
        break
      }
    }
    setRunning(false)
    void askLedger<{ available: number | null }>("/api/playerok/offers?balance=1").then((data) => setBalance(data.available), () => undefined)
  }

  const close = () => {
    if (!running) onClose(rows.some((row) => row.result))
  }
  const row = rows[0]
  const net = (entry: Row) => {
    const price = priceOf(entry)
    return price === null ? null : price * (1 - (entry.offer.fee ?? FALLBACK_FEE))
  }
  const setPrice = (id: string, price: string) => {
    setAsking(false)
    setRows((current) => current.map((entry) => (entry.offer.id === id ? { ...entry, price: price.replace(/[^\d]/g, "").slice(0, 7) } : entry)))
  }
  const shownPrice = priceOf(row)
  const breakdown = single && money && shownPrice !== null ? offerProfit(money, { price: shownPrice, cut: row.offer.fee, boostRub: boostOf(row)?.price ?? 0, cost: row.offer.cost }) : null
  const outcome = (entry: Row) =>
    entry.working ? (
      <p role="status" className="flex items-center gap-1.5 text-xs font-bold text-primary">
        <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        Posting…
      </p>
    ) : entry.result ? (
      <p role="status" className={`text-xs font-bold ${entry.result.state === "done" ? (entry.result.warning ? "text-amber-300" : "text-positive") : "text-negative"}`}>
        {entry.result.state === "done" ? <Check className="mr-1 inline size-3.5" aria-hidden="true" /> : <TriangleAlert className="mr-1 inline size-3.5" aria-hidden="true" />}
        {entry.result.state === "done"
          ? entry.result.warning || (entry.result.status === "APPROVED" ? "Posted" : "Posted, Playerok is checking it")
          : entry.result.error || "Not posted"}{" "}
        {entry.result.url && (
          <a href={entry.result.url} target="_blank" rel="noopener noreferrer" className="whitespace-nowrap text-foreground underline underline-offset-2">
            Open <ExternalLink className="inline size-3" aria-hidden="true" />
          </a>
        )}
      </p>
    ) : null

  return (
    <dialog
      ref={box}
      aria-labelledby="repost-title"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      className="m-auto max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-2xl overflow-y-auto overscroll-contain border-2 border-border bg-card p-0 text-foreground backdrop:bg-black/70"
    >
      <header className="sticky top-0 z-10 flex items-start gap-3 border-b-2 border-border bg-card px-4 py-3 sm:px-5">
        <div className="min-w-0 flex-1">
          <h3 id="repost-title" className="font-display text-xl font-black">
            {single ? "Post a copy" : `Post ${rows.length} copies`}
          </h3>
          <p className="text-xs text-muted-foreground">Same photo, text, category and details, posted on Playerok as new.</p>
        </div>
        <button type="button" onClick={close} disabled={running} aria-label="Close" className={buttonClass}>
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>

      <div className="space-y-5 px-4 py-4 sm:px-5">
        {single ? (
          <>
            <div className="flex gap-3">
              {(details?.images[0] ?? row.offer.image) && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={details?.images[0] ?? row.offer.image ?? ""} alt="" referrerPolicy="no-referrer" className="h-20 w-28 shrink-0 object-cover" />
              )}
              <label className="min-w-0 flex-1 text-xs font-bold">
                Title
                <input value={details ? name : row.offer.title} disabled={!details || running} maxLength={200} onChange={(event) => setName(event.target.value)} className={`mt-1 font-normal ${field}`} />
              </label>
            </div>
            <label className="block text-xs font-bold">
              Description
              <textarea value={details ? description : "Loading…"} disabled={!details || running} rows={5} maxLength={10000} onChange={(event) => setDescription(event.target.value)} className={`mt-1 font-normal ${field}`} />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-bold">
                New price, ₽
                <input
                  autoFocus
                  inputMode="numeric"
                  value={row.price}
                  disabled={running || finished(row)}
                  onFocus={(event) => event.target.select()}
                  onChange={(event) => setPrice(row.offer.id, event.target.value)}
                  className={`mt-1 text-xl font-black tabular-nums ${field}`}
                />
              </label>
              <p className="self-end pb-2 text-sm text-muted-foreground">
                Now {rub(row.offer.price)}
                {net(row) !== null && (
                  <>
                    <br />
                    You get about <b className="text-foreground">{rub(net(row)!)}</b> after Playerok&apos;s {Math.round((row.offer.fee ?? FALLBACK_FEE) * 100)}%
                  </>
                )}
              </p>
            </div>
            {breakdown && (
              <div className="border-2 border-border px-3 py-2.5 text-sm">
                <p className="flex items-baseline justify-between gap-3">
                  <b>{breakdown.cost === null ? "Left before cost" : "Profit per sale"}</b>
                  <b className={`text-lg tabular-nums ${breakdown.cost === null ? "" : breakdown.profit >= 0 ? "text-positive" : "text-negative"}`}>{currency(breakdown.profit)}</b>
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {currency(breakdown.payout)} payout − {currency(breakdown.fee)} fee{breakdown.boost ? ` − ${currency(breakdown.boost)} boost` : ""}
                  {breakdown.cost === null ? ". Add a cost for this amount under Settings, Service Presets." : ` − ${currency(breakdown.cost)} cost`}
                </p>
              </div>
            )}
            {hint(row)}
            {outcome(row)}
          </>
        ) : (
          <>
            <fieldset disabled={running} className="flex flex-wrap items-end gap-2">
              <legend className="mb-1 text-xs font-bold">Change all prices</legend>
              <select aria-label="How to change prices" value={rule.kind} onChange={(event) => setRule({ ...rule, kind: event.target.value as typeof rule.kind })} className="min-h-9 border-2 border-input bg-background px-2 text-sm">
                <option value="percent">By percent</option>
                <option value="add">By ₽</option>
                <option value="exact">Set to</option>
                {rows.some(rivalOf) && <option value="under">Below lowest competitor by</option>}
              </select>
              <input
                aria-label="Amount"
                inputMode="text"
                placeholder={rule.kind === "percent" ? "-5" : rule.kind === "add" ? "-100" : rule.kind === "under" ? "1" : "4500"}
                value={rule.value}
                onChange={(event) => setRule({ ...rule, value: event.target.value })}
                onKeyDown={(event) => event.key === "Enter" && applyRule()}
                className="min-h-9 w-24 border-2 border-input bg-background px-2 text-sm tabular-nums"
              />
              <span className="self-center text-sm">{rule.kind === "percent" ? "%" : "₽"}</span>
              <button type="button" onClick={applyRule} className={buttonClass}>
                Apply
              </button>
            </fieldset>
            <ul className="divide-y divide-border border-y border-border">
              {rows.map((entry) => (
                <li key={entry.offer.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-bold">{entry.offer.title}</p>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      Now {rub(entry.offer.price)}
                      {net(entry) !== null && ` · you get about ${rub(net(entry)!)}`}
                      {boostOf(entry) && ` · boost ${rub(boostOf(entry)!.price)}`}
                    </p>
                    {money && priceOf(entry) !== null && <Profit money={money} offer={entry.offer} price={priceOf(entry)!} boostRub={boostOf(entry)?.price ?? 0} />}
                  </div>
                  <label className="flex items-center gap-1.5 text-sm">
                    <span className="sr-only">New price for {entry.offer.title}</span>
                    <input
                      inputMode="numeric"
                      value={entry.price}
                      disabled={running || finished(entry)}
                      onChange={(event) => setPrice(entry.offer.id, event.target.value)}
                      className="w-24 border-2 border-input bg-background px-2 py-1.5 text-right font-black tabular-nums outline-none focus:border-primary"
                    />
                    ₽
                  </label>
                  <div className="col-span-2">
                    {hint(entry)}
                    {outcome(entry)}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        <fieldset disabled={running}>
          <legend className="mb-2 text-xs font-bold">How it is listed</legend>
          <div className="space-y-2">
            {[null, ...kinds].map((kind) => {
              const cost = kind ? costOf(kind) : 0
              const on = kind ? boost?.type === kind.type && boost.name === kind.name : !boost
              return (
                <label key={kind ? `${kind.type}|${kind.name}` : "free"} className={`flex cursor-pointer items-center gap-3 border-2 px-3 py-2.5 text-sm ${on ? "border-primary" : "border-border"}`}>
                  <input type="radio" name="boost" checked={on} onChange={() => setBoost(kind ? { type: kind.type, name: kind.name } : null)} className="size-4 accent-primary" />
                  <span className="min-w-0 flex-1">
                    <b>
                      {kind ? (
                        <>
                          <Rocket className="mr-1.5 inline size-3.5 text-primary" aria-hidden="true" />
                          {kind.type === "PREMIUM" ? "Boost (Премиум)" : kind.name}
                        </>
                      ) : (
                        "Regular"
                      )}
                    </b>
                    {kind?.period ? <span className="block text-xs text-muted-foreground">Shown higher for {kind.period} days, paid from your Playerok balance</span> : null}
                  </span>
                  <b className="tabular-nums">{!kind ? "Free" : cost === null ? "…" : `${guess ? "up to " : ""}${rub(cost)}`}</b>
                </label>
              )
            })}
          </div>
          {balance !== null && kinds.length > 0 && (
            <p className={`mt-2 text-xs ${poor ? "font-bold text-negative" : "text-muted-foreground"}`}>
              Playerok balance: {rub(balance)}
              {poor && ". That is not enough for this boost."}
            </p>
          )}
        </fieldset>

        <fieldset disabled={running} className="space-y-2.5">
          <label className="flex cursor-pointer items-start gap-3 text-sm">
            <input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} className="mt-0.5 size-4 shrink-0 accent-primary" />
            <span>
              <b>Keep on sale after it sells</b>
              {boost ? (
                <span className="block text-xs font-bold text-amber-300">
                  Playerok charges the boost again after each sale, when it relists the offer. It takes it from your held money or balance, and if there is not enough the offer comes off sale.
                </span>
              ) : (
                <span className="block text-xs text-muted-foreground">Playerok relists the offer after each sale, for free without a boost.</span>
              )}
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 text-sm">
            <input type="checkbox" checked={stopOld} onChange={(event) => setStopOld(event.target.checked)} className="mt-0.5 size-4 shrink-0 accent-primary" />
            <span>
              <b>Take the old offer{single ? "" : "s"} off sale</b>
              <span className="block text-xs text-muted-foreground">As soon as the new one is live. Nothing is deleted, so you can put it back.</span>
            </span>
          </label>
        </fieldset>
        {problem && (
          <p role="alert" className="text-sm font-bold text-negative">
            {problem}
          </p>
        )}
      </div>

      <footer className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t-2 border-border bg-card px-4 py-3 sm:px-5">
        {asking && (
          <div role="alert" className="w-full border-2 border-amber-500/60 p-3 text-sm">
            <p className="font-bold text-amber-300">
              {wasteful.length === 1
                ? `At ${rub(priceOf(wasteful[0])!)} you pay ${rub(boostOf(wasteful[0])?.price ?? 0)} for the boost and keep less than at ${rub(betterFor(wasteful[0])!.price)}.`
                : `${wasteful.length} offers are priced just over a boost step, so you keep less than just under it.`}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-2">
              <button type="button" onClick={useBetter} className={mainButtonClass}>
                {wasteful.length === 1 ? `Use ${rub(betterFor(wasteful[0])!.price)}` : "Use the better prices"}
              </button>
              <button type="button" onClick={() => void post(true)} disabled={!ready} className={buttonClass}>
                Post anyway
              </button>
            </div>
          </div>
        )}
        {rows.length > 1 && (running || done > 0) && (
          <p role="status" className="mr-auto text-sm font-bold tabular-nums">
            {done} of {rows.length} posted
          </p>
        )}
        {running ? (
          !single && (
            <button type="button" onClick={() => (stop.current = true)} className={buttonClass}>
              Stop after this one
            </button>
          )
        ) : (
          <button type="button" onClick={close} className={buttonClass}>
            {rows.some((entry) => entry.result) ? "Close" : "Cancel"}
          </button>
        )}
        {(open.length > 0 || running) && (
          <button type="button" onClick={() => void post()} disabled={!ready} className={mainButtonClass}>
            {running && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
            {running ? "Posting…" : `${rows.some((entry) => entry.result) ? "Try" : "Post"} ${open.length === 1 ? (rows.some((entry) => entry.result) ? "again" : "offer") : `${open.length} offers`}${boostTotal ? ` · pay ${guess ? "up to " : ""}${rub(boostTotal)}${keep ? " now" : ""}` : ""}`}
          </button>
        )}
      </footer>
    </dialog>
  )
}
