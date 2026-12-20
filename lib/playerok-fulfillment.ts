import crypto from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import { getBotMedia, mimeToExtension } from "@/lib/bot-media"
import {
  type DealFetchContext,
  type DealNode,
  fetchPlayerokDealDetails,
  isInvalidOrdersQuery,
  mergeDealNodes,
  scanOrdersQueryForDeals,
} from "@/lib/playerok-deal-fetch"
import { sanitizeUuid, UUID_SQL_REGEX } from "@/lib/playerok-order-utils"
import {
  DEFAULT_PLAYEROK_USER_AGENT,
  formatPlayerokAuthHttpError,
  getLatestPlayerokSession,
  isPlayerokGraphqlAuthError,
  playerokFetch,
  refreshPlayerokSessionCookies,
  type PlayerokSessionRecord,
} from "@/lib/playerok-session"

export function isPlayerokOrderRecord(
  source?: string | null,
  platform?: string | null,
): boolean {
  if (source?.trim().toLowerCase() === "playerok") return true
  const normalizedPlatform = platform?.trim().toLowerCase() ?? ""
  return normalizedPlatform === "po" || normalizedPlatform === "playerok"
}

export const PLAYEROK_COMPLETION_MESSAGE =
  "Готово ✅\nМы вышли из вашей учетной записи и удалили ваши данные со своей стороны 😊👍"
export const PLAYEROK_AUTH_MESSAGE =
  "Пожалуйста, подождите немного — я обрабатываю ваше пополнение ⌛\n\nПримечание: из-за высокой нагрузки на систему процесс пополнения может занять до 1 часа."

export type PlayerokFulfillmentResult = {
  attempted: boolean
  messageSent: boolean
  dealCompleted: boolean
  chatId: string | null
  dealId: string | null
  error: string | null
}

export type PlayerokAuthMessageResult = {
  attempted: boolean
  sent: boolean
  alreadySent: boolean
  chatId: string | null
  error: string | null
}

const UPLOAD_CHAT_IMAGE_MUTATION = `
  mutation uploadChatImageIntoTemporaryStore($file: Upload!, $input: UploadTemporaryAttachmentInput!) {
    uploadChatImageIntoTemporaryStore(file: $file, input: $input) {
      expiresAt
      id
      url
      chatId
      clientAttachmentId
      __typename
    }
  }
`

const CREATE_CHAT_MESSAGE_MUTATION = `
  mutation createChatMessage($input: CreateChatMessageInput!) {
    createChatMessage(input: $input) {
      id
      text
      createdAt
      images {
        id
        url
        __typename
      }
      __typename
    }
  }
`

const UPDATE_DEAL_MUTATION = `
  mutation updateDeal($input: UpdateItemDealInput!) {
    updateDeal(input: $input) {
      id
      status
      prevStatus
      completedAt
      __typename
    }
  }
`

function buildPlayerokHeaders(
  session: PlayerokSessionRecord,
  op: string,
  path: string,
  referer: string,
  includeJsonContentType = true,
): Record<string, string> {
  return {
    Accept: "*/*",
    ...(includeJsonContentType ? { "Content-Type": "application/json" } : {}),
    Cookie: session.cookies,
    "User-Agent": session.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
    Origin: "https://playerok.com",
    Referer: referer,
    "apollo-require-preflight": "true",
    "apollographql-client-name": "web",
    "x-gql-op": op,
    "x-gql-path": path,
    "x-timezone-offset": String(new Date().getTimezoneOffset()),
  }
}

