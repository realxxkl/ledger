import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import {
  decodeJwtPayload,
  getLatestGameboostSession,
  isGameboostTalkjsTokenUsable,
  saveGameboostSession,
} from "@/lib/gameboost-session"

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
    const latest = await getLatestGameboostSession()
    if (!latest) {
      return jsonResponse({
        connected: false,
        hasTalkjsToken: false,
        talkjsTokenValid: false,
        inertiaVersion: null,
        sellerId: null,
        sellerUsername: null,
        sellerChatUid: null,
        eurToUsdRate: null,
        updatedAt: null,
      })
    }
    return jsonResponse({
      connected: true,
      hasTalkjsToken: Boolean(latest.talkjsToken),
      talkjsTokenValid: isGameboostTalkjsTokenUsable(latest),
      talkjsTokenExp: latest.talkjsTokenExp ?? decodeJwtPayload(latest.talkjsToken)?.exp ?? null,
      inertiaVersion: latest.inertiaVersion,
      sellerId: latest.sellerId,
      sellerUsername: latest.sellerUsername,
      sellerChatUid: latest.sellerChatUid,
      eurToUsdRate: latest.eurToUsdRate,
      updatedAt: latest.updatedAt.toISOString(),
    })
  } catch (err) {
    console.error("[GameBoost] GET /api/gameboost/session failed:", err)
    return jsonResponse({ error: "Failed to read GameBoost session" }, 500)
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

    const cookies = typeof body.cookies === "string" ? body.cookies.trim() : null
    const inertiaVersion = typeof body.inertiaVersion === "string" ? body.inertiaVersion.trim() : null
    const sellerId =
      typeof body.sellerId === "string" || typeof body.sellerId === "number"
        ? String(body.sellerId).trim()
        : null
    const sellerUsername = typeof body.sellerUsername === "string" ? body.sellerUsername.trim() : null
    const sellerChatUid =
      typeof body.sellerChatUid === "string" || typeof body.sellerChatUid === "number"
        ? String(body.sellerChatUid).trim()
        : null
    const talkjsToken = typeof body.talkjsToken === "string" ? body.talkjsToken.trim() : null
    const talkjsTokenExp =
      typeof body.talkjsTokenExp === "number" || typeof body.talkjsTokenExp === "string"
        ? body.talkjsTokenExp
        : null
    const eurToUsdRate =
      typeof body.eurToUsdRate === "number" || typeof body.eurToUsdRate === "string"
        ? body.eurToUsdRate
        : null
    const userAgent = typeof body.userAgent === "string" ? body.userAgent.trim() : null

    if (!cookies && !talkjsToken) {
      return jsonResponse({ error: "Provide cookies or talkjsToken." }, 400)
    }

    const saved = await saveGameboostSession({
      cookies,
      inertiaVersion,
      sellerId,
      sellerUsername,
      sellerChatUid,
      talkjsToken,
      talkjsTokenExp,
      eurToUsdRate,
      userAgent,
    })

    if (!saved) {
      return jsonResponse(
        { error: "No GameBoost cookies saved yet. Sign in on partner.gameboost.com and sync again." },
        400,
      )
    }

    return jsonResponse({
      ok: true,
      connected: true,
      hasTalkjsToken: Boolean(saved.talkjsToken),
      talkjsTokenValid: isGameboostTalkjsTokenUsable(saved),
      inertiaVersion: saved.inertiaVersion,
      sellerId: saved.sellerId,
      sellerUsername: saved.sellerUsername,
      sellerChatUid: saved.sellerChatUid,
      eurToUsdRate: saved.eurToUsdRate,
      updatedAt: saved.updatedAt.toISOString(),
    })
  } catch (err) {
    console.error("[GameBoost] POST /api/gameboost/session failed:", err)
    return jsonResponse({ error: "Failed to save GameBoost session" }, 500)
  }
}
