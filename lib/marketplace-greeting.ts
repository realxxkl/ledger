import { and, eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { botSettings, entries } from "@/lib/db/schema"
import { isFulfilledOrCompletedStatus } from "@/lib/bot-status"
import {
  fetchGameboostV2CurrencyOrderMessages,
  getGameboostApiKey,
  sendGameboostV2CurrencyOrderMessage,
  type GameboostV2Message,
} from "@/lib/gameboost-api"
import {
  decodeJwtPayload,
  getLatestGameboostSession,
  isGameboostTalkjsTokenUsable,
  type GameboostSessionRecord,
} from "@/lib/gameboost-session"
import {
  fetchGameboostTalkjsMessages,
  sendGameboostTalkjsTextMessage,
} from "@/lib/gameboost-talkjs"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"
import {
  getLatestU7buySession,
  isTalkjsTokenUsable,
  type U7buySessionRecord,
} from "@/lib/u7buy-session"
import {
  fetchU7buyTalkjsMessages,
  resolveU7buyConversationId,
  sendU7buyTalkjsTextMessage,
  type TalkjsMessage,
} from "@/lib/u7buy-talkjs"

export const MARKETPLACE_GREETING_MESSAGE =
  "Hey there, thank you so much for your purchase 👋😊"

const MAX_AUTO_GREETING_ORDER_AGE_MS = 48 * 60 * 60 * 1000

const KNOWN_SELLER_BOT_PREFIXES = [
  "hey there, thank you so much for your purchase",
  "your top-up is currently being processed",
  "done ✅",
  "готово ✅",
  "мы зашли в ваш аккаунт",
  "укажите данные от аккаунта",
  "неверный пароль",
  "неверная почта",
  "неверный код",
  "seems like that code has expired",
  "мы отправили код",
  "нужен код",
  "пожалуйста, отправьте код",
]

export function isKnownSellerMessageText(text?: string | null): boolean {
  if (!text || typeof text !== "string") return false
  const clean = text.trim().toLowerCase()
  if (!clean) return false
  return KNOWN_SELLER_BOT_PREFIXES.some((prefix) => clean.startsWith(prefix))
}

export function isRecentActiveOrderTimestamp(
  waitingSince?: string | null,
  date?: string | null,
  nowMs = Date.now(),
): boolean {
  if (waitingSince && typeof waitingSince === "string" && waitingSince.trim()) {
    const trimmed = waitingSince.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const ts = Date.parse(`${trimmed}T00:00:00Z`)
      return !Number.isNaN(ts) && nowMs - ts <= MAX_AUTO_GREETING_ORDER_AGE_MS
    }
    const ts = Date.parse(trimmed)
    if (!Number.isNaN(ts)) {
      return nowMs - ts <= MAX_AUTO_GREETING_ORDER_AGE_MS
    }
  }
  if (date && typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const ts = Date.parse(`${date.trim()}T00:00:00Z`)
    return !Number.isNaN(ts) && nowMs - ts <= MAX_AUTO_GREETING_ORDER_AGE_MS
  }
  return false
}

export function isOrderActiveForAutoGreeting(
  orderStatus?: string | null,
  flags?: {
    greetingMessageSent?: boolean | null
    playerokAuthMessageSent?: boolean | null
    playerokMessageSent?: boolean | null
    playerokDealCompleted?: boolean | null
  },
): boolean {
  if (
    flags?.greetingMessageSent ||
    flags?.playerokAuthMessageSent ||
    flags?.playerokMessageSent ||
    flags?.playerokDealCompleted
  ) {
    return false
  }
  const normalized = (orderStatus ?? "").trim().toLowerCase()
  if (!normalized) return true
  if (isFulfilledOrCompletedStatus(orderStatus)) return false
  if (/refund|cancel|void|closed|delivered|completed/.test(normalized)) return false
  return true
}

function normalizeTalkjsUidVariants(uid?: string | null): string[] {
  if (!uid || typeof uid !== "string") return []
  const trimmed = uid.trim()
  if (!trimmed) return []
  const stripped = trimmed.replace(/^u7buy_/i, "")
  return stripped !== trimmed ? [trimmed, stripped] : [trimmed]
}