async function parsePlayerokGraphqlResponse<T>(
  response: Response,
): Promise<{ ok: true; data: T } | { ok: false; error: string; isAuthError?: boolean }> {
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        isAuthError: response.status === 401,
        error: await formatPlayerokAuthHttpError(response),
      }
    }

    let detail = `HTTP ${response.status}`
    try {
      const text = await response.text()
      const parsed = JSON.parse(text) as { errors?: Array<{ message?: string }>; message?: string }
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        detail = parsed.errors.map((e) => e?.message || "GraphQL error").join("; ")
      } else if (parsed?.message) {
        detail = parsed.message
      } else if (text.trim()) {
        detail = text.trim().slice(0, 200)
      }
    } catch {
      // Preserve HTTP status fallback when response is not JSON.
    }
    return { ok: false, error: detail }
  }

  let json: { data?: T; errors?: Array<{ message?: string; extensions?: { code?: string } }> }
  try {
    json = (await response.json()) as {
      data?: T
      errors?: Array<{ message?: string; extensions?: { code?: string } }>
    }
  } catch {
    return { ok: false, error: "Invalid JSON response from Playerok" }
  }

  if (Array.isArray(json.errors) && json.errors.length > 0) {
    const msg = json.errors.map((e) => e?.message || "GraphQL error").join("; ")
    return {
      ok: false,
      isAuthError: isPlayerokGraphqlAuthError(json.errors),
      error: msg || "GraphQL error returned by Playerok",
    }
  }

  return { ok: true, data: (json.data ?? {}) as T }
}

function createPlayerokDealResolver(
  dealId: string | null,
  session: PlayerokSessionRecord,
): () => Promise<{ deal: DealNode | null; error: string | null }> {
  let cachedResolution: Promise<{ deal: DealNode | null; error: string | null }> | null = null

  return async () => {
    if (cachedResolution) return cachedResolution
    cachedResolution = (async () => {
      if (!dealId || !session.cookies) return { deal: null, error: null }
      const ctx: DealFetchContext = {
        preferredVariantIndex: null,
        authFailedError: null,
      }
      const direct = await fetchPlayerokDealDetails(dealId, session, ctx)
      let deal = direct.deal
      let firstError = direct.authError || direct.errors[0] || null

      const resolvedChatFromDirect = sanitizeUuid(
        deal?.chat?.id ? String(deal.chat.id) : deal?.chatId ? String(deal.chatId) : null,
      )
      const needsHistoryScan = !deal || !resolvedChatFromDirect || !deal.status

      if (
        needsHistoryScan &&
        !ctx.authFailedError &&
        session.ordersQuery &&
        !isInvalidOrdersQuery(session.ordersQuery)
      ) {
        let parsedVars: Record<string, unknown> = {}
        if (session.ordersVariables) {
          try {
            parsedVars = JSON.parse(session.ordersVariables) as Record<string, unknown>
          } catch {
            // Ignore malformed cached variables JSON.
          }
        }
        const scanResult = await scanOrdersQueryForDeals({
          cookieString: session.cookies,
          session,
          ordersQuery: session.ordersQuery,
          ordersVariables: parsedVars,
          neededIds: new Set([dealId.toLowerCase()]),
          includeDefaultVariables: true,
          includeRefunded: true,
          maxPagesPerVariant: 5,
        })
        const matched = scanResult.dealsById.get(dealId.toLowerCase())
        if (matched?.id) {
          deal = deal ? mergeDealNodes(deal, matched) : mergeDealNodes(undefined, matched)
        }
        if (!firstError) {
          firstError = scanResult.authError || scanResult.errors[0] || null
        }
      }

      return { deal, error: firstError }
    })()
    return cachedResolution
  }
}

