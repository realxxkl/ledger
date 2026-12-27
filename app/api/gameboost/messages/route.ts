import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { fetchGameboostOrderDetail } from "@/lib/gameboost-fulfillment"
import {
  fetchGameboostV2Conversations,
  getGameboostApiKey,
  sendGameboostV2CurrencyOrderMessage,
} from "@/lib/gameboost-api"
import {
  formatGameboostExternalOrderId,
  GAMEBOOST_PLATFORM,
  GAMEBOOST_SOURCE,
  normalizeGameboostOrderId,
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
    let [gbSession, apiKeyInfo] = await Promise.all([
      getLatestGameboostSession(),
      getGameboostApiKey(),
    ])
    const talkjsUsableInitial = Boolean(gbSession && isGameboostTalkjsTokenUsable(gbSession))
    if (!gbSession && !apiKeyInfo) {
      return NextResponse.json(
        { error: "No GameBoost v2 API key or session saved on Ledger. Add your API key in Settings or click [Sync GameBoost] in the extension." },
        { status: 400 },
      )
    }
    if (!talkjsUsableInitial && !apiKeyInfo) {
      return NextResponse.json(
        { error: "No valid GameBoost TalkJS token or v2 API key saved. Open partner.gameboost.com and click [Sync GameBoost], or add a v2 API key in Settings." },
        { status: 401 },
      )
    }

    const v2Convs = apiKeyInfo
      ? await fetchGameboostV2Conversations(apiKeyInfo.key, { limit: 50 }).catch(() => null)
      : null

    const results: MessageResult[] = []
    let stopped = false

    for (const recipient of recipients) {
      const buyerUsername = (recipient.buyerUsername || "").trim()
      let chatId = sanitizePlatformChatId(recipient.chatId)
      const extOrderId = formatGameboostExternalOrderId(recipient.orderId)
      let cleanNumericOrderId = normalizeGameboostOrderId(recipient.orderId)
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

      if ((!chatId || !cleanNumericOrderId) && buyerUsername) {
        const userRows = await db
          .select({
            id: entries.id,
            chatId: entries.chatId,
            externalOrderId: entries.externalOrderId,
            u7buyOrderId: entries.u7buyOrderId,
          })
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
          if (!chatId) chatId = sanitizePlatformChatId(row.chatId)
          if (!cleanNumericOrderId) {
            cleanNumericOrderId = normalizeGameboostOrderId(row.externalOrderId || row.u7buyOrderId)
          }
        }
      }

      if (!chatId && cleanNumericOrderId && v2Convs?.ok) {
        chatId = sanitizePlatformChatId(v2Convs.conversationsByOrderId.get(cleanNumericOrderId) ?? null)
        if (chatId && matchedEntryId) {
          await db.update(entries).set({ chatId }).where(eq(entries.id, matchedEntryId))
        }
      }

      if (!chatId && extOrderId && gbSession && !apiKeyInfo) {
        const detail = await fetchGameboostOrderDetail(gbSession, extOrderId)
        if (detail.ok && detail.order?.conversation_id) {
          chatId = sanitizePlatformChatId(String(detail.order.conversation_id))
          if (chatId && matchedEntryId) {
            await db.update(entries).set({ chatId }).where(eq(entries.id, matchedEntryId))
          }
        }
        gbSession = (await getLatestGameboostSession()) ?? gbSession
      }

      let sent = false
      let lastErr = ""
      let detailMsg = ""

      if (chatId && gbSession && isGameboostTalkjsTokenUsable(gbSession)) {
        const sendRes = await sendGameboostTalkjsTextMessage(
          gbSession.talkjsToken!,
          gbSession.sellerChatUid,
          chatId,
          messageText,
        )
        if (sendRes.ok) {
          sent = true
          detailMsg = sendRes.messageId ? `Sent (${sendRes.messageId})` : "Sent via TalkJS"
        } else {
          lastErr = sendRes.error
        }
      }

      if (!sent && apiKeyInfo && cleanNumericOrderId) {
        const v2Res = await sendGameboostV2CurrencyOrderMessage(
          apiKeyInfo.key,
          cleanNumericOrderId,
          messageText,
        )
        if (v2Res.ok) {
          sent = true
          detailMsg = "Sent via GameBoost v2 API"
        } else {
          lastErr = v2Res.error
        }
      }

      if (!sent && !chatId && !cleanNumericOrderId) {
        results.push({
          buyerUsername: buyerUsername || extOrderId || "unknown",
          status: "not_found",
          detail: "No GameBoost conversation ID or order ID found for this buyer/order.",
        })
        continue
      }

      if (!sent) {
        const errDetail =
          lastErr ||
          (!chatId
            ? "No GameBoost conversation ID found for this buyer/order."
            : "Failed to send GameBoost message.")
        results.push({
          buyerUsername: buyerUsername || extOrderId || "unknown",
          status: "failed",
          detail: errDetail,
        })
        if (/auth|token|expired|401/i.test(errDetail)) {
          stopped = true
          break
        }
      } else {
        if (matchedEntryId) {
          await db.update(entries).set({ greetingMessageSent: true }).where(eq(entries.id, matchedEntryId)).catch(() => {})
        }
        results.push({
          buyerUsername: buyerUsername || extOrderId || "unknown",
          status: "sent",
          detail: detailMsg,
        })
      }
    }

    return NextResponse.json({ results, stopped })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/messages failed:", err)
    return NextResponse.json({ error: "Failed to send GameBoost message(s)" }, { status: 500 })
  }
}
