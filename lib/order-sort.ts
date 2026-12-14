import type { Entry } from "@/lib/types"

export const ORDER_SORT_OPTIONS = ["newest", "oldest", "authorized", "unauthorized"] as const

export type OrderSortOption = (typeof ORDER_SORT_OPTIONS)[number]

export const DEFAULT_ORDER_SORT: OrderSortOption = "newest"

export const ORDER_SORT_LABELS: Record<OrderSortOption, string> = {
  newest: "Newest first",
  oldest: "Waiting longest",
  authorized: "Authorized first",
  unauthorized: "Unauthorized first",
}

export function isOrderSortOption(value: unknown): value is OrderSortOption {
  return typeof value === "string" && (ORDER_SORT_OPTIONS as readonly string[]).includes(value)
}

export function normalizeOrderSort(value: unknown): OrderSortOption {
  return isOrderSortOption(value) ? value : DEFAULT_ORDER_SORT
}

function parseOrderTimestamp(order: { date: string; waitingSince?: string }): number {
  const parsed = Date.parse(order.waitingSince ?? order.date)
  return Number.isNaN(parsed) ? 0 : parsed
}

function compareOrderIds(aId: string, bId: string): number {
  const aNum = Number(aId)
  const bNum = Number(bId)
  if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
    return aNum - bNum
  }
  return aId.localeCompare(bId)
}

/**
 * Returns a deterministic copy of orders sorted by the chosen OrderSortOption.
 */
export function sortOrders<T extends Pick<Entry, "id" | "date" | "waitingSince">>(
  orders: readonly T[],
  sort: OrderSortOption,
  authorizedOrderIds: ReadonlySet<string>,
): T[] {
  return [...orders].sort((a, b) => {
    const dateOrder = parseOrderTimestamp(a) - parseOrderTimestamp(b)
    const idOrder = compareOrderIds(a.id, b.id)

    if (sort === "authorized" || sort === "unauthorized") {
      const aAuthorized = authorizedOrderIds.has(a.id)
      const bAuthorized = authorizedOrderIds.has(b.id)
      if (aAuthorized !== bAuthorized) {
        return sort === "authorized"
          ? Number(bAuthorized) - Number(aAuthorized)
          : Number(aAuthorized) - Number(bAuthorized)
      }
      return dateOrder !== 0 ? -dateOrder : -idOrder
    }

    if (sort === "oldest") {
      return dateOrder !== 0 ? dateOrder : idOrder
    }

    return dateOrder !== 0 ? -dateOrder : -idOrder
  })
}