async function resolveOrderPlayerokChatId(params: {
  orderId: number
  existingChatId: string | null
  buyerUsername: string | null
  resolveDealFromPlayerok: () => Promise<{ deal: DealNode | null; error: string | null }>
}): Promise<{ chatId: string | null; dealFetchError: string | null }> {
  let resolvedChatId = sanitizeUuid(params.existingChatId)
  let dealFetchError: string | null = null

  if (!resolvedChatId && params.buyerUsername?.trim()) {
    const userRows = await db
      .select({ chatId: entries.chatId })
      .from(entries)
      .where(
        sql`LOWER(${entries.buyerUsername}) = LOWER(${params.buyerUsername.trim()}) AND ${entries.chatId} IS NOT NULL AND ${entries.chatId} ~* ${UUID_SQL_REGEX}`,
      )
      .limit(1)
    resolvedChatId = sanitizeUuid(userRows[0]?.chatId)
  }

  if (!resolvedChatId) {
    try {
      const dealResult = await params.resolveDealFromPlayerok()
      dealFetchError = dealResult.error
      resolvedChatId = sanitizeUuid(
        dealResult.deal?.chat?.id
          ? String(dealResult.deal.chat.id)
          : dealResult.deal?.chatId
            ? String(dealResult.deal.chatId)
            : null,
      )
      if (!resolvedChatId && dealResult.deal?.user?.username?.trim()) {
        const dealBuyer = dealResult.deal.user.username.trim()
        const userRows = await db
          .select({ chatId: entries.chatId })
          .from(entries)
          .where(
            sql`LOWER(${entries.buyerUsername}) = LOWER(${dealBuyer}) AND ${entries.chatId} IS NOT NULL AND ${entries.chatId} ~* ${UUID_SQL_REGEX}`,
          )
          .limit(1)
        resolvedChatId = sanitizeUuid(userRows[0]?.chatId)
      }
    } catch {
      // Fall through to missing chatId handling.
    }
  }

  if (resolvedChatId && resolvedChatId !== params.existingChatId) {
    await db
      .update(entries)
      .set({ chatId: resolvedChatId })
      .where(eq(entries.id, params.orderId))
  } else if (!resolvedChatId && params.existingChatId) {
    // Clear corrupted non-UUID chat IDs so stale broken values (e.g. truncated hex prefixes) are purged.
    await db
      .update(entries)
      .set({ chatId: null })
      .where(eq(entries.id, params.orderId))
  }

  return { chatId: resolvedChatId, dealFetchError }
}

async function sendPlayerokChatMessage(params: {
  session: PlayerokSessionRecord
  chatId: string
  text: string
  imagesIds?: string[]
}): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
  const execute = () =>
    playerokFetch(params.session, "https://playerok.com/graphql", {
      method: "POST",
      headers: buildPlayerokHeaders(
        params.session,
        "createChatMessage",
        "/chats/[id]",
        `https://playerok.com/chats/${encodeURIComponent(params.chatId)}`,
        true,
      ),
      body: JSON.stringify({
        operationName: "createChatMessage",
        variables: {
          input: {
            chatId: params.chatId,
            imagesIds: params.imagesIds ?? [],
            text: params.text,
          },
        },
        query: CREATE_CHAT_MESSAGE_MUTATION,
      }),
    })

  let msgParsed = await parsePlayerokGraphqlResponse<{
    createChatMessage?: { id?: string } | null
  }>(await execute())

  if (
    !msgParsed.ok &&
    msgParsed.isAuthError &&
    !params.session.refreshAttempted &&
    (await refreshPlayerokSessionCookies(params.session))
  ) {
    msgParsed = await parsePlayerokGraphqlResponse<{
      createChatMessage?: { id?: string } | null
    }>(await execute())
  }

  if (!msgParsed.ok) {
    return { ok: false, error: msgParsed.error }
  }
  const messageId = msgParsed.data.createChatMessage?.id
  if (!messageId) {
    return { ok: false, error: "Playerok returned no message ID." }
  }
  return { ok: true, messageId }
}

