import { type NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { verifyGmailImapLogin } from "@/lib/gmail-imap"
import {
  autoDetectAndAttachGoogleReceiptForOrder,
  fetchAndRenderGoogleReceipt,
  getActiveGoogleReceiptAccount,
  listRecentReceiptsForActiveAccount,
} from "@/lib/google-receipts"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const rawLimit = Number(request.nextUrl.searchParams.get("limit") ?? 20)
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20
    const result = await listRecentReceiptsForActiveAccount(limit)
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    console.error("[Receipts] GET /api/receipts/google failed:", err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch Google Play receipts" },
      { status: 502 },
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    const action = typeof body.action === "string" ? body.action.trim() : ""

    if (action === "test") {
      const account = await getActiveGoogleReceiptAccount()
      if (!account) {
        return NextResponse.json(
          { error: "No Google receipt account configured in Settings." },
          { status: 400 },
        )
      }
      const verified = await verifyGmailImapLogin(account.email, account.appPassword)
      return NextResponse.json({
        ok: true,
        activeEmail: account.email,
        totalReceipts: verified.totalReceipts,
      })
    }

    if (action === "fetch_latest") {
      const uid = typeof body.uid === "string" && body.uid.trim() ? body.uid.trim() : null
      const rendered = await fetchAndRenderGoogleReceipt({
        uid,
        allowClaimed: Boolean(uid),
      })
      if (!rendered.ok) {
        return NextResponse.json({ ok: false, error: rendered.error }, { status: 404 })
      }
      return NextResponse.json({
        ok: true,
        uid: rendered.uid,
        receiptKey: rendered.receiptKey,
        orderNumber: rendered.orderNumber,
        subject: rendered.subject,
        date: rendered.date,
        imageBase64: `data:image/png;base64,${rendered.buffer.toString("base64")}`,
        receipt: rendered.receipt,
      })
    }

    if (action === "attach_to_order") {
      const orderId = Number(body.orderId)
      if (!Number.isInteger(orderId) || orderId <= 0) {
        return NextResponse.json({ error: "Invalid orderId" }, { status: 400 })
      }
      const uid = typeof body.uid === "string" && body.uid.trim() ? body.uid.trim() : null
      const attached = await autoDetectAndAttachGoogleReceiptForOrder(orderId, {
        uid,
        requireEnabled: false,
      })
      if (!attached.ok) {
        return NextResponse.json({ ok: false, error: attached.error }, { status: 404 })
      }
      return NextResponse.json({
        ok: true,
        receiptImageUrl: attached.url,
        orderNumber: attached.orderNumber,
        receiptKey: attached.receiptKey,
        uid: attached.uid,
      })
    }

    return NextResponse.json(
      { error: "Unsupported action. Expected test, fetch_latest, or attach_to_order." },
      { status: 400 },
    )
  } catch (err) {
    console.error("[Receipts] POST /api/receipts/google failed:", err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Google receipt request failed" },
      { status: 502 },
    )
  }
}