export function hasSellerMessageInTalkjsHistory(
  messages: TalkjsMessage[],
  sellerUids: Array<string | null | undefined>,
): boolean {
  const sellerSet = new Set<string>()
  for (const uid of sellerUids) {
    for (const v of normalizeTalkjsUidVariants(uid)) {
      sellerSet.add(v)
    }
  }

  for (const m of messages) {
    if (isKnownSellerMessageText(m.plaintext)) {
      return true
    }
    const msgType = (m.type || "UserMessage").trim()
    if (msgType === "SystemMessage") continue
    const senderVariants = normalizeTalkjsUidVariants(m.senderId)
    if (senderVariants.some((v) => sellerSet.has(v))) {
      return true
    }
  }
  return false
}

export function hasSellerMessageInGameboostV2History(
  messages: GameboostV2Message[],
  opts?: { sellerId?: string | null; buyerId?: string | null },
): boolean {
  const sellerId = opts?.sellerId ? String(opts.sellerId).trim() : ""
  const buyerId = opts?.buyerId ? String(opts.buyerId).trim() : ""

  for (const m of messages) {
    const text =
      (typeof m.text === "string" && m.text) ||
      (typeof m.message === "string" && m.message) ||
      (typeof m.body === "string" && m.body) ||
      (typeof m.content === "string" && m.content) ||
      ""
    if (isKnownSellerMessageText(text)) return true
    if (m.is_system) continue
    if (m.is_seller === true) return true
    const role = (m.role || m.user?.role || m.sender?.role || m.sender_type || "")
      .toString()
      .trim()
      .toLowerCase()
    if (role === "seller" || role === "vendor") return true

    const msgSenderId =
      m.sender_id ?? m.user_id ?? m.sender?.id ?? m.user?.id ?? null
    const cleanSenderId =
      msgSenderId !== null && msgSenderId !== undefined ? String(msgSenderId).trim() : ""
    if (cleanSenderId) {
      if (sellerId && cleanSenderId === sellerId) return true
      if (buyerId && cleanSenderId !== buyerId && role !== "system") return true
    }
  }
  return false
}

export async function isAutoGreetingEnabled(): Promise<boolean> {
  await ensureOrderTrackingSchema()
  const rows = await db
    .select({ autoGreetingEnabled: botSettings.autoGreetingEnabled })
    .from(botSettings)
    .where(eq(botSettings.id, 1))
    .limit(1)
  return rows[0]?.autoGreetingEnabled ?? true
}

async function claimGreetingSlot(entryId: number): Promise<boolean> {
  const claimed = await db
    .update(entries)
    .set({ greetingMessageSent: true })
    .where(
      and(
        eq(entries.id, entryId),
        eq(entries.greetingMessageSent, false),
        eq(entries.playerokAuthMessageSent, false),
        eq(entries.playerokMessageSent, false),
        eq(entries.playerokDealCompleted, false),
      ),
    )
    .returning({ id: entries.id })
  return claimed.length > 0
}

async function rollbackGreetingSlot(entryId: number): Promise<void> {
  await db
    .update(entries)
    .set({ greetingMessageSent: false })
    .where(eq(entries.id, entryId))
    .catch(() => {})
}

export type AutoGreetingResult = {
  attempted: boolean
  sent: boolean
  alreadySent: boolean
  skippedReason?: string
  error?: string
}