export async function sendPlayerokAuthMessage(orderId: number): Promise<PlayerokAuthMessageResult> {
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
        chatId: entries.chatId,
        playerokAuthMessageSent: entries.playerokAuthMessageSent,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const order = rows[0]
    if (!order || !isPlayerokOrderRecord(order.source, order.platform)) {
      return { attempted: false, sent: false, alreadySent: false, chatId: null, error: null }
    }

    chatId = sanitizeUuid(order.chatId)
    if (order.playerokAuthMessageSent) {
      return { attempted: false, sent: true, alreadySent: true, chatId, error: null }
    }

    const session = await getLatestPlayerokSession()
    if (!session) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error:
          "No Playerok session cookies saved on Ledger. Click [Sync Cookies] in the extension first.",
      }
    }

    const dealId = (order.externalOrderId || order.u7buyOrderId || "").trim() || null
    const resolveDealFromPlayerok = createPlayerokDealResolver(dealId, session)
    const chatResolution = await resolveOrderPlayerokChatId({
      orderId,
      existingChatId: order.chatId,
      buyerUsername: order.buyerUsername,
      resolveDealFromPlayerok,
    })
    chatId = chatResolution.chatId

    if (!chatId) {
      const error = chatResolution.dealFetchError
        ? `No Playerok chat ID found for this order (${chatResolution.dealFetchError}).`
        : "No Playerok chat ID found for this order. Sync orders/chats via the extension first."
      return { attempted: true, sent: false, alreadySent: false, chatId: null, error }
    }

    const sentResult = await sendPlayerokChatMessage({
      session,
      chatId,
      text: PLAYEROK_AUTH_MESSAGE,
      imagesIds: [],
    })

    if (!sentResult.ok) {
      return {
        attempted: true,
        sent: false,
        alreadySent: false,
        chatId,
        error: sentResult.error,
      }
    }

    await db
      .update(entries)
      .set({ playerokAuthMessageSent: true })
      .where(eq(entries.id, orderId))

    return { attempted: true, sent: true, alreadySent: false, chatId, error: null }
  } catch (err) {
    const errMsg =
      err instanceof Error ? err.message : "Unexpected error sending Playerok auth message"
    console.warn(`[Playerok Auth Message] Failed for order ${orderId}:`, err)
    return { attempted: true, sent: false, alreadySent: false, chatId, error: errMsg }
  }
}

