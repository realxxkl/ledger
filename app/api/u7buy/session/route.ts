import { isInternalRequest } from "@/lib/internal-request"
import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import {
  cleanAccessToken,
  decodeJwtExp,
  getLatestU7buySession,
  isTalkjsTokenUsable,
  saveU7buySession,
} from "@/lib/u7buy-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-webhook-secret",
}

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: corsHeaders })
}

async function isAuthorized(request: NextRequest): Promise<boolean> {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null)
  if (session?.user) return true
  if (isInternalRequest(request)) return true
  const webhookSecret = request.headers.get("x-webhook-secret")
  return Boolean(
    webhookSecret &&
      process.env.WEBHOOK_SECRET &&
      webhookSecret === process.env.WEBHOOK_SECRET,
  )
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}

export async function GET(request: NextRequest) {
  try {
    if (!(await isAuthorized(request))) {
      return jsonResponse({ error: "Unauthorized" }, 401)
    }
    const latest = await getLatestU7buySession()
    if (!latest) {
      return jsonResponse({
        connected: false,
        hasTalkjsToken: false,
        talkjsTokenValid: false,
        sellerId: null,
        sellerChatUid: null,
        updatedAt: null,
      })
    }
    return jsonResponse({
      connected: true,
      hasTalkjsToken: Boolean(latest.talkjsToken),
      talkjsTokenValid: isTalkjsTokenUsable(latest),
      talkjsTokenExp: latest.talkjsTokenExp ?? decodeJwtExp(latest.talkjsToken),
      sellerId: latest.sellerId,
      sellerChatUid: latest.sellerChatUid,
      updatedAt: latest.updatedAt.toISOString(),
    })
  } catch (err) {
    console.error("[U7BUY] GET /api/u7buy/session failed:", err)
    return jsonResponse({ error: "Failed to read U7BUY session" }, 500)
  }
}

export async function POST(request: NextRequest) {
  try {
    if (!(await isAuthorized(request))) {
      return jsonResponse({ error: "Unauthorized" }, 401)
    }

    let body: Record<string, unknown>
    try {
      const parsed = await request.json()
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ error: "Invalid JSON payload" }, 400)
      }
      body = parsed as Record<string, unknown>
    } catch {
      return jsonResponse({ error: "Invalid JSON payload" }, 400)
    }

    const accessToken = cleanAccessToken(
      typeof body.accessToken === "string" ? body.accessToken : null,
    )
    const refreshToken = typeof body.refreshToken === "string" ? body.refreshToken.trim() : null
    const cookies = typeof body.cookies === "string" ? body.cookies.trim() : null
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : null
    const sellerId = typeof body.sellerId === "string" || typeof body.sellerId === "number"
      ? String(body.sellerId).trim()
      : null
    const sellerChatUid = typeof body.sellerChatUid === "string" || typeof body.sellerChatUid === "number"
      ? String(body.sellerChatUid).trim()
      : null
    const talkjsToken = typeof body.talkjsToken === "string" ? body.talkjsToken.trim() : null
    const talkjsTokenExp =
      typeof body.talkjsTokenExp === "number" || typeof body.talkjsTokenExp === "string"
        ? body.talkjsTokenExp
        : null
    const userAgent = typeof body.userAgent === "string" ? body.userAgent.trim() : null

    if (!accessToken && !talkjsToken && !cookies) {
      return jsonResponse(
        { error: "Provide at least accessToken, talkjsToken, or cookies." },
        400,
      )
    }

    const saved = await saveU7buySession({
      accessToken: accessToken || undefined,
      refreshToken,
      cookies,
      clientId,
      sellerId,
      sellerChatUid,
      talkjsToken,
      talkjsTokenExp,
      userAgent,
    })

    if (!saved) {
      return jsonResponse(
        { error: "No accessToken found yet. Sign in on u7buy.com and sync again." },
        400,
      )
    }

    return jsonResponse({
      ok: true,
      connected: true,
      hasTalkjsToken: Boolean(saved.talkjsToken),
      talkjsTokenValid: isTalkjsTokenUsable(saved),
      sellerId: saved.sellerId,
      sellerChatUid: saved.sellerChatUid,
      updatedAt: saved.updatedAt.toISOString(),
    })
  } catch (err) {
    console.error("[U7BUY] POST /api/u7buy/session failed:", err)
    return jsonResponse({ error: "Failed to save U7BUY session" }, 500)
  }
}
