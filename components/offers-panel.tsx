"use client"

import { useCallback, useEffect, useState } from "react"
import { Archive, ExternalLink, LoaderCircle, Power, PowerOff, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react"
import {
  isPlayerokCookieErrorMessage,
  requestExtensionCookieSync,
} from "@/lib/playerok-extension-bridge"
import { U7buyOffersPanel } from "@/components/u7buy-offers-panel"
import { GameboostOffersPanel } from "@/components/gameboost-offers-panel"

function rubPrice(n: number) {
  return n.toLocaleString("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 0 })
}

type OfferStatus = "APPROVED" | "PENDING" | "PAUSED" | "DELETED"

type Offer = {
  id: number
  externalOfferId: string
  title: string
  description: string | null
  imageUrl: string | null
  price: string
  rawPrice: string
  categoryId: string
  gameId: string
  status: OfferStatus
  keepInSale: boolean
  onSale: boolean
  syncStatus: string
  lastSyncedAt: string | null
  updatedAt: string
}

const inputClass =
  "w-full border-2 border-input bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary"
const outlineButton =
  "inline-flex items-center justify-center gap-2 border-2 border-border px-3 py-2 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"

const MAX_RATE_LIMIT_RETRIES = 3
const RATE_LIMIT_BACKOFF_MS = [6_000, 12_000, 20_000]

function sleep(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms))
}

type DetectedPlayerokOffer = {
  externalOfferId: string
  title: string
  description: string | null
  imageUrl: string | null
  price: number
  rawPrice: number
  categoryId: string
  gameId: string
  status: OfferStatus
  keepInSale: boolean
  onSale: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function isDetectedPlayerokOffer(value: unknown): value is DetectedPlayerokOffer {
  return Boolean(
    isRecord(value) &&
      typeof value.externalOfferId === "string" &&
      /^[0-9a-zA-Z-]{8,64}$/.test(value.externalOfferId) &&
      typeof value.title === "string" &&
      (typeof value.description === "string" || value.description === null) &&
      (typeof value.imageUrl === "string" || value.imageUrl === null) &&
      typeof value.price === "number" && Number.isFinite(value.price) && value.price >= 0 &&
      typeof value.rawPrice === "number" && Number.isFinite(value.rawPrice) && value.rawPrice >= 0 &&
      typeof value.categoryId === "string" &&
      typeof value.gameId === "string" &&
      (value.status === "APPROVED" || value.status === "PENDING" || value.status === "PAUSED" || value.status === "DELETED") &&
      typeof value.keepInSale === "boolean" &&
      typeof value.onSale === "boolean",
  )
}

function requestPlayerokOffers(action: "detect" | "republish" | "discontinue", itemId?: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const requestId = crypto.randomUUID()
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", listener)
      reject(new Error("Timed out waiting for the Playerok extension. Check that it is enabled and that your seller products page is open."))
    }, 60_000)

    function listener(event: MessageEvent<unknown>) {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        !isRecord(event.data) ||
        event.data.source !== "LEDGER_PLAYEROK_OFFERS_RESULT" ||
        event.data.requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", listener)
      if (!isRecord(event.data.payload)) {
        reject(new Error("The Playerok extension returned an invalid response."))
        return
      }
      resolve(event.data.payload)
    }

    window.addEventListener("message", listener)
    window.postMessage({
      source: "LEDGER_PLAYEROK_OFFERS_REQUEST",
      requestId,
      action,
      ...(itemId ? { itemId } : {}),
    }, window.location.origin)
  })
}

function isPlayerokOfferId(value: string) {
  return /^[0-9a-zA-Z-]{8,64}$/.test(value)
}

function isOffer(value: unknown): value is Offer {
  return Boolean(
    value &&
      typeof value === "object" &&
      "id" in value && typeof value.id === "number" &&
      "externalOfferId" in value && typeof value.externalOfferId === "string" &&
      "title" in value && typeof value.title === "string" &&
      "imageUrl" in value && (typeof value.imageUrl === "string" || value.imageUrl === null) &&
      "price" in value && typeof value.price === "string" &&
      "rawPrice" in value && typeof value.rawPrice === "string" &&
      "categoryId" in value && typeof value.categoryId === "string" &&
      "gameId" in value && typeof value.gameId === "string" &&
      "status" in value &&
      (value.status === "APPROVED" || value.status === "PENDING" || value.status === "PAUSED" || value.status === "DELETED") &&
      "keepInSale" in value && typeof value.keepInSale === "boolean" &&
      "onSale" in value && typeof value.onSale === "boolean" &&
      "syncStatus" in value && typeof value.syncStatus === "string" &&
      "updatedAt" in value && typeof value.updatedAt === "string",
  )
}