export async function fulfillOrderOnPlayerok(input: {
  orderId: number
  imageBuffer?: Buffer
  mimeType?: string
  messageText?: string
  allowWithoutImage?: boolean
  forceSendMessage?: boolean
}): Promise<PlayerokFulfillmentResult> {
  let messageSent = false
  let dealCompleted = false
  let chatId: string | null = null
  let dealId: string | null = null
  const completionText = (input.messageText ?? PLAYEROK_COMPLETION_MESSAGE).trim() || PLAYEROK_COMPLETION_MESSAGE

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
        chatId: entries.chatId,
        proofImageUrl: entries.proofImageUrl,
        playerokMessageSent: entries.playerokMessageSent,
        playerokDealCompleted: entries.playerokDealCompleted,
        playerokDeliveryError: entries.playerokDeliveryError,
      })
      .from(entries)
      .where(eq(entries.id, input.orderId))
      .limit(1)

    const order = rows[0]
    if (!order) {
      return {
        attempted: false,
        messageSent: false,
        dealCompleted: false,
        chatId: null,
        dealId: null,
        error: "Order not found",
      }
    }

    messageSent = Boolean(order.playerokMessageSent)
    dealCompleted = Boolean(order.playerokDealCompleted)
    chatId = sanitizeUuid(order.chatId)
    dealId = (order.externalOrderId || order.u7buyOrderId || "").trim() || null

    const isPlayerok = isPlayerokOrderRecord(order.source, order.platform)
    if (!isPlayerok || !dealId) {
      return {
        attempted: false,
        messageSent,
        dealCompleted,
        chatId,
        dealId,
        error: null,
      }
    }

    if (messageSent && dealCompleted && !input.forceSendMessage) {
      if (order.playerokDeliveryError) {
        await db
          .update(entries)
          .set({ playerokDeliveryError: null })
          .where(eq(entries.id, input.orderId))
      }
      return {
        attempted: true,
        messageSent: true,
        dealCompleted: true,
        chatId,
        dealId,
        error: null,
      }
    }

    const session = await getLatestPlayerokSession()
    if (!session) {
      const noCookieError =
        "No Playerok session cookies saved on Ledger. Click [Sync Cookies] in the extension first."
      await db
        .update(entries)
        .set({ playerokDeliveryError: noCookieError })
        .where(eq(entries.id, input.orderId))
      return {
        attempted: true,
        messageSent,
        dealCompleted,
        chatId,
        dealId,
        error: noCookieError,
      }
    }

    const resolveDealFromPlayerok = createPlayerokDealResolver(dealId, session)

    const errors: string[] = []

    if (!messageSent || Boolean(input.forceSendMessage)) {
      const chatResolution = await resolveOrderPlayerokChatId({
        orderId: input.orderId,
        existingChatId: order.chatId,
        buyerUsername: order.buyerUsername,
        resolveDealFromPlayerok,
      })
      chatId = chatResolution.chatId

      if (!chatId) {
        errors.push(
          chatResolution.dealFetchError
            ? `No Playerok chat ID found for this order (${chatResolution.dealFetchError}). Click [Sync Cookies] in the extension or open the deal on Playerok and retry.`
            : "No Playerok chat ID found for this order. Sync orders/chats via the extension first.",
        )
      } else {
        let imgBuffer = input.imageBuffer
        let imgMimeType = input.mimeType

        if (!imgBuffer || !imgMimeType) {
          const mediaMatch = (order.proofImageUrl ?? "").match(/\/api\/media\/([0-9a-f-]{36})/i)
          if (mediaMatch) {
            const media = await getBotMedia(mediaMatch[1])
            if (media) {
              imgBuffer = media.data
              imgMimeType = media.mimeType
            }
          }
        }

        if (!imgBuffer || !imgMimeType) {
          if (input.allowWithoutImage) {
            try {
              const msgResult = await sendPlayerokChatMessage({
                session,
                chatId,
                text: completionText,
                imagesIds: [],
              })
              if (!msgResult.ok) {
                errors.push(`Chat message failed: ${msgResult.error}`)
              } else {
                messageSent = true
                await db
                  .update(entries)
                  .set({ playerokMessageSent: true })
                  .where(eq(entries.id, input.orderId))
              }
            } catch (err) {
              errors.push(
                `Chat delivery error: ${err instanceof Error ? err.message : "Network error"}`,
              )
            }
          } else {
            errors.push("Proof screenshot not found in storage.")
          }
        } else {
          try {
            const resolvedBuffer = imgBuffer
            const resolvedMimeType = imgMimeType
            const ext = mimeToExtension(resolvedMimeType)
            const targetChatId = chatId
            const buildUploadFormData = () => {
              const formData = new FormData()
              formData.append(
                "operations",
                JSON.stringify({
                  operationName: "uploadChatImageIntoTemporaryStore",
                  variables: {
                    file: null,
                    input: {
                      chatId: targetChatId,
                      clientAttachmentId: crypto.randomUUID(),
                    },
                  },
                  query: UPLOAD_CHAT_IMAGE_MUTATION,
                }),
              )
              formData.append("map", JSON.stringify({ "1": ["variables.file"] }))
              formData.append(
                "1",
                new File([new Uint8Array(resolvedBuffer)], `chat-image-${Date.now()}.${ext}`, {
                  type: resolvedMimeType,
                }),
              )
              return formData
            }

            const runUpload = () =>
              playerokFetch(session, "https://playerok.com/graphql", {
                method: "POST",
                headers: buildPlayerokHeaders(
                  session,
                  "uploadChatImageIntoTemporaryStore",
                  "/chats/[id]",
                  `https://playerok.com/chats/${encodeURIComponent(targetChatId)}`,
                  false,
                ),
                body: buildUploadFormData(),
                retryBodyFactory: buildUploadFormData,
              })

            let uploadParsed = await parsePlayerokGraphqlResponse<{
              uploadChatImageIntoTemporaryStore?: { id?: string } | null
            }>(await runUpload())

            if (
              !uploadParsed.ok &&
              uploadParsed.isAuthError &&
              !session.refreshAttempted &&
              (await refreshPlayerokSessionCookies(session))
            ) {
              uploadParsed = await parsePlayerokGraphqlResponse<{
                uploadChatImageIntoTemporaryStore?: { id?: string } | null
              }>(await runUpload())
            }

            if (!uploadParsed.ok) {
              errors.push(`Proof upload failed: ${uploadParsed.error}`)
            } else {
              const uploadedImageId = uploadParsed.data.uploadChatImageIntoTemporaryStore?.id
              if (!uploadedImageId) {
                errors.push("Proof upload failed: Playerok did not return an attachment ID.")
              } else {
                const msgResult = await sendPlayerokChatMessage({
                  session,
                  chatId,
                  text: completionText,
                  imagesIds: [uploadedImageId],
                })

                if (!msgResult.ok) {
                  errors.push(`Chat message failed: ${msgResult.error}`)
                } else {
                  messageSent = true
                  await db
                    .update(entries)
                    .set({ playerokMessageSent: true })
                    .where(eq(entries.id, input.orderId))
                }
              }
            }
          } catch (err) {
            errors.push(
              `Chat delivery error: ${err instanceof Error ? err.message : "Network error"}`,
            )
          }
        }
      }
    }

    if (!dealCompleted) {
      try {
        const targetDealId = dealId
        const runDealUpdate = () =>
          playerokFetch(session, "https://playerok.com/graphql", {
            method: "POST",
            headers: buildPlayerokHeaders(
              session,
              "updateDeal",
              "/deal/[id]",
              `https://playerok.com/deal/${encodeURIComponent(targetDealId)}`,
              true,
            ),
            body: JSON.stringify({
              operationName: "updateDeal",
              variables: {
                input: {
                  id: targetDealId,
                  status: "SENT",
                },
              },
              query: UPDATE_DEAL_MUTATION,
            }),
          })

        let dealParsed = await parsePlayerokGraphqlResponse<{
          updateDeal?: { id?: string; status?: string } | null
        }>(await runDealUpdate())

        if (
          !dealParsed.ok &&
          dealParsed.isAuthError &&
          !session.refreshAttempted &&
          (await refreshPlayerokSessionCookies(session))
        ) {
          dealParsed = await parsePlayerokGraphqlResponse<{
            updateDeal?: { id?: string; status?: string } | null
          }>(await runDealUpdate())
        }

        if (dealParsed.ok && dealParsed.data.updateDeal?.id) {
          dealCompleted = true
        } else {
          // Verify whether the deal was already marked SENT/CONFIRMED manually on Playerok.
          let verifiedAlreadyDone = false
          try {
            const dealResult = await resolveDealFromPlayerok()
            const remoteStatus = String(dealResult.deal?.status ?? "")
              .trim()
              .toUpperCase()
            if (remoteStatus === "SENT" || remoteStatus === "CONFIRMED" || remoteStatus === "COMPLETED") {
              verifiedAlreadyDone = true
            }
          } catch {
            // Keep original updateDeal error below.
          }

          if (verifiedAlreadyDone) {
            dealCompleted = true
          } else {
            errors.push(
              `Mark completed failed: ${dealParsed.ok ? "Playerok returned no deal ID" : dealParsed.error}`,
            )
          }
        }

        if (dealCompleted) {
          await db
            .update(entries)
            .set({ playerokDealCompleted: true })
            .where(eq(entries.id, input.orderId))
        }
      } catch (err) {
        errors.push(
          `Mark completed error: ${err instanceof Error ? err.message : "Network error"}`,
        )
      }
    }

    const finalError = errors.length > 0 ? errors.join(" | ") : null
    await db
      .update(entries)
      .set({ playerokDeliveryError: finalError })
      .where(eq(entries.id, input.orderId))

    return {
      attempted: true,
      messageSent,
      dealCompleted,
      chatId,
      dealId,
      error: finalError,
    }
  } catch (err) {
    const errMsg =
      err instanceof Error ? err.message : "Unexpected error syncing completion to Playerok"
    console.error("[Playerok Fulfillment] Unexpected failure:", err)
    try {
      await db
        .update(entries)
        .set({ playerokDeliveryError: errMsg })
        .where(eq(entries.id, input.orderId))
    } catch {
      // Ignore secondary DB failure during best-effort error recording.
    }
    return {
      attempted: true,
      messageSent,
      dealCompleted,
      chatId,
      dealId,
      error: errMsg,
    }
  }
}
