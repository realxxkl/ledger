// Client-safe helpers for telling GameBoost order types apart.
// GameBoost numbers item orders and currency orders separately, so #123 can exist as both.
// Currency orders are stored as "gb:123" (unchanged) and item orders as "gb:item-123".

export type GameboostOrderKind = "currency" | "item"

export function parseGameboostOrderRef(value?: string | number | null): {
  kind: GameboostOrderKind
  id: string
} {
  const clean = String(value ?? "")
    .trim()
    .replace(/^gb:/i, "")
    .replace(/^#/, "")
    .trim()
  const itemMatch = clean.match(/^item-(.+)$/i)
  return itemMatch ? { kind: "item", id: itemMatch[1].trim() } : { kind: "currency", id: clean }
}

export function toGameboostOrderRef(kind: GameboostOrderKind, value?: string | number | null): string {
  const { id } = parseGameboostOrderRef(value)
  if (!id) return ""
  return kind === "item" ? `item-${id}` : id
}

export function gameboostOrderUrl(value?: string | number | null): string {
  const { kind, id } = parseGameboostOrderRef(value)
  const section = kind === "item" ? "items" : "currencies"
  return `https://partner.gameboost.com/${section}/orders/${encodeURIComponent(id)}`
}
