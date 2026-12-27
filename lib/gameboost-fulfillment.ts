import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { getBotMedia, mimeToExtension } from "@/lib/bot-media"
import type {
  PlayerokAuthMessageResult,
  PlayerokFulfillmentResult,
} from "@/lib/playerok-fulfillment"
import {
  completeGameboostV2CurrencyOrder,
  fetchGameboostV2Conversations,
  fetchGameboostV2CurrencyOrder,
  getGameboostApiKey,
  sendGameboostV2CurrencyOrderMessage,
} from "@/lib/gameboost-api"
import {
  isGameboostOrderRecord,
  normalizeGameboostOrderId,
} from "@/lib/gameboost-order-utils"
import { parseGameboostOrderRef } from "@/lib/gameboost-order-ref"
import {
  gameboostApiMutate,
  gameboostInertiaGet,
  getLatestGameboostSession,
  isGameboostTalkjsTokenUsable,
  type GameboostSessionRecord,
} from "@/lib/gameboost-session"
import {
  sendGameboostTalkjsImageMessage,
  sendGameboostTalkjsTextMessage,
} from "@/lib/gameboost-talkjs"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

export const GAMEBOOST_COMPLETION_MESSAGE =
  "Done ✅\nWe've logged out of your account and removed your data from our end 😊👍"
export const GAMEBOOST_AUTH_MESSAGE =
  "Your top-up is currently being processed, you will be notified once it's finished⌛\n\nNote: Due to high system load, the top-up process may take longer than expected."

const GAMEBOOST_ITEM_API_KEY_REQUIRED =
  "GameBoost item orders need a GameBoost v2 API key. Add one in Settings."

export type GameboostOrderDetail = {
  id?: string | number
  title?: string
  status?: string
  conversation_id?: string | number | null
  sold_at?: string
  created_at?: string
  display_price?: unknown
  price?: unknown
  display_seller_earnings?: unknown
  seller_earnings?: unknown
  buyer?: { id?: string | number; username?: string } | null
  credentials?: Record<string, unknown> | null
}

type UploadedDirectMedia = {
  uuid: string
  name: string
  extension: string
  size: number
  url: string
  preview_url: string
  custom_properties: Record<string, unknown>
}

function extractMediaIdFromUrl(url?: string | null): string | null {
  if (!url) return null
  const match = url.match(/\/api\/media\/([0-9a-zA-Z_-]+)/)
  return match ? match[1] : null
}

export async function fetchGameboostOrderDetail(
  session: GameboostSessionRecord,
  rawOrderId: string | number,
) {
  const cleanId = normalizeGameboostOrderId(rawOrderId)
  if (parseGameboostOrderRef(cleanId).kind === "item") {
    // The partner-page fallback only knows currency orders.
    return {
      ok: false,
      status: 400,
      error: GAMEBOOST_ITEM_API_KEY_REQUIRED,
      authError: false,
      props: undefined,
      order: null,
      eurToUsdRate: session.eurToUsdRate,
    }
  }
  const res = await gameboostInertiaGet<{
    currencyOrder?: GameboostOrderDetail
    exchange_rates?: { eur_to_usd?: number | string }
  }>(session, `/currencies/orders/${encodeURIComponent(cleanId)}`, {
    referer: `https://partner.gameboost.com/currencies/orders/${encodeURIComponent(cleanId)}`,
  })
  return {
    ...res,
    order: res.props?.currencyOrder ?? null,
    eurToUsdRate: res.props?.exchange_rates?.eur_to_usd
      ? Number(res.props.exchange_rates.eur_to_usd)
      : session.eurToUsdRate,
  }
}

