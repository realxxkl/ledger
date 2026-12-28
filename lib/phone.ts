import crypto from "node:crypto"
import type { NextRequest } from "next/server"
import { pool } from "@/lib/db"

/** A request nobody answered by now is dropped, so the phone never takes a late, unexpected screenshot. */
export const SHOT_TTL_SECONDS = 20
/** The phone checks in every few seconds while it is switched on. */
const ONLINE_SECONDS = 20
const POLL_IDLE_MS = 6000
const POLL_FAST_MS = 1200
const PAIR_MINUTES = 10
const PAIR_MAX_TRIES = 10
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"

let setup: Promise<void> | null = null

export async function ensurePhoneSchema() {
  if (!setup) {
    setup = pool
      .query(`
        CREATE TABLE IF NOT EXISTS phone_state (
          id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          token_hash text,
          name text,
          last_seen_at timestamptz,
          fast_until timestamptz,
          pair_hash text,
          pair_expires_at timestamptz,
          pair_tries integer NOT NULL DEFAULT 0
        );
        INSERT INTO phone_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
        CREATE TABLE IF NOT EXISTS phone_shots (
          id uuid PRIMARY KEY,
          status text NOT NULL DEFAULT 'waiting',
          error text,
          image bytea,
          created_at timestamptz NOT NULL DEFAULT now()
        );
      `)
      .then(() => undefined)
      .catch((error: unknown) => {
        setup = null
        throw error
      })
  }
  await setup
}

const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex")

export async function phoneStatus() {
  const { rows } = await pool.query(
    `SELECT token_hash IS NOT NULL AS paired, name,
            COALESCE(last_seen_at > now() - make_interval(secs => $1), false) AS online
       FROM phone_state WHERE id = 1`,
    [ONLINE_SECONDS],
  )
  return rows[0] as { paired: boolean; name: string | null; online: boolean }
}

/** While a completion window is open the phone checks more often, so a screenshot starts quickly. */
export async function keepPhoneReady() {
  await pool.query("UPDATE phone_state SET fast_until = now() + interval '12 seconds' WHERE id = 1")
}

/** One-time code for connecting the app. Only its hash is stored. */
export async function createPairCode(): Promise<string> {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("")
  await pool.query(
    "UPDATE phone_state SET pair_hash = $1, pair_expires_at = now() + make_interval(mins => $2), pair_tries = 0 WHERE id = 1",
    [hash(code), PAIR_MINUTES],
  )
  return code
}

export async function redeemPairCode(rawCode: string, name: string): Promise<string | null> {
  const code = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, "")
  // Counted before comparing, so guesses cannot run in parallel past the limit.
  const { rowCount } = await pool.query(
    `UPDATE phone_state SET pair_tries = pair_tries + 1
      WHERE id = 1 AND pair_hash IS NOT NULL AND pair_expires_at > now() AND pair_tries < $1`,
    [PAIR_MAX_TRIES],
  )
  if (!rowCount || code.length !== 8) return null
  const token = `lp_${crypto.randomBytes(32).toString("base64url")}`
  const redeemed = await pool.query(
    `UPDATE phone_state SET token_hash = $1, name = $2, pair_hash = NULL, pair_expires_at = NULL, last_seen_at = NULL
      WHERE id = 1 AND pair_hash = $3 AND pair_expires_at > now()`,
    [hash(token), name.slice(0, 60) || "Android phone", hash(code)],
  )
  return redeemed.rowCount ? token : null
}

export async function unpairPhone() {
  await pool.query("UPDATE phone_state SET token_hash = NULL, name = NULL, last_seen_at = NULL, pair_hash = NULL WHERE id = 1")
  await pool.query("DELETE FROM phone_shots")
}

export async function authorizePhone(request: NextRequest): Promise<boolean> {
  const token = request.headers.get("authorization")?.match(/^Bearer (lp_[\w-]{20,})$/)?.[1]
  if (!token) return false
  await ensurePhoneSchema()
  const { rows } = await pool.query("SELECT token_hash FROM phone_state WHERE id = 1")
  const expected = rows[0]?.token_hash as string | null
  if (!expected) return false
  return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(hash(token), "hex"))
}

export async function requestShot(): Promise<string> {
  const id = crypto.randomUUID()
  await pool.query("DELETE FROM phone_shots WHERE status = 'waiting' OR created_at < now() - interval '5 minutes'")
  await pool.query("INSERT INTO phone_shots (id) VALUES ($1)", [id])
  return id
}

/** Called by the phone. Hands out a waiting request once and says when to check again. */
export async function phoneCheckIn(on: boolean): Promise<{ shot: string | null; next: number }> {
  if (!on) {
    await pool.query("UPDATE phone_state SET last_seen_at = NULL WHERE id = 1")
    return { shot: null, next: POLL_IDLE_MS }
  }
  const { rows } = await pool.query(
    `UPDATE phone_state SET last_seen_at = now() WHERE id = 1 RETURNING COALESCE(fast_until > now(), false) AS fast`,
  )
  const shot = await pool.query(
    `UPDATE phone_shots SET status = 'taking'
      WHERE status = 'waiting' AND created_at > now() - make_interval(secs => $1) RETURNING id`,
    [SHOT_TTL_SECONDS],
  )
  return { shot: shot.rows[0]?.id ?? null, next: rows[0]?.fast ? POLL_FAST_MS : POLL_IDLE_MS }
}

export async function finishShot(id: string, result: { image: Buffer } | { error: string }): Promise<boolean> {
  const done = await pool.query(
    `UPDATE phone_shots SET status = $2, image = $3, error = $4
      WHERE id = $1 AND status = 'taking' AND created_at > now() - interval '2 minutes'`,
    "image" in result ? [id, "done", result.image, null] : [id, "failed", null, result.error.slice(0, 200)],
  )
  return Boolean(done.rowCount)
}

export async function shotStatus(id: string) {
  const { rows } = await pool.query("SELECT status, error FROM phone_shots WHERE id = $1", [id])
  return (rows[0] ?? null) as { status: "waiting" | "taking" | "done" | "failed"; error: string | null } | null
}

/** The picture is only passed through here; the order keeps its own copy once it is completed. */
export async function takeShotImage(id: string): Promise<Buffer | null> {
  const { rows } = await pool.query("DELETE FROM phone_shots WHERE id = $1 AND status = 'done' RETURNING image", [id])
  return rows[0]?.image ?? null
}
