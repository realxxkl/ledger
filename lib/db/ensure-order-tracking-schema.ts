import { pool } from "@/lib/db"
import { ensureBotSchema } from "@/lib/db/ensure-bot-schema"

let schemaSetup: Promise<void> | null = null

export async function ensureOrderTrackingSchema() {
  if (!schemaSetup) {
    schemaSetup = pool.query(`
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS external_order_id text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS source text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS buyer_username text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS buyer_external_id text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS chat_id text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS waiting_since text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS vbucks_before integer;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS vbucks_after integer;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS receipt_image_url text;
      CREATE UNIQUE INDEX IF NOT EXISTS entries_external_order_id_unique ON entries (external_order_id);
      CREATE TABLE IF NOT EXISTS playerok_session (
        id serial PRIMARY KEY,
        cookies text NOT NULL,
        orders_query text,
        orders_variables text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE playerok_session ADD COLUMN IF NOT EXISTS orders_query text;
      ALTER TABLE playerok_session ADD COLUMN IF NOT EXISTS orders_variables text;
      ALTER TABLE playerok_session ADD COLUMN IF NOT EXISTS user_agent text;
      ALTER TABLE playerok_session ADD COLUMN IF NOT EXISTS auth_cookies text;
      CREATE TABLE IF NOT EXISTS u7buy_session (
        id serial PRIMARY KEY,
        access_token text NOT NULL,
        refresh_token text,
        cookies text,
        client_id text NOT NULL DEFAULT '94f670c954182e9c30535fa9cad35983',
        seller_id text,
        seller_chat_uid text,
        talkjs_token text,
        talkjs_token_exp numeric,
        user_agent text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS gameboost_session (
        id serial PRIMARY KEY,
        cookies text NOT NULL,
        inertia_version text,
        seller_id text,
        seller_username text,
        seller_chat_uid text,
        talkjs_token text,
        talkjs_token_exp numeric,
        eur_to_usd_rate numeric,
        user_agent text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE epic_order_sessions ADD COLUMN IF NOT EXISTS device_auth_id text;
      ALTER TABLE epic_order_sessions ADD COLUMN IF NOT EXISTS device_auth_secret text;
      ALTER TABLE epic_order_sessions ADD COLUMN IF NOT EXISTS token_client text;
      ALTER TABLE epic_order_sessions ADD COLUMN IF NOT EXISTS device_auth_client text;
      ALTER TABLE epic_order_sessions ADD COLUMN IF NOT EXISTS auth_device_code text;
      UPDATE entries
      SET waiting_since = date
      WHERE waiting_since IS NULL
        AND (u7buy_order_id IS NOT NULL OR external_order_id IS NOT NULL);
    `).then(() => undefined).catch((error: unknown) => {
      schemaSetup = null
      throw error
    })
  }
  await schemaSetup
  await ensureBotSchema()
}
