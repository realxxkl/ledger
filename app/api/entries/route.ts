import { NextResponse, type NextRequest } from "next/server"
import { db } from "@/lib/db"
import { botMedia, botSettings, entries, epicOrderSessions, feeConfig } from "@/lib/db/schema"
import { resolveOrderPlatformFee } from "@/lib/platform-fees"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { hasUsableEpicSession } from "@/lib/epic-sessions"
import {
  decodeBase64Image,
  readUploadedImage,
  type SupportedImageMimeType,
  saveBotMedia,
} from "@/lib/bot-media"
import {
  fulfillOrderOnPlayerok,
  type PlayerokFulfillmentResult,
} from "@/lib/playerok-fulfillment"
import { fulfillOrderOnU7buy } from "@/lib/u7buy-fulfillment"
import { isU7buyOrderRecord } from "@/lib/u7buy-order-utils"
import { fulfillOrderOnGameboost } from "@/lib/gameboost-fulfillment"
import { isGameboostOrderRecord } from "@/lib/gameboost-order-utils"
import {
  autoDetectAndAttachGoogleReceiptForOrder,
  getActiveGoogleReceiptAccount,
  markGoogleReceiptClaimed,
} from "@/lib/google-receipts"
import {
  isFulfilledOrCompletedStatus,
  isValidCardLast4,
  isValidGameLoginLink,
  normalizePackCombination,
  parseVbucksAmount,
} from "@/lib/bot-status"
import { eq } from "drizzle-orm"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const s = (v: unknown) => String(Number(v) || 0)

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

function parseOptionalPositiveInt(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string" && value.trim() === "") return null
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) {
    throw new HttpError(`${label} must be a positive integer`, 400)
  }
  const parsed = typeof value === "number" ? value : Number(String(value).trim())
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new HttpError(`${label} must be a positive integer`, 400)
  }
  return parsed
}

function parseOptionalText(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "string") {
    throw new HttpError(`${label} must be a string`, 400)
  }
  const trimmed = value.trim()
  return trimmed || null
}

