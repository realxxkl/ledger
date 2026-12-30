/** From this offer price on, a boost costs this much. */
export type BoostStep = { min: number; price: number }

/** Playerok's V-Bucks prices on 30 December 2026, used until the live ones have been read. */
export const VBUCKS_BOOST_STEPS: BoostStep[] = [
  { min: 90, price: 9 },
  { min: 200, price: 15 },
  { min: 500, price: 19 },
  { min: 1000, price: 25 },
  { min: 2500, price: 37 },
  { min: 5000, price: 49 },
  { min: 10000, price: 99 },
]

export const PLAYEROK_CUT = 0.1

const stepIndex = (steps: BoostStep[], price: number) => steps.findLastIndex((step) => price >= step.min)
export const boostPriceAt = (steps: BoostStep[], price: number) => steps[stepIndex(steps, price)]?.price ?? 0

/**
 * Just over a step the dearer boost eats more than the higher price brings in: 5,000 leaves less than 4,999.
 * Gives the better price below the step, or null when the price is fine.
 */
export function betterBoostPrice(steps: BoostStep[], price: number, cut = PLAYEROK_CUT) {
  const at = stepIndex(steps, price)
  if (at < 1) return null
  const lower = steps[at].min - 1
  const keeps = (value: number) => value * (1 - cut) - boostPriceAt(steps, value)
  const saves = keeps(lower) - keeps(price)
  return saves >= 0 ? { price: lower, saves } : null
}

/** Exchange rate and the Ledger's own fee on Playerok orders, in percent of the payout. */
export type OfferMoney = { rate: number; feePercent: number }

const cents = (value: number) => Math.round(value * 100) / 100

/** What one sale earns in dollars, counted exactly as the order will be. Without a cost it is only what is left after fees. */
export function offerProfit(money: OfferMoney, offer: { price: number; cut: number | null; boostRub: number; cost: number | null }) {
  const payout = cents((offer.price * (1 - (offer.cut ?? PLAYEROK_CUT))) / money.rate)
  const fee = cents((payout * money.feePercent) / 100)
  const boost = cents(offer.boostRub / money.rate)
  return { payout, fee, boost, cost: offer.cost, profit: cents(payout - fee - boost - (offer.cost ?? 0)) }
}
