import crypto from "node:crypto"

export const INTERNAL_HEADER = "x-ledger-internal"

// A random key that exists only in this server process's memory. It is never sent anywhere, so only
// the Ledger's own code can make a request that carries it. Shared through globalThis because Next.js
// can load this module more than once.
const holder = globalThis as unknown as { __ledgerInternalKey?: string }
export const internalKey = (holder.__ledgerInternalKey ??= crypto.randomBytes(32).toString("hex"))

/** True only for calls the Ledger makes to its own routes in-process. */
export function isInternalRequest(request: Request): boolean {
  const given = request.headers.get(INTERNAL_HEADER)
  if (!given || given.length !== internalKey.length) return false
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(internalKey))
}
