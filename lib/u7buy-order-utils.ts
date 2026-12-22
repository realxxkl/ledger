import { entries } from "@/lib/db/schema"
import { isBotOrderStatus, isFulfilledOrCompletedStatus, parseVbucksAmount } from "@/lib/bot-status"
import {
  UUID_REGEX,
  findMatchingPreset,
  getPresetCost,
  normalizeItemTitle,
  readNumericAmount,
} from "@/lib/playerok-order-utils"

export const U7BUY_PLATFORM = "U7Buy"
export const U7BUY_SOURCE = "u7buy"

const TALKJS_CONV_ID_REGEX = /^[0-9A-Za-z_-]{5,120}$/

export function isU7buyOrderRecord(
  source?: string | null,
  platform?: string | null,
): boolean {
  if (source?.trim().toLowerCase() === U7BUY_SOURCE) return true
  const normalizedPlatform = platform?.trim().toLowerCase() ?? ""
  return normalizedPlatform === "u7buy" || normalizedPlatform === "u7"
}

export function normalizeU7buyOrderId(value?: string | null): string {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (!trimmed) return ""
  return trimmed.replace(/^u7s/i, "")
}

export function sanitizePlatformChatId(value?: string | null): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (UUID_REGEX.test(trimmed)) return trimmed
  if (TALKJS_CONV_ID_REGEX.test(trimmed)) return trimmed
  return null
}

export function isPlaceholderU7buyTitle(title?: string | null): boolean {
  if (typeof title !== "string") return true
  const trimmed = title.trim()
  return !trimmed || trimmed.toLowerCase() === "u7buy order"
}

export function mapU7buyStatusCode(
  statusCode?: number | null,
  statusName?: string | null,
  flags?: { payDisputeFlag?: number | null; disputeFlag?: number | null; cancelFlag?: number | null },
): {
  ledgerStatus: string
  isRefunded: boolean
  isCompletedOnU7buy: boolean
} {
  const normalizedName = (statusName ?? "").trim().toLowerCase()
  const numericStatus =
    typeof statusCode === "number" && Number.isFinite(statusCode)
      ? statusCode
      : statusCode !== null && statusCode !== undefined && String(statusCode).trim() !== ""
        ? Number(statusCode)
        : NaN

  if (
    numericStatus === 6 ||
    /cancel|refund|void|rolled[\s-]?back|closed/.test(normalizedName)
  ) {
    return { ledgerStatus: "Refunded", isRefunded: true, isCompletedOnU7buy: false }
  }

  if (
    numericStatus === 4 ||
    numericStatus === 5 ||
    /to receive|completed|delivered|finished/.test(normalizedName)
  ) {
    return { ledgerStatus: "Completed", isRefunded: false, isCompletedOnU7buy: true }
  }

  if (numericStatus === 3 || /delivering|in progress/.test(normalizedName)) {
    return { ledgerStatus: "In Progress", isRefunded: false, isCompletedOnU7buy: false }
  }

  if (flags?.cancelFlag === 1 && numericStatus === 6) {
    return { ledgerStatus: "Refunded", isRefunded: true, isCompletedOnU7buy: false }
  }

  return { ledgerStatus: "New Order Received", isRefunded: false, isCompletedOnU7buy: false }
}

const U7BUY_PAID_EVENT_RE =
  /completes the payment|accepts u7buy review|order processed|pending for delivery|delivering|delivered|to receive|completed|refund|buyer requests to cancel|buyer cancelled/i

export function hasU7buyPaidOrderEvent(events: unknown): boolean {
  if (!Array.isArray(events)) return false
  for (const item of events) {
    const text =
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? String(
              (item as Record<string, unknown>).content ??
                (item as Record<string, unknown>).title ??
                (item as Record<string, unknown>).desc ??
                (item as Record<string, unknown>).eventName ??
                "",
            )
          : ""
    if (text && U7BUY_PAID_EVENT_RE.test(text)) return true
  }
  return false
}

export function isUnpaidGhostU7buyOrder(raw: Record<string, unknown>): boolean {
  const rawStatusCode = raw.orderStatus ?? raw.status
  const statusCode =
    rawStatusCode !== null && rawStatusCode !== undefined && String(rawStatusCode).trim() !== ""
      ? Number(rawStatusCode)
      : NaN
  const statusName = String(raw.orderStatusName ?? raw.statusName ?? "").trim()

  if (statusCode === 0 || /\bto pay\b|\bunpaid\b|\bawaiting payment\b/i.test(statusName)) {
    return true
  }
  if (Number.isFinite(statusCode) && statusCode >= 1 && statusCode <= 5) {
    return false
  }
  if (statusCode === 6 || statusCode === 7 || /cancel|refund|void|closed/i.test(statusName)) {
    if (Array.isArray(raw.orderEventRecordList)) {
      return !hasU7buyPaidOrderEvent(raw.orderEventRecordList)
    }
    if ("placedTime" in raw && raw.placedTime !== undefined && raw.placedTime !== null) {
      return !(Number(raw.placedTime) > 0)
    }
    return true
  }
  return false
}

