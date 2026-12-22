import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { fetchGameboostOrderDetail } from "@/lib/gameboost-fulfillment"
import {
  formatGameboostExternalOrderId,
  GAMEBOOST_PLATFORM,
  GAMEBOOST_SOURCE,
} from "@/lib/gameboost-order-utils"
import {
  getLatestGameboostSession,
  isGameboostTalkjsTokenUsable,
} from "@/lib/gameboost-session"
import { sendGameboostTalkjsTextMessage } from "@/lib/gameboost-talkjs"
import { sanitizePlatformChatId } from "@/lib/u7buy-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type RecipientInput = {
  buyerUsername: string
  orderId?: string
  chatId?: string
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
    const isWebhookAuthorized = Boolean(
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
    let gbSession = await getLatestGameboostSession()
    if (!gbSession) {
      return NextResponse.json(
        { error: "No GameBoost session saved on Ledger. Click [Sync GameBoost] in the extension first." },
        { status: 400 },
      )
    }
    if (!isGameboostTalkjsTokenUsable(gbSession)) {
      return NextResponse.json(
        { error: "No valid GameBoost TalkJS token saved. Open partner.gameboost.com and click [Sync GameBoost]." },
        { status: 401 },
      )
    }

    const results: MessageResult[] = []
    let stopped = false

    for (const recipient of recipients) {
      const buyerUsername = (recipient.buyerUsername || "").trim()
      let chatId = sanitizePlatformChatId(recipient.chatId)
      const extOrderId = formatGameboostExternalOrderId(recipient.orderId)
      let matchedEntryId: number | null = null

      if (!chatId && extOrderId) {
        const orderRows = await db
          .select({ id: entries.id, chatId: entries.chatId })
          .from(entries)
          .where(
            sql`LOWER(COALESCE(${entries.externalOrderId}, '')) = LOWER(${extOrderId}) OR LOWER(COALESCE(${entries.u7buyOrderId}, '')) = LOWER(${extOrderId})`,
          )
          .limit(1)
        const row = orderRows[0]
        if (row) {
          matchedEntryId = row.id
          chatId = sanitizePlatformChatId(row.chatId)
        }
      }

      if (!chatId && buyerUsername) {
        const userRows = await db
          .select({ id: entries.id, chatId: entries.chatId })
          .from(entries)
          .where(
            and(
              or(eq(entries.source, GAMEBOOST_SOURCE), eq(entries.platform, GAMEBOOST_PLATFORM)),
              sql`LOWER(TRIM(COALESCE(${entries.buyerUsername}, ''))) = LOWER(${buyerUsername})`,
            ),
          )
          .orderBy(desc(entries.createdAt), desc(entries.id))
          .limit(1)
        const row = userRows[0]
        if (row) {
          if (!matchedEntryId) matchedEntryId = row.id
          chatId = sanitizePlatformChatId(row.chatId)
        }
      }

      if (!chatId && extOrderId) {
        const detail = await fetchGameboostOrderDetail(gbSession, extOrderId)
        if (detail.ok && detail.order?.conversation_id) {
          chatId = sanitizePlatformChatId(String(detail.order.conversation_id))
          if (chatId && matchedEntryId) {
            await db.update(entries).set({ chatId }).where(eq(entries.id, matchedEntryId))
          }
        }
        gbSession = (await getLatestGameboostSession()) ?? gbSession
      }

      if (!chatId) {
        results.push({
          buyerUsername: buyerUsername || extOrderId || "unknown",
          status: "not_found",
          detail: "No GameBoost conversation ID found for this buyer/order.",
        })
        continue
      }

      const sendRes = await sendGameboostTalkjsTextMessage(
        gbSession.talkjsToken!,
        gbSession.sellerChatUid,
        chatId,
        messageText,
      )
      if (!sendRes.ok) {
        results.push({
          buyerUsername: buyerUsername || extOrderId || "unknown",
          status: "failed",
          detail: sendRes.error,
        })
        if (/auth|token|expired|401/i.test(sendRes.error)) {
          stopped = true
          break
        }
      } else {
        results.push({
          buyerUsername: buyerUsername || extOrderId || "unknown",
          status: "sent",
          detail: sendRes.messageId ? `Sent (${sendRes.messageId})` : "Sent via TalkJS",
        })
      }
    }

    return NextResponse.json({ results, stopped })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/messages failed:", err)
    return NextResponse.json({ error: "Failed to send GameBoost message(s)" }, { status: 500 })
  }
}
