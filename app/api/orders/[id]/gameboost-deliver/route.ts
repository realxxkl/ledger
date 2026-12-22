import { NextRequest, NextResponse } from "next/server"
import { eq } from "drizzle-orm"
import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { ensureOrderTrackingSchema } from "@/lib/db/ensure-order-tracking-schema"
import { entries } from "@/lib/db/schema"
import {
  decodeBase64Image,
  readUploadedImage,
  saveBotMedia,
  type SupportedImageMimeType,
} from "@/lib/bot-media"
import { fulfillOrderOnGameboost } from "@/lib/gameboost-fulfillment"
import { isGameboostOrderRecord } from "@/lib/gameboost-order-utils"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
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

    const { id: rawId } = await params
    const orderId = Number(rawId)
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: "Invalid order ID" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()
    const rows = await db
      .select({
        id: entries.id,
        source: entries.source,
        platform: entries.platform,
        proofImageUrl: entries.proofImageUrl,
      })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    const existing = rows[0]
    if (!existing) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }
    if (!isGameboostOrderRecord(existing.source, existing.platform)) {
      return NextResponse.json({ error: "Order is not a GameBoost order" }, { status: 400 })
    }

    const contentType = request.headers.get("content-type") ?? ""
    let decodedImage: { buffer: Buffer; mimeType: SupportedImageMimeType } | null = null
    let allowWithoutImage = false
    let forceSendMessage = false
    let dealCompletedByExtension = false
    let chatIdFromExtension: string | null = null
    let messageText: string | undefined

    if (contentType.toLowerCase().includes("multipart/form-data")) {
      const form = await request.formData().catch(() => null)
      if (!form) {
        return NextResponse.json({ error: "Invalid multipart payload" }, { status: 400 })
      }
      const allowVal = form.get("allowWithoutImage")
      allowWithoutImage = allowVal === "true" || allowVal === "1"
      const forceVal = form.get("forceSendMessage")
      forceSendMessage = forceVal === "true" || forceVal === "1"
      const msgVal = form.get("messageText") ?? form.get("completionMessage")
      if (typeof msgVal === "string" && msgVal.trim()) messageText = msgVal.trim()

      for (const field of ["proof", "screenshot", "file", "image"]) {
        const candidate = form.get(field)
        if (candidate instanceof Blob && candidate.size > 0) {
          decodedImage = await readUploadedImage(candidate)
          break
        }
      }
    } else {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
      allowWithoutImage = Boolean(body.allowWithoutImage)
      forceSendMessage = Boolean(body.forceSendMessage)
      dealCompletedByExtension = body.dealCompletedByExtension === true
      if (typeof body.chatId === "string" && body.chatId.trim()) {
        chatIdFromExtension = body.chatId.trim()
      }
      const rawMsg =
        typeof body.messageText === "string" && body.messageText.trim()
          ? body.messageText
          : typeof body.completionMessage === "string" && body.completionMessage.trim()
            ? body.completionMessage
            : null
      if (rawMsg) {
        messageText = rawMsg.trim()
      }
      if (typeof body.proofBase64 === "string" && body.proofBase64.trim()) {
        decodedImage = decodeBase64Image(body.proofBase64)
      }
    }

    let proofImageUrl = existing.proofImageUrl ?? null
    if (decodedImage) {
      const saved = await saveBotMedia({
        orderId,
        kind: "proof",
        buffer: decodedImage.buffer,
        mimeType: decodedImage.mimeType,
      })
      proofImageUrl = saved.url
      await db.update(entries).set({ proofImageUrl }).where(eq(entries.id, orderId))
    }

    const result = await fulfillOrderOnGameboost({
      orderId,
      ...(decodedImage ? { imageBuffer: decodedImage.buffer, mimeType: decodedImage.mimeType } : {}),
      ...(messageText ? { messageText } : {}),
      allowWithoutImage,
      forceSendMessage: Boolean(forceSendMessage || decodedImage),
      ...(dealCompletedByExtension ? { dealCompletedExternally: true } : {}),
      ...(chatIdFromExtension ? { chatIdOverride: chatIdFromExtension } : {}),
    })

    if (result.error && (!result.messageSent || !result.dealCompleted)) {
      return NextResponse.json({ ...result, proofImageUrl, ok: false }, { status: 502 })
    }

    return NextResponse.json({ ...result, proofImageUrl, ok: true })
  } catch (err) {
    console.error("[GameBoost] POST /api/orders/[id]/gameboost-deliver failed:", err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "GameBoost delivery failed" },
      { status: 500 },
    )
  }
}
