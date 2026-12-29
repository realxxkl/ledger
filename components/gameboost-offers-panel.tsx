"use client"

import { useCallback, useEffect, useState } from "react"
import { ExternalLink, LoaderCircle, Power, PowerOff, RefreshCw, Save, Search } from "lucide-react"
import { GameboostRepricer } from "@/components/gameboost-repricer"
import {
  isMarketplaceSessionErrorMessage,
  requestGameboostOffersAction,
  requestGameboostSessionSync,
} from "@/lib/playerok-extension-bridge"

type GameboostOffer = {
  id: number
  externalOfferId: string
  platform: string
  currency: string
  title: string
  description: string | null
  price: string // USD display
  rawPrice: string // EUR base
  inventory: number | null
  deliveryType: string | null
  gameId: string
  categoryId: string
  status: string
  onSale: boolean
  updatedAt: string
}

const inputClass =
  "w-full border-2 border-input bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary"
const outlineButton =
  "inline-flex items-center justify-center gap-2 border-2 border-border px-3 py-2 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"

function rawGbId(externalOfferId: string): string {
  return externalOfferId.replace(/^gb:/i, "").trim()
}

function usdPrice(value: string | number | null | undefined): string {
  const num = Number(value ?? 0)
  if (!Number.isFinite(num)) return "$0.00"
  return `$${num.toFixed(2)}`
}

function eurPrice(value: string | number | null | undefined): string {
  const num = Number(value ?? 0)
  if (!Number.isFinite(num)) return "€0.00"
  return `€${num.toFixed(2)}`
}

