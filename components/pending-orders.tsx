"use client"

import { FortniteLoginButtons } from "@/components/fortnite-login-buttons"
import { AuthQueueButton } from "@/components/auth-queue-button"
import { gameboostOrderUrl, parseGameboostOrderRef } from "@/lib/gameboost-order-ref"
import { FormEvent, useCallback, useEffect, useRef, useState } from "react"
import { keepPhoneListening } from "@/lib/phone-listening"
import Link from "next/link"
import { Check, LoaderCircle, MessageCircle, PackageCheck, Plus, RefreshCw, Search } from "lucide-react"
import type { Entry, LedgerSettings } from "@/lib/types"
import { currency, formatWaitingSince } from "@/lib/types"
import {
  ConfirmOrderCompletionDialog,
  type OrderCompletionSubmission,
} from "@/components/confirm-order-completion-dialog"
import { BotHandoffPanel } from "@/components/bot-handoff-panel"
import { ProofViewer } from "@/components/proof-viewer"
import {
  type BotOrderStatus,
  isBotOrderStatus,
  isFulfilledOrCompletedStatus,
  isTerminalOrderStatus,
} from "@/lib/bot-status"
import {
  DEFAULT_ORDER_SORT,
  ORDER_SORT_LABELS,
  ORDER_SORT_OPTIONS,
  sortOrders,
  type OrderSortOption,
} from "@/lib/order-sort"
import {
  blobToBase64Payload,
  hasGameboostOrderRelay,
  isMarketplaceSessionErrorMessage,
  isPlayerokCookieErrorMessage,
  requestExtensionCookieSync,
  requestGameboostCompleteSale,
  requestGameboostMessages,
  requestGameboostOrdersSync,
  requestGameboostSessionSync,
  requestU7buyMessages,
  requestU7buySessionSync,
} from "@/lib/playerok-extension-bridge"

const COMPLETED_STATUSES = new Set(["completed", "cancelled", "delivered", "fulfilled", "refunded"])
const ORDER_STATUS_OPTIONS = [
  "In Progress",
  "Bot Queue",
  "Needs Attention",
  "Fulfilled",
  "Completed",
  "Refunded",
] as const

const BOT_STATUS_LABELS: Record<BotOrderStatus, string> = {
  READY_FOR_TOPUP: "Ready for Top-Up",
  BOT_PROCESSING: "Bot Processing",
  FULFILLED: "Fulfilled",
  USERNAME_MISMATCH: "Username Mismatch",
  HOLD_ESCALATION: "Hold Escalation",
}

type BuyerPresenceResult = {
  buyerUsername: string
  status: "online" | "unknown"
}

type PlayerokMessageResult = {
  buyerUsername: string
  status: "sent" | "not_found" | "ambiguous" | "failed" | "uncertain"
  detail: string
}

const MESSAGE_STATUS_LABEL: Record<PlayerokMessageResult["status"], string> = {
  sent: "Sent",
  not_found: "Not found",
  ambiguous: "Ambiguous",
  failed: "Failed",
  uncertain: "Uncertain",
}

type PlayerokMessageRecipient = {
  buyerUsername: string
  orderId: string
  chatId?: string
  platform?: "playerok" | "u7buy" | "gameboost"
  buyerExternalId?: string
}

function isBuyerPresenceResult(value: unknown): value is BuyerPresenceResult {
  return Boolean(
    value &&
      typeof value === "object" &&
      "buyerUsername" in value &&
      typeof value.buyerUsername === "string" &&
      "status" in value &&
      (value.status === "online" || value.status === "unknown"),
  )
}

function requestPlayerokPresence(buyerUsernames: string[]) {
  return new Promise<{ results: BuyerPresenceResult[]; checkedAt: string }>((resolve, reject) => {
    const requestId = crypto.randomUUID()
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage)
      reject(new Error("No response from the extension. Check that it is enabled and reloaded."))
    }, 12000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_PLAYEROK_PRESENCE_RESULT" ||
        event.data?.requestId !== requestId
      ) {
        return
      }

      window.clearTimeout(timeout)
      window.removeEventListener("message", handleMessage)
      const payload: unknown = event.data.payload
      if (!payload || typeof payload !== "object") {
        reject(new Error("The extension returned an invalid presence result."))
        return
      }
      if ("error" in payload && typeof payload.error === "string") {
        reject(new Error(payload.error))
        return
      }
      if (
        !("results" in payload) ||
        !Array.isArray(payload.results) ||
        !payload.results.every(isBuyerPresenceResult)
      ) {
        reject(new Error("The extension returned an invalid presence result."))
        return
      }

      resolve({
        results: payload.results,
        checkedAt: "checkedAt" in payload && typeof payload.checkedAt === "string"
          ? payload.checkedAt
          : new Date().toISOString(),
      })
    }

    window.addEventListener("message", handleMessage)
    window.postMessage({
      source: "LEDGER_PLAYEROK_PRESENCE_REQUEST",
      requestId,
      buyerUsernames,
    }, window.location.origin)
  })
}

function isPlayerokMessageResult(value: unknown): value is PlayerokMessageResult {
  return Boolean(
    value &&
      typeof value === "object" &&
      "buyerUsername" in value &&
      typeof value.buyerUsername === "string" &&
      "status" in value &&
      ["sent", "not_found", "ambiguous", "failed", "uncertain"].includes(String(value.status)) &&
      "detail" in value &&
      typeof value.detail === "string",
  )
}

function requestPlayerokMessages(recipients: PlayerokMessageRecipient[], message: string) {
  return new Promise<{ results: PlayerokMessageResult[]; stopped: boolean }>((resolve, reject) => {
    const requestId = crypto.randomUUID()
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage)
      reject(new Error("No final response from the extension. Check Playerok Chats before retrying to avoid duplicate messages."))
    }, 180000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_PLAYEROK_SEND_MESSAGES_RESULT" ||
        event.data?.requestId !== requestId
      ) {
        return
      }

      window.clearTimeout(timeout)
      window.removeEventListener("message", handleMessage)
      const payload: unknown = event.data.payload
      if (!payload || typeof payload !== "object") {
        reject(new Error("The extension returned an invalid message result."))
        return
      }
      if ("error" in payload && typeof payload.error === "string") {
        reject(new Error(payload.error))
        return
      }
      if (
        !("results" in payload) ||
        !Array.isArray(payload.results) ||
        !payload.results.every(isPlayerokMessageResult) ||
        !("stopped" in payload) ||
        typeof payload.stopped !== "boolean"
      ) {
        reject(new Error("The extension returned an invalid message result."))
        return
      }

      resolve({ results: payload.results, stopped: payload.stopped })
    }

    window.addEventListener("message", handleMessage)
    window.postMessage({
      source: "LEDGER_PLAYEROK_SEND_MESSAGES_REQUEST",
      requestId,
      recipients,
      message,
    }, window.location.origin)
  })
}

function normalizeBuyerUsername(username: string) {
  return username.trim().replace(/\s+/g, " ").toLowerCase()
}

function isPlayerokEntry(entry: Entry) {
  if (entry.source?.trim().toLowerCase() === "playerok") return true
  const p = entry.platform?.trim().toLowerCase() ?? ""
  return p === "po" || p === "playerok"
}

function isU7buyEntry(entry: Entry) {
  if (entry.source?.trim().toLowerCase() === "u7buy") return true
  const p = entry.platform?.trim().toLowerCase() ?? ""
  return p === "u7buy" || p === "u7"
}

function isGameboostEntry(entry: Entry) {
  if (entry.source?.trim().toLowerCase() === "gameboost") return true
  const p = entry.platform?.trim().toLowerCase() ?? ""
  return p === "gameboost" || p === "gb"
}

function entryMarketplace(entry: Entry): "playerok" | "u7buy" | "gameboost" | null {
  if (isGameboostEntry(entry)) return "gameboost"
  if (isU7buyEntry(entry)) return "u7buy"
  if (isPlayerokEntry(entry)) return "playerok"
  return null
}

function formatRemainingTime(milliseconds: number) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

export function getOrderStatusGroup(status?: string) {
  const normalized = (status ?? "").trim().toLowerCase()
  if (normalized === "refunded") return "Refunded"
  if (isFulfilledOrCompletedStatus(status)) return "Completed"
  return "In Progress"
}

export function getOrderStatusLabel(status: string | undefined, authenticated: boolean) {
  if (isBotOrderStatus(status)) return BOT_STATUS_LABELS[status.trim() as BotOrderStatus]
  const group = getOrderStatusGroup(status)
  return group === "In Progress" ? (authenticated ? "Authenticated" : "Unauthenticated") : group
}

function statusTone(status: string) {
  if (status === "Ready for Top-Up") return "border-sky-400/60 bg-sky-500/10 text-sky-300"
  if (status === "Bot Processing") return "border-primary bg-primary/15 text-primary"
  if (status === "Fulfilled") return "border-positive/60 bg-positive/10 text-positive"
  if (status === "Username Mismatch") return "border-fee/70 bg-fee/10 text-fee"
  if (status === "Hold Escalation") return "border-destructive bg-destructive/15 text-destructive"
  if (status === "In Progress" || status === "Unauthenticated" || status === "Authenticated") return "border-primary bg-primary/10 text-primary"
  return "border-border bg-muted/40 text-muted-foreground"
}

function orderProfit(order: Entry) {
  const status = getOrderStatusGroup(order.orderStatus)
  if (status === "In Progress") return (order.orderAmount ?? 0) - (order.orderCost ?? 0) - (order.orderFee ?? 0)
  return status === "Refunded" ? 0 : order.profit
}

function OrderSuccessCelebration({ title, description }: { title: string; description: string }) {
  return (
    <div className="account-stored-celebration" role="status" aria-live="polite">
      <div className="account-stored-celebration__icon" aria-hidden="true"><Check className="account-stored-celebration__check size-4" /></div>
      <div>
        <p className="text-xs font-black uppercase tracking-[0.16em] text-primary">{title}</p>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="account-stored-celebration__confetti" aria-hidden="true">
        {Array.from({ length: 12 }, (_, index) => (
          <span key={index} className="account-stored-celebration__particle" style={{ left: `${index * 8 + 4}%`, animationDelay: `${(index % 4) * 75}ms` }} />
        ))}
      </div>
    </div>
  )
}

type EpicSessionInfo = {
  orderId: string
  displayName: string
  accountId?: string
  refreshTokenStored?: boolean
  accessTokenStored?: boolean
  deviceAuthStored?: boolean
  persistentDeviceAuth?: boolean
  authDeviceCodeStored?: boolean
  tokenUpdatedAt?: string
  tokenExpiresAt?: string
  authLink?: string
  authLinkExpiresAt?: string
  authUserCode?: string
}