export async function uploadGameboostDirectMedia(
  session: GameboostSessionRecord,
  imageBuffer: Buffer,
  mimeType: string,
  filename: string,
): Promise<{ ok: true; media: UploadedDirectMedia } | { ok: false; error: string; authError: boolean }> {
  const initRes = await gameboostApiMutate<{
    uuid?: string
    url?: string
    headers?: Record<string, string>
    multipart?: {
      part_size?: number
      parts?: Array<{ part_number: number; url: string }>
    }
  }>(session, "/direct-uploads", {
    method: "POST",
    inertia: false,
    referer: "https://partner.gameboost.com/top-ups/orders",
    body: {
      purpose: "temporary-media",
      file_name: filename,
      content_type: mimeType,
      size: imageBuffer.byteLength,
      width: null,
      height: null,
      disk: null,
      asset_type: null,
      game: null,
    },
  })

  if (!initRes.ok || !initRes.data?.uuid) {
    return {
      ok: false,
      error: initRes.error || "GameBoost direct upload init failed.",
      authError: initRes.authError,
    }
  }

  const uuid = initRes.data.uuid
  let completeBody: Record<string, unknown> = {}

  if (initRes.data.multipart?.parts?.length) {
    const partSize = initRes.data.multipart.part_size || 5 * 1024 * 1024
    const completedParts: Array<{ part_number: number; etag: string }> = []
    for (const part of initRes.data.multipart.parts) {
      const start = (part.part_number - 1) * partSize
      const slice = imageBuffer.subarray(start, Math.min(start + partSize, imageBuffer.byteLength))
      const putResp = await fetch(part.url, {
        method: "PUT",
        body: new Uint8Array(slice),
      })
      if (!putResp.ok) {
        return {
          ok: false,
          error: `GameBoost multipart upload failed (part ${part.part_number}, HTTP ${putResp.status}).`,
          authError: false,
        }
      }
      const etag = putResp.headers.get("etag") || ""
      completedParts.push({ part_number: part.part_number, etag })
    }
    completeBody = { parts: completedParts }
  } else if (initRes.data.url) {
    const putHeaders: Record<string, string> = {
      ...(initRes.data.headers || {}),
    }
    if (!Object.keys(putHeaders).some((k) => k.toLowerCase() === "content-type")) {
      putHeaders["Content-Type"] = mimeType
    }
    const putResp = await fetch(initRes.data.url, {
      method: "PUT",
      headers: putHeaders,
      body: new Uint8Array(imageBuffer),
    })
    if (!putResp.ok) {
      return {
        ok: false,
        error: `GameBoost presigned proof upload failed (HTTP ${putResp.status}).`,
        authError: false,
      }
    }
  } else {
    return {
      ok: false,
      error: "GameBoost direct upload returned neither presigned URL nor multipart parts.",
      authError: false,
    }
  }

  const completeRes = await gameboostApiMutate<{
    uuid?: string
    name?: string
    extension?: string
    size?: number
    url?: string
    preview_url?: string
    custom_properties?: Record<string, unknown>
  }>(session, `/direct-uploads/${encodeURIComponent(uuid)}/complete`, {
    method: "POST",
    inertia: false,
    referer: "https://partner.gameboost.com/top-ups/orders",
    body: completeBody,
  })

  if (!completeRes.ok || !completeRes.data?.url) {
    return {
      ok: false,
      error: completeRes.error || "GameBoost direct upload finalize failed.",
      authError: completeRes.authError,
    }
  }

  const ext = completeRes.data.extension || filename.split(".").pop() || "png"
  return {
    ok: true,
    media: {
      uuid: completeRes.data.uuid || uuid,
      name: completeRes.data.name || filename,
      extension: ext,
      size: completeRes.data.size ?? imageBuffer.byteLength,
      url: completeRes.data.url,
      preview_url: completeRes.data.preview_url || completeRes.data.url,
      custom_properties:
        completeRes.data.custom_properties && typeof completeRes.data.custom_properties === "object"
          ? completeRes.data.custom_properties
          : {},
    },
  }
}

