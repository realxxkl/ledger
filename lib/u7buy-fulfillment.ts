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
  isU7buyOrderRecord,
  normalizeU7buyOrderId,
  sanitizePlatformChatId,
} from "@/lib/u7buy-order-utils"
import {
  getLatestU7buySession,
  isTalkjsTokenUsable,
  u7buyApiFetch,
  type U7buySessionRecord,
} from "@/lib/u7buy-session"
import {
  resolveU7buyConversationId,
  sendU7buyTalkjsImageMessage,
  sendU7buyTalkjsTextMessage,
} from "@/lib/u7buy-talkjs"

export const U7BUY_COMPLETION_MESSAGE =
  "Done ✅\nWe've logged out of your account and removed your data from our end 😊👍"
export const U7BUY_AUTH_MESSAGE =
  "Your top-up is currently being processed, you will be notified once it's finished⌛\n\nNote: Due to high system load, the top-up process may take longer than expected."

export type U7buyOrderDetail = {
  orderId?: string | number
  orderNo?: string
  productName?: string
  memberId?: string | number
  memberName?: string
  orderStatus?: number
  orderStatusName?: string
  viewFlag?: number
  deliveryFlag?: number
  loginTopUp?: boolean
  price?: string | number
  quantity?: number
  subTotal?: string | number
  commissionRate?: string | number
  commissionFee?: string | number
  toBeEarned?: string | number
  currency?: string
  placedTime?: number | string
  orderTimestamp?: number | string
  payDisputeFlag?: number
  disputeFlag?: number
  cancelFlag?: number
  orderEventRecordList?: Array<Record<string, unknown> | string>
  deliveryProof?: string | string[] | null
  paymentReceiptList?: string | string[] | null
}

function extractMediaIdFromUrl(url?: string | null): string | null {
  if (!url) return null
  const match = url.match(/\/api\/media\/([0-9a-zA-Z_-]+)/)
  return match ? match[1] : null
}

export async function uploadU7buyOssImage(
  session: U7buySessionRecord,
  buffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<{ ok: true; ossId: string; url: string } | { ok: false; error: string; authError: boolean }> {
  const form = new FormData()
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mimeType }), filename)

  const res = await u7buyApiFetch<{ ossId?: string | number; url?: string; fileName?: string }>(
    session,
    "/resource/app/oss/upload",
    {
      method: "POST",
      body: form,
      referer: "https://www.u7buy.com/member/sold-order",
    },
  )
  if (!res.ok) {
    return {
      ok: false,
      error: res.error || "U7BUY OSS image upload failed.",
      authError: res.authError,
    }
  }
  const ossId = res.data?.ossId !== undefined && res.data?.ossId !== null ? String(res.data.ossId).trim() : ""
  if (!ossId) {
    return { ok: false, error: "U7BUY OSS upload returned no ossId.", authError: false }
  }
  return {
    ok: true,
    ossId,
    url: typeof res.data?.url === "string" ? res.data.url : "",
  }
}

export async function fetchU7buyOrderDetail(
  session: U7buySessionRecord,
  u7OrderId: string,
) {
  const cleanId = normalizeU7buyOrderId(u7OrderId)
  return u7buyApiFetch<U7buyOrderDetail>(
    session,
    `/api/order/seller/detail/${encodeURIComponent(cleanId)}`,
    {
      method: "GET",
      referer: `https://www.u7buy.com/member/sold-order/details?orderId=${encodeURIComponent(cleanId)}`,
    },
  )
}

