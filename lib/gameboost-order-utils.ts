import { entries } from "@/lib/db/schema"
import { isBotOrderStatus, isFulfilledOrCompletedStatus, parseVbucksAmount } from "@/lib/bot-status"
import {
  findMatchingPreset,
  getPresetCost,
  normalizeItemTitle,
  readNumericAmount,
} from "@/lib/playerok-order-utils"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

export const GAMEBOOST_PLATFORM = "GameBoost"
export const GAMEBOOST_SOURCE = "gameboost"

export function isGameboostOrderRecord(
  source?: string | null,
  platform?: string | null,
): boolean {
  if (source?.trim().toLowerCase() === GAMEBOOST_SOURCE) return true
  const normalizedPlatform = platform?.trim().toLowerCase() ?? ""
  return normalizedPlatform === "gameboost" || normalizedPlatform === "gb"
}

export function normalizeGameboostOrderId(value?: string | number | null): string {
  if (value === null || value === undefined) return ""
  const trimmed = String(value).trim()
  if (!trimmed) return ""
  return trimmed.replace(/^gb:/i, "").replace(/^#/, "").trim()
}

export function formatGameboostExternalOrderId(value?: string | number | null): string {
  const clean = normalizeGameboostOrderId(value)
  return clean ? `gb:${clean}` : ""
}

export function isPlaceholderGameboostTitle(title?: string | null): boolean {
  if (typeof title !== "string") return true
  const trimmed = title.trim()
  return !trimmed || trimmed.toLowerCase() === "gameboost order"
}

export function mapGameboostStatus(status?: string | null): {
  ledgerStatus: string
  isRefunded: boolean
  isCompletedOnGameboost: boolean
} {
  const normalized = (status ?? "").trim().toLowerCase()
  if (
    normalized === "refunded" ||
    /refund|cancel|void|closed/.test(normalized)
  ) {
    return { ledgerStatus: "Refunded", isRefunded: true, isCompletedOnGameboost: false }
  }
  if (normalized === "delivered" || normalized === "completed" || /delivered|complete|finish/.test(normalized)) {
    return { ledgerStatus: "Completed", isRefunded: false, isCompletedOnGameboost: true }
  }
  if (normalized === "in_delivery" || /in[_\s-]?delivery|in[_\s-]?progress|delivering/.test(normalized)) {
    return { ledgerStatus: "In Progress", isRefunded: false, isCompletedOnGameboost: false }
  }
  return { ledgerStatus: "New Order Received", isRefunded: false, isCompletedOnGameboost: false }
}

export function readGameboostMoneyValue(moneyObj: unknown): { value: number; currency: string | null } {
  if (typeof moneyObj === "number" && Number.isFinite(moneyObj)) {
    return { value: moneyObj, currency: null }
  }
  if (typeof moneyObj === "string") {
    const parsed = readNumericAmount(moneyObj)
    const codeMatch = moneyObj.match(/\b(USD|EUR|GBP)\b/i)
    const symCurrency = moneyObj.includes("$") ? "USD" : moneyObj.includes("€") ? "EUR" : null
    return {
      value: parsed !== null && Number.isFinite(parsed) ? parsed : 0,
      currency: codeMatch ? codeMatch[1].toUpperCase() : symCurrency,
    }
  }
  if (!moneyObj || typeof moneyObj !== "object") {
    return { value: 0, currency: null }
  }
  const rec = moneyObj as Record<string, unknown>
  let currency: string | null = null
  if (typeof rec.currency === "string" && rec.currency.trim()) {
    currency = rec.currency.trim().toUpperCase()
  } else if (rec.currency && typeof rec.currency === "object") {
    const code = (rec.currency as Record<string, unknown>).code
    if (typeof code === "string" && code.trim()) currency = code.trim().toUpperCase()
  }

  const rawValue = rec.value
  if (rawValue !== undefined && rawValue !== null && String(rawValue).trim() !== "") {
    const parsed = Number(rawValue)
    if (Number.isFinite(parsed)) {
      return { value: parsed, currency }
    }
  }

  const rawAmount = rec.amount
  if (rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== "") {
    const parsed = Number(rawAmount)
    if (Number.isFinite(parsed)) {
      return { value: parsed / 100, currency }
    }
  }

  if (typeof rec.format === "string" && rec.format.trim()) {
    const parsed = readNumericAmount(rec.format)
    if (parsed !== null && Number.isFinite(parsed)) {
      return { value: parsed, currency: currency ?? (rec.format.includes("$") ? "USD" : rec.format.includes("€") ? "EUR" : null) }
    }
  }

  return { value: 0, currency }
}

export function extractGameboostOrderFinancials(
  order: Record<string, unknown>,
  fallbackEurToUsd?: number | null,
): { amountUsd: number; feeUsd: number; feePercent: number; currency: string } {
  const rate =
    fallbackEurToUsd && Number.isFinite(fallbackEurToUsd) && fallbackEurToUsd > 0
      ? fallbackEurToUsd
      : 1

  const displayEarnings = readGameboostMoneyValue(order.display_seller_earnings)
  const baseEarnings = readGameboostMoneyValue(order.seller_earnings)
  const displayPrice = readGameboostMoneyValue(order.display_price)
  const basePrice = readGameboostMoneyValue(order.price)
  const explicitUsd = Number(order.price_usd)
  const explicitEur = Number(order.price_eur)

  let chosen = displayEarnings.value
  let currency = displayEarnings.currency || "USD"

  if (chosen <= 0 && baseEarnings.value > 0) {
    if (baseEarnings.currency === "EUR" && rate !== 1) {
      chosen = baseEarnings.value * rate
      currency = "USD"
    } else {
      chosen = baseEarnings.value
      currency = baseEarnings.currency || "USD"
    }
  }

  if (chosen <= 0 && displayPrice.value > 0) {
    chosen = displayPrice.value
    currency = displayPrice.currency || "USD"
  }

  if (chosen <= 0 && basePrice.value > 0) {
    if (basePrice.currency === "EUR" && rate !== 1) {
      chosen = basePrice.value * rate
      currency = "USD"
    } else {
      chosen = basePrice.value
      currency = basePrice.currency || "USD"
    }
  }

  if (chosen <= 0 && Number.isFinite(explicitUsd) && explicitUsd > 0) {
    chosen = explicitUsd
    currency = "USD"
  }

  if (chosen <= 0 && Number.isFinite(explicitEur) && explicitEur > 0) {
    if (rate !== 1) {
      chosen = explicitEur * rate
      currency = "USD"
    } else {
      chosen = explicitEur
      currency = "EUR"
    }
  }

  const amountUsd = Number(Math.max(0, chosen).toFixed(2))
  return { amountUsd, feeUsd: 0, feePercent: 0, currency }
}

export function parseGameboostTimestamp(value: unknown): Date {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value
    return new Date(ms)
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim()
    const num = Number(trimmed)
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e12 ? num * 1000 : num
      return new Date(ms)
    }
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed
    const parsed = Date.parse(normalized)
    if (!Number.isNaN(parsed)) return new Date(parsed)
  }
  return new Date()
}

