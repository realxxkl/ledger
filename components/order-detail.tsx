"use client"

import { gameboostOrderUrl } from "@/lib/gameboost-order-ref"
import Link from "next/link"
import { ArrowLeft, ArrowRight, Check, LoaderCircle, RefreshCw, SlidersHorizontal } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useLedger } from "@/lib/use-ledger"
import { currency, formatWaitingSince, type Entry } from "@/lib/types"
import { getOrderStatusGroup, getOrderStatusLabel, PendingOrders } from "@/components/pending-orders"
import { LoadingScreen } from "@/components/loading-screen"
import { BotQueueBanner } from "@/components/bot-queue-banner"
import { isBotOrderStatus } from "@/lib/bot-status"
import {
  normalizeOrderSort,
  ORDER_SORT_LABELS,
  sortOrders,
  type OrderSortOption,
} from "@/lib/order-sort"
import {
  hasGameboostOrderRelay,
  isMarketplaceSessionErrorMessage,
  requestExtensionCookieSync,
  requestGameboostOrderDetail,
  requestGameboostSessionSync,
  requestU7buySessionSync,
} from "@/lib/playerok-extension-bridge"

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function OrderDetail({ orderId }: { orderId: string }) {
  const { data, isLoading, mutate } = useLedger()
  const [savingDate, setSavingDate] = useState(false)
  const [dateError, setDateError] = useState("")
  const [syncingOrder, setSyncingOrder] = useState(false)
  const [syncNotice, setSyncNotice] = useState("")
  const [syncError, setSyncError] = useState("")
  const [anchorGroup, setAnchorGroup] = useState<ReturnType<typeof getOrderStatusGroup> | null>(null)
  const [lastNeighbors, setLastNeighbors] = useState<{
    sort: OrderSortOption
    prevId: string | null
    nextId: string | null
  } | null>(null)

  const order = data?.entries.find((entry) => entry.id === orderId && (entry.u7buyOrderId || isBotOrderStatus(entry.orderStatus)))
  const nextOrderSort = normalizeOrderSort(data?.settings?.nextOrderSort)
  const activeGroup = anchorGroup ?? (order ? getOrderStatusGroup(order.orderStatus) : "In Progress")

  useEffect(() => {
    if (order && anchorGroup === null) {
      setAnchorGroup(getOrderStatusGroup(order.orderStatus))
    }
  }, [order, anchorGroup])

  const authorizedOrderIds = useMemo(
    () =>
      new Set(
        (data?.epicSessions ?? [])
          .filter((session) =>
            Boolean(session.accessTokenStored || session.refreshTokenStored || session.deviceAuthStored),
          )
          .map((session) => session.orderId),
      ),
    [data?.epicSessions],
  )

  const sortedGroupOrders = useMemo(() => {
    const navigableGroupOrders = (data?.entries ?? []).filter((entry) => {
      if (!entry.u7buyOrderId && !isBotOrderStatus(entry.orderStatus)) return false
      if ((entry.orderStatus ?? "").trim().toLowerCase() === "cancelled") return false
      return getOrderStatusGroup(entry.orderStatus) === activeGroup
    })
    return sortOrders(navigableGroupOrders, nextOrderSort, authorizedOrderIds)
  }, [data?.entries, activeGroup, nextOrderSort, authorizedOrderIds])

  const currentIndex = order ? sortedGroupOrders.findIndex((entry) => entry.id === order.id) : -1
  const directPrevOrder = currentIndex > 0 ? sortedGroupOrders[currentIndex - 1] : null
  const directNextOrder =
    currentIndex >= 0 && currentIndex < sortedGroupOrders.length - 1
      ? sortedGroupOrders[currentIndex + 1]
      : null

  useEffect(() => {
    if (currentIndex < 0) return
    const nextPrevId = directPrevOrder?.id ?? null
    const nextNextId = directNextOrder?.id ?? null
    setLastNeighbors((current) => {
      if (
        current &&
        current.sort === nextOrderSort &&
        current.prevId === nextPrevId &&
        current.nextId === nextNextId
      ) {
        return current
      }
      return { sort: nextOrderSort, prevId: nextPrevId, nextId: nextNextId }
    })
  }, [currentIndex, directPrevOrder?.id, directNextOrder?.id, nextOrderSort])

  let prevOrder = directPrevOrder
  let nextOrder = directNextOrder
  if (currentIndex === -1 && order) {
    const savedNext =
      lastNeighbors?.sort === nextOrderSort && lastNeighbors.nextId
        ? sortedGroupOrders.find((entry) => entry.id === lastNeighbors.nextId) ?? null
        : null
    nextOrder = savedNext ?? sortedGroupOrders[0] ?? null
    const savedPrev =
      lastNeighbors?.sort === nextOrderSort && lastNeighbors.prevId
        ? sortedGroupOrders.find((entry) => entry.id === lastNeighbors.prevId) ?? null
        : null
    prevOrder = savedPrev && savedPrev.id !== nextOrder?.id ? savedPrev : null
  }
  const sessionExists = data?.epicSessions?.some(
    (session) =>
      session.orderId === orderId &&
      Boolean(session.accessTokenStored || session.refreshTokenStored || session.deviceAuthStored),
  )
  const orderStatusGroup = getOrderStatusGroup(order?.orderStatus)
  const completed = orderStatusGroup === "Completed"
  const displayedProfit = orderStatusGroup === "In Progress"
    ? (order?.orderAmount ?? 0) - (order?.orderCost ?? 0) - (order?.orderFee ?? 0)
    : orderStatusGroup === "Refunded" ? 0 : order?.profit ?? 0

  async function updateDate(date: string) {
    if (!order || !date) return
    setSavingDate(true)
    setDateError("")
    try {
      const response = await fetch("/api/entries", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: order.id, date }),
      })
      if (!response.ok) throw new Error("Could not update order date")
      await mutate()
    } catch (error) {
      setDateError(error instanceof Error ? error.message : "Could not update order date")
    } finally {
      setSavingDate(false)
    }
  }

  async function handleSyncFromPlayerok() {
    if (!order || syncingOrder) return
    const isGb =
      order.source?.trim().toLowerCase() === "gameboost" ||
      order.platform?.trim().toLowerCase() === "gameboost" ||
      order.platform?.trim().toLowerCase() === "gb"
    const isU7 =
      order.source?.trim().toLowerCase() === "u7buy" ||
      order.platform?.trim().toLowerCase() === "u7buy" ||
      order.platform?.trim().toLowerCase() === "u7"
    const endpoint = isGb
      ? `/api/orders/${order.id}/gameboost-sync`
      : isU7
        ? `/api/orders/${order.id}/u7buy-sync`
        : `/api/orders/${order.id}/playerok-sync`
    const label = isGb ? "GameBoost" : isU7 ? "U7BUY" : "PlayerOK"

    setSyncingOrder(true)
    setSyncNotice("")
    setSyncError("")
    try {
      let extErr: string | undefined
      if (isGb && !data?.settings?.gameboostApiConfigured && hasGameboostOrderRelay() && order.u7buyOrderId) {
        const extRes = await requestGameboostOrderDetail(order.u7buyOrderId)
        if (extRes.ok && extRes.order) {
          const relayRes = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              order: extRes.order,
              eurToUsdRate: extRes.eurToUsdRate ?? null,
            }),
          })
          const relayPayload = await relayRes.json().catch(() => ({}))
          if (!relayRes.ok || !relayPayload?.ok) {
            throw new Error(relayPayload?.error || `Sync failed (HTTP ${relayRes.status})`)
          }
          setSyncNotice(relayPayload.message || `Order details synced from ${label}.`)
          await mutate()
          return
        }
        extErr = extRes.error
      }
      let response = await fetch(endpoint, { method: "POST" })
      let payload = await response.json().catch(() => ({}))
      if ((!response.ok || !payload?.ok) && isMarketplaceSessionErrorMessage(payload?.error)) {
        const synced = isGb
          ? await requestGameboostSessionSync()
          : isU7
            ? await requestU7buySessionSync()
            : await requestExtensionCookieSync({ refreshFirst: true })
        if (synced.ok) {
          response = await fetch(endpoint, { method: "POST" })
          payload = await response.json().catch(() => ({}))
        }
      }
      if (!response.ok || !payload?.ok) {
        throw new Error(extErr || payload?.error || `Sync failed (HTTP ${response.status})`)
      }
      setSyncNotice(payload.message || `Order details synced from ${label}.`)
      await mutate()
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : `Could not sync order from ${label}`)
    } finally {
      setSyncingOrder(false)
    }
  }

  if (isLoading || !data) return <LoadingScreen message="Loading order details" />
  if (!order) return (
    <section className="border-2 border-border bg-card p-6">
      <p className="font-bold uppercase tracking-wider">Order not found</p>
      <Link href="/?tab=pending-orders" className="mt-4 inline-block text-sm text-primary underline">Back to orders</Link>
    </section>
  )

  const isGameboostOrder =
    order.source?.trim().toLowerCase() === "gameboost" ||
    order.platform?.trim().toLowerCase() === "gameboost" ||
    order.platform?.trim().toLowerCase() === "gb"
  const isU7buyOrder =
    order.source?.trim().toLowerCase() === "u7buy" ||
    order.platform?.trim().toLowerCase() === "u7buy" ||
    order.platform?.trim().toLowerCase() === "u7"
  const playerokDealUrl =
    order.u7buyOrderId && (order.source === "playerok" || order.platform === "PO")
      ? `https://playerok.com/deal/${encodeURIComponent(order.u7buyOrderId)}`
      : null
  const u7buyDealUrl =
    order.u7buyOrderId && isU7buyOrder
      ? `https://www.u7buy.com/member/sold-order/details?orderId=${encodeURIComponent(order.u7buyOrderId.replace(/^u7s/i, ""))}`
      : null
  const gameboostDealUrl =
    order.u7buyOrderId && isGameboostOrder
      ? gameboostOrderUrl(order.u7buyOrderId)
      : null
  const externalDealUrl = gameboostDealUrl || u7buyDealUrl || playerokDealUrl
  const externalLabel = gameboostDealUrl ? "GameBoost" : u7buyDealUrl ? "U7BUY" : "PlayerOK"
  const isPlayerokCorrupted = Boolean(
    playerokDealUrl &&
      (!order.service?.trim() ||
        order.service.trim().toLowerCase() === "playerok order" ||
        (orderStatusGroup !== "Refunded" && (order.orderAmount ?? 0) <= 0) ||
        !order.chatId ||
        !UUID_REGEX.test(order.chatId.trim())),
  )

  return (
    <div className="flex flex-col gap-6">
      <BotQueueBanner
        botQueue={data.botQueue}
        entries={data.entries}
        onChange={() => mutate()}
        compactWhenActive
      />
      <section className="border-2 border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-border bg-background/40 px-5 py-3">
        <Link href="/?tab=pending-orders" className="text-xs font-bold uppercase tracking-wider text-primary underline">
          ← All orders
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs font-bold uppercase tracking-wider text-muted-foreground">
            {currentIndex >= 0
              ? `${currentIndex + 1} / ${sortedGroupOrders.length}`
              : `${sortedGroupOrders.length} ${activeGroup.toLowerCase()} left`}
          </span>
          <Link
            href="/?tab=settings"
            className="inline-flex items-center gap-1.5 border border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground transition-colors hover:border-primary hover:text-primary"
            title="Change next-order sort in Settings"
          >
            <SlidersHorizontal className="size-3" aria-hidden="true" />
            Sort: {ORDER_SORT_LABELS[nextOrderSort]}
          </Link>
          {prevOrder ? (
            <Link
              href={`/orders/${prevOrder.id}`}
              aria-label={`Previous order: ${prevOrder.service}`}
              title={`Previous: ${prevOrder.service} (#${prevOrder.id})`}
              className="inline-flex h-8 w-8 items-center justify-center border-2 border-border bg-background text-foreground transition-colors hover:border-primary hover:text-primary"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
            </Link>
          ) : (
            <button
              type="button"
              disabled
              aria-label="No previous order"
              className="inline-flex h-8 w-8 cursor-not-allowed items-center justify-center border-2 border-border bg-background/50 text-muted-foreground opacity-40"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
            </button>
          )}
          {nextOrder ? (
            <Link
              href={`/orders/${nextOrder.id}`}
              title={`Next: ${nextOrder.service} (#${nextOrder.id}) — sorted by ${ORDER_SORT_LABELS[nextOrderSort]}`}
              className="inline-flex h-8 items-center gap-1.5 border-2 border-primary bg-primary px-3 text-xs font-black uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90"
            >
              Next order
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          ) : (
            <button
              type="button"
              disabled
              title="No next order in this list"
              className="inline-flex h-8 cursor-not-allowed items-center gap-1.5 border-2 border-border bg-background/50 px-3 text-xs font-bold uppercase tracking-wider text-muted-foreground opacity-50"
            >
              Next order
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      <header className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-border p-4 sm:p-5">
        <div className="min-w-0 max-w-full [overflow-wrap:anywhere]">
          <p className="mt-0 text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
            Order{" "}
            {externalDealUrl ? (
              <a
                href={externalDealUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary underline underline-offset-2"
                aria-label={`Open ${externalLabel} deal ${order.u7buyOrderId}`}
              >
                {order.u7buyOrderId}
              </a>
            ) : (order.u7buyOrderId || `#${order.id}`)}
          </p>
          <h2 className="mt-2 font-display text-2xl font-black uppercase tracking-tight sm:text-3xl">{order.service}</h2>
          <p className="mt-2 text-xs uppercase tracking-wider text-muted-foreground">
            {order.platform} · Entry #{order.id}
            {order.epicUsername ? ` · Epic: ${order.epicUsername}` : ""}
            {order.cardLast4 ? ` · Card •••• ${order.cardLast4}` : ""}
            {order.vbucksAmount !== undefined ? ` · ${order.vbucksAmount} V-Bucks` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {externalDealUrl && (
            <button
              type="button"
              disabled={syncingOrder}
              onClick={handleSyncFromPlayerok}
              className={`inline-flex items-center gap-2 border-2 px-3 py-2 text-xs font-bold uppercase tracking-wider transition-colors disabled:cursor-wait disabled:opacity-60 ${
                isPlayerokCorrupted
                  ? "border-primary bg-primary text-primary-foreground hover:opacity-90"
                  : "border-border bg-background text-foreground hover:border-primary hover:text-primary"
              }`}
            >
              {syncingOrder ? (
                <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden="true" />
              )}
              {syncingOrder
                ? "Syncing…"
                : isPlayerokCorrupted
                  ? "Repair from PlayerOK"
                  : `Sync from ${externalLabel}`}
            </button>
          )}
          <span className="inline-flex items-center gap-2 border-2 border-primary px-3 py-2 text-xs font-bold uppercase tracking-wider text-primary">
            {sessionExists && <Check className="size-3.5" aria-hidden="true" />}
            {getOrderStatusLabel(order.orderStatus, Boolean(sessionExists))}
          </span>
          {completed && order.vbucksAfter !== undefined && (
            <span className="inline-flex items-center border-2 border-positive/50 bg-positive/10 px-3 py-2 text-xs font-bold uppercase tracking-wider text-positive">
              Final balance: {order.vbucksAfter} VBucks
            </span>
          )}
        </div>
      </header>
      {syncNotice && (
        <div className="flex items-center justify-between border-b-2 border-border bg-emerald-500/10 px-5 py-2.5 text-xs font-bold text-emerald-400" role="status">
          <span>{syncNotice}</span>
          <button type="button" onClick={() => setSyncNotice("")} className="text-muted-foreground hover:text-foreground">✕</button>
        </div>
      )}
      {syncError && (
        <div className="flex items-center justify-between border-b-2 border-border bg-destructive/10 px-5 py-2.5 text-xs font-bold text-destructive" role="alert">
          <span>{syncError}</span>
          <button type="button" onClick={() => setSyncError("")} className="text-muted-foreground hover:text-foreground">✕</button>
        </div>
      )}
      <div className="grid gap-px bg-border sm:grid-cols-2">
        <div className="bg-card p-5">
          <label htmlFor="order-date" className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Order date</label>
          <input id="order-date" type="date" value={order.date} disabled={savingDate} onChange={(event) => updateDate(event.target.value)} className="mt-2 block h-10 border-2 border-border bg-background px-3 text-sm font-bold outline-none focus:border-primary disabled:opacity-60" />
          <p className="mt-3 text-xs text-muted-foreground">Waiting since: {formatWaitingSince(order.waitingSince)}</p>
          {savingDate && <p className="mt-2 inline-flex items-center gap-2 text-xs text-muted-foreground" role="status"><LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Saving date…</p>}
          {dateError && <p role="alert" className="mt-2 text-xs font-bold text-destructive">{dateError}</p>}
        </div>
        <div className="bg-card p-5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Epic account access</p>
          {completed ? (
            <p className="mt-2 text-sm font-bold text-primary">Order is marked complete. The saved Epic session remains available.</p>
          ) : sessionExists ? (
            <p className="mt-2 text-sm font-bold">Epic session is connected to this order.</p>
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">No Epic session is stored for this order.</p>
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 p-4 sm:gap-4 sm:p-5">
        <Metric label="Order amount" value={currency(order.orderAmount ?? 0)} />
        <Metric label="Order cost" value={currency(order.orderCost ?? 0)} tone="negative" />
        <Metric label={order.boostFee ? `Platform fee, with ${currency(order.boostFee)} boost` : "Platform fee"} value={currency(order.orderFee ?? 0)} tone="fee" />
        <Metric label={orderStatusGroup === "In Progress" ? "Profit to be made" : "Profit"} value={currency(displayedProfit)} tone="positive" />
        {order.vbucksBefore !== undefined && <Metric label="VBucks before fulfillment" value={`${order.vbucksBefore} VBucks`} />}
        {(order.source === "playerok" || order.platform === "PO") && orderStatusGroup !== "Refunded" && <BoostFee order={order} onChange={() => mutate()} />}
      </div>
      <div className="border-t-2 border-border p-2 sm:p-5">
        <PendingOrders
          entries={[order]}
          presets={data.servicePresets}
          feeConfig={data.feeConfig}
          epicSessions={data.epicSessions}
          defaultOrderSort={data.settings?.nextOrderSort}
          settings={data.settings}
          focusedOrderId={order.id}
          onChange={() => mutate()}
        />
      </div>
    </section>
    </div>
  )
}

/** Corrects the boost when the Ledger could not tell, or for an older order. */
function BoostFee({ order, onChange }: { order: Entry; onChange: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState("")
  const boosted = Boolean(order.boostRub)

  async function change() {
    setBusy(true)
    setProblem("")
    try {
      const response = await fetch(`/api/orders/${order.id}/boost`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boosted: !boosted }),
      })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || "Could not change the boost fee.")
      await onChange()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not change the boost fee.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <p className="col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {boosted ? `Sold from a boosted offer: ${order.boostRub} ₽ boost taken off the profit.` : "No boost fee on this order."}
      <button type="button" disabled={busy} onClick={() => void change()} className="min-h-6 font-bold text-foreground underline underline-offset-2 hover:text-primary disabled:opacity-50">
        {busy ? "Saving…" : boosted ? "It was not boosted" : "It was boosted"}
      </button>
      {problem && <span role="alert" className="font-bold text-negative">{problem}</span>}
    </p>
  )
}

function Metric({ label, value, tone = "default" }: { label: string; value: string; tone?: "default" | "negative" | "fee" | "positive" }) {
  const toneStyles = {
    default: "border-border text-foreground",
    negative: "border-negative/40 text-negative",
    fee: "border-fee/50 text-fee",
    positive: "border-positive/40 text-positive",
  }
  return <div className={`min-w-0 border-2 p-3 sm:p-4 ${toneStyles[tone]}`}><p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">{label}</p><p className="mt-2 font-display text-[clamp(0.95rem,4.4vw,1.25rem)] font-black">{value}</p></div>
}
