import { entries } from "@/lib/db/schema"
import { isBotOrderStatus, isFulfilledOrCompletedStatus, parseVbucksAmount } from "@/lib/bot-status"

/** Only until a rate is saved in Settings. */
export const DEFAULT_RUB_PER_USD = 89.5
export const PLAYEROK_FEE_PERCENT = 4

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const UUID_SQL_REGEX = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

export function isValidUuid(value?: string | null): boolean {
  return typeof value === "string" && UUID_REGEX.test(value.trim())
}

export function sanitizeUuid(value?: string | null): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return UUID_REGEX.test(trimmed) ? trimmed : null
}

export function isPlaceholderPlayerokTitle(title?: string | null): boolean {
  if (typeof title !== "string") return true
  const trimmed = title.trim()
  return !trimmed || trimmed.toLowerCase() === "playerok order"
}

export function normalizeItemTitle(title: string): string {
  const formatted = title.replace(/(\d[\d,]*)\s*[- ]?\s*V[\s-]*Bucks\b/gi, (_match, amount: string) => {
    return `${amount.replace(/,/g, "")} VBucks`
  })
  return formatted.replace(/fortnite\s*crew/i, "Fortnite Crew")
}

export function getVbucksAmount(value: string): number | null {
  const match = value.match(/(\d[\d,]*)\s*[- ]?\s*V[\s-]*Bucks\b/i)
  return match ? Number(match[1].replace(/,/g, "")) : null
}

export function findMatchingPreset(itemTitle: string, savedPresets: Array<{ name: string; cost: string }>) {
  const isCrew = /fortnite\s*crew/i.test(itemTitle)
  const vbucksAmount = getVbucksAmount(itemTitle)
  const normalizedTitle = itemTitle.toLowerCase().replace(/[^a-z0-9]/g, "")

  return savedPresets.find((preset) => {
    const presetIsCrew = /fortnite\s*crew/i.test(preset.name)
    if (isCrew || presetIsCrew) return isCrew && presetIsCrew

    const presetVbucksAmount = getVbucksAmount(preset.name)
    if (vbucksAmount !== null || presetVbucksAmount !== null) {
      return vbucksAmount !== null && vbucksAmount === presetVbucksAmount
    }

    const normalizedPreset = preset.name.toLowerCase().replace(/[^a-z0-9]/g, "")
    return normalizedPreset.length > 0 && normalizedTitle.includes(normalizedPreset)
  })
}

export function getPresetCost(preset?: { cost: string }): string {
  if (!preset) return "0"
  const parsed = Number(preset.cost)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed.toFixed(2) : "0"
}

export function readNumericAmount(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed || !/\d/.test(trimmed)) return null
    const parsed = Number(trimmed.replace(/[^\d.-]/g, ""))
    return Number.isFinite(parsed) ? parsed : null
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if ("amount" in record) return readNumericAmount(record.amount)
    if ("value" in record) return readNumericAmount(record.value)
  }
  return null
}

export function extractDealPriceRub(
  deal:
    | {
        price?: unknown
        item?: { price?: unknown; rawPrice?: unknown } | null
        transaction?: { value?: unknown } | null
      }
    | null
    | undefined,
): number {
  const txValue = readNumericAmount(deal?.transaction?.value)
  if (txValue !== null && txValue > 0) {
    return txValue
  }

  const parsedRawPrice = readNumericAmount(deal?.item?.rawPrice)
  const parsedItemPrice = readNumericAmount(deal?.item?.price)
  const parsedTopPrice = readNumericAmount(deal?.price)
  const rawPrice =
    parsedRawPrice !== null && parsedRawPrice > 0
      ? parsedRawPrice
      : parsedItemPrice !== null && parsedItemPrice > 0
        ? parsedItemPrice
        : parsedTopPrice !== null && parsedTopPrice > 0
          ? parsedTopPrice
          : null

  if (rawPrice !== null && rawPrice > 0) {
    return Number((rawPrice * 0.9).toFixed(2))
  }

  return 0
}

export type ExistingPlayerokEntry = {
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
  chatId: string | null
  waitingSince: string | null
  date: string | null
  originalCurrency: string | null
  exchangeRate: string | null
}

