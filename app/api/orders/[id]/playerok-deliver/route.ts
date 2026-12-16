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
import { fulfillOrderOnPlayerok } from "@/lib/playerok-fulfillment"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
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
      .select({ id: entries.id, proofImageUrl: entries.proofImageUrl })
      .from(entries)
      .where(eq(entries.id, orderId))
      .limit(1)

    if (!orderRows[0]) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }

    let decodedImage: { buffer: Buffer; mimeType: SupportedImageMimeType } | null = null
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
            decodedImage = await readUploadedImage(candidate)
          } catch (imgErr) {
            return NextResponse.json(
              { error: imgErr instanceof Error ? imgErr.message : "Invalid proof screenshot" },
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
            decodedImage = decodeBase64Image(rawProof)
          } catch (imgErr) {
            return NextResponse.json(
              { error: imgErr instanceof Error ? imgErr.message : "Invalid proof screenshot" },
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
    if (decodedImage) {
      const saved = await saveBotMedia({
        orderId,
        kind: "proof",
        buffer: decodedImage.buffer,
        mimeType: decodedImage.mimeType,
      })
      savedProofUrl = saved.url
      await db
        .update(entries)
        .set({ proofImageUrl: saved.url })
        .where(eq(entries.id, orderId))
    }

    const result = await fulfillOrderOnPlayerok({
      orderId,
      ...(decodedImage ? { imageBuffer: decodedImage.buffer, mimeType: decodedImage.mimeType } : {}),
      ...(completionMessage ? { messageText: completionMessage } : {}),
      allowWithoutImage,
      forceSendMessage: Boolean(decodedImage) || forceSendMessage,
    })

    if (!result.attempted) {
      return NextResponse.json(
        { error: "This order is not linked to a PlayerOK deal." },
        { status: 400 },
      )
    }

    if (result.error && (!result.messageSent || !result.dealCompleted)) {
      return NextResponse.json(
        { ...result, ...(savedProofUrl ? { proofImageUrl: savedProofUrl } : {}), ok: false },
        { status: 502 },
      )
    }

    return NextResponse.json({
      ...result,
      ...(savedProofUrl ? { proofImageUrl: savedProofUrl } : {}),
      ok: true,
    })
  } catch (err) {
    console.error("[Playerok] POST /api/orders/[id]/playerok-deliver failed:", err)
    return NextResponse.json(
      { error: "Failed to deliver proof and complete deal on Playerok" },
      { status: 500 },
    )
  }
}
