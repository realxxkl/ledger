import { pool } from "@/lib/db"

let botSchemaSetup: Promise<void> | null = null

export async function ensureBotSchema() {
  if (!botSchemaSetup) {
    botSchemaSetup = pool.query(`
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS epic_username text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS vbucks_amount integer;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS pack_combination jsonb;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS card_last4 text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS game_login_link text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS proof_image_url text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS error_image_url text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS error_reason text;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS playerok_message_sent boolean NOT NULL DEFAULT false;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS playerok_auth_message_sent boolean NOT NULL DEFAULT false;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS greeting_message_sent boolean NOT NULL DEFAULT false;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS playerok_deal_completed boolean NOT NULL DEFAULT false;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS playerok_delivery_error text;
      CREATE INDEX IF NOT EXISTS entries_bot_queue_idx
        ON entries (created_at ASC, id ASC)
        WHERE order_status = 'READY_FOR_TOPUP';
      CREATE TABLE IF NOT EXISTS bot_settings (
        id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        bot_queue_locked boolean NOT NULL DEFAULT false,
        bot_lock_reason text,
        bot_lock_error_image_url text,
        bot_lock_order_id integer,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS bot_lock_error_image_url text;
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS bot_lock_order_id integer;
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS next_order_sort text NOT NULL DEFAULT 'newest';
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS auto_receipt_enabled boolean NOT NULL DEFAULT true;
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS auto_greeting_enabled boolean NOT NULL DEFAULT true;
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS gameboost_api_key_enc text;
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS gameboost_api_key_hint text;
      ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS rub_per_usd numeric(12, 4);
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS boost_rub numeric;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS boost_fee numeric;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS boost_checked_at timestamptz;
      ALTER TABLE entries ADD COLUMN IF NOT EXISTS boost_tries integer NOT NULL DEFAULT 0;
      INSERT INTO bot_settings (id, bot_queue_locked)
      VALUES (1, false)
      ON CONFLICT (id) DO NOTHING;
      CREATE TABLE IF NOT EXISTS google_receipt_accounts (
        id serial PRIMARY KEY,
        email text NOT NULL UNIQUE,
        app_password_enc text NOT NULL,
        is_active boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS claimed_google_receipts (
        id serial PRIMARY KEY,
        account_email text NOT NULL,
        receipt_key text NOT NULL,
        imap_uid text,
        message_id text,
        order_id integer REFERENCES entries(id) ON DELETE SET NULL,
        subject text,
        receipt_date text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS claimed_google_receipts_account_key_unique
        ON claimed_google_receipts (account_email, receipt_key);
      CREATE TABLE IF NOT EXISTS bot_media (
        id text PRIMARY KEY,
        order_id integer REFERENCES entries(id) ON DELETE SET NULL,
        kind text NOT NULL,
        mime_type text NOT NULL,
        data bytea NOT NULL,
        size_bytes integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `).then(() => undefined).catch((error: unknown) => {
      botSchemaSetup = null
      throw error
    })
  }
  await botSchemaSetup
}