export async function maybeSendU7buyGreeting(params: {
  entryId: number
  orderId: string
  orderNo?: string | null
  productName?: string | null
  buyerExternalId?: string | null
  chatId?: string | null
  orderStatus?: string | null
  waitingSince?: string | null
  date?: string | null
  statusCode?: number | null
  greetingMessageSent?: boolean | null
  playerokAuthMessageSent?: boolean | null
  playerokMessageSent?: boolean | null
  playerokDealCompleted?: boolean | null
  session?: U7buySessionRecord | null
  autoGreetingEnabled?: boolean
}): Promise<AutoGreetingResult> {
  if (params.autoGreetingEnabled === false) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "disabled" }
  }
  if (params.statusCode === 0 || params.statusCode === 1 || params.statusCode === 6) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "inactive_status_code" }
  }
  if (
    !isOrderActiveForAutoGreeting(params.orderStatus, {
      greetingMessageSent: params.greetingMessageSent,
      playerokAuthMessageSent: params.playerokAuthMessageSent,
      playerokMessageSent: params.playerokMessageSent,
      playerokDealCompleted: params.playerokDealCompleted,
    })
  ) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "not_active_or_already_handled" }
  }
  if (!isRecentActiveOrderTimestamp(params.waitingSince, params.date)) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "not_recent" }
  }

  const enabled =
    params.autoGreetingEnabled !== undefined
      ? params.autoGreetingEnabled
      : await isAutoGreetingEnabled()
  if (!enabled) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "disabled" }
  }

  const claimed = await claimGreetingSlot(params.entryId)
  if (!claimed) {
    return { attempted: false, sent: false, alreadySent: true, skippedReason: "already_claimed" }
  }

  try {
    const u7Session = params.session !== undefined ? params.session : await getLatestU7buySession()
    if (!u7Session || !isTalkjsTokenUsable(u7Session)) {
      await rollbackGreetingSlot(params.entryId)
      return { attempted: false, sent: false, alreadySent: false, skippedReason: "no_usable_talkjs_session" }
    }

    let convId = sanitizePlatformChatId(params.chatId)
    if (!convId && params.buyerExternalId) {
      const resolved = await resolveU7buyConversationId(u7Session, {
        orderId: params.orderId,
        orderNo: params.orderNo,
        productName: params.productName,
        buyerMemberId: params.buyerExternalId,
      })
      if (resolved.ok) {
        convId = sanitizePlatformChatId(resolved.conversationId)
        if (convId) {
          await db.update(entries).set({ chatId: convId }).where(eq(entries.id, params.entryId)).catch(() => {})
        }
      }
    }

    if (!convId) {
      await rollbackGreetingSlot(params.entryId)
      return { attempted: false, sent: false, alreadySent: false, skippedReason: "no_chat_id" }
    }

    const sellerSub = decodeJwtPayload(u7Session.talkjsToken)?.sub ?? null
    const history = await fetchU7buyTalkjsMessages(u7Session.talkjsToken!, convId, {
      sellerChatUid: u7Session.sellerChatUid,
    })
    if (
      hasSellerMessageInTalkjsHistory(history, [
        u7Session.sellerChatUid,
        u7Session.sellerId ? `u7buy_${u7Session.sellerId}` : null,
        u7Session.sellerId,
        sellerSub,
      ])
    ) {
      // Keep greetingMessageSent=true because the seller already messaged in chat.
      return { attempted: true, sent: false, alreadySent: true, skippedReason: "seller_already_messaged" }
    }

    const sendRes = await sendU7buyTalkjsTextMessage(
      u7Session.talkjsToken!,
      convId,
      MARKETPLACE_GREETING_MESSAGE,
      { sellerChatUid: u7Session.sellerChatUid },
    )
    if (!sendRes.ok) {
      await rollbackGreetingSlot(params.entryId)
      return { attempted: true, sent: false, alreadySent: false, error: sendRes.error }
    }

    return { attempted: true, sent: true, alreadySent: false }
  } catch (err) {
    await rollbackGreetingSlot(params.entryId)
    return {
      attempted: true,
      sent: false,
      alreadySent: false,
      error: err instanceof Error ? err.message : "Failed to send U7BUY auto-greeting",
    }
  }
}

