import { db } from "@/lib/db"
import { entries, withdrawals, feeConfig, presets, epicOrderSessions, botSettings, googleReceiptAccounts } from "@/lib/db/schema"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { isEpicDeviceAuthClientKey } from "@/lib/epic-clients"
import { DEFAULT_RUB_PER_USD } from "@/lib/playerok-order-utils"
import { normalizeOrderSort } from "@/lib/order-sort"
import { desc, eq } from "drizzle-orm"

const DEFAULT_PRESETS = [
  { name: "800 V-Bucks", cost: "0" },
  { name: "2,400 V-Bucks", cost: "0" },
  { name: "4,500 V-Bucks", cost: "0" },
  { name: "9,000 V-Bucks", cost: "0" },
  { name: "12,500 V-Bucks", cost: "0" },
]

const num = (v: unknown) => Number(v ?? 0)

export async function getLedger() {
  await ensureOrderTrackingSchema()
  // Seed default presets once if the table is empty
  const presetRows = await db.select().from(presets)
  if (presetRows.length === 0) {
    await db.insert(presets).values(DEFAULT_PRESETS)
  }

  const [entryRows, withdrawalRows, feeRows, finalPresets, epicSessionRows, botSettingsRows, receiptAccountRows] = await Promise.all([
    db.select().from(entries).orderBy(desc(entries.createdAt)),
    db.select().from(withdrawals).orderBy(desc(withdrawals.createdAt)),
    db.select().from(feeConfig),
    presetRows.length === 0 ? db.select().from(presets) : Promise.resolve(presetRows),
    db.select({ orderId: epicOrderSessions.orderId, displayName: epicOrderSessions.displayName, accountId: epicOrderSessions.accountId, authLink: epicOrderSessions.authLink, authLinkExpiresAt: epicOrderSessions.authLinkExpiresAt, authUserCode: epicOrderSessions.authUserCode, authDeviceCode: epicOrderSessions.authDeviceCode, refreshToken: epicOrderSessions.refreshToken, accessToken: epicOrderSessions.accessToken, deviceAuthId: epicOrderSessions.deviceAuthId, deviceAuthSecret: epicOrderSessions.deviceAuthSecret, deviceAuthClient: epicOrderSessions.deviceAuthClient, updatedAt: epicOrderSessions.updatedAt, expiresAt: epicOrderSessions.expiresAt }).from(epicOrderSessions),
    db.select({
      botQueueLocked: botSettings.botQueueLocked,
      botLockReason: botSettings.botLockReason,
      botLockErrorImageUrl: botSettings.botLockErrorImageUrl,
      botLockOrderId: botSettings.botLockOrderId,
      nextOrderSort: botSettings.nextOrderSort,
      autoReceiptEnabled: botSettings.autoReceiptEnabled,
      autoGreetingEnabled: botSettings.autoGreetingEnabled,
      gameboostApiKeyHint: botSettings.gameboostApiKeyHint,
      gameboostApiConfigured: botSettings.gameboostApiKeyEnc,
      rubPerUsd: botSettings.rubPerUsd,
      updatedAt: botSettings.updatedAt,
    }).from(botSettings).where(eq(botSettings.id, 1)).limit(1),
    db.select({
      id: googleReceiptAccounts.id,
      email: googleReceiptAccounts.email,
      isActive: googleReceiptAccounts.isActive,
      updatedAt: googleReceiptAccounts.updatedAt,
    }).from(googleReceiptAccounts).orderBy(desc(googleReceiptAccounts.isActive), desc(googleReceiptAccounts.updatedAt)),
  ])
  const botSettingsRow = botSettingsRows[0]
  const activeReceiptAccount = receiptAccountRows.find((a) => a.isActive) ?? receiptAccountRows[0] ?? null

  const feeConfigObj: Record<string, { name: string; percent: number; flat: number }> = {}
  for (const f of feeRows) {
    feeConfigObj[f.key] = { name: f.name, percent: num(f.percent), flat: num(f.flat) }
  }

  return {
    entries: entryRows.map((e) => ({
      id: String(e.id),
      service: e.service,
      platform: e.platform,
      date: e.date,
      earned: num(e.earned),
      feePercent: num(e.feePercent),
      feeAmt: num(e.feeAmt),
      paid: num(e.paid),
      profit: num(e.profit),
      exchangeRate: e.exchangeRate ? num(e.exchangeRate) : undefined,
      originalCurrency: e.originalCurrency || undefined,
      orderStatus: e.orderStatus || undefined,
      u7buyOrderId: e.externalOrderId || e.u7buyOrderId || undefined,
      externalOrderId: e.externalOrderId || undefined,
      source: e.source || undefined,
      buyerUsername: e.buyerUsername || undefined,
      buyerExternalId: e.buyerExternalId || undefined,
      chatId: e.chatId || undefined,
      waitingSince: e.waitingSince || undefined,
      vbucksBefore: e.vbucksBefore ?? undefined,
      vbucksAfter: e.vbucksAfter ?? undefined,
      epicUsername: e.epicUsername || undefined,
      vbucksAmount: e.vbucksAmount ?? undefined,
      packCombination: Array.isArray(e.packCombination) ? e.packCombination : undefined,
      cardLast4: e.cardLast4 || undefined,
      gameLoginLink: e.gameLoginLink || undefined,
      proofImageUrl: e.proofImageUrl || undefined,
      receiptImageUrl: e.receiptImageUrl || undefined,
      errorImageUrl: e.errorImageUrl || undefined,
      errorReason: e.errorReason || undefined,
      playerokMessageSent: Boolean(e.playerokMessageSent),
      greetingMessageSent: Boolean(e.greetingMessageSent),
      playerokDealCompleted: Boolean(e.playerokDealCompleted),
      playerokDeliveryError: e.playerokDeliveryError || undefined,
      orderAmount: num(e.orderAmount),
      orderCost: num(e.orderCost),
      orderFee: num(e.orderFee),
      boostRub: num(e.boostRub) || undefined,
      boostFee: num(e.boostFee) || undefined,
    })),
    withdrawals: withdrawalRows.map((w) => ({
      id: String(w.id),
      platform: w.platform,
      date: w.date,
      amount: num(w.amount),
      fee: num(w.fee),
    })),
    feeConfig: feeConfigObj,
    epicSessions: epicSessionRows.map((session) => ({
      orderId: String(session.orderId),
      displayName: session.displayName || "Epic account",
      accountId: session.accountId || undefined,
      authLink: session.authLink || undefined,
      authLinkExpiresAt: session.authLinkExpiresAt?.toISOString(),
      authUserCode: session.authUserCode || undefined,
      refreshTokenStored: Boolean(session.refreshToken),
      accessTokenStored: Boolean(session.accessToken),
      deviceAuthStored: Boolean(session.deviceAuthId && session.deviceAuthSecret && session.accountId),
      persistentDeviceAuth: Boolean(
        session.deviceAuthId &&
          session.deviceAuthSecret &&
          session.accountId &&
          isEpicDeviceAuthClientKey(session.deviceAuthClient),
      ),
      authDeviceCodeStored: Boolean(session.authDeviceCode),
      tokenUpdatedAt: session.updatedAt?.toISOString(),
      tokenExpiresAt: session.expiresAt?.toISOString(),
    })),
    servicePresets: finalPresets.map((p) => ({
      id: String(p.id),
      name: p.name,
      cost: num(p.cost),
    })),
    botQueue: {
      locked: Boolean(botSettingsRow?.botQueueLocked),
      reason: botSettingsRow?.botLockReason ?? null,
      errorImageUrl: botSettingsRow?.botLockErrorImageUrl ?? null,
      orderId: botSettingsRow?.botLockOrderId != null ? String(botSettingsRow.botLockOrderId) : null,
      updatedAt: botSettingsRow?.updatedAt?.toISOString() ?? null,
    },
    settings: (() => {
      const hasDbGbKey = Boolean(botSettingsRow?.gameboostApiConfigured?.trim())
      const hasEnvGbKey = Boolean(process.env.GAMEBOOST_API_KEY?.trim())
      return {
        nextOrderSort: normalizeOrderSort(botSettingsRow?.nextOrderSort),
        autoReceiptEnabled: botSettingsRow?.autoReceiptEnabled ?? true,
        autoGreetingEnabled: botSettingsRow?.autoGreetingEnabled ?? true,
        activeReceiptEmail: activeReceiptAccount?.email ?? null,
        receiptAccounts: receiptAccountRows.map((a) => ({
          id: String(a.id),
          email: a.email,
          isActive: Boolean(a.isActive),
          updatedAt: a.updatedAt?.toISOString(),
        })),
        rubPerUsd: num(botSettingsRow?.rubPerUsd) || DEFAULT_RUB_PER_USD,
        gameboostApiConfigured: hasDbGbKey || hasEnvGbKey,
        gameboostApiSource: (hasDbGbKey ? "settings" : hasEnvGbKey ? "env" : null) as "settings" | "env" | null,
        gameboostApiKeyHint: hasDbGbKey
          ? (botSettingsRow?.gameboostApiKeyHint ?? null)
          : hasEnvGbKey
            ? "Environment variable"
            : null,
      }
    })(),
  }
}
