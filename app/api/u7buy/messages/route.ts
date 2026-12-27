import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { fetchU7buyOrderDetail } from "@/lib/u7buy-fulfillment"
import {
  normalizeU7buyOrderId,
  sanitizePlatformChatId,
} from "@/lib/u7buy-order-utils"
import { getLatestU7buySession, isTalkjsTokenUsable } from "@/lib/u7buy-session"
import {
  resolveU7buyConversationId,
  sendU7buyTalkjsTextMessage,
} from "@/lib/u7buy-talkjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type RecipientInput = {
  buyerUsername: string
  orderId?: string
  chatId?: string
  buyerExternalId?: string
}

type MessageResult = {
  buyerUsername: string
  status: "sent" | "failed" | "not_found" | "uncertain"
  detail: string
}

export async function POST(request: NextRequest) {
  try {
    const sessionUser = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = isInternalRequest(request) || Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )
    if (!sessionUser?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = (await request.json().catch(() => null)) as {
      recipients?: RecipientInput[]
      messageText?: string
    } | null
    const recipients = body?.recipients
    const messageText = typeof body?.messageText === "string" ? body.messageText.trim() : ""

    if (
      !Array.isArray(recipients) ||
      recipients.length === 0 ||
      recipients.length > 20 ||
      !messageText
    ) {
      return NextResponse.json({ error: "Invalid recipients or messageText" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()
    const u7Session = await getLatestU7buySession()
    if (!u7Session) {
      return NextResponse.json(
        { error: "No U7BUY session saved on Ledger. Click [Sync U7BUY] in the extension first." },
        { status: 400 },
      )
    }
    if (!isTalkjsTokenUsable(u7Session)) {
      return NextResponse.json(
        { error: "No valid U7BUY TalkJS token saved. Open U7BUY chat and click [Sync U7BUY] in the extension." },
        { status: 401 },
      )
    }

    const results: MessageResult[] = []
    let stopped = false

    for (const recipient of recipients) {
      const buyerUsername = (recipient.buyerUsername || "").trim()
      let chatId = sanitizePlatformChatId(recipient.chatId)
      let buyerExternalId = recipient.buyerExternalId?.trim() || ""
      const cleanOrderId = normalizeU7buyOrderId(recipient.orderId)
      let matchedEntryId: number | null = null
      let serviceTitle: string | null = null

      if ((!chatId || !buyerExternalId) && cleanOrderId) {
        const orderRows = await db
          .select({
            id: entries.id,
            chatId: entries.chatId,
            buyerExternalId: entries.buyerExternalId,
            service: entries.service,
          })
          .from(entries)
          .where(
            sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${cleanOrderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${cleanOrderId})`,
          )
          .limit(1)
        const row = orderRows[0]
        if (row) {
          matchedEntryId = row.id
          serviceTitle = row.service
          if (!chatId) chatId = sanitizePlatformChatId(row.chatId)
          if (!buyerExternalId) buyerExternalId = row.buyerExternalId?.trim() || ""
        }
      }

      if (!chatId && buyerUsername) {
        const userRows = await db
          .select({
            id: entries.id,
            chatId: entries.chatId,
            buyerExternalId: entries.buyerExternalId,
            service: entries.service,
          })
          .from(entries)
          .where(
            and(
              or(eq(entries.source, "u7buy"), eq(entries.platform, "U7Buy")),
              sql`LOWER(TRIM(COALESCE(${entries.buyerUsername}, ''))) = LOWER(${buyerUsername})`,
            ),
          )
          .orderBy(desc(entries.createdAt), desc(entries.id))
          .limit(1)
        const row = userRows[0]
        if (row) {
          if (!matchedEntryId) matchedEntryId = row.id
          if (!serviceTitle) serviceTitle = row.service
          chatId = sanitizePlatformChatId(row.chatId)
          if (!buyerExternalId) buyerExternalId = row.buyerExternalId?.trim() || ""
        }
      }

      if (!chatId && cleanOrderId) {
        let orderNo: string | null = null
        if (!buyerExternalId) {
          const detailRes = await fetchU7buyOrderDetail(u7Session, cleanOrderId)
          if (detailRes.ok && detailRes.data) {
            buyerExternalId = detailRes.data.memberId ? String(detailRes.data.memberId).trim() : ""
            orderNo = detailRes.data.orderNo || null
            serviceTitle = detailRes.data.productName || serviceTitle
          }
        }
        if (buyerExternalId) {
          const conv = await resolveU7buyConversationId(u7Session, {
            orderId: cleanOrderId,
            orderNo,
            productName: serviceTitle,
            buyerMemberId: buyerExternalId,
          })
          if (conv.ok) {
            chatId = conv.conversationId
            if (matchedEntryId) {
              await db
                .update(entries)
                .set({ chatId, ...(buyerExternalId ? { buyerExternalId } : {}) })
                .where(eq(entries.id, matchedEntryId))
            }
          }
        }
      }

      if (!chatId) {
        results.push({
          buyerUsername: buyerUsername || cleanOrderId || "unknown",
          status: "not_found",
          detail: "No U7BUY conversation ID found for this buyer/order.",
        })
        continue
      }

      const sendRes = await sendU7buyTalkjsTextMessage(u7Session.talkjsToken!, chatId, messageText, {
        sellerChatUid: u7Session.sellerChatUid,
      })
      if (!sendRes.ok) {
        results.push({
          buyerUsername: buyerUsername || cleanOrderId || "unknown",
          status: "failed",
          detail: sendRes.error,
        })
        if (/auth|token|expired|401/i.test(sendRes.error)) {
          stopped = true
          break
        }
      } else {
        results.push({
          buyerUsername: buyerUsername || cleanOrderId || "unknown",
          status: "sent",
          detail: sendRes.messageId ? `Sent (${sendRes.messageId})` : "Sent via TalkJS",
        })
      }
    }

    return NextResponse.json({ results, stopped })
  } catch (err) {
    console.error("[U7BUY] POST /api/u7buy/messages failed:", err)
    return NextResponse.json({ error: "Failed to send U7BUY message(s)" }, { status: 500 })
  }
}
