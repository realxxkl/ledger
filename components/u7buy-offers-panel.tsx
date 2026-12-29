"use client"

import { useCallback, useEffect, useState } from "react"
import { ExternalLink, LoaderCircle, Power, PowerOff, RefreshCw, Save, Search } from "lucide-react"
import {
  isMarketplaceSessionErrorMessage,
  requestU7buyOffersAction,
  requestU7buySessionSync,
} from "@/lib/playerok-extension-bridge"

type U7buyOffer = {
  id: number
  externalOfferId: string
  platform: string
  currency: string
  title: string
  description: string | null
  price: string
  rawPrice: string
  lowestPrice: string | null
  inventory: number | null
  skuId: string | null
  spuId: string | null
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

function rawU7Id(externalOfferId: string): string {
  return externalOfferId.replace(/^u7buy:/i, "").trim()
}

function usdPrice(value: string | number | null | undefined): string {
  const num = Number(value ?? 0)
  if (!Number.isFinite(num)) return "$0.00"
  return `$${num.toFixed(2)}`
}

export function U7buyOffersPanel() {
  const [offers, setOffers] = useState<U7buyOffer[]>([])
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<"all" | "on" | "off">("all")
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, { priceUsd: string; inventory: string }>>({})
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  const loadOffers = useCallback(async (sync = false) => {
    if (sync) setSyncing(true)
    else setLoading(true)
    setError("")
    try {
      const url = sync ? "/api/u7buy/offers?sync=1" : "/api/u7buy/offers"
      let response = await fetch(url)
      let payload = (await response.json().catch(() => ({}))) as {
        offers?: U7buyOffer[]
        error?: string
        syncedCount?: number
      }

      if (sync && !response.ok && isMarketplaceSessionErrorMessage(payload.error)) {
        const synced = await requestU7buySessionSync()
        if (synced.ok) {
          response = await fetch(url)
          payload = (await response.json().catch(() => ({}))) as typeof payload
        }
      }

      if (sync && !response.ok) {
        // Fallback: ask extension to fetch directly from U7BUY Supply Management tab
        const extRes = await requestU7buyOffersAction("detect")
        const extRows = Array.isArray(extRes.rows) ? (extRes.rows as Array<Record<string, unknown>>) : null
        if (!extRows) {
          throw new Error(typeof extRes.error === "string" ? extRes.error : payload.error || "Could not sync U7BUY offers.")
        }
        const operations = extRows
          .map((row) => {
            const id = row.id !== undefined && row.id !== null ? String(row.id).trim() : ""
            if (!id) return null
            const isOnSale = Number(row.onSale) === 1
            const title = [row.entityName, row.areaName, row.faceValue, row.deliveryName]
              .map((p) => (typeof p === "string" ? p.trim() : ""))
              .filter(Boolean)
              .join(" · ") || `U7BUY Offer ${id}`
            const price = Number(row.priceUsd ?? 0)
            const rawPrice = Number(row.originalPrice ?? row.priceUsd ?? 0)
            const lowestPrice =
              row.lowestSellingPrice !== undefined && row.lowestSellingPrice !== null && String(row.lowestSellingPrice).trim() !== ""
                ? Number(row.lowestSellingPrice)
                : null
            const inventory =
              row.inventory !== undefined && row.inventory !== null && String(row.inventory).trim() !== ""
                ? Math.max(0, Math.floor(Number(row.inventory)))
                : null
            return {
              action: "upsert" as const,
              offer: {
                externalOfferId: `u7buy:${id}`,
                platform: "u7buy",
                currency: "USD",
                title,
                description: [row.businessName, row.deliveryName].filter(Boolean).join(" · ") || null,
                price: Number.isFinite(price) ? Number(price.toFixed(2)) : 0,
                rawPrice: Number.isFinite(rawPrice) ? Number(rawPrice.toFixed(2)) : 0,
                lowestPrice: lowestPrice !== null && Number.isFinite(lowestPrice) ? Number(lowestPrice.toFixed(2)) : null,
                inventory,
                skuId: row.skuId !== undefined && row.skuId !== null ? String(row.skuId) : null,
                spuId: row.spuId !== undefined && row.spuId !== null ? String(row.spuId) : null,
                deliveryType: typeof row.deliveryName === "string" ? row.deliveryName : null,
                categoryId: typeof row.businessName === "string" && row.businessName.trim() ? row.businessName.trim() : "Top Up",
                gameId: typeof row.entityName === "string" && row.entityName.trim() ? row.entityName.trim() : "Fortnite",
                status: isOnSale ? "APPROVED" : "PAUSED",
                keepInSale: isOnSale,
                onSale: isOnSale,
                syncStatus: "SYNCED",
              },
            }
          })
          .filter(Boolean)

        if (operations.length > 0) {
          await fetch("/api/offers/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operations }),
          })
        }
        const refreshed = await fetch("/api/u7buy/offers")
        const refreshedData = (await refreshed.json().catch(() => ({}))) as { offers?: U7buyOffer[] }
        setOffers(Array.isArray(refreshedData.offers) ? refreshedData.offers : [])
        setNotice(`Synced ${operations.length} U7BUY offer(s) via extension.`)
        return
      }

      if (!response.ok) {
        throw new Error(payload.error || "Could not load U7BUY offers.")
      }
      const nextOffers = Array.isArray(payload.offers) ? payload.offers : []
      setOffers(nextOffers)
      setDrafts((current) => {
        const next = { ...current }
        for (const o of nextOffers) {
          if (!next[o.externalOfferId]) {
            next[o.externalOfferId] = {
              priceUsd: Number(o.price ?? 0).toFixed(2),
              inventory: String(o.inventory ?? 0),
            }
          }
        }
        return next
      })
      if (sync) {
        setNotice(`Synced ${payload.syncedCount ?? nextOffers.length} U7BUY offer(s).`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load U7BUY offers.")
    } finally {
      setLoading(false)
      setSyncing(false)
    }
  }, [])

  useEffect(() => {
    void loadOffers(false)
  }, [loadOffers])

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

  async function mutateOnSale(externalIds: string[], onSale: 0 | 1) {
    if (externalIds.length === 0) return
    const offerIds = externalIds.map(rawU7Id)
    let response = await fetch("/api/u7buy/offers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "onSale", offerIds, onSale }),
    })
    let payload = (await response.json().catch(() => ({}))) as { error?: string }
    if (!response.ok && isMarketplaceSessionErrorMessage(payload.error)) {
      const synced = await requestU7buySessionSync()
      if (synced.ok) {
        response = await fetch("/api/u7buy/offers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "onSale", offerIds, onSale }),
        })
        payload = (await response.json().catch(() => ({}))) as { error?: string }
      }
    }
    if (!response.ok) {
      const extRes = await requestU7buyOffersAction("onSale", { offerIds, onSale })
      if (extRes.ok !== true) {
        throw new Error(
          typeof extRes.error === "string"
            ? extRes.error
            : payload.error || "Could not update U7BUY offer status.",
        )
      }
    }
  }

  async function handleToggleSingle(offer: U7buyOffer) {
    if (busyId || bulkBusy) return
    const nextOnSale: 0 | 1 = offer.onSale ? 0 : 1
    setBusyId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      await mutateOnSale([offer.externalOfferId], nextOnSale)
      await loadOffers(false)
      setNotice(`"${offer.title}" is now ${nextOnSale === 1 ? "On Sale" : "Off Sale"} on U7BUY.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update offer status.")
    } finally {
      setBusyId(null)
    }
  }

  async function handleBulkToggle(nextOnSale: 0 | 1) {
    if (bulkBusy || busyId || selectedIds.size === 0) return
    setBulkBusy(true)
    setError("")
    setNotice("")
    try {
      const ids = Array.from(selectedIds)
      await mutateOnSale(ids, nextOnSale)
      setSelectedIds(new Set())
      await loadOffers(false)
      setNotice(`Updated ${ids.length} U7BUY offer(s) to ${nextOnSale === 1 ? "On Sale" : "Off Sale"}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk update failed.")
    } finally {
      setBulkBusy(false)
    }
  }

  async function handleSaveOfferData(offer: U7buyOffer) {
    if (busyId || bulkBusy) return
    const draft = drafts[offer.externalOfferId]
    if (!draft || !offer.skuId) {
      setError("Missing SKU ID for this offer. Sync U7BUY offers first.")
      return
    }
    const priceUsd = Number(draft.priceUsd)
    const inventory = Math.max(0, Math.floor(Number(draft.inventory)))
    if (!Number.isFinite(priceUsd) || priceUsd < 0 || !Number.isFinite(inventory)) {
      setError("Enter valid USD price and stock quantity.")
      return
    }
    setBusyId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      const body = {
        action: "updateData",
        offerId: rawU7Id(offer.externalOfferId),
        skuId: offer.skuId,
        priceUsd: priceUsd.toFixed(2),
        inventory,
        onSale: offer.onSale ? 1 : 0,
      }
      let response = await fetch("/api/u7buy/offers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      let payload = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok && isMarketplaceSessionErrorMessage(payload.error)) {
        const synced = await requestU7buySessionSync()
        if (synced.ok) {
          response = await fetch("/api/u7buy/offers", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          })
          payload = (await response.json().catch(() => ({}))) as { error?: string }
        }
      }
      if (!response.ok) {
        const extRes = await requestU7buyOffersAction("updateData", body)
        if (extRes.ok !== true) {
          throw new Error(typeof extRes.error === "string" ? extRes.error : payload.error || "Could not update U7BUY offer.")
        }
      }
      await loadOffers(false)
      setNotice(`Saved "${offer.title}" ($${priceUsd.toFixed(2)}, stock ${inventory}).`)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save U7BUY offer.")
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <header className="flex flex-col gap-3 border-b-2 border-border px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.2em] text-primary">U7BUY Supply Management</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {offers.filter((o) => o.onSale).length} on sale · {offers.filter((o) => !o.onSale).length} off sale (USD).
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
            {syncing ? "Syncing U7BUY…" : "Sync U7BUY Offers"}
          </button>
          <a
            href="https://www.u7buy.com/member/supply-management"
            target="_blank"
            rel="noopener noreferrer"
            className={outlineButton}
          >
            <ExternalLink className="size-4" aria-hidden="true" />
            Open U7BUY
          </a>
        </div>
      </header>

      {error && <p role="alert" className="border-b-2 border-border px-5 py-3 text-sm font-bold text-negative">{error}</p>}
      {notice && <p role="status" className="border-b-2 border-border px-5 py-3 text-sm font-bold text-primary">{notice}</p>}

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
          <option value="on">On sale</option>
          <option value="off">Off sale</option>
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
              onClick={() => void handleBulkToggle(1)}
              className={outlineButton}
            >
              <Power className="size-3.5" aria-hidden="true" />
              Put On Sale
            </button>
            <button
              type="button"
              disabled={selectedIds.size === 0 || bulkBusy}
              onClick={() => void handleBulkToggle(0)}
              className={outlineButton}
            >
              <PowerOff className="size-3.5" aria-hidden="true" />
              Pause Selected
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">Loading U7BUY offers…</p>
      ) : filteredOffers.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">
          No U7BUY offers cached yet. Click <strong>Sync U7BUY Offers</strong> to import from Supply Management.
        </p>
      ) : (
        <div className="divide-y divide-border">
          {filteredOffers.map((offer) => {
            const draft = drafts[offer.externalOfferId] ?? {
              priceUsd: Number(offer.price ?? 0).toFixed(2),
              inventory: String(offer.inventory ?? 0),
            }
            const isBusy = busyId === offer.externalOfferId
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
                        {offer.onSale ? "On Sale" : "Off Sale"}
                      </span>
                      {offer.lowestPrice && (
                        <span className="border border-border bg-background px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                          Lowest: {usdPrice(offer.lowestPrice)}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      ID: {rawU7Id(offer.externalOfferId)} · Current: {usdPrice(offer.price)} · Stock: {offer.inventory ?? "—"}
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
                  <label className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    Stock
                    <input
                      type="number"
                      step="1"
                      min="0"
                      value={draft.inventory}
                      onChange={(e) =>
                        setDrafts((cur) => ({
                          ...cur,
                          [offer.externalOfferId]: { ...draft, inventory: e.target.value },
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
                    {offer.onSale ? "Pause" : "Put On Sale"}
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