export async function sendU7buyAuthMessage(orderId: number): Promise<PlayerokAuthMessageResult> {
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
        buyerUsername: entries.buyerUsername,
        buyerExternalId: entries.buyerExternalId,
        chatId: entries.chatId,
        service: entries.service,
        playerokAuthMessageSent: entries.playerokAuthMessageSent,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const order = rows[0]
    if (!order || !isU7buyOrderRecord(order.source, order.platform)) {
      return { attempted: false, sent: false, alreadySent: false, chatId: null, error: null }
    }

    chatId = sanitizePlatformChatId(order.chatId)
    if (order.playerokAuthMessageSent) {
      return { attempted: false, sent: true, alreadySent: true, chatId, error: null }
    }

    const session = await getLatestU7buySession()
    if (!session) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error: "No U7BUY session saved on Ledger. Click [Sync U7BUY] in the extension first.",
      }
    }
    if (!isTalkjsTokenUsable(session)) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error: "No valid U7BUY TalkJS chat token synced. Open U7BUY chat and click [Sync U7BUY] in the extension.",
      }
    }

    const u7OrderId = normalizeU7buyOrderId(order.externalOrderId || order.u7buyOrderId)
    if (!chatId && u7OrderId) {
      let buyerMemberId = order.buyerExternalId?.trim() || ""
      let orderNo: string | null = null
      let productName: string | null = order.service
      if (!buyerMemberId) {
        const detail = await fetchU7buyOrderDetail(session, u7OrderId)
        if (detail.ok && detail.data) {
          buyerMemberId = detail.data.memberId ? String(detail.data.memberId).trim() : ""
          orderNo = detail.data.orderNo || null
          productName = detail.data.productName || productName
          const authMetaPatch: Partial<typeof entries.$inferInsert> = {}
          if (buyerMemberId) authMetaPatch.buyerExternalId = buyerMemberId
          if (detail.data.memberName && !order.buyerUsername?.trim()) {
            authMetaPatch.buyerUsername = detail.data.memberName.trim()
          }
          if (Object.keys(authMetaPatch).length > 0) {
            await db.update(entries).set(authMetaPatch).where(eq(entries.id, orderId))
          }
        }
      }
      if (buyerMemberId) {
        const conv = await resolveU7buyConversationId(session, {
          orderId: u7OrderId,
          orderNo,
          productName,
          buyerMemberId,
        })
        if (conv.ok) {
          chatId = conv.conversationId
          await db.update(entries).set({ chatId }).where(eq(entries.id, orderId))
        }
      }
    }

    if (!chatId) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId: null,
        error: "No U7BUY conversation ID found for this order. Open the order chat or sync U7BUY first.",
      }
    }

    const sendRes = await sendU7buyTalkjsTextMessage(session.talkjsToken!, chatId, U7BUY_AUTH_MESSAGE, {
      sellerChatUid: session.sellerChatUid,
    })
    if (!sendRes.ok) {
      return { attempted: true, sent: false, alreadySent: false, chatId, error: sendRes.error }
    }

    await db
      .update(entries)
      .set({ playerokAuthMessageSent: true, greetingMessageSent: true })
      .where(eq(entries.id, orderId))

    return { attempted: true, sent: true, alreadySent: false, chatId, error: null }
  } catch (err) {
    return {
      attempted: true,
      sent: false,
      alreadySent: false,
      chatId,
      error: err instanceof Error ? err.message : "Unexpected error sending U7BUY auth message",
    }
  }
}

