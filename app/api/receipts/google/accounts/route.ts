import { type NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { verifyGmailImapLogin } from "@/lib/gmail-imap"
import {
  deleteGoogleReceiptAccount,
  getAutoReceiptEnabled,
  listGoogleReceiptAccounts,
  setActiveGoogleReceiptAccount,
  setAutoReceiptEnabled,
  upsertGoogleReceiptAccount,
} from "@/lib/google-receipts"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const EMAIL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/

async function buildAccountStateResponse(extra?: Record<string, unknown>) {
  const [accounts, autoReceiptEnabled] = await Promise.all([
    listGoogleReceiptAccounts(),
    getAutoReceiptEnabled(),
  ])
  const active = accounts.find((a) => a.isActive) ?? accounts[0] ?? null
  return {
    ok: true,
    autoReceiptEnabled,
    activeEmail: active?.email ?? null,
    accounts,
    ...(extra ?? {}),
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    return NextResponse.json(await buildAccountStateResponse())
  } catch (err) {
    console.error("[Receipts] GET /api/receipts/google/accounts failed:", err)
    return NextResponse.json({ error: "Failed to load Google receipt accounts" }, { status: 500 })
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

    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : ""
    const appPassword = typeof body.appPassword === "string" ? body.appPassword.replace(/\s+/g, "").trim() : ""
    const setActive = body.setActive !== false
    const skipVerify = body.skipVerify === true

    if (!EMAIL_RE.test(email)) {
      return NextResponse.json({ error: "Please enter a valid Gmail address." }, { status: 400 })
    }
    if (!appPassword || appPassword.length < 8) {
      return NextResponse.json(
        { error: "Please enter a valid 16-character Google App Password." },
        { status: 400 },
      )
    }

    let totalReceipts: number | undefined
    if (!skipVerify) {
      try {
        const verified = await verifyGmailImapLogin(email, appPassword)
        totalReceipts = verified.totalReceipts
      } catch (err) {
        return NextResponse.json(
          {
            error:
              err instanceof Error
                ? err.message
                : "Could not verify Gmail login. Check your email and Google App Password.",
          },
          { status: 400 },
        )
      }
    }

    await upsertGoogleReceiptAccount({ email, appPassword, setActive })
    return NextResponse.json(
      await buildAccountStateResponse({
        verified: !skipVerify,
        ...(totalReceipts !== undefined ? { totalReceipts } : {}),
      }),
    )
  } catch (err) {
    console.error("[Receipts] POST /api/receipts/google/accounts failed:", err)
    return NextResponse.json({ error: "Failed to save Google receipt account" }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 })
    }

    let changed = false
    if (body.activeId !== undefined || body.activeEmail !== undefined) {
      const activeId = body.activeId !== undefined ? Number(body.activeId) : undefined
      const activeEmail = typeof body.activeEmail === "string" ? body.activeEmail.trim() : undefined
      const updated = await setActiveGoogleReceiptAccount({
        ...(activeId && Number.isInteger(activeId) && activeId > 0 ? { id: activeId } : {}),
        ...(activeEmail ? { email: activeEmail } : {}),
      })
      if (!updated) {
        return NextResponse.json({ error: "Google receipt account not found" }, { status: 404 })
      }
      changed = true
    }

    if (typeof body.autoReceiptEnabled === "boolean") {
      await setAutoReceiptEnabled(body.autoReceiptEnabled)
      changed = true
    }

    if (!changed) {
      return NextResponse.json({ error: "No receipt settings provided" }, { status: 400 })
    }

    return NextResponse.json(await buildAccountStateResponse())
  } catch (err) {
    console.error("[Receipts] PATCH /api/receipts/google/accounts failed:", err)
    return NextResponse.json({ error: "Failed to update Google receipt settings" }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const rawId = request.nextUrl.searchParams.get("id")
    const id = Number(rawId)
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: "Invalid account id" }, { status: 400 })
    }

    const removed = await deleteGoogleReceiptAccount(id)
    if (!removed) {
      return NextResponse.json({ error: "Google receipt account not found" }, { status: 404 })
    }

    return NextResponse.json(await buildAccountStateResponse())
  } catch (err) {
    console.error("[Receipts] DELETE /api/receipts/google/accounts failed:", err)
    return NextResponse.json({ error: "Failed to delete Google receipt account" }, { status: 500 })
  }
}
