/** Pricing rules for the GameBoost repricer. No network or database here, so every rule can be tested. */

export type BelowMinimum = "keep" | "minimum" | "maximum"

export type PricingRules = {
  /** Never priced lower than this. Required. */
  min: number
  /** Never priced higher than this. Without it the price is only ever lowered. */
  max: number | null
  belowMinimum: BelowMinimum
  undercut: number
  maxDropPercent: number
  /** Only this seller is followed when set. */
  rival: string | null
  ignoredSellers: string[]
  sameDeliveryOnly: boolean
}

export type OwnOffer = {
  id: string
  price: number
  unit: string | null
  deliveryMethod: string | null
}

export type RivalOffer = {
  id: string
  price: number
  seller: string | null
  stock: number | null
  minQuantity: number
  unit: string | null
  deliveryMethod: string | null
}

export type Decision = {
  action: "set" | "hold" | "ask"
  price: number
  reason: string
  /** True while the price is parked at the maximum because rivals went below the minimum. */
  parked: boolean
}

// Prices are compared as whole millionths of a euro, so 4.99 is exactly 4.99.
const micro = (value: number) => Math.round(value * 1e6)
const euro = (value: number) => value / 1e6
const CENT = 10_000
const name = (value: string | null) => (value ?? "").trim().toLowerCase()
export const formatEur = (value: number) => `€${value.toFixed(value < 1 ? 4 : 2)}`

export function comparableRivals(own: OwnOffer, rivals: RivalOffer[], rules: PricingRules, ownIds: Set<string>): RivalOffer[] {
  const ignored = new Set(rules.ignoredSellers.map(name).filter(Boolean))
  return rivals
    .filter(
      (r) =>
        Number.isFinite(r.price) &&
        r.price > 0 &&
        !ownIds.has(r.id) &&
        !(r.seller && ignored.has(name(r.seller))) &&
        // Sold out, or not enough left for one order: buyers cannot choose it.
        !(r.stock !== null && r.stock < Math.max(1, r.minQuantity)) &&
        // Another pack size is a different product.
        !(own.unit && r.unit && own.unit !== r.unit) &&
        !(rules.sameDeliveryOnly && own.deliveryMethod && r.deliveryMethod !== own.deliveryMethod) &&
        !(rules.rival && name(r.seller) !== name(rules.rival)),
    )
    .sort((a, b) => a.price - b.price)
}

/** The highest price that still beats a rival. Whole cents, unless the price itself is only cents. */
function justBelow(rival: number, undercut: number): number {
  const target = rival - undercut
  return target >= 100 * CENT && undercut % CENT === 0 ? Math.floor(target / CENT) * CENT : target
}

type PricingInput = {
  own: OwnOffer
  rivals: RivalOffer[]
  rules: PricingRules
  parked: boolean
  /** The price of a large drop the owner has seen and allowed. */
  dropAllowedTo?: number | null
}

export function decidePrice(input: PricingInput): Decision {
  const decision = decide(input)
  const { min, max } = input.rules
  if (decision.action === "hold" && max !== null && min > 0 && max >= min && micro(input.own.price) > micro(max)) {
    return { action: "set", price: max, reason: `Lowered to your maximum ${formatEur(max)}`, parked: decision.parked }
  }
  return decision
}

function decide(input: PricingInput): Decision {
  const { rules, parked } = input
  const now = micro(input.own.price)
  const min = micro(rules.min)
  const max = rules.max === null ? null : micro(rules.max)
  const undercut = Math.max(1, micro(rules.undercut))
  const hold = (reason: string, stillParked = parked): Decision => ({ action: "hold", price: input.own.price, reason, parked: stillParked })
  const set = (price: number, reason: string, nowParked = false): Decision =>
    price === now ? hold(reason, nowParked) : { action: "set", price: euro(price), reason, parked: nowParked }

  if (!(min > 0) || (max !== null && max < min) || !(now > 0)) return hold("Set a valid minimum and maximum first")
  // The owner's limits come before anything rivals do.
  if (now < min) return set(min, `Raised to your minimum ${formatEur(rules.min)}`)

  const lowest = input.rivals[0]
  if (!lowest) return hold(rules.rival ? `${rules.rival} has no matching offer` : "No matching rivals right now")
  const rivalPrice = micro(lowest.price)
  const who = `${lowest.seller || "Rival"} at ${formatEur(lowest.price)}`

  if (rivalPrice - undercut < min) {
    if (rules.belowMinimum === "maximum" && max !== null) {
      return set(max, `${who} is below your minimum. Waiting at your maximum`, true)
    }
    if (rules.belowMinimum === "minimum") {
      return dropOrAsk(min, `${who} is below your minimum. Staying at your minimum`)
    }
    return hold(`${who} is below your minimum. Keeping your price`, false)
  }

  let target = Math.max(min, justBelow(rivalPrice, undercut))
  if (max !== null) target = Math.min(target, max)

  if (parked) {
    // Come back only once there is real room again, or the price would jump up and down.
    const room = Math.max(undercut * 5, Math.round(min * 0.02))
    if (target < Math.min(min + room, max ?? Infinity)) return hold(`${who}. Waiting for prices to rise further above your minimum`)
    return set(target, `Prices recovered. Beating ${who}`)
  }
  if (max !== null && target === max && now > max) return set(max, `Lowered to your maximum ${formatEur(euro(max))}`)
  if (target < now) return dropOrAsk(target, `Beating ${who}`)
  if (target > now) {
    if (max === null) return hold("Already the lowest. Set a maximum to let it raise the price")
    // Tiny raises would use up GameBoost's limit of 10 changes an hour for nothing.
    if (target - now < Math.max(undercut * 2, Math.round(now * 0.005)) && target !== max) return hold("Already the lowest")
    return set(target, `Raised, still beating ${who}`)
  }
  return hold(max !== null && now === max && rivalPrice > max ? "At your maximum" : "Already the lowest")

  function dropOrAsk(price: number, reason: string): Decision {
    const drop = ((now - price) / now) * 100
    // An approval covers the price that was shown, not wherever a rival goes next.
    const allowed = input.dropAllowedTo != null && price >= micro(input.dropAllowedTo) * 0.98
    if (price < now && drop > rules.maxDropPercent && !allowed) {
      return {
        action: "ask",
        price: euro(price),
        reason: `${who} would mean a ${drop.toFixed(0)}% drop to ${formatEur(euro(price))}`,
        parked: false,
      }
    }
    return set(price, reason)
  }
}