export type ExistingGameboostEntry = {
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

export function mergeGameboostOrderUpdate(params: {
  existing: ExistingGameboostEntry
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
  incomingStatus?: string | null
  preserveExistingAmount?: boolean
  savedPresets: Array<{ name: string; cost: string }>
}): {
  updates: Partial<typeof entries.$inferInsert>
  repaired: boolean
} {
  const { existing } = params
  const statusInfo = mapGameboostStatus(params.incomingStatus)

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
  } else if (statusInfo.isCompletedOnGameboost) {
    nextStatus = "Completed"
  } else if (isExistingRefunded) {
    nextStatus = existingStatus
  } else if (isExistingInProgress && statusInfo.ledgerStatus === "New Order Received") {
    nextStatus = existingStatus
  }

  const normalizedIncomingTitle = !isPlaceholderGameboostTitle(params.incomingTitle)
    ? normalizeItemTitle(params.incomingTitle!.trim())
    : null
  const existingNonPlaceholderTitle = !isPlaceholderGameboostTitle(existing.service)
    ? existing.service!.trim()
    : null
  const resolvedService = normalizedIncomingTitle ?? existingNonPlaceholderTitle ?? "GameBoost Order"

  const existingVbucks =
    existing.vbucksAmount !== null && existing.vbucksAmount !== undefined && existing.vbucksAmount > 0
      ? existing.vbucksAmount
      : null
  const resolvedVbucks =
    existingVbucks ??
    parseVbucksAmount(resolvedService) ??
    (params.incomingTitle ? parseVbucksAmount(params.incomingTitle) : null)

  const matchedPreset = !isPlaceholderGameboostTitle(resolvedService)
    ? findMatchingPreset(resolvedService, params.savedPresets)
    : undefined
  const presetCostStr = getPresetCost(matchedPreset)
  const presetCostNum = numOrZero(presetCostStr)

  const existingOrderAmount = numOrZero(existing.orderAmount)
  const existingOrderCost = numOrZero(existing.orderCost)
  const existingOrderFee = numOrZero(existing.orderFee)
  const shouldPreserveAmount = Boolean(params.preserveExistingAmount) && existingOrderAmount > 0
  const incomingAmountValid = Number.isFinite(params.incomingAmountUsd) && params.incomingAmountUsd > 0
  const incomingFeeValid =
    params.incomingFeeUsd !== undefined && Number.isFinite(params.incomingFeeUsd) && params.incomingFeeUsd >= 0

  const resolvedOrderAmountNum = shouldPreserveAmount
    ? existingOrderAmount
    : incomingAmountValid
      ? params.incomingAmountUsd
      : existingOrderAmount > 0
        ? existingOrderAmount
        : 0
  const resolvedOrderCostNum = existingOrderCost > 0 ? existingOrderCost : presetCostNum
  const resolvedOrderFeeNum = shouldPreserveAmount
    ? existingOrderFee > 0
      ? existingOrderFee
      : incomingFeeValid
        ? params.incomingFeeUsd!
        : 0
    : incomingFeeValid && (incomingAmountValid || params.incomingFeeUsd! > 0 || existingOrderFee === 0)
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
    source: GAMEBOOST_SOURCE,
    platform: GAMEBOOST_PLATFORM,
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
  if (statusInfo.isCompletedOnGameboost && !existing.playerokDealCompleted) {
    updates.playerokDealCompleted = true
  }

  const repaired = Boolean(
    (isPlaceholderGameboostTitle(existing.service) && !isPlaceholderGameboostTitle(resolvedService)) ||
      (!existing.buyerUsername?.trim() && updates.buyerUsername) ||
      (!sanitizePlatformChatId(existing.chatId) && updates.chatId) ||
      (existingOrderAmount <= 0 && resolvedOrderAmountNum > 0),
  )

  return { updates, repaired }
}
