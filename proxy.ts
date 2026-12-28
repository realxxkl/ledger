import { NextResponse, type NextRequest } from "next/server"
import { auth } from "@/lib/auth"

const PUBLIC_PATHS = [
  "/sign-in",
  "/setup",
  "/api/auth",
  "/api/webhooks/u7buy",
  "/api/orders/playerok",
  "/api/bot",
  "/api/media",
  "/api/worker",
  "/api/phone",
]

const WEBHOOK_SECRET_PATHS = [
  "/api/epic/generate",
  "/api/epic/status",
  "/api/playerok",
]

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl
  if (PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))) {
    return NextResponse.next()
  }

  if (WEBHOOK_SECRET_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))) {
    const webhookSecret = request.headers.get("x-webhook-secret")
    if (
      webhookSecret &&
      process.env.WEBHOOK_SECRET &&
      webhookSecret === process.env.WEBHOOK_SECRET
    ) {
      return NextResponse.next()
    }
  }

  const session = await auth.api.getSession({ headers: request.headers })
  if (session?.user) return NextResponse.next()

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  return NextResponse.redirect(new URL("/sign-in", request.url))
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
}
