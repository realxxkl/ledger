import { NextRequest, NextResponse } from "next/server"
import { prepareEpicExchangeCode } from "@/lib/epic-exchange"
import { createPairCode, ensurePhoneSchema, keepPhoneReady, LINK_APP_VERSION, linkStatus, phoneStatus, requestLink, requestShot, shotStatus, takeShotImage, unpairPhone } from "@/lib/phone"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/

export async function GET(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  await ensurePhoneSchema()
  const params = request.nextUrl.searchParams
  const shot = params.get("shot")
  if (shot) {
    if (!UUID.test(shot)) return NextResponse.json({ error: "Invalid request" }, { status: 400 })
    if (params.get("image") === "1") {
      const image = await takeShotImage(shot)
      if (!image) return NextResponse.json({ error: "Screenshot not found" }, { status: 404 })
      return new NextResponse(new Uint8Array(image), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } })
    }
    return NextResponse.json((await shotStatus(shot)) ?? { status: "failed", error: "The request was replaced by a newer one." })
  }
  const link = params.get("link")
  if (link) {
    if (!UUID.test(link)) return NextResponse.json({ error: "Invalid request" }, { status: 400 })
    return NextResponse.json((await linkStatus(link)) ?? { status: "failed", error: "The request was replaced by a newer one." })
  }
  if (params.get("ready") === "1") await keepPhoneReady()
  return NextResponse.json(await phoneStatus())
}

export async function POST(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  await ensurePhoneSchema()
  const body = (await request.json().catch(() => null)) as { action?: string; orderId?: unknown } | null
  switch (body?.action) {
    case "pair":
      return NextResponse.json({ code: await createPairCode() })
    case "unpair":
      await unpairPhone()
      return NextResponse.json({ ok: true })
    case "shoot": {
      const { paired, online } = await phoneStatus()
      if (!paired) return NextResponse.json({ error: "No phone connected. Set it up on the Live page." }, { status: 409 })
      if (!online) return NextResponse.json({ error: "Your phone is not ready. Open Ledger Snap on it and turn it on." }, { status: 409 })
      return NextResponse.json({ id: await requestShot() })
    }
    case "prepare": {
      const orderId = Number(body.orderId)
      if (!Number.isInteger(orderId) || orderId <= 0) return NextResponse.json({ error: "Invalid order" }, { status: 400 })
      // Only a head start: if it fails, the press itself asks Epic again and shows what is wrong.
      const ready = await prepareEpicExchangeCode(orderId).then(() => true, () => false)
      return NextResponse.json({ ready })
    }
    case "login": {
      const orderId = Number(body.orderId)
      if (!Number.isInteger(orderId) || orderId <= 0) return NextResponse.json({ error: "Invalid order" }, { status: 400 })
      const { paired, online, version } = await phoneStatus()
      if (!paired) return NextResponse.json({ error: "No phone connected. Set it up on the Live page." }, { status: 409 })
      if (!online) return NextResponse.json({ error: "Your phone is not ready. Open Ledger Snap on it and turn it on." }, { status: 409 })
      if (version < LINK_APP_VERSION) {
        return NextResponse.json({ error: "Update Ledger Snap on your phone first: download it again from the Live page." }, { status: 409 })
      }
      return NextResponse.json({ id: await requestLink(orderId) })
    }
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 })
}