export async function POST(req: NextRequest) {
  try {
    const b = await req.json()
    if (!b?.service || !b?.platform || !b?.date) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 })
    }

    const serviceName = String(b.service)
    const epicUsername = b.epicUsername !== undefined ? parseOptionalText(b.epicUsername, "Epic username") : null
    const cardLast4 = b.cardLast4 !== undefined ? parseOptionalText(b.cardLast4, "Card last 4") : null
    if (cardLast4 !== null && !isValidCardLast4(cardLast4)) {
      return NextResponse.json({ error: "Card last 4 must be exactly 4 digits" }, { status: 400 })
    }
    const gameLoginLink = b.gameLoginLink !== undefined ? parseOptionalText(b.gameLoginLink, "Game login link") : null
    if (gameLoginLink !== null && !isValidGameLoginLink(gameLoginLink)) {
      return NextResponse.json({ error: "Game login link must be a valid http(s) URL" }, { status: 400 })
    }
    const explicitVbucks = b.vbucksAmount !== undefined ? parseOptionalPositiveInt(b.vbucksAmount, "V-Bucks amount") : null
    const vbucksAmount = explicitVbucks ?? parseVbucksAmount(serviceName)
    const packResult = b.packCombination !== undefined
      ? normalizePackCombination(b.packCombination)
      : { ok: true as const, value: null }
    if (!packResult.ok) {
      return NextResponse.json({ error: packResult.error }, { status: 400 })
    }

    const paidUsd = Number(b.paid) || 0
    await ensureOrderTrackingSchema()

    await db.insert(entries).values({
      service: serviceName,
      platform: String(b.platform),
      date: String(b.date),
      earned: s(b.earned),
      feePercent: s(b.feePercent),
      feeAmt: s(b.feeAmt),
      paid: s(paidUsd),
      profit: s(b.profit),
      waitingSince: b.u7buyOrderId ? new Date().toISOString() : null,
      orderAmount: s(b.orderAmount),
      orderCost: s(b.orderCost),
      orderFee: s(b.orderFee),
      orderStatus: b.orderStatus || null,
      u7buyOrderId: b.u7buyOrderId || null,
      epicUsername,
      vbucksAmount,
      packCombination: packResult.value,
      cardLast4,
      gameLoginLink,
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof HttpError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    console.error("[v0] POST /api/entries failed:", err)
    return NextResponse.json({ error: "Failed to add entry" }, { status: 500 })
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const contentType = req.headers.get("content-type") ?? ""
    let b: Record<string, unknown> = {}
    let decodedImage: { buffer: Buffer; mimeType: SupportedImageMimeType } | null = null
    let decodedReceipt: { buffer: Buffer; mimeType: SupportedImageMimeType } | null = null

    if (contentType.toLowerCase().includes("multipart/form-data")) {
      let form: FormData
      try {
        form = await req.formData()
      } catch {
        throw new HttpError("Invalid multipart form-data payload", 400)
      }

      for (const [key, value] of form.entries()) {
        if (typeof value === "string") {
          b[key] = value
        }
      }

      for (const fieldName of ["proof", "screenshot", "file", "image"]) {
        const candidate = form.get(fieldName)
        if (candidate instanceof Blob && candidate.size > 0) {
          try {
            decodedImage = await readUploadedImage(candidate)
          } catch (imgErr) {
            throw new HttpError(
              imgErr instanceof Error ? imgErr.message : "Invalid proof screenshot",
              400,
            )
          }
          break
        }
      }

      for (const fieldName of ["receipt", "receiptFile", "paymentReceipt"]) {
        const candidate = form.get(fieldName)
        if (candidate instanceof Blob && candidate.size > 0) {
          try {
            decodedReceipt = await readUploadedImage(candidate)
          } catch (imgErr) {
            throw new HttpError(
              imgErr instanceof Error ? imgErr.message : "Invalid payment receipt screenshot",
              400,
            )
          }
          break
        }
      }
    } else {
      try {
        const parsed = await req.json()
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new HttpError("Invalid JSON payload", 400)
        }
        b = parsed as Record<string, unknown>
      } catch (err) {
        if (err instanceof HttpError) throw err
        throw new HttpError("Invalid JSON payload", 400)
      }
    }

    if (!decodedImage) {
      const rawProof =
        typeof b.proofBase64 === "string"
          ? b.proofBase64
          : typeof b.proof_base64 === "string"
            ? b.proof_base64
            : ""
      if (rawProof.trim()) {
        try {
          decodedImage = decodeBase64Image(rawProof)
        } catch (imgErr) {
          throw new HttpError(
            imgErr instanceof Error ? imgErr.message : "Invalid proof screenshot",
            400,
          )
        }
      }
    }

    if (!decodedReceipt) {
      const rawReceipt =
        typeof b.receiptBase64 === "string"
          ? b.receiptBase64
          : typeof b.receipt_base64 === "string"
            ? b.receipt_base64
            : ""
      if (rawReceipt.trim()) {
        try {
          decodedReceipt = decodeBase64Image(rawReceipt)
        } catch (imgErr) {
          throw new HttpError(
            imgErr instanceof Error ? imgErr.message : "Invalid payment receipt screenshot",
            400,
          )
        }
      }
    }

    const id = Number(b?.id)
    const orderStatus = b?.orderStatus
    const date = b?.date
    const hasEpicUsername = Object.prototype.hasOwnProperty.call(b ?? {}, "epicUsername")
    const hasVbucksAmount = Object.prototype.hasOwnProperty.call(b ?? {}, "vbucksAmount")
    const hasPackCombination = Object.prototype.hasOwnProperty.call(b ?? {}, "packCombination")
    const hasCardLast4 = Object.prototype.hasOwnProperty.call(b ?? {}, "cardLast4")
    const hasGameLoginLink = Object.prototype.hasOwnProperty.call(b ?? {}, "gameLoginLink")
    const hasErrorReason = Object.prototype.hasOwnProperty.call(b ?? {}, "errorReason")
    const hasClearError = b?.clearError === true || b?.clearError === "true"
    const hasUnlockQueue = b?.unlockQueue === true || b?.unlockQueue === "true"
    const syncPlayerok = !(
      b?.syncPlayerok === false ||
      b?.syncPlayerok === "false" ||
      b?.syncPlayerok === "0"
    )
    const completionMessage =
      typeof b?.completionMessage === "string" && b.completionMessage.trim()
        ? b.completionMessage.trim()
        : undefined
    const googleReceiptUid =
      typeof b?.googleReceiptUid === "string" && /^\d+$/.test(b.googleReceiptUid.trim())
        ? b.googleReceiptUid.trim()
        : null
    const googleReceiptKey =
      typeof b?.googleReceiptKey === "string" && b.googleReceiptKey.trim()
        ? b.googleReceiptKey.trim()
        : null

    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: "Missing or invalid entry id" }, { status: 400 })
    }
    if (date !== undefined && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)) {
      return NextResponse.json({ error: "Order date must be a valid YYYY-MM-DD date" }, { status: 400 })
    }
    if (
      orderStatus === undefined &&
      date === undefined &&
      !decodedImage &&
      !decodedReceipt &&
      !hasEpicUsername &&
      !hasVbucksAmount &&
      !hasPackCombination &&
      !hasCardLast4 &&
      !hasGameLoginLink &&
      !hasErrorReason &&
      !hasClearError &&
      !hasUnlockQueue
    ) {
      return NextResponse.json({ error: "No order fields to update" }, { status: 400 })
    }

    const parsedEpicUsername = hasEpicUsername ? parseOptionalText(b.epicUsername, "Epic username") : undefined
    const parsedCardLast4 = hasCardLast4 ? parseOptionalText(b.cardLast4, "Card last 4") : undefined
    if (parsedCardLast4 !== undefined && parsedCardLast4 !== null && !isValidCardLast4(parsedCardLast4)) {
      return NextResponse.json({ error: "Card last 4 must be exactly 4 digits" }, { status: 400 })
    }
    const parsedGameLoginLink = hasGameLoginLink ? parseOptionalText(b.gameLoginLink, "Game login link") : undefined
    if (parsedGameLoginLink !== undefined && parsedGameLoginLink !== null && !isValidGameLoginLink(parsedGameLoginLink)) {
      return NextResponse.json({ error: "Game login link must be a valid http(s) URL" }, { status: 400 })
    }
    const parsedVbucksAmount = hasVbucksAmount ? parseOptionalPositiveInt(b.vbucksAmount, "V-Bucks amount") : undefined
    let parsedPackCombination: number[] | null | undefined = undefined
    if (hasPackCombination) {
      const packResult = normalizePackCombination(b.packCombination)
      if (!packResult.ok) {
        return NextResponse.json({ error: packResult.error }, { status: 400 })
      }
      parsedPackCombination = packResult.value
    }
    const parsedErrorReason = hasErrorReason ? parseOptionalText(b.errorReason, "Error reason") : undefined

    if (orderStatus !== undefined && (typeof orderStatus !== "string" || !orderStatus.trim())) {
      return NextResponse.json({ error: "Order status must be a non-empty string" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()

    let savedProof: { id: string; url: string } | null = null
    let savedReceipt: { id: string; url: string } | null = null
    if (decodedImage || decodedReceipt) {
      const existingCheck = await db
        .select({ id: entries.id })
        .from(entries)
        .where(eq(entries.id, id))
        .limit(1)
      if (!existingCheck[0]) {
        throw new HttpError("Order not found", 404)
      }
      if (decodedImage) {
        savedProof = await saveBotMedia({
          orderId: id,
          kind: "proof",
          buffer: decodedImage.buffer,
          mimeType: decodedImage.mimeType,
        })
      }
      if (decodedReceipt) {
        savedReceipt = await saveBotMedia({
          orderId: id,
          kind: "receipt",
          buffer: decodedReceipt.buffer,
          mimeType: decodedReceipt.mimeType,
        })
      }
    }

    let result: {
      queueUnlocked: boolean
      markedCompleted: boolean
      proofImageUrl: string | null
      receiptImageUrl: string | null
      hadReceiptBefore: boolean
      source: string | null
      platform: string
    }
    try {
      result = await db.transaction(async (tx) => {
        const current = await tx
          .select({
            service: entries.service,
            source: entries.source,
            platform: entries.platform,
            orderStatus: entries.orderStatus,
            orderAmount: entries.orderAmount,
            orderCost: entries.orderCost,
            orderFee: entries.orderFee,
            epicUsername: entries.epicUsername,
            vbucksAmount: entries.vbucksAmount,
            packCombination: entries.packCombination,
            cardLast4: entries.cardLast4,
            gameLoginLink: entries.gameLoginLink,
            receiptImageUrl: entries.receiptImageUrl,
          })
          .from(entries)
          .where(eq(entries.id, id))
          .limit(1)

        if (!current[0]) {
          throw new HttpError("Order not found", 404)
        }

        const updates: Partial<typeof entries.$inferInsert> = {}
        if (date !== undefined) updates.date = date
        if (savedProof) updates.proofImageUrl = savedProof.url
        if (savedReceipt) updates.receiptImageUrl = savedReceipt.url
        if (hasEpicUsername) updates.epicUsername = parsedEpicUsername ?? null
        if (hasVbucksAmount) updates.vbucksAmount = parsedVbucksAmount ?? null
        if (hasPackCombination) updates.packCombination = parsedPackCombination ?? null
        if (hasCardLast4) updates.cardLast4 = parsedCardLast4 ?? null
        if (hasGameLoginLink) updates.gameLoginLink = parsedGameLoginLink ?? null
        if (hasErrorReason) updates.errorReason = parsedErrorReason ?? null
        if (hasClearError) {
          updates.errorReason = null
          updates.errorImageUrl = null
        }

        if (orderStatus !== undefined) {
          const trimmedStatus = String(orderStatus).trim()
          if (trimmedStatus === "READY_FOR_TOPUP") {
            const epicSessionRows = await tx
              .select({
                accountId: epicOrderSessions.accountId,
                displayName: epicOrderSessions.displayName,
                accessToken: epicOrderSessions.accessToken,
                refreshToken: epicOrderSessions.refreshToken,
                deviceAuthId: epicOrderSessions.deviceAuthId,
                deviceAuthSecret: epicOrderSessions.deviceAuthSecret,
              })
              .from(epicOrderSessions)
              .where(eq(epicOrderSessions.orderId, id))
              .limit(1)
            const epicSession = epicSessionRows[0]
            const canAutoGenerateLink = hasUsableEpicSession(epicSession)

            const resolvedEpicUsername =
              (hasEpicUsername ? parsedEpicUsername : current[0].epicUsername)?.trim() ||
              epicSession?.displayName?.trim() ||
              null
            const resolvedCardLast4 = hasCardLast4 ? parsedCardLast4 : current[0].cardLast4
            const resolvedGameLoginLink = hasGameLoginLink ? parsedGameLoginLink : current[0].gameLoginLink
            const resolvedVbucksAmount = hasVbucksAmount
              ? parsedVbucksAmount
              : (current[0].vbucksAmount ?? parseVbucksAmount(current[0].service))

            const missing: string[] = []
            if (!resolvedEpicUsername) missing.push("Epic username is required")
            if (!resolvedCardLast4 || !isValidCardLast4(resolvedCardLast4)) {
              missing.push("Card last 4 digits must be exactly 4 digits")
            }
            if (resolvedGameLoginLink) {
              if (!isValidGameLoginLink(resolvedGameLoginLink)) {
                missing.push("Valid Epic game login link (http/https) is required")
              }
            } else if (!canAutoGenerateLink) {
              missing.push("Valid Epic game login link (http/https) is required (or connect an Epic session)")
            }
            if (!resolvedVbucksAmount || !Number.isSafeInteger(resolvedVbucksAmount) || resolvedVbucksAmount <= 0) {
              missing.push("Positive V-Bucks amount is required")
            }
            if (missing.length > 0) {
              throw new HttpError(missing.join("; "), 400)
            }

            updates.orderStatus = "READY_FOR_TOPUP"
            updates.epicUsername = resolvedEpicUsername!
            updates.cardLast4 = resolvedCardLast4!
            updates.gameLoginLink = resolvedGameLoginLink ?? null
            updates.vbucksAmount = resolvedVbucksAmount!
            updates.errorReason = null
            updates.errorImageUrl = null
          } else if (isFulfilledOrCompletedStatus(trimmedStatus)) {
            const orderAmount = Number(current[0].orderAmount ?? 0)
            const orderCost = Number(current[0].orderCost ?? 0)
            let orderFee = Number(current[0].orderFee ?? 0)
            const isGb = isGameboostOrderRecord(current[0].source, current[0].platform)
            const isU7 = isU7buyOrderRecord(current[0].source, current[0].platform)
            if ((isGb || isU7) && orderFee === 0 && orderAmount > 0) {
              const savedFees = await tx.select().from(feeConfig)
              const resolvedFee = resolveOrderPlatformFee(isGb ? "gameboost" : "u7buy", orderAmount, savedFees)
              if (resolvedFee.feeUsd > 0) {
                orderFee = resolvedFee.feeUsd
                updates.orderFee = resolvedFee.feeUsd.toFixed(2)
                updates.feePercent = String(resolvedFee.feePercent)
              }
            }
            updates.orderStatus = trimmedStatus
            if (orderAmount > 0 || orderCost > 0 || orderFee > 0) {
              updates.earned = String(orderAmount)
              updates.paid = String(orderCost)
              updates.feeAmt = String(orderFee)
              updates.profit = (orderAmount - orderCost - orderFee).toFixed(2)
            }
          } else {
            updates.orderStatus = trimmedStatus
          }
        }

        if (Object.keys(updates).length > 0) {
          await tx.update(entries).set(updates).where(eq(entries.id, id))
        }

        const nextStatus = updates.orderStatus ?? current[0].orderStatus ?? null
        const shouldUnlockQueue =
          hasUnlockQueue ||
          ((current[0].orderStatus === "HOLD_ESCALATION" ||
            current[0].orderStatus === "USERNAME_MISMATCH") &&
            nextStatus === "READY_FOR_TOPUP") ||
          (current[0].orderStatus === "HOLD_ESCALATION" && nextStatus !== "HOLD_ESCALATION")

        if (shouldUnlockQueue) {
          await tx
            .update(botSettings)
            .set({
              botQueueLocked: false,
              botLockReason: null,
              botLockErrorImageUrl: null,
              botLockOrderId: null,
              updatedAt: new Date(),
            })
            .where(eq(botSettings.id, 1))
        }

        return {
          queueUnlocked: shouldUnlockQueue,
          markedCompleted:
            orderStatus !== undefined && isFulfilledOrCompletedStatus(String(orderStatus).trim()),
          proofImageUrl: savedProof?.url ?? null,
          receiptImageUrl: savedReceipt?.url ?? null,
          hadReceiptBefore: Boolean(current[0].receiptImageUrl),
          source: current[0].source ?? null,
          platform: current[0].platform,
        }
      })
    } catch (txErr) {
      if (savedProof) {
        await db.delete(botMedia).where(eq(botMedia.id, savedProof.id)).catch(() => {})
      }
      if (savedReceipt) {
        await db.delete(botMedia).where(eq(botMedia.id, savedReceipt.id)).catch(() => {})
      }
      throw txErr
    }

    if (decodedReceipt && googleReceiptUid) {
      try {
        const activeAccount = await getActiveGoogleReceiptAccount()
        if (activeAccount) {
          await markGoogleReceiptClaimed({
            accountEmail: activeAccount.email,
            receiptKey: googleReceiptKey || `uid:${googleReceiptUid}`,
            imapUid: googleReceiptUid,
            orderId: id,
          })
        }
      } catch (claimErr) {
        console.warn(`[Receipts] Could not mark Google receipt UID ${googleReceiptUid} claimed for order ${id}:`, claimErr)
      }
    }

    const isU7 = isU7buyOrderRecord(result.source, result.platform)
    const isGb = isGameboostOrderRecord(result.source, result.platform)
    let resolvedReceiptBuffer = decodedReceipt?.buffer
    let resolvedReceiptMimeType = decodedReceipt?.mimeType
    let resolvedReceiptImageUrl = result.receiptImageUrl

    if (result.markedCompleted && isU7 && !decodedReceipt && !result.hadReceiptBefore) {
      try {
        const autoReceipt = await autoDetectAndAttachGoogleReceiptForOrder(id, {
          requireEnabled: true,
          maxAgeMinutes: 360,
        })
        if (autoReceipt.ok) {
          resolvedReceiptBuffer = autoReceipt.buffer
          resolvedReceiptMimeType = autoReceipt.mimeType
          resolvedReceiptImageUrl = autoReceipt.url
        }
      } catch (autoErr) {
        console.warn(`[Receipts] Auto Google receipt detection failed for order ${id}:`, autoErr)
      }
    }

    let playerok: PlayerokFulfillmentResult | undefined
    if (result.markedCompleted && syncPlayerok) {
      playerok = isGb
        ? await fulfillOrderOnGameboost({
            orderId: id,
            ...(decodedImage ? { imageBuffer: decodedImage.buffer, mimeType: decodedImage.mimeType } : {}),
            ...(completionMessage ? { messageText: completionMessage } : {}),
            allowWithoutImage: true,
          })
        : isU7
          ? await fulfillOrderOnU7buy({
              orderId: id,
              ...(decodedImage ? { imageBuffer: decodedImage.buffer, mimeType: decodedImage.mimeType } : {}),
              ...(resolvedReceiptBuffer
                ? { receiptBuffer: resolvedReceiptBuffer, receiptMimeType: resolvedReceiptMimeType }
                : {}),
              ...(completionMessage ? { messageText: completionMessage } : {}),
              allowWithoutImage: true,
            })
          : await fulfillOrderOnPlayerok({
              orderId: id,
              ...(decodedImage ? { imageBuffer: decodedImage.buffer, mimeType: decodedImage.mimeType } : {}),
              ...(completionMessage ? { messageText: completionMessage } : {}),
              allowWithoutImage: true,
            })
    }

    return NextResponse.json({
      ok: true,
      queueUnlocked: result.queueUnlocked,
      proofImageUrl: result.proofImageUrl,
      ...(resolvedReceiptImageUrl ? { receiptImageUrl: resolvedReceiptImageUrl } : {}),
      ...(playerok ? { playerok } : {}),
      ...(isU7 && playerok ? { u7buy: playerok } : {}),
      ...(isGb && playerok ? { gameboost: playerok } : {}),
    })
  } catch (err) {
    if (err instanceof HttpError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    console.error("[v0] PATCH /api/entries failed:", err)
    return NextResponse.json({ error: "Failed to update entry" }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const id = req.nextUrl.searchParams.get("id")
    if (id) {
      await db.delete(entries).where(eq(entries.id, Number(id)))
    } else {
      // No id => clear all entries
      await db.delete(entries)
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error("[v0] DELETE /api/entries failed:", err)
    return NextResponse.json({ error: "Failed to delete entry" }, { status: 500 })
  }
}