export function pickU7buyOrderTimestamp(raw: Record<string, unknown>): unknown {
  const placed = Number(raw.placedTime)
  if (Number.isFinite(placed) && placed > 0) return raw.placedTime
  return raw.orderTimestamp ?? raw.createTime ?? raw.timestamp
}

export function parseU7buyTimestamp(value: unknown): Date {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value
    return new Date(ms)
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value.trim())
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e12 ? num * 1000 : num
      return new Date(ms)
    }
    const parsed = Date.parse(value.trim())
    if (!Number.isNaN(parsed)) return new Date(parsed)
  }
  return new Date()
}

export type ExistingU7buyEntry = {
  service: string | null
  orderStatus: string | null
  orderAmount: string | null
  orderCost: string | null
  orderFee: string | null
  earned: string | null
  paid: string | null
  feeAmt: string | null
  profit: string | null
  vbucksAmount: number | null
  buyerUsername: string | null
  buyerExternalId: string | null
  chatId: string | null
  waitingSince: string | null
  date: string | null
  originalCurrency: string | null
  exchangeRate: string | null
  playerokDealCompleted: boolean | null
}

function numOrZero(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function extractU7buyOrderFinancials(order: {
  toBeEarned?: unknown
  subTotal?: unknown
  amount?: unknown
  price?: unknown
  quantity?: unknown
  commissionFee?: unknown
  commissionRate?: unknown
}): { amountUsd: number; feeUsd: number; feePercent: number } {
  const qty = Math.max(1, readNumericAmount(order.quantity) ?? 1)
  const subTotal = readNumericAmount(order.subTotal)
  const amount = readNumericAmount(order.amount)
  const price = readNumericAmount(order.price)
  const toBeEarned = readNumericAmount(order.toBeEarned)
  const commissionFee = readNumericAmount(order.commissionFee) ?? 0
  const commissionRate = readNumericAmount(order.commissionRate) ?? 0

  const gross =
    subTotal !== null && subTotal > 0
      ? subTotal
      : amount !== null && amount > 0
        ? amount
        : price !== null && price > 0
          ? price * qty
          : toBeEarned !== null && toBeEarned > 0
            ? toBeEarned + Math.max(0, commissionFee)
            : 0

  const feeUsd = Math.max(0, Number(commissionFee.toFixed(2)))
  const feePercent =
    commissionRate > 0
      ? Number((commissionRate <= 1 ? commissionRate * 100 : commissionRate).toFixed(2))
      : gross > 0 && feeUsd > 0
        ? Number(((feeUsd / gross) * 100).toFixed(2))
        : 0

  return {
    amountUsd: Number(gross.toFixed(2)),
    feeUsd,
    feePercent,
  }
}

export function mergeU7buyOrderUpdate(params: {
  existing: ExistingU7buyEntry
  incomingTitle?: string | null
  incomingAmountUsd: number
  incomingFeeUsd?: number
  incomingFeePercent?: number
  incomingBuyerUsername?: string | null
  incomingBuyerExternalId?: string | null
  incomingChatId?: string | null
  incomingDate?: string | null
  incomingWaitingSince?: string | null
  incomingCurrency?: string | null
  incomingStatusCode?: number | null
  incomingStatusName?: string | null
  incomingFlags?: { payDisputeFlag?: number | null; disputeFlag?: number | null; cancelFlag?: number | null }
  savedPresets: Array<{ name: string; cost: string }>
}): {
  updates: Partial<typeof entries.$inferInsert>
  repaired: boolean
} {
  const { existing } = params
  const statusInfo = mapU7buyStatusCode(
    params.incomingStatusCode,
    params.incomingStatusName,
    params.incomingFlags,
  )

  const existingStatus = existing.orderStatus ?? ""
  const normalizedExistingStatus = existingStatus.trim().toLowerCase()
  const isExistingCompleted = isFulfilledOrCompletedStatus(existingStatus)
  const isExistingBot = isBotOrderStatus(existingStatus)
  const isExistingRefunded = normalizedExistingStatus === "refunded"
  const isExistingInProgress = normalizedExistingStatus === "in progress"

  let nextStatus = statusInfo.ledgerStatus
  if (statusInfo.isRefunded) {
    nextStatus = "Refunded"
  } else if (isExistingCompleted || isExistingBot) {
    nextStatus = existingStatus
  } else if (statusInfo.isCompletedOnU7buy) {
    nextStatus = "Completed"
  } else if (isExistingRefunded) {
    nextStatus = existingStatus
  } else if (isExistingInProgress && statusInfo.ledgerStatus === "New Order Received") {
    nextStatus = existingStatus
  }

  const normalizedIncomingTitle = !isPlaceholderU7buyTitle(params.incomingTitle)
    ? normalizeItemTitle(params.incomingTitle!.trim())
    : null
  const existingNonPlaceholderTitle = !isPlaceholderU7buyTitle(existing.service)
    ? existing.service!.trim()
    : null
  const resolvedService = normalizedIncomingTitle ?? existingNonPlaceholderTitle ?? "U7Buy Order"

  const existingVbucks =
    existing.vbucksAmount !== null && existing.vbucksAmount !== undefined && existing.vbucksAmount > 0
      ? existing.vbucksAmount
      : null
  const resolvedVbucks =
    existingVbucks ??
    parseVbucksAmount(resolvedService) ??
    (params.incomingTitle ? parseVbucksAmount(params.incomingTitle) : null)

  const matchedPreset = !isPlaceholderU7buyTitle(resolvedService)
    ? findMatchingPreset(resolvedService, params.savedPresets)
    : undefined
  const presetCostStr = getPresetCost(matchedPreset)
  const presetCostNum = numOrZero(presetCostStr)

  const existingOrderAmount = numOrZero(existing.orderAmount)
  const existingOrderCost = numOrZero(existing.orderCost)
  const existingOrderFee = numOrZero(existing.orderFee)
  const incomingAmountValid = Number.isFinite(params.incomingAmountUsd) && params.incomingAmountUsd > 0
  const incomingFeeValid =
    params.incomingFeeUsd !== undefined && Number.isFinite(params.incomingFeeUsd) && params.incomingFeeUsd >= 0

  const resolvedOrderAmountNum = incomingAmountValid
    ? params.incomingAmountUsd
    : existingOrderAmount > 0
      ? existingOrderAmount
      : 0
  const resolvedOrderCostNum = existingOrderCost > 0 ? existingOrderCost : presetCostNum
  const resolvedOrderFeeNum =
    incomingFeeValid && (incomingAmountValid || params.incomingFeeUsd! > 0 || existingOrderFee === 0)
      ? params.incomingFeeUsd!
      : existingOrderFee

  const resolvedOrderAmount = resolvedOrderAmountNum.toFixed(2)
  const resolvedOrderCost = resolvedOrderCostNum.toFixed(2)
  const resolvedOrderFee = resolvedOrderFeeNum.toFixed(2)
  const feePercentStr = String(
    params.incomingFeePercent !== undefined && Number.isFinite(params.incomingFeePercent)
      ? params.incomingFeePercent
      : resolvedOrderAmountNum > 0 && resolvedOrderFeeNum > 0
        ? Number(((resolvedOrderFeeNum / resolvedOrderAmountNum) * 100).toFixed(2))
        : 0,
  )

  const updates: Partial<typeof entries.$inferInsert> = {
    source: U7BUY_SOURCE,
    platform: U7BUY_PLATFORM,
    service: resolvedService,
    orderStatus: nextStatus,
    orderAmount: resolvedOrderAmount,
    orderCost: resolvedOrderCost,
    orderFee: resolvedOrderFee,
    feePercent: feePercentStr,
    originalCurrency: params.incomingCurrency || existing.originalCurrency || "USD",
    exchangeRate: "1",
  }

  if (statusInfo.isRefunded) {
    updates.earned = "0"
    updates.paid = "0"
    updates.feeAmt = "0"
    updates.profit = "0"
  } else if (isFulfilledOrCompletedStatus(nextStatus)) {
    updates.earned = resolvedOrderAmount
    updates.paid = resolvedOrderCost
    updates.feeAmt = resolvedOrderFee
    updates.profit = (resolvedOrderAmountNum - resolvedOrderCostNum - resolvedOrderFeeNum).toFixed(2)
  } else {
    updates.earned = String(numOrZero(existing.earned))
    updates.paid = String(numOrZero(existing.paid))
    updates.feeAmt = String(numOrZero(existing.feeAmt))
    updates.profit = String(numOrZero(existing.profit))
  }

  if (resolvedVbucks !== null) {
    updates.vbucksAmount = resolvedVbucks
  }

  const incomingBuyer = params.incomingBuyerUsername?.trim() || ""
  if (incomingBuyer && (!existing.buyerUsername?.trim() || existing.buyerUsername.trim().toLowerCase() === "buyer")) {
    updates.buyerUsername = incomingBuyer
  }

  const incomingBuyerExtId = params.incomingBuyerExternalId?.trim() || ""
  if (incomingBuyerExtId && !existing.buyerExternalId?.trim()) {
    updates.buyerExternalId = incomingBuyerExtId
  }

  const incomingChatId = sanitizePlatformChatId(params.incomingChatId)
  if (incomingChatId && !sanitizePlatformChatId(existing.chatId)) {
    updates.chatId = incomingChatId
  }

  if (params.incomingWaitingSince && !existing.waitingSince?.trim()) {
    updates.waitingSince = params.incomingWaitingSince
  }
  if (params.incomingDate && !existing.date?.trim()) {
    updates.date = params.incomingDate
  }
  if (statusInfo.isCompletedOnU7buy && !existing.playerokDealCompleted) {
    updates.playerokDealCompleted = true
  }

  const repaired = Boolean(
    (isPlaceholderU7buyTitle(existing.service) && !isPlaceholderU7buyTitle(resolvedService)) ||
      (!existing.buyerUsername?.trim() && updates.buyerUsername) ||
      (!sanitizePlatformChatId(existing.chatId) && updates.chatId) ||
      (existingOrderAmount <= 0 && resolvedOrderAmountNum > 0),
  )

  return { updates, repaired }
}