export async function maybeSendGameboostGreeting(params: {
  entryId: number
  numericOrderId: string
  chatId?: string | null
  orderStatus?: string | null
  statusRaw?: string | null
  waitingSince?: string | null
  date?: string | null
  buyerExternalId?: string | null
  sellerId?: string | null
  greetingMessageSent?: boolean | null
  playerokAuthMessageSent?: boolean | null
  playerokMessageSent?: boolean | null
  playerokDealCompleted?: boolean | null
  gbSession?: GameboostSessionRecord | null
  apiKey?: string | null
  autoGreetingEnabled?: boolean
}): Promise<AutoGreetingResult> {
  if (params.autoGreetingEnabled === false) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "disabled" }
  }
  const rawSt = (params.statusRaw ?? "").trim().toLowerCase()
  if (rawSt && /delivered|refund|cancel/.test(rawSt)) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "inactive_status" }
  }
  if (
    !isOrderActiveForAutoGreeting(params.orderStatus, {
      greetingMessageSent: params.greetingMessageSent,
      playerokAuthMessageSent: params.playerokAuthMessageSent,
      playerokMessageSent: params.playerokMessageSent,
      playerokDealCompleted: params.playerokDealCompleted,
    })
  ) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "not_active_or_already_handled" }
  }
  if (!isRecentActiveOrderTimestamp(params.waitingSince, params.date)) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "not_recent" }
  }

  const enabled =
    params.autoGreetingEnabled !== undefined
      ? params.autoGreetingEnabled
      : await isAutoGreetingEnabled()
  if (!enabled) {
    return { attempted: false, sent: false, alreadySent: false, skippedReason: "disabled" }
  }

  const claimed = await claimGreetingSlot(params.entryId)
  if (!claimed) {
    return { attempted: false, sent: false, alreadySent: true, skippedReason: "already_claimed" }
  }

  try {
    const gbSession =
      params.gbSession !== undefined ? params.gbSession : await getLatestGameboostSession()
    const apiKey =
      params.apiKey !== undefined ? params.apiKey : ((await getGameboostApiKey())?.key ?? null)

    const chatId = sanitizePlatformChatId(params.chatId)
    const talkjsUsable = Boolean(gbSession && isGameboostTalkjsTokenUsable(gbSession) && chatId)

    let checkedLiveHistory = false
    let sellerAlreadyMessaged = false

    if (talkjsUsable && gbSession && chatId) {
      try {
        const talkHistory = await fetchGameboostTalkjsMessages(
          gbSession.talkjsToken!,
          gbSession.sellerChatUid,
          chatId,
        )
        checkedLiveHistory = true
        const sellerSub = decodeJwtPayload(gbSession.talkjsToken)?.sub ?? null
        if (
          hasSellerMessageInTalkjsHistory(talkHistory, [
            gbSession.sellerChatUid,
            gbSession.sellerId,
            sellerSub,
          ])
        ) {
          sellerAlreadyMessaged = true
        }
      } catch {
        // Fallback to v2 REST message check if configured
      }
    }

    if (!sellerAlreadyMessaged && apiKey && params.numericOrderId) {
      const v2History = await fetchGameboostV2CurrencyOrderMessages(apiKey, params.numericOrderId)
      if (v2History.ok) {
        checkedLiveHistory = true
        if (
          hasSellerMessageInGameboostV2History(v2History.messages, {
            sellerId: params.sellerId ?? gbSession?.sellerId ?? null,
            buyerId: params.buyerExternalId ?? null,
          })
        ) {
          sellerAlreadyMessaged = true
        }
      }
    }

    if (sellerAlreadyMessaged) {
      // Keep greetingMessageSent=true so future syncs skip re-checking.
      return { attempted: true, sent: false, alreadySent: true, skippedReason: "seller_already_messaged" }
    }

    if (!checkedLiveHistory) {
      await rollbackGreetingSlot(params.entryId)
      return {
        attempted: false,
        sent: false,
        alreadySent: false,
        skippedReason: "chat_history_unavailable",
      }
    }

    let sendOk = false
    let sendError: string | undefined

    if (talkjsUsable && gbSession && chatId) {
      const res = await sendGameboostTalkjsTextMessage(
        gbSession.talkjsToken!,
        gbSession.sellerChatUid,
        chatId,
        MARKETPLACE_GREETING_MESSAGE,
      )
      if (res.ok) {
        sendOk = true
      } else {
        sendError = res.error
      }
    }

    if (!sendOk && apiKey && params.numericOrderId) {
      const v2Send = await sendGameboostV2CurrencyOrderMessage(
        apiKey,
        params.numericOrderId,
        MARKETPLACE_GREETING_MESSAGE,
      )
      if (v2Send.ok) {
        sendOk = true
      } else {
        sendError = v2Send.error
      }
    }

    if (!sendOk) {
      await rollbackGreetingSlot(params.entryId)
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        error: sendError || "No usable channel to send GameBoost greeting.",
      }
    }

    return { attempted: true, sent: true, alreadySent: false }
  } catch (err) {
    await rollbackGreetingSlot(params.entryId)
    return {
      attempted: true,
      sent: false,
      alreadySent: false,
      error: err instanceof Error ? err.message : "Failed to send GameBoost auto-greeting",
    }
  }
}
