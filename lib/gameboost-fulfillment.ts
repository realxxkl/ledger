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
  isGameboostOrderRecord,
  normalizeGameboostOrderId,
} from "@/lib/gameboost-order-utils"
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

    let gbSession = await getLatestGameboostSession()
    if (!gbSession) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId: null,
        error: "No GameBoost session saved on Ledger. Click [Sync GameBoost] in the extension.",
      }
    }

    chatId = sanitizePlatformChatId(entry.chatId)
    const rawOrderId = entry.externalOrderId || entry.u7buyOrderId || ""
    if (!chatId && rawOrderId) {
      const detail = await fetchGameboostOrderDetail(gbSession, rawOrderId)
      if (detail.ok && detail.order?.conversation_id) {
        chatId = sanitizePlatformChatId(String(detail.order.conversation_id))
      }
      gbSession = (await getLatestGameboostSession()) ?? gbSession
    }

    if (!isGameboostTalkjsTokenUsable(gbSession)) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error: "GameBoost TalkJS token missing or expired. Sync GameBoost in the extension.",
      }
    }

    if (!chatId) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId: null,
        error: "Could not resolve GameBoost conversation ID for this order.",
      }
    }

    const sendRes = await sendGameboostTalkjsTextMessage(
      gbSession.talkjsToken!,
      gbSession.sellerChatUid,
      chatId,
      GAMEBOOST_AUTH_MESSAGE,
    )
    if (!sendRes.ok) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error: sendRes.error,
      }
    }

    await db
      .update(entries)
      .set({
        playerokAuthMessageSent: true,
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

    let gbSession = await getLatestGameboostSession()
    if (!gbSession) {
      const msg = "No GameBoost session saved on Ledger. Click [Sync GameBoost] in the extension and retry."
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

    if ((!chatId || !dealCompleted) && cleanOrderId) {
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

    // 1. Send proof image (if available) + Done message in TalkJS chat
    if (!messageSent || params.forceSendMessage) {
      if (!isGameboostTalkjsTokenUsable(gbSession)) {
        errors.push("GameBoost TalkJS token missing or expired — open partner.gameboost.com and sync.")
      } else if (!chatId) {
        errors.push("Could not resolve GameBoost conversation ID for chat message.")
      } else {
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
          } else {
            errors.push(`Done message failed: ${txtRes.error}`)
          }
        }
      }
    }

    // 2. Upload proof via /direct-uploads & call complete-sale
    if (!dealCompleted) {
      if (!cleanOrderId) {
        errors.push("Missing GameBoost order ID.")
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