type AuthLinkEntry = {
  url: string
  expiresAt: number
  createdAt?: number
}

function isConnectedEpicSession(session: EpicSessionInfo) {
  return Boolean(session.accessTokenStored || session.refreshTokenStored || session.deviceAuthStored)
}

function buildInitialAuthLinks(sessions?: EpicSessionInfo[]): Record<number, AuthLinkEntry> {
  const currentNow = Date.now()
  return Object.fromEntries(
    (sessions ?? [])
      .filter(
        (session) =>
          session.authLink &&
          session.authLinkExpiresAt &&
          new Date(session.authLinkExpiresAt).getTime() > currentNow,
      )
      .map((session) => [
        Number(session.orderId),
        {
          url: session.authLink!,
          expiresAt: new Date(session.authLinkExpiresAt!).getTime(),
        },
      ]),
  )
}

export function PendingOrders({
  entries,
  presets,
  feeConfig,
  epicSessions,
  onChange,
  focusedOrderId,
  defaultOrderSort,
  settings,
}: {
  entries: Entry[]
  presets: { id: string; name: string; cost: number }[]
  feeConfig: Record<string, { name: string; percent: number; flat: number }>
  epicSessions?: EpicSessionInfo[]
  onChange: () => void | Promise<unknown>
  focusedOrderId?: string
  defaultOrderSort?: OrderSortOption
  settings?: LedgerSettings
}) {
  useEffect(keepPhoneListening, [])
  const [productName, setProductName] = useState("")
  const [platform, setPlatform] = useState("")
  const [orderId, setOrderId] = useState("")
  const [amount, setAmount] = useState("")
  const selectedPreset = presets.find((preset) => preset.name === productName)
  const selectedFee = feeConfig[platform]
  const platformFee = selectedFee
    ? Number(amount || 0) * (selectedFee.percent / 100) + selectedFee.flat
    : 0
  const [isSaving, setIsSaving] = useState(false)
  const [updatingOrderId, setUpdatingOrderId] = useState<string | null>(null)
  const [updatingOrderStatus, setUpdatingOrderStatus] = useState<"Completed" | "Refunded" | null>(null)
  const [completionConfirmOrder, setCompletionConfirmOrder] = useState<Entry | null>(null)
  const [completionFromPhone, setCompletionFromPhone] = useState(false)
  const [error, setError] = useState("")
  const [copiedOrderId, setCopiedOrderId] = useState<string | null>(null)
  const [copyingOrderId, setCopyingOrderId] = useState<string | null>(null)
  const [celebration, setCelebration] = useState<{
    orderId: string
    type: "account" | "completed"
    description?: string
  } | null>(null)
  const [celebrationCollapsing, setCelebrationCollapsing] = useState(false)
  const celebrationTimer = useRef<number | null>(null)
  const [exchangeBusyOrderId, setExchangeBusyOrderId] = useState<string | null>(null)
  const [fortniteBusyOrderId, setFortniteBusyOrderId] = useState<string | null>(null)
  const [generatingAuthLinkOrderId, setGeneratingAuthLinkOrderId] = useState<string | null>(null)
  const [expiredAuthLinks, setExpiredAuthLinks] = useState<Record<number, boolean>>({})
  const [syncingU7buyOrders, setSyncingU7buyOrders] = useState(false)
  const [syncingGameboostOrders, setSyncingGameboostOrders] = useState(false)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<(typeof ORDER_STATUS_OPTIONS)[number]>("In Progress")
  const [orderSort, setOrderSort] = useState<OrderSortOption>(defaultOrderSort ?? DEFAULT_ORDER_SORT)
  const userChangedSortRef = useRef(false)
  const [authUserCodes, setAuthUserCodes] = useState<Record<number, string>>({})
  const [now, setNow] = useState(() => Date.now())
  const [selectedPresenceOrderIds, setSelectedPresenceOrderIds] = useState<Set<string>>(() => new Set())
  const [buyerPresence, setBuyerPresence] = useState<Record<string, BuyerPresenceResult & { checkedAt: string }>>({})
  const [checkingPresence, setCheckingPresence] = useState(false)
  const [presenceError, setPresenceError] = useState("")
  const [presenceNotice, setPresenceNotice] = useState("")
  const [messageDraft, setMessageDraft] = useState("")
  const [messagePreview, setMessagePreview] = useState<{ recipients: PlayerokMessageRecipient[]; message: string } | null>(null)
  const [sendingMessages, setSendingMessages] = useState(false)
  const [messageSendError, setMessageSendError] = useState("")
  const [messageSendResults, setMessageSendResults] = useState<PlayerokMessageResult[]>([])
  const [authError, setAuthError] = useState("")
  const [balanceWarning, setBalanceWarning] = useState("")
  const [balanceSyncError, setBalanceSyncError] = useState("")
  const [refreshingBalanceOrderId, setRefreshingBalanceOrderId] = useState<string | null>(null)
  const [epicAccounts, setEpicAccounts] = useState<Record<number, string>>(
    () =>
      Object.fromEntries(
        (epicSessions ?? [])
          .filter((session) => isConnectedEpicSession(session))
          .map((session) => [Number(session.orderId), session.displayName]),
      ),
  )
  const [authLinks, setAuthLinks] = useState<Record<number, AuthLinkEntry>>(
    () => buildInitialAuthLinks(epicSessions),
  )
  const authLinksRef = useRef<Record<number, AuthLinkEntry>>(authLinks)
  const authDeviceCodesRef = useRef<Record<number, string>>({})
  const pollingInFlightRef = useRef<Set<number>>(new Set())
  const slowDownUntilRef = useRef<Record<number, number>>({})
  const mountedRef = useRef(true)
  const onChangeRef = useRef(onChange)

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useEffect(() => {
    authLinksRef.current = authLinks
  }, [authLinks])

  useEffect(() => {
    if (!userChangedSortRef.current && defaultOrderSort) {
      setOrderSort(defaultOrderSort)
    }
  }, [defaultOrderSort])

  useEffect(() => {
    mountedRef.current = true
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => {
      mountedRef.current = false
      window.clearInterval(timer)
      if (celebrationTimer.current !== null) window.clearTimeout(celebrationTimer.current)
    }
  }, [])

  useEffect(() => {
    const savedSessions = epicSessions ?? []
    setEpicAccounts(
      Object.fromEntries(
        savedSessions
          .filter((session) => isConnectedEpicSession(session))
          .map((session) => [Number(session.orderId), session.displayName]),
      ),
    )
    setAuthUserCodes(
      Object.fromEntries(
        savedSessions
          .filter((session) => session.authUserCode)
          .map((session) => [Number(session.orderId), session.authUserCode!]),
      ),
    )
    const currentNow = Date.now()
    setExpiredAuthLinks((current) => {
      const next = { ...current }
      for (const session of savedSessions) {
        const numericId = Number(session.orderId)
        const expiresAtMs = session.authLinkExpiresAt ? new Date(session.authLinkExpiresAt).getTime() : 0
        if (session.authLink && expiresAtMs > currentNow) {
          next[numericId] = false
        } else if (session.authLink && expiresAtMs > 0 && expiresAtMs <= currentNow) {
          next[numericId] = true
        }
      }
      return next
    })
    setAuthLinks((current) => {
      const next: Record<number, AuthLinkEntry> = { ...current }
      for (const session of savedSessions) {
        const numericId = Number(session.orderId)
        const existing = current[numericId]
        const serverExpiresAt = session.authLinkExpiresAt ? new Date(session.authLinkExpiresAt).getTime() : 0

        if (session.authLink && serverExpiresAt > currentNow) {
          if (existing && existing.expiresAt > serverExpiresAt + 5000 && existing.url !== session.authLink) {
            continue
          }
          next[numericId] = {
            url: session.authLink,
            expiresAt: serverExpiresAt,
            createdAt: existing?.createdAt,
          }
        } else if (existing) {
          const tokenUpdatedAtMs = session.tokenUpdatedAt ? new Date(session.tokenUpdatedAt).getTime() : 0
          const completedAfterCreation =
            isConnectedEpicSession(session) &&
            !session.authLink &&
            (!existing.createdAt || tokenUpdatedAtMs > existing.createdAt + 2000)
          const explicitlyExpiredOnServer =
            Boolean(session.authLink) && serverExpiresAt > 0 && serverExpiresAt <= currentNow && !existing.createdAt
          if (completedAfterCreation || explicitlyExpiredOnServer) {
            delete next[numericId]
          }
        }
      }
      authLinksRef.current = next
      return next
    })
  }, [epicSessions])

  useEffect(() => {
    const expiredIds = Object.entries(authLinks)
      .filter(([, link]) => link.expiresAt <= now)
      .map(([id]) => Number(id))
    if (expiredIds.length === 0) return
    expiredIds.forEach((id) => {
      delete authDeviceCodesRef.current[id]
      delete slowDownUntilRef.current[id]
    })
    setAuthLinks((current) => {
      const next = { ...current }
      expiredIds.forEach((id) => delete next[id])
      authLinksRef.current = next
      return next
    })
    setExpiredAuthLinks((current) => ({
      ...current,
      ...Object.fromEntries(expiredIds.map((id) => [id, true])),
    }))
  }, [authLinks, now])
  const [exchangeLinks, setExchangeLinks] = useState<Record<number, string>>({})
  const [fortniteLoginLinks, setFortniteLoginLinks] = useState<Record<number, string>>({})
  const [syncingServerOrders, setSyncingServerOrders] = useState(false)
  const [serverSyncNotice, setServerSyncNotice] = useState("")
  const [serverSyncError, setServerSyncError] = useState("")

  async function handleSyncServerOrders() {
    if (syncingServerOrders) return
    setSyncingServerOrders(true)
    setServerSyncNotice("")
    setServerSyncError("")
    try {
      let response = await fetch("/api/playerok/sync-orders", { method: "POST" })
      let data = await response.json().catch(() => ({}))
      if (!response.ok && isPlayerokCookieErrorMessage(data?.error)) {
        const synced = await requestExtensionCookieSync({ refreshFirst: true })
        if (synced.ok) {
          response = await fetch("/api/playerok/sync-orders", { method: "POST" })
          data = await response.json().catch(() => ({}))
        }
      }
      if (!response.ok) {
        throw new Error(data.error || `Server error (HTTP ${response.status})`)
      }
      setServerSyncNotice(data.message || `Playerok sync completed.`)
      await onChange()
    } catch (err) {
      setServerSyncError(err instanceof Error ? err.message : "Failed to sync orders from Playerok")
    } finally {
      setSyncingServerOrders(false)
    }
  }
  async function handleSyncU7buyOrders() {
    if (syncingU7buyOrders) return
    setSyncingU7buyOrders(true)
    setServerSyncNotice("")
    setServerSyncError("")
    try {
      let response = await fetch("/api/u7buy/sync-orders", { method: "POST" })
      let data = await response.json().catch(() => ({}))
      if (!response.ok && isMarketplaceSessionErrorMessage(data?.error)) {
        const synced = await requestU7buySessionSync()
        if (synced.ok) {
          response = await fetch("/api/u7buy/sync-orders", { method: "POST" })
          data = await response.json().catch(() => ({}))
        }
      }
      if (!response.ok) {
        throw new Error(data.error || `Server error (HTTP ${response.status})`)
      }
      setServerSyncNotice(data.message || "U7BUY sync completed.")
      await onChange()
    } catch (err) {
      setServerSyncError(err instanceof Error ? err.message : "Failed to sync orders from U7BUY")
    } finally {
      setSyncingU7buyOrders(false)
    }
  }
  async function handleSyncGameboostOrders() {
    if (syncingGameboostOrders) return
    setSyncingGameboostOrders(true)
    setServerSyncNotice("")
    setServerSyncError("")
    try {
      let extErr: string | undefined
      if (!settings?.gameboostApiConfigured && hasGameboostOrderRelay()) {
        const extRes = await requestGameboostOrdersSync()
        if (extRes.ok && Array.isArray(extRes.orders)) {
          const relayRes = await fetch("/api/gameboost/sync-orders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              orders: extRes.orders,
              eurToUsdRate: extRes.eurToUsdRate ?? null,
            }),
          })
          const relayData = await relayRes.json().catch(() => ({}))
          if (!relayRes.ok) {
            throw new Error(relayData.error || `Server error (HTTP ${relayRes.status})`)
          }
          setServerSyncNotice(
            relayData.message || `GameBoost sync completed (${relayData.ordersFound ?? 0} scanned, ${relayData.created ?? 0} new, ${relayData.updated ?? 0} updated).`,
          )
          await onChange()
          return
        }
        extErr = extRes.error
      }
      let response = await fetch("/api/gameboost/sync-orders", { method: "POST" })
      let data = await response.json().catch(() => ({}))
      if (!response.ok && isMarketplaceSessionErrorMessage(data?.error)) {
        const synced = await requestGameboostSessionSync()
        if (synced.ok) {
          response = await fetch("/api/gameboost/sync-orders", { method: "POST" })
          data = await response.json().catch(() => ({}))
        }
      }
      if (!response.ok) {
        const serverErr = typeof data.error === "string" ? data.error : ""
        const preferExtErr = Boolean(extErr && /cloudflare|403/i.test(serverErr))
        throw new Error((preferExtErr ? extErr : serverErr) || extErr || `Server error (HTTP ${response.status})`)
      }
      setServerSyncNotice(
        data.message || `GameBoost sync completed (${data.ordersFound ?? 0} scanned, ${data.created ?? 0} new, ${data.updated ?? 0} updated).`,
      )
      await onChange()
    } catch (err) {
      setServerSyncError(err instanceof Error ? err.message : "Failed to sync orders from GameBoost")
    } finally {
      setSyncingGameboostOrders(false)
    }
  }
  async function copyOrderLink(order: Entry, link: string) {
    if (!link) return
    setCopyingOrderId(order.id)
    setAuthError("")
    try {
      await navigator.clipboard.writeText(link)
      setCopiedOrderId(order.u7buyOrderId ?? null)
      window.setTimeout(() => setCopiedOrderId(null), 1800)
    } catch {
      setAuthError("Could not copy the link. Check your browser clipboard permissions.")
    } finally {
      setCopyingOrderId(null)
    }
  }

  const showCelebration = useCallback((orderId: string, type: "account" | "completed", description?: string) => {
    setCelebration({ orderId, type, description })
    setCelebrationCollapsing(false)
    if (celebrationTimer.current !== null) window.clearTimeout(celebrationTimer.current)
    celebrationTimer.current = window.setTimeout(() => {
      setCelebrationCollapsing(true)
      celebrationTimer.current = window.setTimeout(() => {
        setCelebration(null)
        setCelebrationCollapsing(false)
        celebrationTimer.current = null
      }, 360)
    }, 2600)
  }, [])

  const hasActiveAuthLinks = Object.values(authLinks).some((link) => link.expiresAt > now)

  useEffect(() => {
    if (!hasActiveAuthLinks) return

    let cancelled = false

    async function pollOrder(numericId: number) {
      if (cancelled || !mountedRef.current) return
      if (pollingInFlightRef.current.has(numericId)) return

      const entry = authLinksRef.current[numericId]
      if (!entry || entry.expiresAt <= Date.now()) return
      if ((slowDownUntilRef.current[numericId] ?? 0) > Date.now()) return

      pollingInFlightRef.current.add(numericId)
      try {
        const deviceCode = authDeviceCodesRef.current[numericId]
        const response = await fetch("/api/epic/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderId: numericId,
            ...(deviceCode ? { deviceCode } : {}),
          }),
        })
        if (!response.ok && response.status >= 500) {
          return
        }
        const status = await response.json().catch(() => null)
        if (!status || cancelled || !mountedRef.current) return

        if (status.status === "pending") {
          if (status.slowDown) {
            slowDownUntilRef.current[numericId] = Date.now() + 10_000
          }
          return
        }

        if (status.status === "superseded") {
          delete authDeviceCodesRef.current[numericId]
          delete slowDownUntilRef.current[numericId]
          await onChangeRef.current()
          return
        }

        if (status.status === "expired") {
          delete authDeviceCodesRef.current[numericId]
          delete slowDownUntilRef.current[numericId]
          setAuthLinks((current) => {
            const next = { ...current }
            delete next[numericId]
            authLinksRef.current = next
            return next
          })
          setExpiredAuthLinks((current) => ({ ...current, [numericId]: true }))
          await onChangeRef.current()
          return
        }

        if (status.status === "completed") {
          delete authDeviceCodesRef.current[numericId]
          delete slowDownUntilRef.current[numericId]
          setEpicAccounts((current) => ({
            ...current,
            [numericId]: status.displayName || "Epic account",
          }))
          setBalanceWarning(
            [status.balanceWarning, status.playerokAuthWarning]
              .filter((msg): msg is string => typeof msg === "string" && msg.trim().length > 0)
              .join(" "),
          )
          setAuthError("")
          setAuthLinks((current) => {
            const next = { ...current }
            delete next[numericId]
            authLinksRef.current = next
            return next
          })
          showCelebration(String(numericId), "account")
          await onChangeRef.current()
          return
        }

        if (!response.ok || status.status === "error") {
          setAuthError(status.error || "Epic authorization was not completed")
        }
      } catch {
        // Transient network error: keep polling until completion or expiration.
      } finally {
        pollingInFlightRef.current.delete(numericId)
      }
    }

    function pollAllActive() {
      if (cancelled || !mountedRef.current) return
      const currentTime = Date.now()
      for (const [idStr, link] of Object.entries(authLinksRef.current)) {
        if (link.expiresAt > currentTime) {
          void pollOrder(Number(idStr))
        }
      }
    }

    const initialTimer = window.setTimeout(pollAllActive, 1500)
    const intervalId = window.setInterval(pollAllActive, 5000)

    return () => {
      cancelled = true
      window.clearTimeout(initialTimer)
      window.clearInterval(intervalId)
    }
  }, [hasActiveAuthLinks, showCelebration])

  const filteredOrders = entries.filter((entry) => {
    if (!entry.u7buyOrderId && !isBotOrderStatus(entry.orderStatus)) return false
    if (focusedOrderId) return entry.id === focusedOrderId
    const normalizedStatus = (entry.orderStatus ?? "").trim().toLowerCase()
    if (normalizedStatus === "cancelled") return false

    if (statusFilter === "Bot Queue") {
      if (entry.orderStatus !== "READY_FOR_TOPUP" && entry.orderStatus !== "BOT_PROCESSING") return false
    } else if (statusFilter === "Needs Attention") {
      if (entry.orderStatus !== "USERNAME_MISMATCH" && entry.orderStatus !== "HOLD_ESCALATION") return false
    } else if (statusFilter === "Fulfilled") {
      if (entry.orderStatus !== "FULFILLED") return false
    } else if (getOrderStatusGroup(entry.orderStatus) !== statusFilter) {
      return false
    }

    const query = search.trim().toLowerCase()
    return (
      !query ||
      [entry.u7buyOrderId, entry.service, entry.platform, entry.orderStatus, entry.epicUsername].some((value) =>
        value?.toLowerCase().includes(query),
      )
    )
  })
  const authorizedOrderIds = new Set(
    (epicSessions ?? [])
      .filter((session) => isConnectedEpicSession(session))
      .map((session) => session.orderId),
  )
  const orders = sortOrders(filteredOrders, orderSort, authorizedOrderIds)
  const presenceCheckableOrders = orders.filter(
    (order) =>
      (isPlayerokEntry(order) || isU7buyEntry(order) || isGameboostEntry(order)) &&
      Boolean(order.buyerUsername?.trim()),
  )
  const selectedPresenceOrders = presenceCheckableOrders.filter((order) => selectedPresenceOrderIds.has(order.id))
  const selectedMessageRecipients: PlayerokMessageRecipient[] = []
  const selectedMessageBuyerKeys = new Set<string>()
  for (const order of selectedPresenceOrders) {
    const buyerUsername = order.buyerUsername?.trim()
    const orderId = order.u7buyOrderId?.trim()
    if (!buyerUsername || !orderId) continue
    const plat: "playerok" | "u7buy" | "gameboost" = isGameboostEntry(order)
      ? "gameboost"
      : isU7buyEntry(order)
        ? "u7buy"
        : "playerok"
    const buyerKey = `${plat}:${normalizeBuyerUsername(buyerUsername)}`
    if (selectedMessageBuyerKeys.has(buyerKey)) continue
    selectedMessageBuyerKeys.add(buyerKey)
    selectedMessageRecipients.push({
      buyerUsername,
      orderId,
      chatId: order.chatId,
      platform: plat,
      buyerExternalId: order.buyerExternalId,
    })
  }
  const allPresenceOrdersSelected =
    presenceCheckableOrders.length > 0 &&
    presenceCheckableOrders.every((order) => selectedPresenceOrderIds.has(order.id))

  function togglePresenceOrder(orderId: string, selected: boolean) {
    setMessagePreview(null)
    setSelectedPresenceOrderIds((current) => {
      const next = new Set(current)
      if (selected) next.add(orderId)
      else next.delete(orderId)
      return next
    })
  }

  function toggleAllPresenceOrders(selected: boolean) {
    setMessagePreview(null)
    setSelectedPresenceOrderIds((current) => {
      const next = new Set(current)
      presenceCheckableOrders.forEach((order) => {
        if (selected) next.add(order.id)
        else next.delete(order.id)
      })
      return next
    })
  }

  async function handleCheckBuyerPresence() {
    if (checkingPresence || selectedPresenceOrders.length === 0) return
    const playerokSelected = selectedPresenceOrders.filter(isPlayerokEntry)
    if (playerokSelected.length === 0) {
      setPresenceError("Buyer online presence check is only supported for PlayerOK orders.")
      return
    }
    if (playerokSelected.length > 50) {
      setPresenceError("Select no more than 50 orders for one check.")
      return
    }

    setCheckingPresence(true)
    setPresenceError("")
    setPresenceNotice("")
    try {
      const uniqueBuyers = [...new Map(
        playerokSelected.map((order) => [
          normalizeBuyerUsername(order.buyerUsername!),
          order.buyerUsername!.trim(),
        ]),
      ).values()]
      const response = await requestPlayerokPresence(uniqueBuyers)
      const resultsByUsername = new Map(
        response.results.map((result) => [normalizeBuyerUsername(result.buyerUsername), result.status]),
      )
      const checkedAt = response.checkedAt
      setBuyerPresence((current) => {
        const next = { ...current }
        playerokSelected.forEach((order) => {
          const buyerUsername = order.buyerUsername!.trim()
          next[order.id] = {
            buyerUsername,
            status: resultsByUsername.get(normalizeBuyerUsername(buyerUsername)) ?? "unknown",
            checkedAt,
          }
        })
        return next
      })
      const skippedOther = selectedPresenceOrders.length - playerokSelected.length
      setPresenceNotice(
        `Checked ${playerokSelected.length} PlayerOK order${playerokSelected.length === 1 ? "" : "s"}.${
          skippedOther > 0 ? ` Skipped ${skippedOther} non-PlayerOK order${skippedOther === 1 ? "" : "s"} (presence is PlayerOK only).` : ""
        } No messages were sent.`,
      )
    } catch (error) {
      setPresenceError(error instanceof Error ? error.message : "Could not check buyer presence.")
    } finally {
      setCheckingPresence(false)
    }
  }

  function handlePreviewMessages() {
    setMessageSendError("")
    setMessageSendResults([])
    if (selectedMessageRecipients.length === 0) {
      setMessageSendError("Select at least one buyer with a saved username.")
      return
    }
    if (selectedMessageRecipients.length > 10) {
      setMessageSendError("Select no more than 10 unique buyers for one message batch.")
      return
    }
    if (!messageDraft.trim()) {
      setMessageSendError("Enter a message to preview.")
      return
    }
    if (messageDraft.length > 2000) {
      setMessageSendError("Messages must be 2,000 characters or fewer.")
      return
    }
    setMessagePreview({ recipients: selectedMessageRecipients, message: messageDraft })
  }

  async function handleSendMessages() {
    if (!messagePreview || sendingMessages) return
    setSendingMessages(true)
    setMessageSendError("")
    setMessageSendResults([])
    try {
      const playerokRecipients = messagePreview.recipients.filter(
        (r) => r.platform !== "u7buy" && r.platform !== "gameboost",
      )
      const u7buyRecipients = messagePreview.recipients.filter((r) => r.platform === "u7buy")
      const gameboostRecipients = messagePreview.recipients.filter((r) => r.platform === "gameboost")
      const combinedResults: PlayerokMessageResult[] = []
      let anyStopped = false

      if (gameboostRecipients.length > 0) {
        const postGb = async () => {
          const res = await fetch("/api/gameboost/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              recipients: gameboostRecipients,
              messageText: messagePreview.message,
            }),
          })
          const payload = await res.json().catch(() => null)
          return { res, payload }
        }
        let { res: gbRes, payload: gbData } = await postGb()
        if (!gbRes.ok && isMarketplaceSessionErrorMessage(gbData?.error)) {
          const synced = await requestGameboostSessionSync()
          if (synced.ok) {
            ;({ res: gbRes, payload: gbData } = await postGb())
          }
        }
        if (gbRes.ok && Array.isArray(gbData?.results) && gbData.results.length > 0) {
          combinedResults.push(...(gbData.results as PlayerokMessageResult[]))
          if (gbData.stopped) anyStopped = true
        } else {
          const extGb = await requestGameboostMessages(gameboostRecipients, messagePreview.message)
          combinedResults.push(...extGb.results)
          if (extGb.stopped) anyStopped = true
        }
      }

      if (u7buyRecipients.length > 0) {
        const postU7 = async () => {
          const res = await fetch("/api/u7buy/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              recipients: u7buyRecipients,
              messageText: messagePreview.message,
            }),
          })
          const payload = await res.json().catch(() => null)
          return { res, payload }
        }
        let { res: u7Res, payload: u7Data } = await postU7()
        if (!u7Res.ok && isMarketplaceSessionErrorMessage(u7Data?.error)) {
          const synced = await requestU7buySessionSync()
          if (synced.ok) {
            ;({ res: u7Res, payload: u7Data } = await postU7())
          }
        }
        if (u7Res.ok && Array.isArray(u7Data?.results) && u7Data.results.length > 0) {
          combinedResults.push(...(u7Data.results as PlayerokMessageResult[]))
          if (u7Data.stopped) anyStopped = true
        } else {
          const extU7 = await requestU7buyMessages(u7buyRecipients, messagePreview.message)
          combinedResults.push(...extU7.results)
          if (extU7.stopped) anyStopped = true
        }
      }

      if (playerokRecipients.length > 0) {
        const postMessages = async () => {
          const res = await fetch("/api/playerok/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              recipients: playerokRecipients,
              messageText: messagePreview.message,
            }),
          })
          const payload = await res.json().catch(() => null)
          return { res, payload }
        }

        // 1. Try server-side sending using synced Playerok cookies
        let { res: serverRes, payload: serverData } = await postMessages()
        const firstResult = Array.isArray(serverData?.results) ? serverData.results[0] : null
        const needsCookieRecovery =
          (!serverRes.ok && isPlayerokCookieErrorMessage(serverData?.error)) ||
          (serverRes.ok &&
            serverData?.stopped === true &&
            Array.isArray(serverData?.results) &&
            serverData.results.length === 1 &&
            firstResult?.status === "failed" &&
            isPlayerokCookieErrorMessage(firstResult?.detail))

        if (needsCookieRecovery) {
          const synced = await requestExtensionCookieSync({ refreshFirst: true })
          if (synced.ok) {
            ;({ res: serverRes, payload: serverData } = await postMessages())
          }
        }

        if (serverRes.ok && Array.isArray(serverData?.results) && serverData.results.length > 0) {
          combinedResults.push(...(serverData.results as PlayerokMessageResult[]))
          if (serverData.stopped) anyStopped = true
        } else {
          const serverError = serverData?.error || ""
          if (serverError.includes("No Playerok session cookies")) {
            setMessageSendError("No cookies saved on Ledger yet. Click [Sync Cookies] in the Playerok extension widget to upload your cookies.")
            if (combinedResults.length > 0) setMessageSendResults(combinedResults)
            return
          }
          // Fallback: try extension bridge if server returned an error
          const response = await requestPlayerokMessages(playerokRecipients, messagePreview.message)
          combinedResults.push(...response.results)
          if (response.stopped) anyStopped = true
        }
      }

      setMessageSendResults(combinedResults)
      setMessagePreview(null)
      if (anyStopped) {
        setMessageSendError("The queue stopped after a send failure or uncertain delivery. Remaining buyers were not contacted.")
      }
    } catch (error) {
      setMessageSendError(error instanceof Error ? error.message : "Could not send the selected messages.")
    } finally {
      setSendingMessages(false)
    }
  }

  async function handleExchangeCode(order: Entry) {
    setAuthError("")
    setExchangeBusyOrderId(order.id)
    try {
      const response = await fetch("/api/epic/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      })
      const data = await response.json()
      if (!response.ok || !data.code) throw new Error(data.error || "Epic exchange failed")
      const link = `https://www.epicgames.com/id/exchange?exchangeCode=${encodeURIComponent(data.code)}&redirectUrl=https%3A%2F%2Fwww.epicgames.com%2Faccount`
      setExchangeLinks((current) => ({ ...current, [Number(order.id)]: link }))
      await navigator.clipboard.writeText(link)
      setCopiedOrderId(order.u7buyOrderId ?? null)
      window.setTimeout(() => setCopiedOrderId(null), 1800)
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not generate the Epic exchange code.")
    } finally {
      setExchangeBusyOrderId(null)
    }
  }

  async function handleCopyFortniteLoginLink(order: Entry) {
    setAuthError("")
    setFortniteBusyOrderId(order.id)
    try {
      const response = await fetch("/api/epic/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      })
      const data = await response.json()
      if (!response.ok || !data.code) throw new Error(data.error)
      const link = `https://www.epicgames.com/id/exchange?exchangeCode=${encodeURIComponent(data.code)}&redirectUrl=https%3A%2F%2Fwww.epicgames.com%2Fid%2Flogin%3Fclient_id%3D3f69e56c7649492c8cc29f1af08a8a12%26response_type%3Dcode%26display%3Dpopup%2520guided`
      setFortniteLoginLinks((current) => ({ ...current, [Number(order.id)]: link }))
      await navigator.clipboard.writeText(link)
      setCopiedOrderId(order.u7buyOrderId ?? null)
      window.setTimeout(() => setCopiedOrderId(null), 1800)
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not generate the Fortnite login link.")
    } finally {
      setFortniteBusyOrderId(null)
    }
  }

  async function handleStatusChange(
    order: Entry,
    orderStatus: "Completed" | "Refunded",
    completion?: OrderCompletionSubmission,
  ): Promise<boolean> {
    setUpdatingOrderId(order.id)
    setUpdatingOrderStatus(orderStatus)
    setError("")
    try {
      let response: Response
      if (orderStatus === "Completed" && (completion?.proofFile || completion?.receiptFile)) {
        const formData = new FormData()
        formData.append("id", order.id)
        formData.append("orderStatus", orderStatus)
        formData.append("syncPlayerok", String(completion.syncPlayerok))
        if (completion.completionMessage.trim()) {
          formData.append("completionMessage", completion.completionMessage.trim())
        }
        if (completion.proofFile) {
          formData.append("proof", completion.proofFile)
        }
        if (completion.receiptFile) {
          formData.append("receipt", completion.receiptFile)
        }
        if (completion.googleReceiptUid) {
          formData.append("googleReceiptUid", completion.googleReceiptUid)
        }
        if (completion.googleReceiptKey) {
          formData.append("googleReceiptKey", completion.googleReceiptKey)
        }
        response = await fetch("/api/entries", {
          method: "PATCH",
          body: formData,
        })
      } else {
        response = await fetch("/api/entries", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: order.id,
            orderStatus,
            ...(orderStatus === "Completed" && completion
              ? {
                  syncPlayerok: completion.syncPlayerok,
                  completionMessage: completion.completionMessage.trim() || undefined,
                }
              : {}),
          }),
        })
      }

      const result = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(result?.error || "Could not update the order status. Please try again.")
      }
      if (orderStatus === "Refunded") {
        const numericOrderId = Number(order.id)
        delete authDeviceCodesRef.current[numericOrderId]
        delete slowDownUntilRef.current[numericOrderId]
        setAuthLinks((current) => {
          if (!current[numericOrderId]) return current
          const next = { ...current }
          delete next[numericOrderId]
          authLinksRef.current = next
          return next
        })
      }
      await onChange()
      if (orderStatus === "Completed") {
        const isGb = isGameboostEntry(order)
        const isU7 = isU7buyEntry(order)
        const mpLabel = isGb ? "GameBoost" : isU7 ? "U7BUY" : "PlayerOK"
        let pk = (isGb
          ? (result?.gameboost ?? result?.playerok)
          : isU7
            ? (result?.u7buy ?? result?.playerok)
            : result?.playerok) as
          | { attempted?: boolean; messageSent?: boolean; dealCompleted?: boolean; error?: string | null }
          | undefined
        const isV2ApiError = typeof pk?.error === "string" && /v2 API key/i.test(pk.error)
        if (pk?.attempted && pk?.error && !isV2ApiError && isMarketplaceSessionErrorMessage(pk.error)) {
          const allowWithoutImage = !(completion?.proofFile || result?.proofImageUrl || order.proofImageUrl)
          if (isGb && !settings?.gameboostApiConfigured && !pk.dealCompleted && hasGameboostOrderRelay() && order.u7buyOrderId) {
            let proofBlob: Blob | null = completion?.proofFile ?? null
            if (!proofBlob) {
              const proofUrl = result?.proofImageUrl || order.proofImageUrl
              if (proofUrl) {
                const imgResp = await fetch(proofUrl).catch(() => null)
                if (imgResp?.ok) {
                  proofBlob = await imgResp.blob().catch(() => null)
                }
              }
            }
            if (proofBlob) {
              if (!pk.messageSent) {
                await requestGameboostSessionSync().catch(() => null)
              }
              try {
                const encoded = await blobToBase64Payload(proofBlob)
                const cleanId = order.u7buyOrderId.replace(/^gb:/i, "").replace(/^#/, "").trim() || order.id
                const ext = encoded.mimeType.toLowerCase().includes("jpeg")
                  ? "jpg"
                  : encoded.mimeType.toLowerCase().includes("webp")
                    ? "webp"
                    : "png"
                const saleRes = await requestGameboostCompleteSale({
                  orderId: order.u7buyOrderId,
                  proofBase64: encoded.base64,
                  mimeType: encoded.mimeType,
                  filename: `proof-${cleanId}.${ext}`,
                })
                if (saleRes.ok) {
                  const retryRes = await fetch(`/api/orders/${order.id}/gameboost-deliver`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      dealCompletedByExtension: true,
                      ...(saleRes.chatId ? { chatId: saleRes.chatId } : {}),
                      allowWithoutImage,
                      ...(completion?.completionMessage?.trim()
                        ? { completionMessage: completion.completionMessage.trim() }
                        : {}),
                    }),
                  }).catch(() => null)
                  if (retryRes) {
                    const retryPayload = await retryRes.json().catch(() => null)
                    if (retryPayload && typeof retryPayload === "object") {
                      pk = retryPayload as {
                        attempted?: boolean
                        messageSent?: boolean
                        dealCompleted?: boolean
                        error?: string | null
                      }
                    }
                    await onChange()
                  }
                } else {
                  pk = { ...pk, error: saleRes.error || pk.error }
                }
              } catch (relayErr) {
                pk = {
                  ...pk,
                  error: relayErr instanceof Error ? relayErr.message : pk.error,
                }
              }
            } else {
              const synced = await requestGameboostSessionSync()
              if (synced.ok) {
                const retryRes = await fetch(`/api/orders/${order.id}/gameboost-deliver`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    allowWithoutImage,
                    ...(completion?.completionMessage?.trim()
                      ? { completionMessage: completion.completionMessage.trim() }
                      : {}),
                  }),
                }).catch(() => null)
                if (retryRes) {
                  const retryPayload = await retryRes.json().catch(() => null)
                  if (retryPayload && typeof retryPayload === "object") {
                    pk = retryPayload as {
                      attempted?: boolean
                      messageSent?: boolean
                      dealCompleted?: boolean
                      error?: string | null
                    }
                  }
                  await onChange()
                }
              }
            }
          } else {
            const synced = isGb
              ? await requestGameboostSessionSync()
              : isU7
                ? await requestU7buySessionSync()
                : await requestExtensionCookieSync({ refreshFirst: true })
            if (synced.ok) {
              const retryEndpoint = isGb
                ? `/api/orders/${order.id}/gameboost-deliver`
                : isU7
                  ? `/api/orders/${order.id}/u7buy-deliver`
                  : `/api/orders/${order.id}/playerok-deliver`
              const retryRes = await fetch(
                retryEndpoint,
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    allowWithoutImage,
                    ...(completion?.completionMessage?.trim()
                      ? { completionMessage: completion.completionMessage.trim() }
                      : {}),
                  }),
                },
              ).catch(() => null)
              if (retryRes) {
                const retryPayload = await retryRes.json().catch(() => null)
                if (retryPayload && typeof retryPayload === "object") {
                  pk = retryPayload as {
                    attempted?: boolean
                    messageSent?: boolean
                    dealCompleted?: boolean
                    error?: string | null
                  }
                }
                await onChange()
              }
            }
          }
        }
        if (pk?.attempted && pk?.error) {
          setError(`Order marked completed on Ledger, but ${mpLabel} sync failed: ${pk.error}`)
        } else if (pk?.attempted && pk?.messageSent && pk?.dealCompleted) {
          const sentWithShot = Boolean(completion?.proofFile || result?.proofImageUrl || order.proofImageUrl)
          showCelebration(
            order.id,
            "completed",
            sentWithShot
              ? `Ledger updated, screenshot + done message sent to buyer, and ${mpLabel} deal marked complete.`
              : `Ledger updated, done message sent to buyer, and ${mpLabel} deal marked complete.`,
          )
        } else {
          showCelebration(order.id, "completed")
        }
      }
      return true
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "Could not update the order status. Please try again.")
      return false
    } finally {
      setUpdatingOrderId(null)
      setUpdatingOrderStatus(null)
    }
  }

  async function confirmCompletion(submission: OrderCompletionSubmission) {
    if (!completionConfirmOrder) return
    const order = completionConfirmOrder
    const ok = await handleStatusChange(order, "Completed", submission)
    if (ok) {
      setCompletionConfirmOrder(null)
    }
  }

  async function handleRefreshBalance(order: Entry) {
    setRefreshingBalanceOrderId(order.id)
    setBalanceSyncError("")
    try {
      const response = await fetch(`/api/orders/${order.id}/sync-balance`, { method: "POST" })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || "Could not refresh the Epic balance")
      await onChange()
    } catch (error) {
      setBalanceSyncError(error instanceof Error ? error.message : "Could not refresh the Epic balance")
    } finally {
      setRefreshingBalanceOrderId(null)
    }
  }

  async function handleGenerateLoginLink(order: Entry) {
    if (!order.id) return
    const numericId = Number(order.id)
    setAuthError("")
    setBalanceWarning("")
    setGeneratingAuthLinkOrderId(order.id)
    try {
      const response = await fetch("/api/epic/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      })
      const data = await response.json()
      if (!response.ok || !data.verification_uri_complete || !data.device_code) throw new Error(data.error)
      const expiresInSeconds = Math.min(Math.max(Number(data.expires_in) || 600, 60), 1800)
      const expiresAt = Date.now() + expiresInSeconds * 1000
      const createdAt = Date.now()
      authDeviceCodesRef.current[numericId] = data.device_code
      delete slowDownUntilRef.current[numericId]
      setExpiredAuthLinks((current) => ({ ...current, [numericId]: false }))
      if (data.user_code) {
        setAuthUserCodes((current) => ({ ...current, [numericId]: data.user_code }))
      }
      setAuthLinks((current) => {
        const next = {
          ...current,
          [numericId]: { url: data.verification_uri_complete, expiresAt, createdAt },
        }
        authLinksRef.current = next
        return next
      })
      try {
        await navigator.clipboard.writeText(data.verification_uri_complete)
        setCopiedOrderId(order.u7buyOrderId ?? order.id)
        window.setTimeout(() => setCopiedOrderId(null), 1800)
      } catch {
        // Browser clipboard may fail when unfocused; link remains copyable in input.
      }
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not generate Epic authorization link.")
    } finally {
      setGeneratingAuthLinkOrderId(null)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const numericAmount = Number(amount)
    if (!productName.trim() || !platform || !orderId.trim() || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      setError("Select a product and platform, then enter an order ID and positive amount.")
      return
    }

    setIsSaving(true)
    setError("")
    try {
      const response = await fetch("/api/entries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service: productName.trim(),
          platform: selectedFee?.name ?? platform,
          date: new Date().toISOString().slice(0, 10),
          earned: 0,
          paid: 0,
          profit: 0,
          orderAmount: numericAmount,
          orderCost: selectedPreset?.cost ?? 0,
          orderFee: platformFee,
          orderStatus: "New Order Received",
          u7buyOrderId: orderId.trim(),
        }),
      })
      if (!response.ok) throw new Error("Unable to save order")
      setProductName("")
      setOrderId("")
      setAmount("")
      await onChange()
    } catch {
      setError("Could not create the order. Please try again.")
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <section className="border-2 border-border bg-card">
      {!focusedOrderId && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-border px-5 py-4">
          <div>
            <h2 className="font-display text-xl font-black uppercase tracking-tight">orders</h2>
            <p className="mt-1 text-xs uppercase tracking-wider text-muted-foreground">active order fulfillment</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={handleSyncServerOrders}
              disabled={syncingServerOrders}
              className="flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
              title="Sync latest orders directly from Playerok via server using stored cookies"
            >
              {syncingServerOrders ? (
                <>
                  <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  Syncing…
                </>
              ) : (
                <>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Sync Playerok
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleSyncU7buyOrders}
              disabled={syncingU7buyOrders}
              className="flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
              title="Sync latest orders directly from U7BUY using stored extension session"
            >
              {syncingU7buyOrders ? (
                <>
                  <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  Syncing U7BUY…
                </>
              ) : (
                <>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Sync U7BUY
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleSyncGameboostOrders}
              disabled={syncingGameboostOrders}
              className="flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
              title="Sync latest orders directly from GameBoost using stored extension session"
            >
              {syncingGameboostOrders ? (
                <>
                  <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  Syncing GB…
                </>
              ) : (
                <>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Sync GameBoost
                </>
              )}
            </button>
            <span className="border-2 border-primary px-3 py-1 text-xs font-bold uppercase tracking-wider text-primary">
              {orders.length} {orders.length === 1 ? "order" : "orders"}
            </span>
          </div>
        </div>
      )}
      {serverSyncNotice && (
        <div className="flex items-center justify-between border-b-2 border-border bg-emerald-500/10 px-5 py-2.5 text-xs font-bold text-emerald-400">
          <span>{serverSyncNotice}</span>
          <button type="button" onClick={() => setServerSyncNotice("")} className="text-muted-foreground hover:text-foreground">✕</button>
        </div>
      )}
      {serverSyncError && (
        <div className="flex items-center justify-between border-b-2 border-border bg-destructive/10 px-5 py-2.5 text-xs font-bold text-destructive">
          <span>{serverSyncError}</span>
          <button type="button" onClick={() => setServerSyncError("")} className="text-muted-foreground hover:text-foreground">✕</button>
        </div>
      )}
      {focusedOrderId && <h3 className="border-b-2 border-border px-5 py-4 font-display text-lg font-black uppercase tracking-tight">Order fulfillment</h3>}

      {!focusedOrderId && <form onSubmit={handleSubmit} className="border-b-2 border-border bg-background/40 px-5 py-4">
        <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-primary">
          <Plus className="size-4" aria-hidden="true" />
          add new order
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:items-end lg:grid-cols-[minmax(0,2fr)_minmax(0,1.3fr)_minmax(0,1.3fr)_minmax(0,1fr)_auto]">
          <label className="flex min-w-0 flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground sm:col-span-2 lg:col-span-1">
            Product name
            <select
              value={productName}
              onChange={(event) => setProductName(event.target.value)}
              className="h-10 w-full min-w-0 border-2 border-border bg-card px-3 text-sm font-bold tracking-normal text-foreground outline-none focus:border-primary"
            >
              <option value="">Select a saved product</option>
              {presets.map((preset) => (
                <option key={preset.id} value={preset.name}>
                  {preset.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            Platform
            <select
              value={platform}
              onChange={(event) => setPlatform(event.target.value)}
              className="h-10 w-full min-w-0 border-2 border-border bg-card px-3 text-sm font-bold tracking-normal text-foreground outline-none focus:border-primary"
            >
              <option value="">Pick platform</option>
              {Object.entries(feeConfig).map(([key, fee]) => (
                <option key={key} value={key}>{fee.name}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            Order ID
            <input
              value={orderId}
              onChange={(event) => setOrderId(event.target.value)}
              placeholder="e.g. U7-1042"
              className="h-10 w-full min-w-0 border-2 border-border bg-card px-3 text-sm font-bold tracking-normal text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-primary"
            />
          </label>
          <label className="flex flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            Amount (USD)
            <input
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              inputMode="decimal"
              type="number"
              min="0.01"
              step="0.01"
              placeholder="0.00"
              className="h-10 w-full min-w-0 border-2 border-border bg-card px-3 text-sm font-bold tracking-normal text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-primary"
            />
          </label>
          <button
            type="submit"
            disabled={isSaving}
            className="flex h-10 items-center justify-center gap-2 whitespace-nowrap border-[2px] sm:col-span-2 lg:col-span-1 border-primary bg-primary px-4 text-xs font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSaving && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
            {isSaving ? "Saving…" : "Add order"}
          </button>
        </div>
        {error && <p className="mt-2 text-xs font-bold text-destructive">{error}</p>}
      </form>}

      {!focusedOrderId && <div className="flex flex-wrap items-center gap-3 border-b-2 border-border px-5 py-3">
        <label className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
          Sort by status
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as (typeof ORDER_STATUS_OPTIONS)[number])} className="h-10 border-2 border-border bg-background px-3 text-sm font-bold text-foreground outline-none focus:border-primary">
            {ORDER_STATUS_OPTIONS.map((status) => <option key={status} value={status}>{status}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
          Sort by
          <select
            value={orderSort}
            onChange={(event) => {
              userChangedSortRef.current = true
              setOrderSort(event.target.value as OrderSortOption)
            }}
            className="h-10 border-2 border-border bg-background px-3 text-sm font-bold text-foreground outline-none focus:border-primary"
          >
            {ORDER_SORT_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {ORDER_SORT_LABELS[option]}
              </option>
            ))}
          </select>
        </label>
        <div className="flex min-w-0 grow basis-full items-center gap-3 lg:basis-0">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <label className="sr-only" htmlFor="order-search">Search orders by ID, product, platform or status</label>
        <input id="order-search" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search ID or product" className="h-10 min-w-0 flex-1 border-2 border-border bg-background px-3 text-sm outline-none focus:border-primary" />
        </div>
      </div>}

      {!focusedOrderId && presenceCheckableOrders.length > 0 && (
        <div className="border-b-2 border-border bg-background/40 px-5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
              <input
                type="checkbox"
                checked={allPresenceOrdersSelected}
                onChange={(event) => toggleAllPresenceOrders(event.target.checked)}
                aria-label="Select all visible Playerok orders with buyer usernames"
              />
              Select visible Playerok orders ({presenceCheckableOrders.length})
            </label>
            <button
              type="button"
              disabled={selectedPresenceOrders.length === 0 || selectedPresenceOrders.length > 50 || checkingPresence}
              onClick={handleCheckBuyerPresence}
              className="inline-flex items-center gap-2 border-2 border-primary bg-primary px-3 py-2 text-xs font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {checkingPresence && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              {checkingPresence ? "Checking buyers…" : `Check selected buyers (${selectedPresenceOrders.length})`}
            </button>
            {selectedPresenceOrders.length > 50 && (
              <span className="text-xs font-bold text-destructive">Select no more than 50 orders.</span>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            Requires Playerok Chats to be open. Only a clear online indicator is reported as Online; unavailable or unclear status is Unknown. The presence check is read-only.
          </p>
          {orders.some((order) => order.source === "playerok" && !order.buyerUsername?.trim()) && (
            <p className="mt-1 text-xs text-muted-foreground">
              Some Playerok orders do not have a saved buyer username. Sync those orders again to make them checkable.
            </p>
          )}
          <AuthQueueButton bulk orderIds={selectedPresenceOrders.map((order) => order.id)} />
          {presenceError && <p role="alert" className="mt-2 text-xs font-bold text-destructive">{presenceError}</p>}
          {presenceNotice && <p role="status" className="mt-2 text-xs font-bold text-primary">{presenceNotice}</p>}
          <div className="mt-4 border-t border-border pt-4">
            <label htmlFor="buyer-message" className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-foreground">
              <MessageCircle className="size-4 text-primary" aria-hidden="true" />
              Message selected buyers
            </label>
            <textarea
              id="buyer-message"
              value={messageDraft}
              onChange={(event) => {
                setMessageDraft(event.target.value)
                setMessagePreview(null)
                setMessageSendResults([])
                setMessageSendError("")
              }}
              maxLength={2000}
              rows={3}
              placeholder="Write one message to send to each selected buyer"
              className="field-sizing-content mt-2 max-h-80 min-h-20 w-full border-2 border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
              disabled={sendingMessages}
            />
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <span className="text-xs text-muted-foreground">
                {selectedMessageRecipients.length} unique buyer{selectedMessageRecipients.length === 1 ? "" : "s"} selected; maximum 10 per batch.
              </span>
              <button
                type="button"
                disabled={selectedMessageRecipients.length === 0 || selectedMessageRecipients.length > 10 || !messageDraft.trim() || sendingMessages}
                onClick={handlePreviewMessages}
                className="border-2 border-border px-3 py-2 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                Preview message
              </button>
            </div>
            {messagePreview && (
              <div className="mt-3 border-2 border-primary/50 bg-primary/5 p-3" aria-label="Message batch preview">
                <p className="text-xs font-bold uppercase tracking-wider text-primary">
                  Review before sending to {messagePreview.recipients.length} buyer{messagePreview.recipients.length === 1 ? "" : "s"}
                </p>
                <ul className="mt-2 flex flex-wrap gap-2 text-xs text-foreground">
                  {messagePreview.recipients.map((recipient) => <li key={normalizeBuyerUsername(recipient.buyerUsername)} className="border border-border px-2 py-1">{recipient.buyerUsername}</li>)}
                </ul>
                <p className="mt-3 whitespace-pre-wrap border border-border bg-background p-3 text-sm text-foreground">{messagePreview.message}</p>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  Messages are sent one at a time in Playerok. If delivery is uncertain, the queue stops; inspect that chat before retrying.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={sendingMessages}
                    onClick={handleSendMessages}
                    className="inline-flex items-center gap-2 border-2 border-primary bg-primary px-3 py-2 text-xs font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {sendingMessages && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                    {sendingMessages ? "Sending batch…" : `Confirm & send to ${messagePreview.recipients.length}`}
                  </button>
                  <button
                    type="button"
                    disabled={sendingMessages}
                    onClick={() => setMessagePreview(null)}
                    className="border-2 border-border px-3 py-2 text-xs font-bold uppercase tracking-wider text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {messageSendError && <p role="alert" className="mt-2 text-xs font-bold text-destructive">{messageSendError}</p>}
            {messageSendResults.length > 0 && (
              <ul className="mt-3 space-y-1 border border-border bg-background p-3 text-xs" aria-live="polite">
                {messageSendResults.map((result, index) => (
                  <li key={`${normalizeBuyerUsername(result.buyerUsername)}-${index}`} className="flex flex-wrap gap-x-2">
                    <span className={result.status === "sent" ? "font-bold text-primary" : "font-bold text-destructive"}>
                      {MESSAGE_STATUS_LABEL[result.status]}
                    </span>
                    <span className="font-bold text-foreground">{result.buyerUsername}:</span>
                    <span className="text-muted-foreground">{result.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {!focusedOrderId &&
        presenceCheckableOrders.length === 0 &&
        orders.some((order) => order.source === "playerok") && (
          <p className="border-b-2 border-border px-5 py-3 text-xs text-muted-foreground">
            These Playerok orders do not have saved buyer usernames. Sync them again to enable presence checks.
          </p>
        )}

      {authError && <p className="border-b-2 border-border px-5 py-3 text-xs font-bold text-destructive">{authError}</p>}
      {balanceWarning && <p className="border-b-2 border-border px-5 py-3 text-xs font-bold text-amber-700">{balanceWarning}</p>}
      {balanceSyncError && <p role="alert" className="border-b-2 border-border px-5 py-3 text-xs font-bold text-destructive">{balanceSyncError}</p>}

      {orders.length === 0 ? (
        <div className="flex flex-col items-center gap-3 px-5 py-14 text-center">
          <PackageCheck className="size-8 text-primary" aria-hidden="true" />
          <p className="text-sm font-bold uppercase tracking-wider text-muted-foreground">{search ? "No matching orders" : "No orders yet"}</p>
          <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
            {search ? "Try another order ID, product, platform, or status." : "New U7Buy orders will appear here automatically when they arrive."}
          </p>
        </div>
      ) : (
        <div className="divide-y-2 divide-border">
          {orders.map((order) => (
            <article key={order.id} className={focusedOrderId ? "grid grid-cols-1 gap-5 px-4 py-5 sm:px-5 md:grid-cols-[minmax(0,1fr)_240px] md:items-start" : "grid grid-cols-1 gap-4 px-4 py-4 sm:px-5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  {!focusedOrderId && (isPlayerokEntry(order) || isU7buyEntry(order) || isGameboostEntry(order)) && order.buyerUsername?.trim() && (
                    <input
                      type="checkbox"
                      checked={selectedPresenceOrderIds.has(order.id)}
                      onChange={(event) => togglePresenceOrder(order.id, event.target.checked)}
                      aria-label={`Select buyer ${order.buyerUsername} on order ${order.u7buyOrderId}`}
                    />
                  )}
                  <Link href={`/orders/${order.id}`} className="min-w-0 break-words font-bold text-foreground underline decoration-border underline-offset-4 hover:text-primary">{order.service}</Link>
                  <span className="border border-border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    {order.platform}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs uppercase tracking-wider text-muted-foreground">
                  <span>Order </span>
                  {order.u7buyOrderId && isPlayerokEntry(order) ? (
                    <a
                      href={`https://playerok.com/deal/${encodeURIComponent(order.u7buyOrderId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline decoration-border underline-offset-2 hover:text-primary"
                      aria-label={`Open Playerok deal ${order.u7buyOrderId}`}
                    >
                      {order.u7buyOrderId}
                    </a>
                  ) : order.u7buyOrderId && isU7buyEntry(order) ? (
                    <a
                      href={`https://www.u7buy.com/member/sold-order/details?orderId=${encodeURIComponent(order.u7buyOrderId.replace(/^u7s/i, ""))}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline decoration-border underline-offset-2 hover:text-primary"
                      aria-label={`Open U7BUY order ${order.u7buyOrderId}`}
                    >
                      {order.u7buyOrderId}
                    </a>
                  ) : order.u7buyOrderId && isGameboostEntry(order) ? (
                    <a
                      href={gameboostOrderUrl(order.u7buyOrderId)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline decoration-border underline-offset-2 hover:text-primary"
                      aria-label={`Open GameBoost order ${order.u7buyOrderId}`}
                    >
                      #{parseGameboostOrderRef(order.u7buyOrderId).id}
                    </a>
                  ) : <span>{order.u7buyOrderId}</span>}
                  <span aria-hidden="true">·</span>
                  <span>Waiting since {formatWaitingSince(order.waitingSince)}</span>
                </div>
                {(isPlayerokEntry(order) || isU7buyEntry(order) || isGameboostEntry(order)) && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>Buyer: {order.buyerUsername || "username unavailable"}</span>
                    {buyerPresence[order.id] && (
                      <span
                        className={`border px-2 py-0.5 font-bold uppercase tracking-wider ${
                          buyerPresence[order.id].status === "online"
                            ? "border-primary/50 bg-primary/10 text-primary"
                            : "border-border bg-muted/40 text-muted-foreground"
                        }`}
                        title={`Checked ${new Date(buyerPresence[order.id].checkedAt).toLocaleString()}`}
                      >
                        {buyerPresence[order.id].status === "online" ? "Online" : "Unknown"}
                      </span>
                    )}
                  </div>
                )}
                {(isPlayerokEntry(order) || isU7buyEntry(order) || isGameboostEntry(order)) &&
                  !isTerminalOrderStatus(order.orderStatus) &&
                  !epicAccounts[Number(order.id)] && <AuthQueueButton orderIds={[order.id]} />}
                {celebration?.orderId === order.id && (
                  <div className={`mt-4 grid overflow-hidden transition-[grid-template-rows,margin,opacity] duration-300 ease-in motion-reduce:transition-none ${celebrationCollapsing ? "mt-0 grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]"}`} aria-hidden={celebrationCollapsing || undefined}>
                    <div className="min-h-0 overflow-hidden">
                      <OrderSuccessCelebration
                        title={celebration.type === "account" ? "Account authenticated" : "Order completed"}
                        description={
                          celebration.description ||
                          (celebration.type === "account"
                            ? "Epic account verified and securely stored for this order."
                            : "Fulfillment is complete and the final profit is recorded.")
                        }
                      />
                    </div>
                  </div>
                )}
                {focusedOrderId && <div className="mt-4 grid w-full max-w-2xl grid-cols-1 gap-3 border-l-2 border-primary/50 pl-3 sm:pl-4">
                  {isTerminalOrderStatus(order.orderStatus) ? (
                    <p className="text-xs font-bold text-primary">
                      {getOrderStatusGroup(order.orderStatus) === "Refunded"
                        ? "Order marked refunded. The saved Epic session remains available."
                        : "Order marked complete. The saved Epic session remains available."}
                    </p>
                  ) : (() => {
                    const numericId = Number(order.id)
                    const orderSession = epicSessions?.find((session) => session.orderId === order.id)
                    const savedLink = authLinks[numericId]
                    const linkIsActive = Boolean(savedLink && savedLink.expiresAt > now)
                    const isAuthenticated = Boolean(epicAccounts[numericId])
                    const showCopyTag = copiedOrderId === (order.u7buyOrderId ?? order.id)
                    return <>
                  {isAuthenticated ? (
                    <div className="flex flex-wrap items-center gap-3 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5 border border-primary/50 bg-primary/10 px-2 py-1 text-primary"><Check className="size-3" aria-hidden="true" />Authenticated as {epicAccounts[numericId]}</span>
                      {orderSession?.persistentDeviceAuth && (
                        <span
                          className="border border-positive/50 bg-positive/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-positive"
                          title="Persistent mobile device authorization stored"
                        >
                          Persistent
                        </span>
                      )}
                      {order.vbucksBefore !== undefined && (
                        <span className="inline-flex items-center border border-primary/50 bg-primary/10 px-2 py-1 text-primary">
                          Current balance: {order.vbucksBefore} VBucks
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={refreshingBalanceOrderId === order.id}
                        onClick={() => handleRefreshBalance(order)}
                        className="inline-flex items-center gap-1.5 border border-border px-2 py-1 transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60"
                      >
                        {refreshingBalanceOrderId === order.id && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                        {order.vbucksBefore === undefined ? "Fetch balance" : "Refresh balance"}
                      </button>
                      {authUserCodes[numericId] && <span>User code: {authUserCodes[numericId]}</span>}
                      <button type="button" disabled={generatingAuthLinkOrderId === order.id} onClick={() => handleGenerateLoginLink(order)} className="inline-flex items-center gap-2 border-2 border-border px-3 py-1.5 text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60">
                        {generatingAuthLinkOrderId === order.id && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                        Regenerate auth link
                      </button>
                    </div>
                  ) : linkIsActive ? (
                    <div className="flex w-full max-w-xl gap-2">
                      <input readOnly value={savedLink.url} className="min-w-0 flex-1 border-2 border-border bg-background px-3 py-1.5 text-[10px] text-muted-foreground outline-none" aria-label={`Epic auth link for order ${order.u7buyOrderId || order.id}`} />
                      <button type="button" disabled={copyingOrderId === order.id} onClick={() => copyOrderLink(order, savedLink.url)} className="inline-flex items-center gap-2 border-2 border-border px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60">
                        {copyingOrderId === order.id && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                        {copyingOrderId === order.id ? "Copying…" : showCopyTag ? "Copied" : "Copy"}
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-col items-start gap-1">
                      {(expiredAuthLinks[numericId] || (savedLink && savedLink.expiresAt <= now)) && <span className="text-[10px] font-bold uppercase tracking-wider text-destructive">Link expired, generate a new one</span>}
                      <button type="button" disabled={generatingAuthLinkOrderId === order.id} onClick={() => handleGenerateLoginLink(order)} className="inline-flex items-center gap-2 border-2 border-border px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60">
                        {generatingAuthLinkOrderId === order.id && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                        {generatingAuthLinkOrderId === order.id ? "Generating…" : "Generate Epic auth link"}
                      </button>
                    </div>
                  )}
                  {isAuthenticated && linkIsActive && (
                    <div className="flex w-full max-w-xl gap-2">
                      <input readOnly value={savedLink.url} className="min-w-0 flex-1 border-2 border-border bg-background px-3 py-1.5 text-[10px] text-muted-foreground outline-none" aria-label={`Regenerated Epic auth link for order ${order.u7buyOrderId || order.id}`} />
                      <button type="button" disabled={copyingOrderId === order.id} onClick={() => copyOrderLink(order, savedLink.url)} className="inline-flex items-center gap-2 border-2 border-border px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60">
                        {copyingOrderId === order.id && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                        {copyingOrderId === order.id ? "Copying…" : showCopyTag ? "Copied" : "Copy"}
                      </button>
                    </div>
                  )}
                  {!isAuthenticated &&
                    linkIsActive &&
                    authUserCodes[numericId] && (
                      <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                        Epic verification code: <span className="text-foreground">{authUserCodes[numericId]}</span>
                      </p>
                    )}
                  {isAuthenticated && (
                    <>
                      <div className="flex w-full max-w-xl gap-2">
                        <input
                          readOnly
                          value={exchangeLinks[numericId] || "Exchange code link"}
                          className="min-w-0 flex-1 border-2 border-border bg-background px-3 py-1.5 text-[10px] text-muted-foreground outline-none"
                          aria-label={`Epic exchange link for order ${order.u7buyOrderId || order.id}`}
                        />
                        <button
                          type="button"
                          onClick={() => copyOrderLink(order, exchangeLinks[numericId])}
                          disabled={!exchangeLinks[numericId] || copyingOrderId === order.id}
                          className="border-2 border-border px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
                        >
                          {copyingOrderId === order.id && <LoaderCircle className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                          {copyingOrderId === order.id ? "Copying…" : showCopyTag ? "Copied" : "Copy"}
                        </button>
                      </div>
                      <div className="flex w-full max-w-xl gap-2">
                        <input
                          readOnly
                          value={fortniteLoginLinks[numericId] || "Fortnite login link"}
                          className="min-w-0 flex-1 border-2 border-border bg-background px-3 py-1.5 text-[10px] text-muted-foreground outline-none"
                          aria-label={`Fortnite login link for order ${order.u7buyOrderId || order.id}`}
                        />
                        <button
                          type="button"
                          onClick={() => copyOrderLink(order, fortniteLoginLinks[numericId])}
                          disabled={!fortniteLoginLinks[numericId] || copyingOrderId === order.id}
                          className="border-2 border-border px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
                        >
                          {copyingOrderId === order.id && <LoaderCircle className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                          {copyingOrderId === order.id ? "Copying…" : showCopyTag ? "Copied" : "Copy"}
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={exchangeBusyOrderId === order.id} onClick={() => handleExchangeCode(order)} className="border-2 border-border px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60">
                          {exchangeBusyOrderId === order.id && <LoaderCircle className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                          {exchangeBusyOrderId === order.id ? "Generating exchange link…" : "Generate & copy exchange code link"}
                        </button>
                        <button type="button" disabled={fortniteBusyOrderId === order.id} onClick={() => handleCopyFortniteLoginLink(order)} className="border-2 border-primary bg-primary px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-60">
                          {fortniteBusyOrderId === order.id && <LoaderCircle className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                          {fortniteBusyOrderId === order.id ? "Generating login link…" : "Generate & copy Fortnite login link"}
                        </button>
                      </div>
                      <FortniteLoginButtons orderId={order.id} ahead={Boolean(focusedOrderId)} />
                    </>
                  )}
                  {getOrderStatusGroup(order.orderStatus) === "In Progress" && linkIsActive && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold text-primary">
                      <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      <span role="status" aria-live="polite">
                        {isAuthenticated
                          ? "Waiting for Epic re-authorization. Complete the link to replace the saved account."
                          : "Waiting for Epic authorization. Complete the link to continue."}
                      </span>
                      <span className="text-[10px] uppercase tracking-wider text-muted-foreground" aria-live="off">
                        Expires in {formatRemainingTime(savedLink.expiresAt - now)}
                      </span>
                    </div>
                  )}
                  </>
                  })()}
                </div>}
              </div>
              <div className={`flex min-w-0 flex-col items-start gap-3 sm:items-end ${focusedOrderId ? "md:self-stretch" : ""}`}>
                <span className={`inline-flex items-center gap-1.5 border px-2 py-1 text-xs font-bold uppercase tracking-wider ${statusTone(getOrderStatusLabel(order.orderStatus, Boolean(epicAccounts[Number(order.id)] || epicSessions?.some((session) => session.orderId === order.id && isConnectedEpicSession(session)))))}`}>
                  {order.orderStatus === "BOT_PROCESSING" && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                  {getOrderStatusLabel(order.orderStatus, Boolean(epicAccounts[Number(order.id)] || epicSessions?.some((session) => session.orderId === order.id && isConnectedEpicSession(session)))) === "Authenticated" && <Check className="size-3" aria-hidden="true" />}
                  {getOrderStatusLabel(order.orderStatus, Boolean(epicAccounts[Number(order.id)] || epicSessions?.some((session) => session.orderId === order.id && isConnectedEpicSession(session))))}
                </span>
                <div className="border-t border-border pt-3 sm:text-right">
                  <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-muted-foreground">
                    {getOrderStatusGroup(order.orderStatus) === "In Progress" ? "Profit to be made" : "Profit"}
                  </p>
                  <p className="mt-1 font-display text-xl font-black text-primary">{currency(orderProfit(order))}</p>
                </div>
                {focusedOrderId && getOrderStatusGroup(order.orderStatus) === "In Progress" && (
                  <div className="mt-5 flex w-full flex-col gap-2 md:mt-auto md:pt-5">
                    <button
                      type="button"
                      disabled={updatingOrderId === order.id}
                      onClick={() => {
                        setError("")
                        setCompletionFromPhone(false)
                        setCompletionConfirmOrder(order)
                      }}
                      className="border-2 border-primary bg-primary px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-60"
                    >
                        {updatingOrderId === order.id && updatingOrderStatus === "Completed" && <LoaderCircle className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                        {updatingOrderId === order.id && updatingOrderStatus === "Completed" ? "Completing…" : "Mark as completed"}

                    </button>
                    <button
                      type="button"
                      disabled={updatingOrderId === order.id}
                      onClick={() => {
                        setError("")
                        setCompletionFromPhone(true)
                        setCompletionConfirmOrder(order)
                      }}
                      className="border-2 border-primary px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-primary transition-colors hover:bg-primary/10 disabled:cursor-wait disabled:opacity-60"
                    >
                      Phone screenshot &amp; complete
                    </button>
                    <button
                      type="button"
                      disabled={updatingOrderId === order.id}
                      onClick={() => handleStatusChange(order, "Refunded")}
                      className="border-2 border-border px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-destructive hover:text-destructive disabled:cursor-wait disabled:opacity-60"
                    >
                      {updatingOrderId === order.id && updatingOrderStatus === "Refunded" && <LoaderCircle className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                      {updatingOrderId === order.id && updatingOrderStatus === "Refunded" ? "Refunding…" : "Problems with order? Refunded"}
                    </button>
                  </div>
                )}
                {focusedOrderId && error && <p role="alert" className="text-left text-xs font-bold text-destructive sm:text-right">{error}</p>}
              </div>
              {(!isTerminalOrderStatus(order.orderStatus) ||
                order.proofImageUrl ||
                order.errorReason ||
                ((isPlayerokEntry(order) || isU7buyEntry(order) || isGameboostEntry(order)) && isFulfilledOrCompletedStatus(order.orderStatus))) && (
                <div className={focusedOrderId ? "flex flex-col gap-3 md:col-span-2" : "flex flex-col gap-3 sm:col-span-2"}>
                  {!isTerminalOrderStatus(order.orderStatus) && (
                    <BotHandoffPanel
                      order={order}
                      epicDisplayName={epicAccounts[Number(order.id)]}
                      hasEpicSession={Boolean(
                        epicAccounts[Number(order.id)] ||
                          epicSessions?.some(
                            (session) => session.orderId === order.id && isConnectedEpicSession(session),
                          ),
                      )}
                      onChange={onChange}
                    />
                  )}
                  {(order.proofImageUrl ||
                    order.receiptImageUrl ||
                    ((isPlayerokEntry(order) || isU7buyEntry(order) || isGameboostEntry(order)) && isFulfilledOrCompletedStatus(order.orderStatus))) && (
                    <ProofViewer
                      proofImageUrl={order.proofImageUrl}
                      receiptImageUrl={order.receiptImageUrl}
                      hasActiveReceiptAccount={Boolean(settings?.activeReceiptEmail)}
                      gameboostApiConfigured={Boolean(settings?.gameboostApiConfigured)}
                      orderLabel={order.u7buyOrderId || order.id}
                      externalOrderId={order.u7buyOrderId}
                      vbucksAfter={order.vbucksAfter}
                      orderId={order.id}
                      isPlayerokOrder={isPlayerokEntry(order)}
                      marketplace={entryMarketplace(order)}
                      playerokMessageSent={order.playerokMessageSent}
                      playerokDealCompleted={order.playerokDealCompleted}
                      playerokDeliveryError={order.playerokDeliveryError}
                      onChange={onChange}
                    />
                  )}
                  {isTerminalOrderStatus(order.orderStatus) && !order.proofImageUrl && order.errorReason && (
                    <p className="border border-border bg-background/50 px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      Bot note: {order.errorReason}
                    </p>
                  )}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      <ConfirmOrderCompletionDialog
        open={Boolean(completionConfirmOrder)}
        autoPhoneShot={completionFromPhone}
        orderLabel={completionConfirmOrder?.service ?? "this order"}
        isPlayerokOrder={completionConfirmOrder ? isPlayerokEntry(completionConfirmOrder) : false}
        marketplace={completionConfirmOrder ? entryMarketplace(completionConfirmOrder) : null}
        existingProofUrl={completionConfirmOrder?.proofImageUrl}
        existingReceiptUrl={completionConfirmOrder?.receiptImageUrl}
        autoReceiptEnabled={settings?.autoReceiptEnabled}
        activeReceiptEmail={settings?.activeReceiptEmail ?? null}
        gameboostApiConfigured={Boolean(settings?.gameboostApiConfigured)}
        submitting={Boolean(completionConfirmOrder && updatingOrderId === completionConfirmOrder.id)}
        submitError={completionConfirmOrder ? error : ""}
        onCancel={() => {
          setError("")
          setCompletionConfirmOrder(null)
        }}
        onConfirm={(submission) => void confirmCompletion(submission)}
      />
    </section>
  )
}

export function pendingOrderCount(entries: Entry[]) {
  return entries.filter(
    (entry) => entry.u7buyOrderId && entry.orderStatus && !COMPLETED_STATUSES.has(entry.orderStatus.trim().toLowerCase()),
  ).length
}