export async function sendGameboostAuthMessage(orderId: number): Promise<PlayerokAuthMessageResult> {
  let chatId: string | null = null
  try {
    await ensureOrderTrackingSchema()
    const rows = await db
      .select({
        id: entries.id,
        source: entries.source,
        platform: entries.platform,
        externalOrderId: entries.externalOrderId,
        u7buyOrderId: entries.u7buyOrderId,
        chatId: entries.chatId,
        playerokAuthMessageSent: entries.playerokAuthMessageSent,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const entry = rows[0]
    if (!entry || !isGameboostOrderRecord(entry.source, entry.platform)) {
      return { attempted: false, sent: false, alreadySent: false, chatId: null, error: null }
    }
    if (entry.playerokAuthMessageSent) {
      return {
        attempted: false,
        sent: true,
        alreadySent: true,
        chatId: sanitizePlatformChatId(entry.chatId),
        error: null,
      }
    }

    const [gbSessionInitial, apiKeyInfo] = await Promise.all([
      getLatestGameboostSession(),
      getGameboostApiKey(),
    ])
    let gbSession = gbSessionInitial
    if (!gbSession && !apiKeyInfo) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId: null,
        error: "No GameBoost API key or session saved on Ledger. Add your GameBoost v2 API key in Settings or sync in the extension.",
      }
    }

    chatId = sanitizePlatformChatId(entry.chatId)
    const rawOrderId = entry.externalOrderId || entry.u7buyOrderId || ""
    const cleanOrderId = normalizeGameboostOrderId(rawOrderId)

    if (!chatId && cleanOrderId && apiKeyInfo) {
      const convs = await fetchGameboostV2Conversations(apiKeyInfo.key, { limit: 50 }).catch(() => null)
      if (convs?.ok) {
        chatId = sanitizePlatformChatId(convs.conversationsByOrderId.get(cleanOrderId) ?? null)
      }
    }

    if (!chatId && cleanOrderId && gbSession && !apiKeyInfo) {
      const detail = await fetchGameboostOrderDetail(gbSession, cleanOrderId)
      if (detail.ok && detail.order?.conversation_id) {
        chatId = sanitizePlatformChatId(String(detail.order.conversation_id))
      }
      gbSession = (await getLatestGameboostSession()) ?? gbSession
    }

    let sentOk = false
    const sendErrors: string[] = []

    if (gbSession && isGameboostTalkjsTokenUsable(gbSession) && chatId) {
      const sendRes = await sendGameboostTalkjsTextMessage(
        gbSession.talkjsToken!,
        gbSession.sellerChatUid,
        chatId,
        GAMEBOOST_AUTH_MESSAGE,
      )
      if (sendRes.ok) {
        sentOk = true
      } else {
        sendErrors.push(sendRes.error)
      }
    }

    if (!sentOk && apiKeyInfo && cleanOrderId) {
      const v2Res = await sendGameboostV2CurrencyOrderMessage(
        apiKeyInfo.key,
        cleanOrderId,
        GAMEBOOST_AUTH_MESSAGE,
      )
      if (v2Res.ok) {
        sentOk = true
      } else {
        sendErrors.push(v2Res.error)
      }
    }

    if (!sentOk) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error:
          sendErrors[0] ||
          (!chatId
            ? "Could not resolve GameBoost conversation ID for this order."
            : "GameBoost TalkJS token missing/expired and v2 API message failed."),
      }
    }

    await db
      .update(entries)
      .set({
        playerokAuthMessageSent: true,
        greetingMessageSent: true,
        ...(chatId && !sanitizePlatformChatId(entry.chatId) ? { chatId } : {}),
      })
      .where(eq(entries.id, orderId))

    return { attempted: true, sent: true, alreadySent: false, chatId, error: null }
  } catch (err) {
    return {
      attempted: true,
      sent: false,
      alreadySent: false,
      chatId,
      error: err instanceof Error ? err.message : "Failed to send GameBoost auth message",
    }
  }
}

