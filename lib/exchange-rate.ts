import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureBotSchema } from "@/lib/db/ensure-bot-schema"
import { botSettings } from "@/lib/db/schema"
import { DEFAULT_RUB_PER_USD } from "@/lib/playerok-order-utils"

/** Rubles per dollar from Settings. Each order keeps the rate it came in with. */
export async function getRubPerUsd(): Promise<number> {
  await ensureBotSchema()
  const rows = await db.select({ rate: botSettings.rubPerUsd }).from(botSettings).where(eq(botSettings.id, 1)).limit(1)
  const rate = Number(rows[0]?.rate)
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_RUB_PER_USD
}
