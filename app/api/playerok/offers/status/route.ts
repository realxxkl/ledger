import { NextRequest, NextResponse } from "next/server"
import { eq, inArray } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOffersSchema } from "@/lib/db/ensure-offers-schema"
import { offers } from "@/lib/db/schema"
import {
  DEFAULT_PLAYEROK_USER_AGENT,
  getLatestPlayerokSession,
  playerokFetch,
  type PlayerokSessionRecord,
} from "@/lib/playerok-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type LocalOfferStatus = "APPROVED" | "PENDING" | "PAUSED" | "DELETED"

type RemoteItemStatus = {
  rawStatus: string
  onSale: boolean
  localStatus: LocalOfferStatus
}

type FailedOfferResult = {
  id: string
  error: string
  rateLimited?: boolean
  retryAfterMs?: number | null
  nonRetryable?: boolean
  remoteStatus?: string | null
  authError?: boolean
}

const ACTIVE_REMOTE_STATUSES = new Set([
  "APPROVED",
  "ACTIVE",
  "PUBLISHED",
  "ON_SALE",
  "READY",
])

const DELETED_REMOTE_STATUSES = new Set(["DELETED", "REMOVED"])

const PENDING_REMOTE_STATUSES = new Set([
  "PENDING",
  "PENDING_MODERATION",
  "MODERATION",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parsePlayerokErrorBody(rawText: string, httpStatus: number): string {
  const trimmed = rawText.trim()
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isRecord(parsed)) {
        if (typeof parsed.message === "string" && parsed.message.trim()) {
          return parsed.message.trim()
        }
        if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
          const messages = parsed.errors
            .map((e) => (isRecord(e) && typeof e.message === "string" ? e.message.trim() : ""))
            .filter(Boolean)
          if (messages.length > 0) {
            return messages.join("; ")
          }
        }
      }
    } catch {
      // Fallback to raw trimmed response text when body is not JSON.
    }
    return trimmed.slice(0, 200)
  }
  return `HTTP ${httpStatus}`
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  if (!trimmed) return null

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000)
    return Number.isFinite(ms) && ms > 0 ? Math.min(30_000, Math.max(1_000, ms)) : null
  }

  const parsedDate = Date.parse(trimmed)
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now()
    if (delta > 0) {
      return Math.min(30_000, Math.max(1_000, Math.round(delta)))
    }
  }

  return null
}

function mapRemoteItemStatus(rawStatus: string): RemoteItemStatus {
  const normalized = rawStatus.trim().toUpperCase()
  if (ACTIVE_REMOTE_STATUSES.has(normalized)) {
    return { rawStatus: normalized, onSale: true, localStatus: "APPROVED" }
  }
  if (DELETED_REMOTE_STATUSES.has(normalized)) {
    return { rawStatus: normalized, onSale: false, localStatus: "DELETED" }
  }
  if (PENDING_REMOTE_STATUSES.has(normalized)) {
    return { rawStatus: normalized, onSale: false, localStatus: "PENDING" }
  }
  return { rawStatus: normalized, onSale: false, localStatus: "PAUSED" }
}

const ITEM_STATUS_QUERIES = [
  `query item($id: UUID!) {
    item(id: $id) {
      __typename
      ... on MyItem { id status name }
      ... on ForeignItem { id status name }
    }
  }`,
  `query item($id: ID!) {
    item(id: $id) {
      __typename
      ... on MyItem { id status name }
      ... on ForeignItem { id status name }
    }
  }`,
  `query item($id: UUID!) {
    item(id: $id) {
      id
      status
      name
    }
  }`,
]