export function GameboostOffersPanel() {
  const [offers, setOffers] = useState<GameboostOffer[]>([])
  const [eurToUsdRate, setEurToUsdRate] = useState<number | null>(null)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<"all" | "on" | "off">("all")
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, { priceUsd: string; stock: string }>>({})
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  const loadOffers = useCallback(async (sync = false) => {
    if (sync) setSyncing(true)
    else setLoading(true)
    setError("")
    try {
      const url = sync ? "/api/gameboost/offers?sync=1" : "/api/gameboost/offers"
      let response = await fetch(url)
      let payload = (await response.json().catch(() => ({}))) as {
        offers?: GameboostOffer[]
        eurToUsdRate?: number | null
        error?: string
        syncedCount?: number
      }

      if (sync && !response.ok && isMarketplaceSessionErrorMessage(payload.error)) {
        const synced = await requestGameboostSessionSync()
        if (synced.ok) {
          response = await fetch(url)
          payload = (await response.json().catch(() => ({}))) as typeof payload
        }
      }

      if (sync && !response.ok) {
        const extRes = await requestGameboostOffersAction("detect")
        const extRows = Array.isArray(extRes.rows) ? (extRes.rows as Array<Record<string, unknown>>) : null
        if (!extRows) {
          throw new Error(
            typeof extRes.error === "string"
              ? extRes.error
              : payload.error || "Could not sync GameBoost offers.",
          )
        }
        const rate = Number(extRes.eurToUsdRate) > 0 ? Number(extRes.eurToUsdRate) : null
        if (rate) setEurToUsdRate(rate)
        const operations = extRows
          .map((row) => {
            const id = row.id !== undefined && row.id !== null ? String(row.id).trim() : ""
            if (!id) return null
            const rawStatus = String(row.status ?? "").toLowerCase()
            const isListed = rawStatus === "listed"
            const dbStatus = isListed ? "APPROVED" : rawStatus === "archived" ? "DELETED" : "PAUSED"
            const priceObj = row.price && typeof row.price === "object" ? (row.price as Record<string, unknown>) : null
            const dispObj =
              row.display_price && typeof row.display_price === "object"
                ? (row.display_price as Record<string, unknown>)
                : null
            const eurVal = Number(priceObj?.value ?? row.price ?? 0)
            const usdVal = Number(dispObj?.value ?? (rate && eurVal > 0 ? eurVal * rate : eurVal))
            const stock =
              row.stock !== undefined && row.stock !== null && String(row.stock).trim() !== ""
                ? Math.max(0, Math.floor(Number(row.stock)))
                : null
            const gameObj = row.game && typeof row.game === "object" ? (row.game as Record<string, unknown>) : null
            const dtObj =
              row.delivery_time && typeof row.delivery_time === "object"
                ? (row.delivery_time as Record<string, unknown>)
                : null
            return {
              action: "upsert" as const,
              offer: {
                externalOfferId: `gb:${id}`,
                platform: "gameboost",
                currency: "USD",
                title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : `GameBoost Offer #${id}`,
                description: typeof row.description === "string" ? row.description.trim() || null : null,
                price: Number.isFinite(usdVal) ? Number(usdVal.toFixed(2)) : 0,
                rawPrice: Number.isFinite(eurVal) ? Number(eurVal.toFixed(2)) : 0,
                inventory: stock,
                deliveryType: typeof dtObj?.format === "string" ? dtObj.format : null,
                categoryId: "Top Up",
                gameId: typeof gameObj?.name === "string" && gameObj.name.trim() ? gameObj.name.trim() : "Fortnite",
                status: dbStatus,
                keepInSale: isListed,
                onSale: isListed,
                syncStatus: "SYNCED",
              },
            }
          })
          .filter(Boolean)

        if (operations.length > 0) {
          const saved = await fetch("/api/offers/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operations }),
          })
          if (!saved.ok) {
            const problem = (await saved.json().catch(() => ({}))) as { error?: string }
            throw new Error(`GameBoost sent ${operations.length} offers, but they could not be saved: ${problem.error || `HTTP ${saved.status}`}`)
          }
        }
        const refreshed = await fetch("/api/gameboost/offers")
        const refreshedData = (await refreshed.json().catch(() => ({}))) as {
          offers?: GameboostOffer[]
          eurToUsdRate?: number | null
        }
        setOffers(Array.isArray(refreshedData.offers) ? refreshedData.offers : [])
        if (refreshedData.eurToUsdRate) setEurToUsdRate(refreshedData.eurToUsdRate)
        setNotice(`Synced ${operations.length} GameBoost offer(s) via extension.`)
        return
      }

      if (!response.ok) {
        throw new Error(payload.error || "Could not load GameBoost offers.")
      }
      const nextOffers = Array.isArray(payload.offers) ? payload.offers : []
      setOffers(nextOffers)
      if (payload.eurToUsdRate && Number(payload.eurToUsdRate) > 0) {
        setEurToUsdRate(Number(payload.eurToUsdRate))
      }
      setDrafts((current) => {
        const next = { ...current }
        for (const o of nextOffers) {
          if (!next[o.externalOfferId]) {
            next[o.externalOfferId] = {
              priceUsd: Number(o.price ?? 0).toFixed(2),
              stock: String(o.inventory ?? 0),
            }
          }
        }
        return next
      })
      if (sync) {
        setNotice(`Synced ${payload.syncedCount ?? nextOffers.length} GameBoost offer(s).`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load GameBoost offers.")
    } finally {
      setLoading(false)
      setSyncing(false)
    }
  }, [])

  useEffect(() => {
    void loadOffers(false)
  }, [loadOffers])

  /** Shows prices that auto-pricing changed, without touching anything being typed in another field. */
  const refreshCached = useCallback(async () => {
    const response = await fetch("/api/gameboost/offers").catch(() => null)
    const payload = response?.ok ? ((await response.json().catch(() => null)) as { offers?: GameboostOffer[] } | null) : null
    if (!payload?.offers) return
    const next = payload.offers
    setOffers((current) => {
      const before = new Map(current.map((o) => [o.externalOfferId, Number(o.price).toFixed(2)]))
      setDrafts((drafts) => {
        const updated = { ...drafts }
        for (const o of next) {
          const draft = updated[o.externalOfferId]
          if (draft && draft.priceUsd === before.get(o.externalOfferId)) {
            updated[o.externalOfferId] = { ...draft, priceUsd: Number(o.price).toFixed(2) }
          }
        }
        return updated
      })
      return next
    })
  }, [])

  const filteredOffers = offers.filter((offer) => {
    if (statusFilter === "on" && !offer.onSale) return false
    if (statusFilter === "off" && offer.onSale) return false
    const q = search.trim().toLowerCase()
    return (
      !q ||
      [offer.title, offer.externalOfferId, offer.gameId, offer.deliveryType ?? ""].some((v) =>
        v.toLowerCase().includes(q),
      )
    )
  })

  async function mutateListStatus(externalIds: string[], action: "list" | "unlist") {
    if (externalIds.length === 0) return
    const offerIds = externalIds.map((id) => Number(rawGbId(id))).filter((n) => Number.isInteger(n) && n > 0)
    let response = await fetch("/api/gameboost/offers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, offerIds }),
    })
    let payload = (await response.json().catch(() => ({}))) as { error?: string }
    if (!response.ok && isMarketplaceSessionErrorMessage(payload.error)) {
      const synced = await requestGameboostSessionSync()
      if (synced.ok) {
        response = await fetch("/api/gameboost/offers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, offerIds }),
        })
        payload = (await response.json().catch(() => ({}))) as { error?: string }
      }
    }
    if (!response.ok) {
      const extRes = await requestGameboostOffersAction(action, { offerIds })
      if (extRes.ok !== true) {
        throw new Error(
          typeof extRes.error === "string"
            ? extRes.error
            : payload.error || "Could not update GameBoost offer status.",
        )
      }
    }
  }

  async function handleToggleSingle(offer: GameboostOffer) {
    if (busyId || bulkBusy) return
    const action: "list" | "unlist" = offer.onSale ? "unlist" : "list"
    setBusyId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      await mutateListStatus([offer.externalOfferId], action)
      await loadOffers(false)
      setNotice(`"${offer.title}" is now ${action === "list" ? "Listed (On Sale)" : "Unlisted (Paused)"} on GameBoost.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update offer status.")
    } finally {
      setBusyId(null)
    }
  }

  async function handleBulkToggle(action: "list" | "unlist") {
    if (bulkBusy || busyId || selectedIds.size === 0) return
    setBulkBusy(true)
    setError("")
    setNotice("")
    try {
      const ids = Array.from(selectedIds)
      await mutateListStatus(ids, action)
      setSelectedIds(new Set())
      await loadOffers(false)
      setNotice(`Updated ${ids.length} GameBoost offer(s) to ${action === "list" ? "Listed" : "Unlisted"}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk update failed.")
    } finally {
      setBulkBusy(false)
    }
  }

  async function handleSaveOfferData(offer: GameboostOffer) {
    if (busyId || bulkBusy) return
    const draft = drafts[offer.externalOfferId]
    if (!draft) return
    const priceUsd = Number(draft.priceUsd)
    const stock = Math.max(0, Math.floor(Number(draft.stock)))
    if (!Number.isFinite(priceUsd) || priceUsd <= 0 || !Number.isFinite(stock)) {
      setError("Enter a positive USD price and valid stock quantity.")
      return
    }
    const inferredRate =
      eurToUsdRate && eurToUsdRate > 0
        ? eurToUsdRate
        : Number(offer.rawPrice) > 0 && Number(offer.price) > 0
          ? Number(offer.price) / Number(offer.rawPrice)
          : null
    if (!inferredRate || !Number.isFinite(inferredRate) || inferredRate <= 0) {
      setError("EUR/USD rate not synced yet. Click Sync GameBoost Offers first.")
      return
    }
    const priceEur = Number((priceUsd / inferredRate).toFixed(6))

    setBusyId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      const body = {
        action: "edit",
        offerId: rawGbId(offer.externalOfferId),
        priceUsd: priceUsd.toFixed(2),
        priceEur,
        eurToUsdRate: inferredRate,
        stock,
      }
      let response = await fetch("/api/gameboost/offers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      let payload = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok && isMarketplaceSessionErrorMessage(payload.error)) {
        const synced = await requestGameboostSessionSync()
        if (synced.ok) {
          response = await fetch("/api/gameboost/offers", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          })
          payload = (await response.json().catch(() => ({}))) as { error?: string }
        }
      }
      if (!response.ok) {
        const extRes = await requestGameboostOffersAction("edit", body)
        if (extRes.ok !== true) {
          throw new Error(
            typeof extRes.error === "string"
              ? extRes.error
              : payload.error || "Could not save GameBoost offer.",
          )
        }
      }
      await loadOffers(false)
      setNotice(`Saved "${offer.title}" ($${priceUsd.toFixed(2)} / €${priceEur.toFixed(2)}, stock ${stock}).`)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save GameBoost offer.")
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <header className="flex flex-col gap-3 border-b-2 border-border px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.2em] text-primary">GameBoost Top-Up Offers</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {offers.filter((o) => o.onSale).length} listed · {offers.filter((o) => !o.onSale).length} draft/paused
            {eurToUsdRate ? ` · 1 EUR ≈ $${eurToUsdRate.toFixed(4)}` : ""}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void loadOffers(true)}
            disabled={syncing || loading || bulkBusy}
            className={outlineButton}
          >
            {syncing ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <RefreshCw className="size-4" aria-hidden="true" />
            )}
            {syncing ? "Syncing GameBoost…" : "Sync GameBoost Offers"}
          </button>
          <a
            href="https://partner.gameboost.com/top-ups/offers"
            target="_blank"
            rel="noopener noreferrer"
            className={outlineButton}
          >
            <ExternalLink className="size-4" aria-hidden="true" />
            Open GameBoost
          </a>
        </div>
      </header>

      {error && <p role="alert" className="border-b-2 border-border px-5 py-3 text-sm font-bold text-negative">{error}</p>}
      {notice && <p role="status" className="border-b-2 border-border px-5 py-3 text-sm font-bold text-primary">{notice}</p>}

      <GameboostRepricer onPricesChanged={refreshCached} />

      <div className="flex flex-col gap-3 border-b-2 border-border p-5 sm:flex-row">
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search offers"
            className={`${inputClass} pl-9`}
          />
        </label>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as "all" | "on" | "off")}
          className={`${inputClass} sm:w-44`}
        >
          <option value="all">All status</option>
          <option value="on">Listed</option>
          <option value="off">Draft / Paused</option>
        </select>
      </div>

      {filteredOffers.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-border bg-muted/20 px-5 py-3">
          <label className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
            <input
              type="checkbox"
              checked={
                filteredOffers.length > 0 &&
                filteredOffers.every((o) => selectedIds.has(o.externalOfferId))
              }
              onChange={(e) => {
                setSelectedIds(
                  e.target.checked
                    ? new Set(filteredOffers.map((o) => o.externalOfferId))
                    : new Set(),
                )
              }}
            />
            Select visible ({filteredOffers.length}) · {selectedIds.size} selected
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={selectedIds.size === 0 || bulkBusy}
              onClick={() => void handleBulkToggle("list")}
              className={outlineButton}
            >
              <Power className="size-3.5" aria-hidden="true" />
              List Selected
            </button>
            <button
              type="button"
              disabled={selectedIds.size === 0 || bulkBusy}
              onClick={() => void handleBulkToggle("unlist")}
              className={outlineButton}
            >
              <PowerOff className="size-3.5" aria-hidden="true" />
              Unlist Selected
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">Loading GameBoost offers…</p>
      ) : filteredOffers.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">
          No GameBoost offers cached yet. Click <strong>Sync GameBoost Offers</strong> to import from Partner portal.
        </p>
      ) : (
        <div className="divide-y divide-border">
          {filteredOffers.map((offer) => {
            const draft = drafts[offer.externalOfferId] ?? {
              priceUsd: Number(offer.price ?? 0).toFixed(2),
              stock: String(offer.inventory ?? 0),
            }
            const isBusy = busyId === offer.externalOfferId
            const effectiveRate =
              eurToUsdRate && eurToUsdRate > 0
                ? eurToUsdRate
                : Number(offer.rawPrice) > 0 && Number(offer.price) > 0
                  ? Number(offer.price) / Number(offer.rawPrice)
                  : null
            const draftUsdNum = Number(draft.priceUsd)
            const previewEur =
              effectiveRate && Number.isFinite(draftUsdNum) && draftUsdNum > 0
                ? draftUsdNum / effectiveRate
                : null

            return (
              <div
                key={offer.externalOfferId}
                className="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={selectedIds.has(offer.externalOfferId)}
                    onChange={(e) => {
                      setSelectedIds((cur) => {
                        const next = new Set(cur)
                        if (e.target.checked) next.add(offer.externalOfferId)
                        else next.delete(offer.externalOfferId)
                        return next
                      })
                    }}
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words font-bold text-foreground">{offer.title}</span>
                      <span
                        className={`border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                          offer.onSale
                            ? "border-primary/50 bg-primary/10 text-primary"
                            : "border-border bg-muted/40 text-muted-foreground"
                        }`}
                      >
                        {offer.onSale ? "Listed" : offer.status === "DELETED" ? "Archived" : "Draft / Paused"}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      ID: #{rawGbId(offer.externalOfferId)} · Current: {usdPrice(offer.price)} ({eurPrice(offer.rawPrice)}) · Stock: {offer.inventory ?? "—"}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:flex-nowrap">
                  <label className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    USD
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={draft.priceUsd}
                      onChange={(e) =>
                        setDrafts((cur) => ({
                          ...cur,
                          [offer.externalOfferId]: { ...draft, priceUsd: e.target.value },
                        }))
                      }
                      className="w-28 border-2 border-input bg-background px-2 py-1 text-xs font-bold text-foreground outline-none focus:border-primary"
                    />
                  </label>
                  {previewEur !== null && (
                    <span className="text-[10px] font-mono text-muted-foreground">
                      ≈€{previewEur.toFixed(2)}
                    </span>
                  )}
                  <label className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    Stock
                    <input
                      type="number"
                      step="1"
                      min="0"
                      value={draft.stock}
                      onChange={(e) =>
                        setDrafts((cur) => ({
                          ...cur,
                          [offer.externalOfferId]: { ...draft, stock: e.target.value },
                        }))
                      }
                      className="w-20 border-2 border-input bg-background px-2 py-1 text-xs font-bold text-foreground outline-none focus:border-primary"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={isBusy || bulkBusy}
                    onClick={() => void handleSaveOfferData(offer)}
                    className={outlineButton}
                  >
                    <Save className="size-3.5" aria-hidden="true" />
                    Save
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || bulkBusy}
                    onClick={() => void handleToggleSingle(offer)}
                    className={outlineButton}
                  >
                    {isBusy ? (
                      <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : offer.onSale ? (
                      <PowerOff className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Power className="size-3.5" aria-hidden="true" />
                    )}
                    {offer.onSale ? "Unlist" : "List"}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
