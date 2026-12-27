import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { eq, or, sql } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { sanitizeUuid, UUID_SQL_REGEX } from "@/lib/playerok-order-utils"
import {
  DEFAULT_PLAYEROK_USER_AGENT,
  formatPlayerokAuthHttpError,
  getLatestPlayerokSession,
  isPlayerokGraphqlAuthError,
  playerokFetch,
  refreshPlayerokSessionCookies,
} from "@/lib/playerok-session"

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

const CREATE_CHAT_MESSAGE_MUTATION = `
  mutation createChatMessage($input: CreateChatMessageInput!) {
    createChatMessage(input: $input) {
      id
      text
      createdAt
      __typename
    }
  }
`

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = isInternalRequest(request) || Boolean(
      webhookSecret &&
      process.env.WEBHOOK_SECRET &&
      webhookSecret === process.env.WEBHOOK_SECRET
    )

    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json()
    const { recipients, messageText } = body as {
      recipients: RecipientInput[]
      messageText: string
    }

    if (
      !Array.isArray(recipients) ||
      recipients.length === 0 ||
      recipients.length > 20 ||
      typeof messageText !== "string" ||
      !messageText.trim()
    ) {
      return NextResponse.json(
        { error: "Invalid recipients or messageText" },
        { status: 400 }
      )
    }

    await ensureOrderTrackingSchema()

    // 1. Get saved cookies
    const playerokSessionRecord = await getLatestPlayerokSession()
    if (!playerokSessionRecord) {
      return NextResponse.json(
        {
          error: "No Playerok session cookies saved on Ledger. Use the extension widget to sync your cookies first.",
        },
        { status: 400 }
      )
    }

    const results: MessageResult[] = []
    let stopped = false

    for (const recipient of recipients) {
      const buyerUsername = recipient.buyerUsername.trim()
      let chatId = sanitizeUuid(recipient.chatId) ?? undefined

      // Look up chatId in database if not passed
      if (!chatId && recipient.orderId) {
        const orderRows = await db.select({ chatId: entries.chatId })
          .from(entries)
          .where(
            or(
              eq(entries.externalOrderId, recipient.orderId.trim()),
              eq(entries.externalOrderId, recipient.orderId.trim().toLowerCase())
            )
          )
          .limit(1)

        chatId = sanitizeUuid(orderRows[0]?.chatId) ?? undefined
      }

      if (!chatId) {
        // Fallback: look up by buyerUsername case-insensitively for any valid recorded chatId
        const userRows = await db.select({ chatId: entries.chatId })
          .from(entries)
          .where(
            sql`LOWER(${entries.buyerUsername}) = LOWER(${buyerUsername}) AND ${entries.chatId} IS NOT NULL AND ${entries.chatId} ~* ${UUID_SQL_REGEX}`,
          )
          .limit(1)

        chatId = sanitizeUuid(userRows[0]?.chatId) ?? undefined
        if (chatId && recipient.orderId) {
          // Backfill this order's chatId for future lookups
          await db.update(entries)
            .set({ chatId })
            .where(
              or(
                eq(entries.externalOrderId, recipient.orderId.trim()),
                eq(entries.externalOrderId, recipient.orderId.trim().toLowerCase())
              )
            )
        }
      }

      if (!chatId) {
        results.push({
          buyerUsername,
          status: "not_found",
          detail: "No chat ID found for this buyer or order. Sync orders via the extension first.",
        })
        continue
      }

      // 2. Send via Playerok GraphQL with stored cookie
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const response = await playerokFetch(playerokSessionRecord, "https://playerok.com/graphql", {
            method: "POST",
            headers: {
              Accept: "*/*",
              "Content-Type": "application/json",
              Cookie: playerokSessionRecord.cookies,
              "User-Agent": playerokSessionRecord.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
              Origin: "https://playerok.com",
              Referer: `https://playerok.com/chats/${chatId}`,
              "apollo-require-preflight": "true",
              "apollographql-client-name": "web",
              "x-gql-op": "createChatMessage",
              "x-gql-path": `/chats/${chatId}`,
            },
            body: JSON.stringify({
              operationName: "createChatMessage",
              variables: {
                input: {
                  chatId,
                  text: messageText,
                },
              },
              query: CREATE_CHAT_MESSAGE_MUTATION,
            }),
          })

          if (!response.ok) {
            let errDetail = `HTTP ${response.status}`
            if (response.status === 401 || response.status === 403) {
              errDetail = await formatPlayerokAuthHttpError(response)
            } else {
              try {
                const text = await response.text()
                const parsed = JSON.parse(text)
                if (parsed?.errors?.length > 0) {
                  errDetail = parsed.errors.map((e: { message?: string }) => e.message).join("; ")
                } else if (parsed?.message) {
                  errDetail = parsed.message
                }
              } catch {
                // Ignore non-JSON error body.
              }
            }

            results.push({
              buyerUsername,
              status: response.status >= 500 ? "uncertain" : "failed",
              detail: errDetail,
            })
            stopped = true
            break
          }

          const data = (await response.json()) as {
            data?: { createChatMessage?: { id?: string } | null } | null
            errors?: Array<{ message?: string; extensions?: { code?: string } }>
          }
          if (data.errors && data.errors.length > 0) {
            if (
              attempt === 0 &&
              isPlayerokGraphqlAuthError(data.errors) &&
              !playerokSessionRecord.refreshAttempted &&
              (await refreshPlayerokSessionCookies(playerokSessionRecord))
            ) {
              continue
            }
            const msg = data.errors.map((e) => e.message).join("; ")
            results.push({
              buyerUsername,
              status: "failed",
              detail: msg || "GraphQL error returned by Playerok",
            })
            stopped = true
            break
          }

          const createdId = data?.data?.createChatMessage?.id
          if (!createdId) {
            results.push({
              buyerUsername,
              status: "uncertain",
              detail: "No message ID returned by Playerok",
            })
            stopped = true
            break
          }

          results.push({
            buyerUsername,
            status: "sent",
            detail: "Message sent directly by Ledger server.",
          })

          await delay(1000)
          break
        }
        if (stopped) break
      } catch (err) {
        results.push({
          buyerUsername,
          status: "failed",
          detail: err instanceof Error ? err.message : "Network failure communicating with Playerok",
        })
        stopped = true
        break
      }
    }

    return NextResponse.json({ results, stopped })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to process message batch" },
      { status: 500 }
    )
  }
}
