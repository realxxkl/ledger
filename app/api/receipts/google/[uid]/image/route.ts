import { type NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { fetchAndRenderGoogleReceipt } from "@/lib/google-receipts"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ uid: string }> },
) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { uid } = await params
    const cleanUid = (uid || "").trim()
    if (!/^\d+$/.test(cleanUid)) {
      return NextResponse.json({ error: "Invalid receipt UID" }, { status: 400 })
    }

    const rendered = await fetchAndRenderGoogleReceipt({
      uid: cleanUid,
      allowClaimed: true,
    })
    if (!rendered.ok) {
      return NextResponse.json({ error: rendered.error }, { status: 404 })
    }

    return new NextResponse(new Uint8Array(rendered.buffer), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=300",
        "Content-Disposition": `inline; filename="google-receipt-${cleanUid}.png"`,
      },
    })
  } catch (err) {
    console.error("[Receipts] GET /api/receipts/google/[uid]/image failed:", err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to render receipt image" },
      { status: 502 },
    )
  }
}
