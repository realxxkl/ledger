import crypto from "node:crypto"
import type { NextRequest } from "next/server"
import { pool } from "@/lib/db"
import { ensureBotSchema } from "@/lib/db/ensure-bot-schema"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"

export type Platform = "playerok" | "u7buy" | "gameboost"
export type JobMode = "login" | "link"
export type JobStatus =
  | "queued" // waiting for the PC (login) or for the link to be sent (link)
  | "active" // the PC is working on it
  | "waiting" // waiting for the buyer
  | "captcha" // needs a person
  | "expired" // approval link expired, waiting for the buyer to reply
  | "done"
  | "failed"
  | "cancelled"

export type AuthJob = {
  id: number
  entry_id: number
  platform: Platform
  mode: JobMode
  status: JobStatus
  detail: string | null
  pc_state: string | null
  sleeping: boolean
  attempts: number
  link_sent_at: Date | null
  /** Added by hand, so it runs even while auto-auth is off. */
  manual: boolean
  created_at: Date
  updated_at: Date
}

export type JobWithOrder = AuthJob & {
  service: string
  order_status: string | null
  external_order_id: string | null
  buyer_username: string | null
  chat_id: string | null
  vbucks_amount: number | null
}

export type PlatformPollStatus = {
  ok: boolean
  error?: string | null
  note?: string | null
  at: number
  fullAt?: number
}

export type WorkerState = {
  token_hash: string | null
  paired_at: Date | null
  last_seen_at: Date | null
  enabled: boolean
  enabled_at: Date | null
  link_send_enabled: boolean
  link_message_en: string
  link_message_ru: string
  last_poll_at: Date | null
  poll_status: Partial<Record<Platform, PlatformPollStatus>>
  watch_until: Date | null
  watch_job_id: number | null
}

export const DEFAULT_LINK_MESSAGE_EN =
  'Hi! To receive your V-Bucks, open this link, sign in to Epic Games and press Confirm: {link}\nPlease check that it opens on epicgames.com. This gives us access to your account to deliver your order. The link expires soon, so reply "new link" if it stops working.'
export const DEFAULT_LINK_MESSAGE_RU =
  "Здравствуйте! Чтобы получить V-Bucks, откройте ссылку, войдите в Epic Games и нажмите «Подтвердить»: {link}\nПроверьте, что ссылка открывается на epicgames.com. Это даёт нам доступ к вашему аккаунту для выполнения заказа. Ссылка скоро истечёт — если она перестанет работать, напишите «новая ссылка»."

let setup: Promise<void> | null = null

export async function ensureWorkerSchema() {
  if (!setup) {
    setup = (async () => {
      await ensureOrderTrackingSchema()
      await ensureBotSchema()
      await pool.query(`
        CREATE TABLE IF NOT EXISTS worker_state (
          id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          token_hash text,
          paired_at timestamptz,
          last_seen_at timestamptz,
          enabled boolean NOT NULL DEFAULT false,
          enabled_at timestamptz,
          link_send_enabled boolean NOT NULL DEFAULT false,
          link_message_en text,
          link_message_ru text,
          last_poll_at timestamptz,
          poll_lease_until timestamptz,
          poll_status jsonb NOT NULL DEFAULT '{}'::jsonb,
          watch_until timestamptz,
          watch_job_id integer
        );
        INSERT INTO worker_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
        CREATE TABLE IF NOT EXISTS auth_jobs (
          id serial PRIMARY KEY,
          entry_id integer NOT NULL UNIQUE REFERENCES entries(id) ON DELETE CASCADE,
          platform text NOT NULL,
          mode text NOT NULL,
          status text NOT NULL DEFAULT 'queued',
          detail text,
          pc_state text,
          sleeping boolean NOT NULL DEFAULT false,
          attempts integer NOT NULL DEFAULT 0,
          link_sent_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        ALTER TABLE auth_jobs ADD COLUMN IF NOT EXISTS manual boolean NOT NULL DEFAULT false;
        CREATE INDEX IF NOT EXISTS auth_jobs_status_idx ON auth_jobs (status, mode);
        CREATE TABLE IF NOT EXISTS live_frames (
          job_id integer PRIMARY KEY REFERENCES auth_jobs(id) ON DELETE CASCADE,
          image bytea NOT NULL,
          seq bigint NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS live_inputs (
          id bigserial PRIMARY KEY,
          job_id integer NOT NULL REFERENCES auth_jobs(id) ON DELETE CASCADE,
          event jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        );
      `)
    })().catch((error: unknown) => {
      setup = null
      throw error
    })
  }
  await setup
}

export async function getWorkerState(): Promise<WorkerState> {
  const { rows } = await pool.query("SELECT * FROM worker_state WHERE id = 1")
  const row = rows[0]
  return {
    ...row,
    poll_status: row.poll_status ?? {},
    link_message_en: row.link_message_en || DEFAULT_LINK_MESSAGE_EN,
    link_message_ru: row.link_message_ru || DEFAULT_LINK_MESSAGE_RU,
  }
}

const JOB_SELECT = `
  SELECT j.*, e.service, e.order_status, e.external_order_id, e.buyer_username, e.chat_id, e.vbucks_amount
  FROM auth_jobs j JOIN entries e ON e.id = j.entry_id`

export async function selectJobs(where: string, params: unknown[] = []): Promise<JobWithOrder[]> {
  const { rows } = await pool.query(`${JOB_SELECT} ${where}`, params)
  return rows as JobWithOrder[]
}

export async function setJob(
  id: number,
  patch: Partial<Pick<AuthJob, "status" | "detail" | "mode" | "pc_state" | "sleeping" | "attempts" | "link_sent_at">>,
) {
  const keys = Object.keys(patch) as Array<keyof typeof patch>
  if (keys.length === 0) return
  const sets = keys.map((key, i) => `${key} = $${i + 2}`).join(", ")
  await pool.query(`UPDATE auth_jobs SET ${sets}, updated_at = now() WHERE id = $1`, [
    id,
    ...keys.map((key) => patch[key]),
  ])
}

export async function hasOpenManualJobs(): Promise<boolean> {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM auth_jobs WHERE manual AND status IN ('queued', 'active', 'waiting', 'captcha', 'expired') LIMIT 1",
  )
  return Boolean(rowCount)
}

function hashToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex")
}

/** Creates a new PC key and invalidates the previous one. The key itself is never stored. */
export async function pairWorker(): Promise<string> {
  const token = `lw_${crypto.randomBytes(32).toString("base64url")}`
  await pool.query(
    "UPDATE worker_state SET token_hash = $1, paired_at = now(), last_seen_at = NULL WHERE id = 1",
    [hashToken(token)],
  )
  return token
}

export async function authorizeWorker(request: NextRequest): Promise<boolean> {
  const token = request.headers.get("authorization")?.match(/^Bearer (lw_[\w-]{20,})$/)?.[1]
  if (!token) return false
  await ensureWorkerSchema()
  const { rows } = await pool.query("SELECT token_hash FROM worker_state WHERE id = 1")
  const expected = rows[0]?.token_hash as string | null
  if (!expected) return false
  return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(hashToken(token), "hex"))
}