async function fetchPlayerokItemLiveStatus(
  itemId: string,
  session: PlayerokSessionRecord,
): Promise<RemoteItemStatus | null> {
  const userAgent = session.userAgent || DEFAULT_PLAYEROK_USER_AGENT

  for (const query of ITEM_STATUS_QUERIES) {
    try {
      const resp = await playerokFetch(session, "https://playerok.com/graphql", {
        method: "POST",
        headers: {
          Accept: "*/*",
          "Content-Type": "application/json",
          Cookie: session.cookies,
          "User-Agent": userAgent,
          Origin: "https://playerok.com",
          Referer: "https://playerok.com/",
          "apollo-require-preflight": "true",
          "apollographql-client-name": "web",
          "x-gql-op": "item",
        },
        body: JSON.stringify({
          operationName: "item",
          query,
          variables: { id: itemId },
        }),
      })

      if (resp.status === 401 || resp.status === 403 || resp.status === 429) {
        return null
      }

      const payload = (await resp.json().catch(() => null)) as unknown
      if (isRecord(payload) && isRecord(payload.data) && isRecord(payload.data.item)) {
        const statusVal = payload.data.item.status
        if (typeof statusVal === "string" && statusVal.trim()) {
          return mapRemoteItemStatus(statusVal)
        }
      }
    } catch {
      // Try next query variant.
    }
  }

  try {
    const restResp = await playerokFetch(
      session,
      `https://playerok.com/rest-api/public/item/${encodeURIComponent(itemId)}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Cookie: session.cookies,
          "User-Agent": userAgent,
          Origin: "https://playerok.com",
          Referer: "https://playerok.com/",
        },
      },
    )
    if (!restResp.ok) return null
    const restJson = (await restResp.json().catch(() => null)) as unknown
    if (isRecord(restJson)) {
      const nestedData = isRecord(restJson.data) ? restJson.data : null
      const statusVal =
        (typeof restJson.status === "string" && restJson.status.trim() ? restJson.status : null) ??
        (nestedData && typeof nestedData.status === "string" && nestedData.status.trim()
          ? nestedData.status
          : null)
      if (statusVal) {
        return mapRemoteItemStatus(statusVal)
      }
    }
  } catch {
    // Non-fatal fallback failure when PlayerOK item details cannot be fetched.
  }

  return null
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    const webhookSecret = request.headers.get("x-webhook-secret")
    const isWebhookAuthorized = Boolean(
      webhookSecret &&
        process.env.WEBHOOK_SECRET &&
        webhookSecret === process.env.WEBHOOK_SECRET,
    )

    if (!session?.user && !isWebhookAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    if (!isRecord(rawBody)) {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    const action = rawBody.action
    if (action !== "republish" && action !== "discontinue") {
      return NextResponse.json(
        {
          error:
            "Invalid action. Must be 'republish' (put on sale) or 'discontinue' (take off sale).",
        },
        { status: 400 },
      )
    }

    const rawIds: string[] = []
    if (typeof rawBody.itemId === "string" && rawBody.itemId.trim()) {
      rawIds.push(rawBody.itemId.trim())
    }
    if (Array.isArray(rawBody.itemIds)) {
      for (const id of rawBody.itemIds) {
        if (typeof id === "string" && id.trim()) {
          rawIds.push(id.trim())
        }
      }
    }

    const itemIds = Array.from(new Set(rawIds))
    if (itemIds.length === 0) {
      return NextResponse.json({ error: "No offer ID(s) provided." }, { status: 400 })
    }

    const playerokSessionRecord = await getLatestPlayerokSession()
    if (!playerokSessionRecord) {
      return NextResponse.json(
        {
          error:
            "No Playerok session cookies saved yet. Click [Sync Cookies] in the extension widget first.",
        },
        { status: 400 },
      )
    }

    await ensureOffersSchema()

    const onSale = action === "republish"
    const isMultiItem = itemIds.length > 1
    const maxRateLimitAttempts = isMultiItem ? 3 : 2
    let interItemDelayMs = 2_000

    const successfulIds: string[] = []
    const directlyUpdatedIds: string[] = []
    const alreadyInStateIds: string[] = []
    const failedIds: FailedOfferResult[] = []

    const baseHeaders: Record<string, string> = {
      Accept: "*/*",
      "User-Agent": playerokSessionRecord.userAgent || DEFAULT_PLAYEROK_USER_AGENT,
      Origin: "https://playerok.com",
      Referer: "https://playerok.com/",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    }

    for (let idx = 0; idx < itemIds.length; idx += 1) {
      const itemId = itemIds[idx]
      const url = `https://playerok.com/rest-api/public/item/${encodeURIComponent(itemId)}/${action}`
      let stopBatchForAuth = false

      for (let attempt = 0; attempt < maxRateLimitAttempts; attempt += 1) {
        try {
          const response = await playerokFetch(playerokSessionRecord, url, {
            method: "POST",
            headers: {
              ...baseHeaders,
              Cookie: playerokSessionRecord.cookies,
            },
          })

          if (response.ok) {
            successfulIds.push(itemId)
            directlyUpdatedIds.push(itemId)
            break
          }

          if (response.status === 429) {
            const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"))
            interItemDelayMs = 3_500

            if (attempt + 1 < maxRateLimitAttempts) {
              const serverWaitMs = isMultiItem
                ? Math.min(Math.max(retryAfterMs ?? 0, attempt === 0 ? 3_500 : 6_000), 10_000)
                : Math.min(retryAfterMs ?? 3_000, 4_000)
              await sleep(serverWaitMs)
              continue
            }

            failedIds.push({
              id: itemId,
              error: "Playerok rate limit reached (429). Waiting before retry.",
              rateLimited: true,
              retryAfterMs: retryAfterMs ?? 6_000,
            })
            break
          }

          if (response.status === 401 || response.status === 403) {
            failedIds.push({
              id: itemId,
              error:
                "Cloudflare blocked request or session cookies expired. Click [Sync Cookies] in the extension.",
              authError: true,
            })
            stopBatchForAuth = true
            break
          }

          const errText = await response.text().catch(() => "")
          const parsedMessage = parsePlayerokErrorBody(errText, response.status)

          if (response.status === 400) {
            const live = await fetchPlayerokItemLiveStatus(itemId, playerokSessionRecord)
            const now = new Date()

            if (live && live.onSale === onSale) {
              await db
                .update(offers)
                .set({
                  onSale: live.onSale,
                  keepInSale: live.onSale,
                  status: live.localStatus,
                  syncStatus: "SYNCED",
                  lastSyncedAt: now,
                  updatedAt: now,
                })
                .where(eq(offers.externalOfferId, itemId))

              successfulIds.push(itemId)
              alreadyInStateIds.push(itemId)
              break
            }

            if (live && live.onSale !== onSale) {
              await db
                .update(offers)
                .set({
                  onSale: live.onSale,
                  keepInSale: live.onSale,
                  status: live.localStatus,
                  syncStatus: "SYNCED",
                  lastSyncedAt: now,
                  updatedAt: now,
                })
                .where(eq(offers.externalOfferId, itemId))

              failedIds.push({
                id: itemId,
                error: `Cannot ${action === "republish" ? "put on sale" : "take off sale"} — Playerok status is ${live.rawStatus}.`,
                nonRetryable: true,
                remoteStatus: live.rawStatus,
              })
              break
            }

            failedIds.push({
              id: itemId,
              error: `Playerok rejected status update: ${parsedMessage}`,
              nonRetryable: true,
            })
            break
          }

          failedIds.push({
            id: itemId,
            error: parsedMessage,
          })
          break
        } catch (err) {
          failedIds.push({
            id: itemId,
            error: err instanceof Error ? err.message : "Network error",
          })
          break
        }
      }

      if (stopBatchForAuth) {
        break
      }

      if (isMultiItem && idx + 1 < itemIds.length) {
        await sleep(interItemDelayMs)
      }
    }

    if (directlyUpdatedIds.length > 0) {
      const now = new Date()
      await db
        .update(offers)
        .set({
          onSale,
          keepInSale: onSale,
          status: onSale ? "APPROVED" : "PAUSED",
          syncStatus: "SYNCED",
          lastSyncedAt: now,
          updatedAt: now,
        })
        .where(inArray(offers.externalOfferId, directlyUpdatedIds))
    }

    if (successfulIds.length === 0 && failedIds.length > 0) {
      const firstFailure = failedIds[0]
      const responseStatus = firstFailure.rateLimited ? 429 : 400
      return NextResponse.json(
        {
          success: false,
          error: firstFailure.error || "Failed to change offer status on Playerok.",
          rateLimited: Boolean(firstFailure.rateLimited),
          retryAfterMs: firstFailure.retryAfterMs ?? null,
          nonRetryable: Boolean(firstFailure.nonRetryable),
          remoteStatus: firstFailure.remoteStatus ?? null,
          failed: failedIds,
        },
        { status: responseStatus },
      )
    }

    return NextResponse.json({
      success: true,
      action,
      onSale,
      updatedCount: successfulIds.length,
      alreadyInStateCount: alreadyInStateIds.length,
      successfulIds,
      alreadyInStateIds,
      failedIds,
    })
  } catch (error) {
    console.error("[Playerok Offer Status] Error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to change offer status." },
      { status: 500 },
    )
  }
}