function numOrZero(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function mergePlayerokOrderUpdate(params: {
  existing: ExistingPlayerokEntry
  incomingTitle?: string | null
  incomingAmountUsd: number
  incomingBuyerUsername?: string | null
  incomingChatId?: string | null
  incomingDate?: string | null
  incomingWaitingSince?: string | null
  incomingCurrency?: string | null
  incomingExchangeRate?: string | null
  savedPresets: Array<{ name: string; cost: string }>
  isRefunded: boolean
}): {
  updates: Partial<typeof entries.$inferInsert>
  repaired: boolean
} {
  const { existing, isRefunded } = params
  const existingStatus = existing.orderStatus ?? ""
  const normalizedStatus = existingStatus.trim().toLowerCase()
  const isCompleted = isFulfilledOrCompletedStatus(existingStatus)
  const isExistingRefunded = normalizedStatus === "refunded"
  const isInProgress = normalizedStatus === "in progress"
  const preserveStatus =
    isCompleted ||
    isBotOrderStatus(existingStatus) ||
    isExistingRefunded ||
    normalizedStatus === "cancelled" ||
    isInProgress

  const nextStatus = isRefunded
    ? "Refunded"
    : preserveStatus
      ? existingStatus
      : "New Order Received"

  const normalizedIncomingTitle = !isPlaceholderPlayerokTitle(params.incomingTitle)
    ? normalizeItemTitle(params.incomingTitle!.trim())
    : null
  const existingNonPlaceholderTitle = !isPlaceholderPlayerokTitle(existing.service)
    ? existing.service!.trim()
    : null
  const resolvedService = normalizedIncomingTitle ?? existingNonPlaceholderTitle ?? "Playerok Order"

  const existingVbucks =
    existing.vbucksAmount !== null && existing.vbucksAmount !== undefined && existing.vbucksAmount > 0
      ? existing.vbucksAmount
      : null
  const resolvedVbucks =
    existingVbucks ??
    parseVbucksAmount(resolvedService) ??
    (params.incomingTitle ? parseVbucksAmount(params.incomingTitle) : null)

  const matchedPreset = !isPlaceholderPlayerokTitle(resolvedService)
    ? findMatchingPreset(resolvedService, params.savedPresets)
    : undefined
  const presetCostStr = getPresetCost(matchedPreset)
  const presetCostNum = numOrZero(presetCostStr)

  const existingOrderAmount = numOrZero(existing.orderAmount)
  const existingOrderCost = numOrZero(existing.orderCost)
  const existingOrderFee = numOrZero(existing.orderFee)
  const incomingAmountValid = Number.isFinite(params.incomingAmountUsd) && params.incomingAmountUsd > 0

  let resolvedOrderAmount: string
  let resolvedOrderCost: string
  let resolvedOrderFee: string
  let earned: string
  let paid: string
  let feeAmt: string
  let profit: string

  if (isRefunded) {
    resolvedOrderAmount =
      existingOrderAmount > 0
        ? String(existing.orderAmount)
        : incomingAmountValid
          ? params.incomingAmountUsd.toFixed(2)
          : "0"
    resolvedOrderCost = existingOrderCost > 0 ? String(existing.orderCost) : presetCostStr
    resolvedOrderFee =
      existingOrderFee > 0
        ? String(existing.orderFee)
        : numOrZero(resolvedOrderAmount) > 0
          ? ((numOrZero(resolvedOrderAmount) * PLAYEROK_FEE_PERCENT) / 100).toFixed(2)
          : "0"
    earned = "0"
    paid = "0"
    feeAmt = "0"
    profit = "0"
  } else {
    const hasExistingOrderAmount = existingOrderAmount > 0
    const resolvedOrderAmountNum = hasExistingOrderAmount
      ? existingOrderAmount
      : incomingAmountValid
        ? params.incomingAmountUsd
        : 0
    resolvedOrderAmount = hasExistingOrderAmount
      ? String(existing.orderAmount)
      : incomingAmountValid
        ? params.incomingAmountUsd.toFixed(2)
        : "0"
    resolvedOrderCost =
      existingOrderCost > 0
        ? String(existing.orderCost)
        : matchedPreset && presetCostNum > 0
          ? presetCostStr
          : "0"
    resolvedOrderFee =
      hasExistingOrderAmount && existingOrderFee > 0
        ? String(existing.orderFee)
        : resolvedOrderAmountNum > 0
          ? ((resolvedOrderAmountNum * PLAYEROK_FEE_PERCENT) / 100).toFixed(2)
          : existingOrderFee > 0
            ? String(existing.orderFee)
            : "0"

    if (isCompleted) {
      const existingEarned = numOrZero(existing.earned)
      const existingPaid = numOrZero(existing.paid)
      if (existingEarned > 0) {
        earned = String(existing.earned)
        if (existingPaid <= 0 && matchedPreset && presetCostNum > 0) {
          paid = resolvedOrderCost
          feeAmt = String(existing.feeAmt ?? resolvedOrderFee ?? "0")
          profit = (numOrZero(earned) - numOrZero(paid) - numOrZero(feeAmt)).toFixed(2)
        } else {
          paid = String(existing.paid ?? "0")
          feeAmt = String(existing.feeAmt ?? "0")
          profit = String(existing.profit ?? "0")
        }
      } else if (
        resolvedOrderAmountNum > 0 ||
        numOrZero(resolvedOrderCost) > 0 ||
        numOrZero(resolvedOrderFee) > 0
      ) {
        earned = resolvedOrderAmount
        paid = resolvedOrderCost
        feeAmt = resolvedOrderFee
        profit = (numOrZero(resolvedOrderAmount) - numOrZero(resolvedOrderCost) - numOrZero(resolvedOrderFee)).toFixed(2)
      } else {
        earned = "0"
        paid = "0"
        feeAmt = "0"
        profit = "0"
      }
    } else {
      earned = "0"
      paid = "0"
      feeAmt = "0"
      profit = "0"
    }
  }

  const cleanIncomingChatId = sanitizeUuid(params.incomingChatId)
  const cleanExistingChatId = sanitizeUuid(existing.chatId)
  const resolvedChatId = cleanIncomingChatId || cleanExistingChatId || null

  const cleanIncomingBuyer =
    typeof params.incomingBuyerUsername === "string" && params.incomingBuyerUsername.trim()
      ? params.incomingBuyerUsername.trim()
      : null
  const cleanExistingBuyer =
    typeof existing.buyerUsername === "string" && existing.buyerUsername.trim()
      ? existing.buyerUsername.trim()
      : null
  const resolvedBuyerUsername = cleanIncomingBuyer || cleanExistingBuyer || null

  const hasExistingDate = Boolean(existing.date && existing.date.trim())
  const incomingDate =
    params.incomingDate && /^\d{4}-\d{2}-\d{2}$/.test(params.incomingDate.trim())
      ? params.incomingDate.trim()
      : null
  const fallbackDate = incomingDate ?? new Date().toISOString().slice(0, 10)

  const resolvedWaitingSince =
    existing.waitingSince && !/^\d{4}-\d{2}-\d{2}$/.test(existing.waitingSince)
      ? existing.waitingSince
      : params.incomingWaitingSince || existing.waitingSince || null

  const existingExchangeRate =
    // An order without an amount yet takes the amount, and so the rate, from this update.
    existing.exchangeRate && numOrZero(existing.exchangeRate) > 0 && !(existingOrderAmount <= 0 && incomingAmountValid)
      ? String(existing.exchangeRate).trim()
      : null
  const resolvedCurrency =
    existing.originalCurrency?.trim() || (params.incomingCurrency === "RUB" ? "RUB" : null)
  const resolvedExchangeRate =
    existingExchangeRate ||
    (params.incomingCurrency === "RUB" ? params.incomingExchangeRate || String(DEFAULT_RUB_PER_USD) : null)

  const wasPlaceholderTitle =
    isPlaceholderPlayerokTitle(existing.service) && !isPlaceholderPlayerokTitle(resolvedService)
  const wasZeroAmount = !isRefunded && existingOrderAmount <= 0 && numOrZero(resolvedOrderAmount) > 0
  const wasZeroCompletedEarned =
    isCompleted && !isRefunded && numOrZero(existing.earned) <= 0 && numOrZero(earned) > 0
  const wasZeroCompletedPaid =
    isCompleted && !isRefunded && numOrZero(existing.paid) <= 0 && numOrZero(paid) > 0
  const wasMissingVbucks =
    (existing.vbucksAmount === null || existing.vbucksAmount === undefined || existing.vbucksAmount <= 0) &&
    Boolean(resolvedVbucks && resolvedVbucks > 0)
  const wasMissingBuyer = !(existing.buyerUsername?.trim()) && Boolean(resolvedBuyerUsername)
  const wasBadChatId = !cleanExistingChatId && Boolean(resolvedChatId)

  const repaired =
    wasPlaceholderTitle ||
    wasZeroAmount ||
    wasZeroCompletedEarned ||
    wasZeroCompletedPaid ||
    wasMissingVbucks ||
    wasMissingBuyer ||
    wasBadChatId

  return {
    updates: {
      service: resolvedService,
      platform: "PO",
      ...(hasExistingDate ? {} : { date: fallbackDate }),
      earned,
      feePercent: String(PLAYEROK_FEE_PERCENT),
      paid,
      // Unchanged money stays out of the update, so a boost added at the same moment is not undone.
      ...(numOrZero(feeAmt) === numOrZero(existing.feeAmt) ? {} : { feeAmt }),
      ...(numOrZero(profit) === numOrZero(existing.profit) ? {} : { profit }),
      orderStatus: nextStatus,
      orderAmount: resolvedOrderAmount,
      orderCost: resolvedOrderCost,
      ...(numOrZero(resolvedOrderFee) === existingOrderFee ? {} : { orderFee: resolvedOrderFee }),
      vbucksAmount: resolvedVbucks,
      source: "playerok",
      buyerUsername: resolvedBuyerUsername,
      chatId: resolvedChatId,
      waitingSince: resolvedWaitingSince,
      originalCurrency: resolvedCurrency,
      exchangeRate: resolvedExchangeRate,
    },
    repaired,
  }
}