export async function fulfillOrderOnGameboost(params: {
  orderId: number
  imageBuffer?: Buffer
  mimeType?: string
  messageText?: string
  allowWithoutImage?: boolean
  forceSendMessage?: boolean
  dealCompletedExternally?: boolean
  chatIdOverride?: string | null
}): Promise<PlayerokFulfillmentResult> {
  const { orderId } = params
  let messageSent = false
  let dealCompleted = false
  let chatId: string | null = null
  let dealId: string | null = null
  const errors: string[] = []

  try {
    await ensureOrderTrackingSchema()
    const rows = await db
      .select({
        id: entries.id,
        source: entries.source,
        platform: entries.platform,
        externalOrderId: entries.externalOrderId,
        u7buyOrderId: entries.u7buyOrderId,
        chatId: entries.chatId,
        proofImageUrl: entries.proofImageUrl,
        playerokMessageSent: entries.playerokMessageSent,
        playerokDealCompleted: entries.playerokDealCompleted,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const entry = rows[0]
    if (!entry || !isGameboostOrderRecord(entry.source, entry.platform)) {
      return {
        attempted: false,
        messageSent: false,
        dealCompleted: false,
        chatId: null,
        dealId: null,
        error: null,
      }
    }

    const alreadyDoneInDb =
      Boolean(entry.playerokMessageSent) && Boolean(entry.playerokDealCompleted)
    messageSent = Boolean(entry.playerokMessageSent)
    dealCompleted = Boolean(entry.playerokDealCompleted)
    chatId = sanitizePlatformChatId(entry.chatId)
    const cleanOrderId = normalizeGameboostOrderId(entry.externalOrderId || entry.u7buyOrderId || "")
    dealId = cleanOrderId || null

    if (params.dealCompletedExternally) {
      dealCompleted = true
    }
    if (!chatId && params.chatIdOverride) {
      chatId = sanitizePlatformChatId(params.chatIdOverride)
    }

    if (alreadyDoneInDb && !params.forceSendMessage) {
      return { attempted: false, messageSent, dealCompleted, chatId, dealId, error: null }
    }

    const [gbSessionInitial, apiKeyInfo] = await Promise.all([
      getLatestGameboostSession(),
      getGameboostApiKey(),
    ])
    let gbSession = gbSessionInitial
    if (!gbSession && !apiKeyInfo) {
      const msg =
        "No GameBoost API key or session saved on Ledger. Add a GameBoost v2 API key in Settings or click [Sync GameBoost] in the extension."
      await db
        .update(entries)
        .set({ playerokDeliveryError: msg })
        .where(eq(entries.id, orderId))
      return { attempted: true, messageSent, dealCompleted, chatId, dealId, error: msg }
    }

    let imageBuffer = params.imageBuffer ?? null
    let mimeType = params.mimeType ?? "image/png"
    if (!imageBuffer && entry.proofImageUrl) {
      const mediaId = extractMediaIdFromUrl(entry.proofImageUrl)
      if (mediaId) {
        const media = await getBotMedia(mediaId)
        if (media) {
          imageBuffer = media.data
          mimeType = media.mimeType
        }
      }
    }

    if (!chatId && cleanOrderId && apiKeyInfo) {
      const convs = await fetchGameboostV2Conversations(apiKeyInfo.key, { limit: 50 }).catch(() => null)
      if (convs?.ok) {
        chatId = sanitizePlatformChatId(convs.conversationsByOrderId.get(cleanOrderId) ?? null)
      }
    }

    if (!dealCompleted && cleanOrderId && apiKeyInfo) {
      const v2OrderRes = await fetchGameboostV2CurrencyOrder(apiKeyInfo.key, cleanOrderId).catch(() => null)
      if (v2OrderRes?.ok) {
        const remoteStatus = (v2OrderRes.order.status ?? "").trim().toLowerCase()
        if (remoteStatus === "delivered") {
          dealCompleted = true
        }
      }
    }

    if ((!chatId || (!dealCompleted && !apiKeyInfo)) && cleanOrderId && gbSession) {
      const detail = await fetchGameboostOrderDetail(gbSession, cleanOrderId)
      if (detail.ok && detail.order) {
        if (!chatId && detail.order.conversation_id) {
          chatId = sanitizePlatformChatId(String(detail.order.conversation_id))
        }
        const remoteStatus = (detail.order.status ?? "").trim().toLowerCase()
        if (remoteStatus === "delivered" || remoteStatus === "completed") {
          dealCompleted = true
        }
      }
      gbSession = (await getLatestGameboostSession()) ?? gbSession
    }

    const doneMessage = params.messageText?.trim() || GAMEBOOST_COMPLETION_MESSAGE

    // 1. Send proof image (via TalkJS if available) + Done message BEFORE completing on GameBoost
    // (GameBoost v2 POST /currency-orders/{id}/messages only permits messages while status=in_delivery)
    if (!messageSent || params.forceSendMessage) {
      const talkjsUsable = Boolean(gbSession && isGameboostTalkjsTokenUsable(gbSession) && chatId)
      let imageBlockedText = false

      if (talkjsUsable && gbSession && chatId) {
        let imgOk = true
        if (imageBuffer) {
          const ext = mimeToExtension(mimeType)
          const imgRes = await sendGameboostTalkjsImageMessage(
            gbSession.talkjsToken!,
            gbSession.sellerChatUid,
            chatId,
            imageBuffer,
            `proof-${cleanOrderId || orderId}.${ext}`,
            mimeType,
          )
          if (!imgRes.ok) {
            imgOk = false
            errors.push(`Proof chat upload failed: ${imgRes.error}`)
          }
        }
        if (imgOk || params.allowWithoutImage) {
          const txtRes = await sendGameboostTalkjsTextMessage(
            gbSession.talkjsToken!,
            gbSession.sellerChatUid,
            chatId,
            doneMessage,
          )
          if (txtRes.ok) {
            messageSent = true
          } else if (!apiKeyInfo) {
            errors.push(`Done message failed: ${txtRes.error}`)
          }
        } else {
          imageBlockedText = true
        }
      }

      if (!messageSent && !imageBlockedText && apiKeyInfo && cleanOrderId && !dealCompleted) {
        const v2MsgRes = await sendGameboostV2CurrencyOrderMessage(
          apiKeyInfo.key,
          cleanOrderId,
          doneMessage,
        )
        if (v2MsgRes.ok) {
          messageSent = true
        } else {
          errors.push(`Done message failed: ${v2MsgRes.error}`)
        }
      } else if (!messageSent && !talkjsUsable && !imageBlockedText) {
        if (!gbSession || !isGameboostTalkjsTokenUsable(gbSession)) {
          errors.push("GameBoost TalkJS token missing or expired — open partner.gameboost.com and sync.")
        } else if (!chatId) {
          errors.push("Could not resolve GameBoost conversation ID for chat message.")
        }
      }
    }

    // 2. Complete order on GameBoost (official v2 API first, then partner.gameboost.com Inertia fallback)
    if (!dealCompleted) {
      if (!cleanOrderId) {
        errors.push("Missing GameBoost order ID.")
      } else if (apiKeyInfo) {
        const v2Complete = await completeGameboostV2CurrencyOrder(apiKeyInfo.key, cleanOrderId)
        if (v2Complete.ok) {
          dealCompleted = true
        } else {
          const recheck = await fetchGameboostV2CurrencyOrder(apiKeyInfo.key, cleanOrderId).catch(() => null)
          if (recheck?.ok && (recheck.order.status ?? "").trim().toLowerCase() === "delivered") {
            dealCompleted = true
          } else {
            errors.push(`Mark delivered failed: ${v2Complete.error}`)
          }
        }
      } else if (parseGameboostOrderRef(cleanOrderId).kind === "item") {
        errors.push(GAMEBOOST_ITEM_API_KEY_REQUIRED)
      } else if (!gbSession) {
        errors.push("No GameBoost v2 API key or partner session configured.")
      } else if (!imageBuffer) {
        errors.push("GameBoost requires a proof screenshot to mark an order as delivered.")
      } else {
        const ext = mimeToExtension(mimeType)
        const uploadRes = await uploadGameboostDirectMedia(
          gbSession,
          imageBuffer,
          mimeType,
          `proof-${cleanOrderId}.${ext}`,
        )
        if (!uploadRes.ok) {
          errors.push(`Proof upload failed: ${uploadRes.error}`)
        } else {
          const media = uploadRes.media
          const completeRes = await gameboostApiMutate(
            gbSession,
            `/currencies/orders/${encodeURIComponent(cleanOrderId)}/complete-sale`,
            {
              method: "POST",
              inertia: true,
              referer: `https://partner.gameboost.com/currencies/orders/${encodeURIComponent(cleanOrderId)}`,
              body: {
                completion_proof: {
                  [media.uuid]: {
                    uuid: media.uuid,
                    name: media.name,
                    order: 0,
                    custom_properties: media.custom_properties || {},
                    preview_url: media.preview_url,
                    original_url: media.url,
                    extension: media.extension,
                    size: media.size,
                  },
                },
              },
            },
          )
          if (completeRes.ok) {
            dealCompleted = true
          } else {
            errors.push(`Mark delivered failed: ${completeRes.error || "Unknown GameBoost error"}`)
          }
        }
      }
    }

    const errorText = errors.length > 0 ? errors.join(" | ") : null
    await db
      .update(entries)
      .set({
        playerokMessageSent: messageSent,
        ...(messageSent ? { greetingMessageSent: true } : {}),
        playerokDealCompleted: dealCompleted,
        playerokDeliveryError: errorText,
        ...(chatId && !sanitizePlatformChatId(entry.chatId) ? { chatId } : {}),
      })
      .where(eq(entries.id, orderId))

    return {
      attempted: true,
      messageSent,
      dealCompleted,
      chatId,
      dealId,
      error: errorText,
    }
  } catch (err) {
    const errorText = err instanceof Error ? err.message : "GameBoost fulfillment failed."
    await db
      .update(entries)
      .set({ playerokDeliveryError: errorText })
      .where(eq(entries.id, orderId))
      .catch(() => {})
    return {
      attempted: true,
      messageSent,
      dealCompleted,
      chatId,
      dealId,
      error: errorText,
    }
  }
}
