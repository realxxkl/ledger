import { NextRequest, NextResponse } from "next/server"
import { buildFortniteLoginLink } from "@/lib/bot-status"
import { createEpicExchangeCode } from "@/lib/epic-exchange"
import { isOwner } from "@/lib/worker/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const page = (message: string, status: number) =>
  new NextResponse(
    `<!doctype html><meta name="viewport" content="width=device-width"><title>Fortnite login</title><body style="font:16px system-ui;padding:24px;background:#111;color:#eee"><p>${message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p><p><a href="/" style="color:#d6f24b">Back to the Ledger</a></p>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  )

/**
 * Goes straight to a fresh Fortnite login link. A real link the person taps, because phones only let a
 * page hand over to an app when it was opened by a tap.
 */
export async function GET(request: NextRequest) {
  if (!(await isOwner(request))) return NextResponse.redirect(new URL("/sign-in", request.nextUrl))
  // Another website must not be able to sign this browser in to a buyer's account.
  if (request.headers.get("sec-fetch-site") !== "same-origin") return page("Open this from the order page on the Ledger.", 403)
  const orderId = Number(request.nextUrl.searchParams.get("orderId"))
  if (!Number.isInteger(orderId) || orderId <= 0) return page("This order was not found.", 400)
  try {
    const link = buildFortniteLoginLink(await createEpicExchangeCode(orderId))
    return NextResponse.redirect(link, { status: 303, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } })
  } catch (error) {
    return page(error instanceof Error ? error.message : "Epic did not give a login link. Try again.", 502)
  }
}