function offerStatusTone(status: string) {
  if (status === "APPROVED") return "border-primary/50 bg-primary/10 text-primary"
  if (status === "PENDING") return "border-amber-500/50 bg-amber-500/10 text-amber-300"
  if (status === "DELETED") return "border-border bg-muted/40 text-muted-foreground"
  return "border-border bg-background text-foreground"
}

export function OffersPanel() {
  const [activePlatform, setActivePlatform] = useState<"playerok" | "u7buy" | "gameboost">("playerok")
  const [offers, setOffers] = useState<Offer[]>([])
  const [search, setSearch] = useState("")
  const [visibility, setVisibility] = useState<"all" | "active" | "archived">("active")
  const [loading, setLoading] = useState(true)
  const [detecting, setDetecting] = useState(false)
  const [selectedOfferIds, setSelectedOfferIds] = useState<Set<string>>(() => new Set())
  const [bulkSaleStatus, setBulkSaleStatus] = useState<boolean | null>(null)
  const [bulkProgress, setBulkProgress] = useState("")
  const [busyOfferId, setBusyOfferId] = useState<string | null>(null)
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  const loadOffers = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const response = await fetch("/api/offers/batch?platform=playerok")
      const payload: unknown = await response.json()
      if (!response.ok) {
        const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "Offers could not be loaded."
        throw new Error(message)
      }
      if (
        !payload ||
        typeof payload !== "object" ||
        !("offers" in payload) ||
        !Array.isArray(payload.offers) ||
        !payload.offers.every(isOffer)
      ) {
        throw new Error("The offers endpoint returned an invalid response.")
      }
      setOffers(payload.offers)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Offers could not be loaded.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadOffers()
  }, [loadOffers])

  const filteredOffers = offers.filter((offer) => {
    const active = offer.status !== "DELETED"
    if (visibility === "active" && !active) return false
    if (visibility === "archived" && active) return false
    const query = search.trim().toLowerCase()
    return !query || [
      offer.title,
      offer.externalOfferId,
      offer.categoryId,
      offer.gameId,
      offer.status,
    ].some((value) => value.toLowerCase().includes(query))
  })
  const selectableVisibleOffers = filteredOffers.filter(
    (offer) => offer.status !== "DELETED" && isPlayerokOfferId(offer.externalOfferId),
  )
  const selectedOffers = offers.filter(
    (offer) => selectedOfferIds.has(offer.externalOfferId) && offer.status !== "DELETED" && isPlayerokOfferId(offer.externalOfferId),
  )
  const allVisibleOffersSelected = selectableVisibleOffers.length > 0 &&
    selectableVisibleOffers.every((offer) => selectedOfferIds.has(offer.externalOfferId))

  function toggleVisibleOfferSelection(checked: boolean) {
    setSelectedOfferIds((current) => {
      const next = new Set(current)
      for (const offer of selectableVisibleOffers) {
        if (checked) next.add(offer.externalOfferId)
        else next.delete(offer.externalOfferId)
      }
      return next
    })
  }

  function toggleOfferSelection(externalOfferId: string, checked: boolean) {
    setSelectedOfferIds((current) => {
      const next = new Set(current)
      if (checked) next.add(externalOfferId)
      else next.delete(externalOfferId)
      return next
    })
  }


  async function clearAllOffers() {
    if (loading || clearing) return
    if (!window.confirm("Are you sure you want to clear all offers from Ledger? You can re-import them with Detect Playerok offers.")) {
      return
    }

    setClearing(true)
    setError("")
    setNotice("")

    try {
      const response = await fetch("/api/offers/batch?platform=playerok", { method: "DELETE" })
      const payload: unknown = await response.json()
      if (!response.ok) {
        const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "Could not clear offers."
        throw new Error(message)
      }
      setOffers([])
      setSelectedOfferIds(new Set())
      setNotice("All offers have been cleared from the dashboard.")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to clear offers.")
    } finally {
      setClearing(false)
    }
  }

  async function archiveOffer(offer: Offer) {
    if (busyOfferId) return
    if (!window.confirm(`Delete "${offer.title}" from local offers?`)) return

    setBusyOfferId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      const response = await fetch("/api/offers/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operations: [{ action: "remove", externalOfferId: offer.externalOfferId }],
        }),
      })
      const payload: unknown = await response.json()
      if (!response.ok) {
        const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "Offer could not be deleted."
        throw new Error(message)
      }
      setNotice("Offer deleted from local offers.")
      await loadOffers()
    } catch (archiveError) {
      setError(archiveError instanceof Error ? archiveError.message : "Offer could not be deleted.")
    } finally {
      setBusyOfferId(null)
    }
  }

  async function restoreOffer(offer: Offer) {
    if (busyOfferId) return
    setBusyOfferId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      const response = await fetch("/api/offers/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operations: [{
            action: "upsert",
            offer: {
              externalOfferId: offer.externalOfferId,
              title: offer.title,
              description: offer.description,
              price: Number(offer.price),
              rawPrice: Number(offer.rawPrice),
              categoryId: offer.categoryId,
              gameId: offer.gameId,
              status: "APPROVED",
              keepInSale: true,
              syncStatus: offer.syncStatus,
            },
          }],
        }),
      })
      const payload: unknown = await response.json()
      if (!response.ok) {
        const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "Offer could not be restored."
        throw new Error(message)
      }
      setNotice("Offer restored in the local inventory. Playerok was not changed.")
      await loadOffers()
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : "Offer could not be restored.")
    } finally {
      setBusyOfferId(null)
    }
  }

  async function detectPlayerokOffers() {
    if (detecting) return
    setDetecting(true)
    setError("")
    setNotice("")
    try {
      const result = await requestPlayerokOffers("detect")
      if (typeof result.error === "string") throw new Error(result.error)
      if (!Array.isArray(result.offers) || !result.offers.every(isDetectedPlayerokOffer)) {
        throw new Error("The Playerok extension returned incomplete offer data.")
      }
      if (result.offers.length === 0) {
        setNotice("Playerok scan completed. No listings were found.")
        return
      }

      const detectedOffers = result.offers
      for (let offset = 0; offset < detectedOffers.length; offset += 100) {
        const batch = detectedOffers.slice(offset, offset + 100)
        const response = await fetch("/api/offers/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operations: batch.map((offer) => ({
              action: "upsert",
              offer: { ...offer, syncStatus: "SYNCED" },
            })),
          }),
        })
        const payload: unknown = await response.json()
        if (!response.ok) {
          const message = isRecord(payload) && typeof payload.error === "string"
            ? payload.error
            : "Detected offers could not be saved to the local catalog."
          throw new Error(`Synced ${Math.min(offset, detectedOffers.length)} of ${detectedOffers.length} offers. ${message}`)
        }
      }

      await loadOffers()
      setNotice(`Detected and synced ${detectedOffers.length} Playerok offer(s). Local offers not returned by the scan were left unchanged.`)
    } catch (scanError) {
      setError(scanError instanceof Error ? scanError.message : "Playerok offers could not be detected.")
    } finally {
      setDetecting(false)
    }
  }

  async function savePlayerokSaleStatus(
    offer: Offer,
    nextOnSale: boolean,
    onProgressNote?: (note: string) => void,
  ): Promise<{ alreadyInState: boolean; hitRateLimit: boolean }> {
    const action = nextOnSale ? "republish" : "discontinue"
    let updatedViaServer = false
    let alreadyInState = false
    let hitRateLimit = false
    let serverErrorMessage = ""
    let fatalServerError: string | null = null
    let retriedCookieSync = false

    // 1. Try server-side status change first with adaptive 429 retry/backoff
    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
      try {
        const response = await fetch("/api/playerok/offers/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: offer.externalOfferId,
            action,
          }),
        })
        const data: unknown = await response.json().catch(() => ({}))
        const payload = isRecord(data) ? data : {}

        if (response.ok && payload.success === true) {
          updatedViaServer = true
          alreadyInState = Number(payload.alreadyInStateCount ?? 0) > 0
          break
        }

        const isRateLimited = response.status === 429 || payload.rateLimited === true
        if (isRateLimited) {
          hitRateLimit = true
          if (attempt < MAX_RATE_LIMIT_RETRIES) {
            const retryAfterMs =
              typeof payload.retryAfterMs === "number" && Number.isFinite(payload.retryAfterMs)
                ? payload.retryAfterMs
                : 0
            const waitMs = Math.max(retryAfterMs, RATE_LIMIT_BACKOFF_MS[attempt] ?? 15_000)
            onProgressNote?.(
              `rate limited — waiting ${Math.ceil(waitMs / 1000)}s before retry ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES}…`,
            )
            await sleep(waitMs)
            continue
          }
          fatalServerError =
            "Playerok rate limit reached (429). Wait a few seconds and retry the remaining offers."
          break
        }

        const errMsg =
          typeof payload.error === "string" && payload.error.trim()
            ? payload.error.trim()
            : `Server error (HTTP ${response.status})`

        if (payload.nonRetryable === true) {
          fatalServerError = errMsg
          break
        }

        if (!retriedCookieSync && isPlayerokCookieErrorMessage(errMsg)) {
          retriedCookieSync = true
          const synced = await requestExtensionCookieSync({ refreshFirst: true })
          if (synced.ok) {
            onProgressNote?.("refreshed PlayerOK cookies — retrying…")
            attempt -= 1
            continue
          }
        }

        serverErrorMessage = errMsg
        break
      } catch (err) {
        serverErrorMessage = err instanceof Error ? err.message : "Server request failed"
        break
      }
    }

    if (fatalServerError) {
      throw new Error(fatalServerError)
    }

    // 2. If server failed with a transport/cookie/Cloudflare issue, try browser extension fallback
    if (!updatedViaServer) {
      try {
        const result = await requestPlayerokOffers(action, offer.externalOfferId)
        if (result.success !== true || result.onSale !== nextOnSale) {
          throw new Error(typeof result.error === "string" ? result.error : serverErrorMessage || "Playerok did not confirm the requested offer status.")
        }
      } catch (extErr) {
        throw new Error(serverErrorMessage || (extErr instanceof Error ? extErr.message : "Could not change offer status."))
      }

      // Update Ledger mirror if extension was used
      const response = await fetch("/api/offers/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operations: [{
            action: "upsert",
            offer: {
              externalOfferId: offer.externalOfferId,
              title: offer.title,
              description: offer.description,
              imageUrl: offer.imageUrl,
              price: Number(offer.price),
              rawPrice: Number(offer.rawPrice),
              categoryId: offer.categoryId,
              gameId: offer.gameId,
              status: offer.status,
              keepInSale: nextOnSale,
              onSale: nextOnSale,
              syncStatus: "SYNCED",
            },
          }],
        }),
      })
      const payload: unknown = await response.json()
      if (!response.ok) {
        const message = isRecord(payload) && typeof payload.error === "string"
          ? payload.error
          : "The Ledger mirror could not be updated."
        throw new Error(`Playerok was updated, but the Ledger mirror was not: ${message}`)
      }
    }

    return { alreadyInState, hitRateLimit }
  }

  async function changePlayerokSaleStatus(offer: Offer) {
    if (busyOfferId || bulkSaleStatus !== null || !isPlayerokOfferId(offer.externalOfferId)) return
    const nextOnSale = !offer.onSale
    const actionLabel = nextOnSale ? "put on sale" : "take off sale"
    if (!window.confirm(`Are you sure you want to ${actionLabel} "${offer.title}" on Playerok?`)) return

    setBusyOfferId(offer.externalOfferId)
    setError("")
    setNotice("")
    try {
      const res = await savePlayerokSaleStatus(offer, nextOnSale, (note) => {
        setNotice(`"${offer.title}": ${note}`)
      })
      await loadOffers()
      setNotice(
        res.alreadyInState
          ? `"${offer.title}" was already ${nextOnSale ? "on sale" : "off sale"} on Playerok (local catalog synced).`
          : `"${offer.title}" is now ${nextOnSale ? "on sale" : "off sale"} on Playerok.`,
      )
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "Playerok offer status could not be changed.")
    } finally {
      setBusyOfferId(null)
    }
  }

  async function changeSelectedPlayerokSaleStatus(nextOnSale: boolean) {
    if (bulkSaleStatus !== null || busyOfferId !== null || detecting || selectedOffers.length === 0) return

    const offersToChange = selectedOffers.filter((offer) => offer.onSale !== nextOnSale)
    if (offersToChange.length === 0) {
      setNotice(`All ${selectedOffers.length} selected offers are already ${nextOnSale ? "on sale" : "off sale"}.`)
      setError("")
      return
    }

    const actionLabel = nextOnSale ? "put on sale" : "take off sale"
    if (!window.confirm(`Are you sure you want to ${actionLabel} ${offersToChange.length} selected offer(s) on Playerok?`)) return

    setBulkSaleStatus(nextOnSale)
    setError("")
    setNotice("")
    const updatedIds: string[] = []
    let alreadyInStateCount = 0
    let interOfferDelayMs = 1_600
    const unchangedIds = selectedOffers
      .filter((offer) => offer.onSale === nextOnSale)
      .map((offer) => offer.externalOfferId)
    const failures: Array<{ title: string; message: string }> = []
    try {
      for (let index = 0; index < offersToChange.length; index += 1) {
        const offer = offersToChange[index]
        if (index > 0) {
          setBulkProgress(
            `${index + 1} of ${offersToChange.length}: waiting ${Math.ceil(interOfferDelayMs / 1000)}s before "${offer.title}"…`,
          )
          await sleep(interOfferDelayMs)
        }
        setBusyOfferId(offer.externalOfferId)
        setBulkProgress(`${index + 1} of ${offersToChange.length}: ${offer.title}`)
        try {
          const res = await savePlayerokSaleStatus(offer, nextOnSale, (note) => {
            setBulkProgress(`${index + 1} of ${offersToChange.length}: ${offer.title} (${note})`)
          })
          updatedIds.push(offer.externalOfferId)
          if (res.alreadyInState) alreadyInStateCount += 1
          if (res.hitRateLimit) interOfferDelayMs = 3_200
        } catch (actionError) {
          const message =
            actionError instanceof Error ? actionError.message : "Playerok offer status could not be changed."
          if (message.includes("429") || /rate limit/i.test(message)) {
            interOfferDelayMs = 3_200
          }
          failures.push({
            title: offer.title,
            message,
          })
        } finally {
          setBusyOfferId(null)
        }
      }

      setSelectedOfferIds((current) => {
        const next = new Set(current)
        for (const externalOfferId of [...updatedIds, ...unchangedIds]) next.delete(externalOfferId)
        return next
      })
      await loadOffers()

      if (failures.length > 0) {
        const details = failures.slice(0, 3).map(({ title, message }) => `${title}: ${message}`).join(" · ")
        const remaining = failures.length > 3 ? ` · and ${failures.length - 3} more error(s)` : ""
        setError(`${updatedIds.length} updated; ${failures.length} had errors. ${details}${remaining}`)
      } else {
        const syncedSuffix =
          alreadyInStateCount > 0
            ? ` (${alreadyInStateCount} already ${nextOnSale ? "on sale" : "off sale"} — synced)`
            : ""
        setNotice(`${updatedIds.length} selected offer(s) are now ${nextOnSale ? "on sale" : "off sale"} on Playerok.${syncedSuffix}`)
      }
    } finally {
      setBusyOfferId(null)
      setBulkSaleStatus(null)
      setBulkProgress("")
    }
  }

  const archivedCount = offers.filter((offer) => offer.status === "DELETED").length

  return (
    <section className="border-2 border-border bg-card">
      <div className="flex border-b-2 border-border bg-background/40 px-5 pt-3">
        {(
          [
            { id: "playerok", label: "PlayerOK" },
            { id: "u7buy", label: "U7BUY" },
            { id: "gameboost", label: "GameBoost" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActivePlatform(tab.id)}
            className={`-mb-[2px] border-2 border-b-0 px-4 py-2 text-xs font-black uppercase tracking-wider transition-colors ${
              activePlatform === tab.id
                ? "border-border bg-card text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activePlatform === "u7buy" ? (
        <U7buyOffersPanel />
      ) : activePlatform === "gameboost" ? (
        <GameboostOffersPanel />
      ) : (
        <>
      <header className="flex flex-col gap-3 border-b-2 border-border px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.2em] text-primary">Local catalog</p>
          <h2 className="mt-1 font-display text-2xl font-black uppercase tracking-tight">Offers</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {offers.filter((offer) => offer.onSale && offer.status !== "DELETED").length} on sale ·{" "}
            {offers.filter((offer) => !offer.onSale && offer.status !== "DELETED").length} off sale · {archivedCount} archived.
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Detect imports offers via the extension. Sale buttons change live Playerok status directly via the server without needing tabs open.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void detectPlayerokOffers()} disabled={detecting || loading || bulkSaleStatus !== null} className={outlineButton}>
            {detecting
              ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : <RefreshCw className="size-4" aria-hidden="true" />}
            {detecting ? "Scanning Playerok…" : "Detect Playerok offers"}
          </button>
          <a
            href="https://playerok.com/sell"
            target="_blank"
            rel="noopener noreferrer"
            className={outlineButton}
          >
            <ExternalLink className="size-4" aria-hidden="true" />
            Open Playerok
          </a>
          <button type="button" onClick={() => void loadOffers()} disabled={loading || clearing} className={outlineButton}>
            {loading
              ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : <RefreshCw className="size-4" aria-hidden="true" />}
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void clearAllOffers()}
            disabled={loading || clearing || offers.length === 0}
            className={`${outlineButton} hover:border-negative hover:text-negative`}
            title="Clear all offers from Ledger"
          >
            {clearing ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Trash2 className="size-4" aria-hidden="true" />
            )}
            Clear all
          </button>
        </div>
      </header>


      {error && <p role="alert" className="border-b-2 border-border px-5 py-3 text-sm font-bold text-negative">{error}</p>}
      {notice && <p role="status" className="border-b-2 border-border px-5 py-3 text-sm font-bold text-primary">{notice}</p>}

      <div className="flex flex-col gap-3 border-b-2 border-border p-5 sm:flex-row">
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <span className="sr-only">Search offers</span>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search title, ID, category, or game"
            className={`${inputClass} pl-9`}
          />
        </label>
        <label className="sr-only" htmlFor="offer-visibility">Offer visibility</label>
        <select
          id="offer-visibility"
          value={visibility}
          onChange={(event) => setVisibility(event.target.value as typeof visibility)}
          className={`${inputClass} sm:w-48`}
        >
          <option value="active">Active offers</option>
          <option value="archived">Archived offers</option>
          <option value="all">All offers</option>
        </select>
      </div>

      {filteredOffers.length > 0 && (
        <div className="flex flex-col gap-3 border-b-2 border-border bg-muted/20 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
              <input
                type="checkbox"
                checked={allVisibleOffersSelected}
                disabled={selectableVisibleOffers.length === 0 || bulkSaleStatus !== null || busyOfferId !== null}
                onChange={(event) => toggleVisibleOfferSelection(event.target.checked)}
                aria-label="Select all eligible visible offers"
              />
              Select all visible ({selectableVisibleOffers.length})
            </label>
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              {selectedOffers.length} selected
            </span>
            {selectedOfferIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedOfferIds(new Set<string>())}
                disabled={bulkSaleStatus !== null || busyOfferId !== null}
                className="text-xs font-bold uppercase tracking-wider text-primary underline underline-offset-2 disabled:opacity-50"
              >
                Clear selection
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void changeSelectedPlayerokSaleStatus(true)}
              disabled={selectedOffers.length === 0 || busyOfferId !== null || detecting || bulkSaleStatus !== null}
              className={outlineButton}
            >
              <Power className="size-3.5" aria-hidden="true" />
              Put selected on sale
            </button>
            <button
              type="button"
              onClick={() => void changeSelectedPlayerokSaleStatus(false)}
              disabled={selectedOffers.length === 0 || busyOfferId !== null || detecting || bulkSaleStatus !== null}
              className={`${outlineButton} hover:border-negative hover:text-negative`}
            >
              <PowerOff className="size-3.5" aria-hidden="true" />
              Take selected off sale
            </button>
          </div>
          {bulkSaleStatus !== null && (
            <p role="status" className="text-xs font-bold text-primary sm:basis-full">
              Updating Playerok offers: {bulkProgress}
            </p>
          )}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 px-5 py-12 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Loading local offers…
        </div>
      ) : filteredOffers.length === 0 ? (
        <div className="px-5 py-12 text-center">
          <p className="text-sm font-bold uppercase tracking-wider text-muted-foreground">
            {search ? "No matching offers" : visibility === "archived" ? "No archived offers" : "No offers yet"}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            Sync offers via the Detect button above or the batch API.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-border">
          {filteredOffers.map((offer) => {
            const archived = offer.status === "DELETED"
            const busy = busyOfferId === offer.externalOfferId
            return (
              <article key={offer.externalOfferId} className="grid gap-4 px-5 py-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
                <div className="flex min-w-0 gap-3">
                  {!archived && isPlayerokOfferId(offer.externalOfferId) && (
                    <label className="flex shrink-0 items-start pt-1">
                      <input
                        type="checkbox"
                        checked={selectedOfferIds.has(offer.externalOfferId)}
                        disabled={bulkSaleStatus !== null || busyOfferId !== null}
                        onChange={(event) => toggleOfferSelection(offer.externalOfferId, event.target.checked)}
                        aria-label={`Select ${offer.title}`}
                      />
                    </label>
                  )}
                  {offer.imageUrl && (
                    <img
                      src={offer.imageUrl}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="size-16 shrink-0 border border-border object-cover"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate font-bold text-foreground">{offer.title}</h3>
                      <span className={`border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${offerStatusTone(offer.status)}`}>
                        {offer.status}
                      </span>
                      <span className={`border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${offer.onSale ? "border-border text-muted-foreground" : "border-red-500/50 bg-red-500/10 text-red-400"}`}>
                        {offer.onSale ? "On sale" : "Off sale"}
                      </span>
                      {offer.keepInSale && (
                        <span className="border border-border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                          Keep in sale
                        </span>
                      )}
                    </div>
                    <p className="mt-1 break-all text-xs text-muted-foreground">ID: {offer.externalOfferId}</p>
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>Price {rubPrice(Number(offer.price))}</span>
                      <span>Raw {rubPrice(Number(offer.rawPrice))}</span>
                      <span>Category {offer.categoryId}</span>
                      <span>Game {offer.gameId}</span>
                      <span>Mirror {offer.syncStatus}</span>
                    </div>
                    {offer.description && <p className="mt-2 whitespace-pre-wrap text-xs text-muted-foreground">{offer.description}</p>}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {!archived && isPlayerokOfferId(offer.externalOfferId) && (
                    <button
                      type="button"
                      onClick={() => void changePlayerokSaleStatus(offer)}
                      disabled={busyOfferId !== null || detecting || bulkSaleStatus !== null}
                      className={`${outlineButton} ${offer.onSale ? "hover:border-negative hover:text-negative" : ""}`}
                    >
                      {busy
                        ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        : offer.onSale
                          ? <PowerOff className="size-3.5" aria-hidden="true" />
                          : <Power className="size-3.5" aria-hidden="true" />}
                      {offer.onSale ? "Take off sale" : "Put on sale"}
                    </button>
                  )}
                  {archived ? (
                    <button type="button" onClick={() => void restoreOffer(offer)} disabled={busyOfferId !== null || bulkSaleStatus !== null} className={outlineButton}>
                      {busy
                        ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        : <RotateCcw className="size-3.5" aria-hidden="true" />}
                      Restore
                    </button>
                  ) : (
                    <button type="button" onClick={() => void archiveOffer(offer)} disabled={busyOfferId !== null || bulkSaleStatus !== null} className={`${outlineButton} hover:border-negative hover:text-negative`}>
                      {busy
                        ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        : <Archive className="size-3.5" aria-hidden="true" />}
                      Delete
                    </button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
        </>
      )}
    </section>
  )
}