export async function fulfillOrderOnU7buy(input: {
  orderId: number
  imageBuffer?: Buffer
  mimeType?: string
  receiptBuffer?: Buffer
  receiptMimeType?: string
  messageText?: string
  allowWithoutImage?: boolean
  forceSendMessage?: boolean
}): Promise<PlayerokFulfillmentResult> {
  const { orderId } = input
  const completionText = (input.messageText ?? U7BUY_COMPLETION_MESSAGE).trim() || U7BUY_COMPLETION_MESSAGE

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
        service: entries.service,
        externalOrderId: entries.externalOrderId,
        u7buyOrderId: entries.u7buyOrderId,
        buyerUsername: entries.buyerUsername,
        buyerExternalId: entries.buyerExternalId,
        chatId: entries.chatId,
        proofImageUrl: entries.proofImageUrl,
        receiptImageUrl: entries.receiptImageUrl,
        playerokMessageSent: entries.playerokMessageSent,
        playerokDealCompleted: entries.playerokDealCompleted,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const order = rows[0]
    if (!order || !isU7buyOrderRecord(order.source, order.platform)) {
      return { attempted: false, messageSent: false, dealCompleted: false, chatId: null, dealId: null, error: null }
    }

    messageSent = Boolean(order.playerokMessageSent)
    dealCompleted = Boolean(order.playerokDealCompleted)
    chatId = sanitizePlatformChatId(order.chatId)
    dealId = normalizeU7buyOrderId(order.externalOrderId || order.u7buyOrderId) || null

    if (!dealId) {
      const err = "No U7BUY order ID linked to this entry."
      await db.update(entries).set({ playerokDeliveryError: err }).where(eq(entries.id, orderId))
      return { attempted: true, messageSent, dealCompleted, chatId, dealId: null, error: err }
    }

    const session = await getLatestU7buySession()
    if (!session) {
      const err = "No U7BUY session saved on Ledger. Click [Sync U7BUY] in the extension and retry."
      await db.update(entries).set({ playerokDeliveryError: err }).where(eq(entries.id, orderId))
      return { attempted: true, messageSent, dealCompleted, chatId, dealId, error: err }
    }

    let detailData: U7buyOrderDetail | null = null
    const detailRes = await fetchU7buyOrderDetail(session, dealId)
    if (!detailRes.ok) {
      if (detailRes.authError) {
        const err = detailRes.error || "U7BUY session expired. Sync U7BUY in the extension and retry."
        await db.update(entries).set({ playerokDeliveryError: err }).where(eq(entries.id, orderId))
        return { attempted: true, messageSent, dealCompleted, chatId, dealId, error: err }
      }
      errors.push(`Order lookup warning: ${detailRes.error || "Unknown error"}`)
    } else {
      detailData = detailRes.data
    }

    const buyerMemberId =
      (detailData?.memberId ? String(detailData.memberId).trim() : "") ||
      order.buyerExternalId?.trim() ||
      ""
    const buyerName = detailData?.memberName?.trim() || order.buyerUsername?.trim() || ""

    if (!chatId && buyerMemberId) {
      const conv = await resolveU7buyConversationId(session, {
        orderId: dealId,
        orderNo: detailData?.orderNo || null,
        productName: detailData?.productName || order.service,
        buyerMemberId,
      })
      if (conv.ok) {
        chatId = conv.conversationId
      } else {
        errors.push(`Conversation lookup failed: ${conv.error}`)
      }
    }

    const metaPatch: Partial<typeof entries.$inferInsert> = {}
    if (buyerMemberId && !order.buyerExternalId?.trim()) {
      metaPatch.buyerExternalId = buyerMemberId
    }
    if (buyerName && !order.buyerUsername?.trim()) {
      metaPatch.buyerUsername = buyerName
    }
    if (chatId && !sanitizePlatformChatId(order.chatId)) {
      metaPatch.chatId = chatId
    }
    if (Object.keys(metaPatch).length > 0) {
      await db.update(entries).set(metaPatch).where(eq(entries.id, orderId))
    }

    // Resolve proof image buffer
    let proofBuffer: Buffer | null = input.imageBuffer ?? null
    let proofMime = input.mimeType ?? "image/png"
    if (!proofBuffer) {
      const mediaId = extractMediaIdFromUrl(order.proofImageUrl)
      if (mediaId) {
        const media = await getBotMedia(mediaId)
        if (media) {
          proofBuffer = media.data
          proofMime = media.mimeType
        }
      }
    }

    // Resolve optional payment receipt image buffer
    let receiptBuffer: Buffer | null = input.receiptBuffer ?? null
    let receiptMime = input.receiptMimeType ?? "image/png"
    if (!receiptBuffer) {
      const receiptMediaId = extractMediaIdFromUrl(order.receiptImageUrl)
      if (receiptMediaId) {
        const media = await getBotMedia(receiptMediaId)
        if (media) {
          receiptBuffer = media.data
          receiptMime = media.mimeType
        }
      }
    }

    // Step 1: Chat message (+ proof image) via TalkJS
    const shouldSendMsg = !messageSent || Boolean(input.forceSendMessage)
    if (shouldSendMsg) {
      if (!chatId) {
        errors.push("Chat message failed: no U7BUY conversation ID found.")
      } else if (!isTalkjsTokenUsable(session)) {
        errors.push("Chat message failed: no valid TalkJS token synced. Open U7BUY chat and click [Sync U7BUY].")
      } else {
        if (proofBuffer) {
          const ext = mimeToExtension(proofMime)
          const imgRes = await sendU7buyTalkjsImageMessage(
            session.talkjsToken!,
            chatId,
            proofBuffer,
            `proof-${dealId}.${ext}`,
            proofMime,
            { sellerChatUid: session.sellerChatUid },
          )
          if (!imgRes.ok) {
            errors.push(`Proof chat image failed: ${imgRes.error}`)
          }
        }
        const txtRes = await sendU7buyTalkjsTextMessage(session.talkjsToken!, chatId, completionText, {
          sellerChatUid: session.sellerChatUid,
        })
        if (!txtRes.ok) {
          errors.push(`Chat message failed: ${txtRes.error}`)
        } else {
          messageSent = true
          await db
            .update(entries)
            .set({ playerokMessageSent: true, greetingMessageSent: true })
            .where(eq(entries.id, orderId))
        }
      }
    }

    // Step 2: Mark order delivered on U7BUY
    if (!dealCompleted) {
      const remoteStatus = Number(detailData?.orderStatus ?? 0)
      if (remoteStatus >= 4 && remoteStatus !== 6) {
        dealCompleted = true
        await db.update(entries).set({ playerokDealCompleted: true }).where(eq(entries.id, orderId))
      } else if (remoteStatus === 6) {
        errors.push("U7BUY order is already Cancelled.")
      } else if (detailData?.deliveryFlag === 1) {
        const completeRes = await u7buyApiFetch(session, "/api/order/seller/delivery/complete", {
          method: "POST",
          body: JSON.stringify({ orderId: dealId, deliveryInfo: completionText }),
          referer: `https://www.u7buy.com/member/sold-order/details?orderId=${encodeURIComponent(dealId)}`,
        })
        if (!completeRes.ok) {
          errors.push(`Mark delivered failed: ${completeRes.error || "Unknown error"}`)
        } else {
          dealCompleted = true
          await db.update(entries).set({ playerokDealCompleted: true }).where(eq(entries.id, orderId))
        }
      } else {
        if (!proofBuffer && !input.allowWithoutImage) {
          errors.push("U7BUY Login Top Up delivery requires a proof screenshot.")
        } else {
          let canComplete = true
          if (remoteStatus === 1) {
            canComplete = false
            errors.push("Order is still in Payment Verifying on U7BUY — wait until U7BUY review completes before delivering.")
          } else if (remoteStatus === 2) {
            const startRes = await u7buyApiFetch(session, "/api/order/seller/delivery/start", {
              method: "POST",
              body: JSON.stringify({ orderId: dealId }),
              referer: `https://www.u7buy.com/member/sold-order/details?orderId=${encodeURIComponent(dealId)}`,
            })
            if (!startRes.ok) {
              canComplete = false
              errors.push(`Start delivery failed: ${startRes.error || "Unknown error"}`)
            }
          }

          if (canComplete) {
            let proofOssId: string | null = null
            let receiptOssId: string | null = null

            if (proofBuffer) {
              const upProof = await uploadU7buyOssImage(
                session,
                proofBuffer,
                `proof-${dealId}.${mimeToExtension(proofMime)}`,
                proofMime,
              )
              if (!upProof.ok) {
                errors.push(`Proof upload failed: ${upProof.error}`)
              } else {
                proofOssId = upProof.ossId
              }
            }

            if (receiptBuffer) {
              const upReceipt = await uploadU7buyOssImage(
                session,
                receiptBuffer,
                `receipt-${dealId}.${mimeToExtension(receiptMime)}`,
                receiptMime,
              )
              if (!upReceipt.ok) {
                errors.push(`Receipt upload failed: ${upReceipt.error}`)
              } else {
                receiptOssId = upReceipt.ossId
              }
            } else if (proofOssId && detailData?.loginTopUp !== false) {
              receiptOssId = proofOssId
            }

            if (detailData?.loginTopUp !== false && (!proofOssId || !receiptOssId)) {
              if (errors.length === 0) {
                errors.push("U7BUY Login Top Up requires proof and receipt screenshots.")
              }
            } else {
              const completeBody: Record<string, unknown> = {
                orderId: dealId,
                proofList: proofOssId ? [proofOssId] : [],
                paymentReceiptList: receiptOssId ? [receiptOssId] : proofOssId ? [proofOssId] : [],
                remark: "",
              }
              const completeRes = await u7buyApiFetch(session, "/api/order/seller/delivery/complete", {
                method: "POST",
                body: JSON.stringify(completeBody),
                referer: `https://www.u7buy.com/member/sold-order/details?orderId=${encodeURIComponent(dealId)}`,
              })
              if (!completeRes.ok) {
                errors.push(`Mark delivered failed: ${completeRes.error || "Unknown error"}`)
              } else {
                dealCompleted = true
                await db.update(entries).set({ playerokDealCompleted: true }).where(eq(entries.id, orderId))
              }
            }
          }
        }
      }
    }

    const finalError = errors.length > 0 ? errors.join(" | ") : null
    await db
      .update(entries)
      .set({ playerokDeliveryError: finalError })
      .where(eq(entries.id, orderId))

    return {
      attempted: true,
      messageSent,
      dealCompleted,
      chatId,
      dealId,
      error: finalError,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected U7BUY fulfillment error"
    await db
      .update(entries)
      .set({ playerokDeliveryError: msg })
      .where(eq(entries.id, orderId))
      .catch(() => {})
    return {
      attempted: true,
      messageSent,
      dealCompleted,
      chatId,
      dealId,
      error: msg,
    }
  }
}
