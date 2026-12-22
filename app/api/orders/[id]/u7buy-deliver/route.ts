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
import { fulfillOrderOnU7buy } from "@/lib/u7buy-fulfillment"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null)
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { id: rawId } = await params
    const orderId = Number(rawId)
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: "Invalid order ID" }, { status: 400 })
    }

    await ensureOrderTrackingSchema()
    const orderRows = await db
      .select({ id: entries.id })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)
    if (!orderRows[0]) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }

    let decodedProof: { buffer: Buffer; mimeType: SupportedImageMimeType } | null = null
    let decodedReceipt: { buffer: Buffer; mimeType: SupportedImageMimeType } | null = null
    let completionMessage: string | undefined
    let allowWithoutImage = false
    let forceSendMessage = false
    const contentType = (request.headers.get("content-type") ?? "").toLowerCase()

    if (contentType.includes("multipart/form-data")) {
      let form: FormData
      try {
        form = await request.formData()
      } catch {
        return NextResponse.json({ error: "Invalid multipart form-data payload" }, { status: 400 })
      }

      for (const fieldName of ["proof", "screenshot", "file", "image"]) {
        const candidate = form.get(fieldName)
        if (candidate instanceof Blob && candidate.size > 0) {
          try {
            decodedProof = await readUploadedImage(candidate)
          } catch (imgErr) {
            return NextResponse.json(
              { error: imgErr instanceof Error ? imgErr.message : "Invalid proof screenshot" },
              { status: 400 },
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
            return NextResponse.json(
              { error: imgErr instanceof Error ? imgErr.message : "Invalid payment receipt screenshot" },
              { status: 400 },
            )
          }
          break
        }
      }

      const rawMsg = form.get("completionMessage")
      if (typeof rawMsg === "string" && rawMsg.trim()) {
        completionMessage = rawMsg.trim()
      }
      const rawAllow = form.get("allowWithoutImage")
      if (rawAllow === "true" || rawAllow === "1") {
        allowWithoutImage = true
      }
      const rawForce = form.get("forceSendMessage")
      if (rawForce === "true" || rawForce === "1") {
        forceSendMessage = true
      }
    } else if (contentType.includes("application/json")) {
      const rawText = await request.text()
      if (rawText.trim()) {
        let body: Record<string, unknown>
        try {
          const parsed = JSON.parse(rawText)
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
          }
          body = parsed as Record<string, unknown>
        } catch {
          return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
        }

        const rawProof =
          typeof body.proofBase64 === "string"
            ? body.proofBase64
            : typeof body.proof_base64 === "string"
              ? body.proof_base64
              : ""
        if (rawProof.trim()) {
          try {
            decodedProof = decodeBase64Image(rawProof)
          } catch (imgErr) {
            return NextResponse.json(
              { error: imgErr instanceof Error ? imgErr.message : "Invalid proof screenshot" },
              { status: 400 },
            )
          }
        }

        const rawReceipt =
          typeof body.receiptBase64 === "string"
            ? body.receiptBase64
            : typeof body.receipt_base64 === "string"
              ? body.receipt_base64
              : ""
        if (rawReceipt.trim()) {
          try {
            decodedReceipt = decodeBase64Image(rawReceipt)
          } catch (imgErr) {
            return NextResponse.json(
              { error: imgErr instanceof Error ? imgErr.message : "Invalid receipt screenshot" },
              { status: 400 },
            )
          }
        }

        if (typeof body.completionMessage === "string" && body.completionMessage.trim()) {
          completionMessage = body.completionMessage.trim()
        }
        allowWithoutImage = body.allowWithoutImage === true || body.allowWithoutImage === "true"
        forceSendMessage = body.forceSendMessage === true || body.forceSendMessage === "true"
      }
    }

    let savedProofUrl: string | null = null
    let savedReceiptUrl: string | null = null
    if (decodedProof) {
      const saved = await saveBotMedia({
        orderId,
        kind: "proof",
        buffer: decodedProof.buffer,
        mimeType: decodedProof.mimeType,
      })
      savedProofUrl = saved.url
      await db.update(entries).set({ proofImageUrl: saved.url }).where(eq(entries.id, orderId))
    }
    if (decodedReceipt) {
      const saved = await saveBotMedia({
        orderId,
        kind: "proof",
        buffer: decodedReceipt.buffer,
        mimeType: decodedReceipt.mimeType,
      })
      savedReceiptUrl = saved.url
      await db.update(entries).set({ receiptImageUrl: saved.url }).where(eq(entries.id, orderId))
    }

    const result = await fulfillOrderOnU7buy({
      orderId,
      ...(decodedProof ? { imageBuffer: decodedProof.buffer, mimeType: decodedProof.mimeType } : {}),
      ...(decodedReceipt ? { receiptBuffer: decodedReceipt.buffer, receiptMimeType: decodedReceipt.mimeType } : {}),
      ...(completionMessage ? { messageText: completionMessage } : {}),
      allowWithoutImage,
      forceSendMessage: Boolean(decodedProof || decodedReceipt) || forceSendMessage,
    })

    if (!result.attempted) {
      return NextResponse.json(
        { error: "This order is not linked to a U7BUY deal." },
        { status: 400 },
      )
    }

    if (result.error && (!result.messageSent || !result.dealCompleted)) {
      return NextResponse.json(
        {
          ...result,
          ...(savedProofUrl ? { proofImageUrl: savedProofUrl } : {}),
          ...(savedReceiptUrl ? { receiptImageUrl: savedReceiptUrl } : {}),
          ok: false,
        },
        { status: 502 },
      )
    }

    return NextResponse.json({
      ...result,
      ...(savedProofUrl ? { proofImageUrl: savedProofUrl } : {}),
      ...(savedReceiptUrl ? { receiptImageUrl: savedReceiptUrl } : {}),
      ok: true,
    })
  } catch (err) {
    console.error("[U7BUY] POST /api/orders/[id]/u7buy-deliver failed:", err)
    return NextResponse.json(
      { error: "Failed to deliver proof and complete deal on U7BUY" },
      { status: 500 },
    )
  }
}
