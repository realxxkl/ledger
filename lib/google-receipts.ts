import crypto from "node:crypto"
import { and, desc, eq, or } from "drizzle-orm"
import { db } from "@/lib/db"
import { ensureBotSchema } from "@/lib/db/ensure-bot-schema"
import { botSettings, claimedGoogleReceipts, entries, googleReceiptAccounts } from "@/lib/db/schema"
import { saveBotMedia } from "@/lib/bot-media"
import {
  fetchGmailRawMessageByUid,
  listGmailReceiptSummaries,
  normalizeAppPassword,
} from "@/lib/gmail-imap"
import { parseGooglePlayReceipt, type ParsedGooglePlayReceipt } from "@/lib/google-receipt-parser"
import { renderGooglePlayReceiptPng } from "@/lib/google-receipt-render"

function getEncryptionKey(): Buffer {
  const secret =
    process.env.BETTER_AUTH_SECRET ||
    process.env.WEBHOOK_SECRET ||
    process.env.DATABASE_URL ||
    "ledger-receipt-secret"
  return crypto.createHash("sha256").update(secret).digest()
}

export function encryptAppPassword(plainPassword: string): string {
  const clean = normalizeAppPassword(plainPassword)
  const iv = crypto.randomBytes(12)
  const key = getEncryptionKey()
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`
}

export function decryptAppPassword(encoded: string): string {
  const parts = String(encoded || "").split(":")
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Stored Google App Password format is invalid.")
  }
  const iv = Buffer.from(parts[1], "base64")
  const tag = Buffer.from(parts[2], "base64")
  const ct = Buffer.from(parts[3], "base64")
  const decipher = crypto.createDecipheriv("aes-256-gcm", getEncryptionKey(), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8")
}

export type PublicGoogleReceiptAccount = {
  id: string
  email: string
  isActive: boolean
  updatedAt: string
}

export async function listGoogleReceiptAccounts(): Promise<PublicGoogleReceiptAccount[]> {
  await ensureBotSchema()
  const rows = await db
    .select({
      id: googleReceiptAccounts.id,
      email: googleReceiptAccounts.email,
      isActive: googleReceiptAccounts.isActive,
      updatedAt: googleReceiptAccounts.updatedAt,
    })
    .from(googleReceiptAccounts)
    .orderBy(desc(googleReceiptAccounts.isActive), desc(googleReceiptAccounts.updatedAt))

  return rows.map((r) => ({
    id: String(r.id),
    email: r.email,
    isActive: Boolean(r.isActive),
    updatedAt: r.updatedAt.toISOString(),
  }))
}

export async function getActiveGoogleReceiptAccount(): Promise<{
  id: number
  email: string
  appPassword: string
} | null> {
  await ensureBotSchema()
  const rows = await db
    .select()
    .from(googleReceiptAccounts)
    .orderBy(desc(googleReceiptAccounts.isActive), desc(googleReceiptAccounts.updatedAt))
    .limit(1)
  const row = rows[0]
  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    appPassword: decryptAppPassword(row.appPasswordEnc),
  }
}

export async function getAutoReceiptEnabled(): Promise<boolean> {
  await ensureBotSchema()
  const rows = await db
    .select({ autoReceiptEnabled: botSettings.autoReceiptEnabled })
    .from(botSettings)
    .where(eq(botSettings.id, 1))
    .limit(1)
  return rows[0]?.autoReceiptEnabled ?? true
}

export async function setAutoReceiptEnabled(enabled: boolean): Promise<boolean> {
  await ensureBotSchema()
  const now = new Date()
  await db
    .insert(botSettings)
    .values({
      id: 1,
      autoReceiptEnabled: enabled,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: botSettings.id,
      set: {
        autoReceiptEnabled: enabled,
        updatedAt: now,
      },
    })
  return enabled
}

export async function upsertGoogleReceiptAccount(input: {
  email: string
  appPassword: string
  setActive?: boolean
}): Promise<PublicGoogleReceiptAccount> {
  await ensureBotSchema()
  const cleanEmail = input.email.trim().toLowerCase()
  const encrypted = encryptAppPassword(input.appPassword)
  const now = new Date()
  const shouldActivate = input.setActive !== false

  const existingRows = await db
    .select({ id: googleReceiptAccounts.id })
    .from(googleReceiptAccounts)
  const isFirstAccount = existingRows.length === 0
  const activate = shouldActivate || isFirstAccount

  if (activate) {
    await db.update(googleReceiptAccounts).set({ isActive: false, updatedAt: now })
  }

  const [saved] = await db
    .insert(googleReceiptAccounts)
    .values({
      email: cleanEmail,
      appPasswordEnc: encrypted,
      isActive: activate,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: googleReceiptAccounts.email,
      set: {
        appPasswordEnc: encrypted,
        ...(activate ? { isActive: true } : {}),
        updatedAt: now,
      },
    })
    .returning({
      id: googleReceiptAccounts.id,
      email: googleReceiptAccounts.email,
      isActive: googleReceiptAccounts.isActive,
      updatedAt: googleReceiptAccounts.updatedAt,
    })

  return {
    id: String(saved.id),
    email: saved.email,
    isActive: Boolean(saved.isActive),
    updatedAt: saved.updatedAt.toISOString(),
  }
}

export async function setActiveGoogleReceiptAccount(target: {
  id?: number
  email?: string
}): Promise<PublicGoogleReceiptAccount | null> {
  await ensureBotSchema()
  const rows = target.id
    ? await db.select({ id: googleReceiptAccounts.id }).from(googleReceiptAccounts).where(eq(googleReceiptAccounts.id, target.id)).limit(1)
    : target.email
      ? await db
          .select({ id: googleReceiptAccounts.id })
          .from(googleReceiptAccounts)
          .where(eq(googleReceiptAccounts.email, target.email.trim().toLowerCase()))
          .limit(1)
      : []

  const found = rows[0]
  if (!found) return null
  const now = new Date()
  await db.update(googleReceiptAccounts).set({ isActive: false, updatedAt: now })
  const [updated] = await db
    .update(googleReceiptAccounts)
    .set({ isActive: true, updatedAt: now })
    .where(eq(googleReceiptAccounts.id, found.id))
    .returning({
      id: googleReceiptAccounts.id,
      email: googleReceiptAccounts.email,
      isActive: googleReceiptAccounts.isActive,
      updatedAt: googleReceiptAccounts.updatedAt,
    })
  return updated
    ? {
        id: String(updated.id),
        email: updated.email,
        isActive: Boolean(updated.isActive),
        updatedAt: updated.updatedAt.toISOString(),
      }
    : null
}

export async function deleteGoogleReceiptAccount(id: number): Promise<boolean> {
  await ensureBotSchema()
  const deleted = await db
    .delete(googleReceiptAccounts)
    .where(eq(googleReceiptAccounts.id, id))
    .returning({ id: googleReceiptAccounts.id, wasActive: googleReceiptAccounts.isActive })

  if (!deleted[0]) return false

  if (deleted[0].wasActive) {
    const remaining = await db
      .select({ id: googleReceiptAccounts.id })
      .from(googleReceiptAccounts)
      .orderBy(desc(googleReceiptAccounts.updatedAt), desc(googleReceiptAccounts.id))
      .limit(1)
    if (remaining[0]) {
      await db
        .update(googleReceiptAccounts)
        .set({ isActive: true, updatedAt: new Date() })
        .where(eq(googleReceiptAccounts.id, remaining[0].id))
    }
  }
  return true
}

export async function markGoogleReceiptClaimed(input: {
  accountEmail: string
  receiptKey: string
  imapUid?: string | null
  messageId?: string | null
  orderId: number | null
  subject?: string | null
  receiptDate?: string | null
}): Promise<void> {
  await ensureBotSchema()
  await db
    .insert(claimedGoogleReceipts)
    .values({
      accountEmail: input.accountEmail.trim().toLowerCase(),
      receiptKey: input.receiptKey.trim(),
      imapUid: input.imapUid?.trim() || null,
      messageId: input.messageId?.trim() || null,
      orderId: input.orderId,
      subject: input.subject?.trim() || null,
      receiptDate: input.receiptDate?.trim() || null,
    })
    .onConflictDoNothing({
      target: [claimedGoogleReceipts.accountEmail, claimedGoogleReceipts.receiptKey],
    })
}

async function getClaimedRecordsForAccount(accountEmail: string) {
  await ensureBotSchema()
  return db
    .select({
      receiptKey: claimedGoogleReceipts.receiptKey,
      imapUid: claimedGoogleReceipts.imapUid,
      messageId: claimedGoogleReceipts.messageId,
      orderId: claimedGoogleReceipts.orderId,
    })
    .from(claimedGoogleReceipts)
    .where(eq(claimedGoogleReceipts.accountEmail, accountEmail.trim().toLowerCase()))
}

export async function listRecentReceiptsForActiveAccount(maxCount = 20): Promise<{
  activeEmail: string | null
  receipts: Array<{
    uid: string
    subject: string
    date: string
    messageId: string | null
    claimed: boolean
    orderId: number | null
  }>
}> {
  const account = await getActiveGoogleReceiptAccount()
  if (!account) {
    return { activeEmail: null, receipts: [] }
  }
  const [summaries, claimed] = await Promise.all([
    listGmailReceiptSummaries(account.email, account.appPassword, maxCount),
    getClaimedRecordsForAccount(account.email),
  ])

  const claimedByUid = new Map<string, number | null>()
  const claimedByMsgId = new Map<string, number | null>()
  for (const row of claimed) {
    if (row.imapUid) claimedByUid.set(row.imapUid, row.orderId)
    if (row.messageId) claimedByMsgId.set(row.messageId, row.orderId)
  }

  return {
    activeEmail: account.email,
    receipts: summaries.map((s) => {
      const hasClaim =
        claimedByUid.has(s.uid) || Boolean(s.messageId && claimedByMsgId.has(s.messageId))
      const orderId =
        claimedByUid.get(s.uid) ??
        (s.messageId ? claimedByMsgId.get(s.messageId) : undefined) ??
        null
      return {
        uid: s.uid,
        subject: s.subject,
        date: s.dateHeader || s.internalDate || "",
        messageId: s.messageId,
        claimed: hasClaim,
        orderId,
      }
    }),
  }
}

function parseSummaryTimestampMs(dateHeader?: string | null, internalDate?: string | null): number | null {
  for (const candidate of [internalDate, dateHeader]) {
    if (!candidate) continue
    const parsed = Date.parse(candidate)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

async function isReceiptKeyClaimed(
  accountEmail: string,
  receiptKey: string,
  imapUid?: string | null,
  messageId?: string | null,
): Promise<boolean> {
  const conds = [eq(claimedGoogleReceipts.receiptKey, receiptKey)]
  if (imapUid) conds.push(eq(claimedGoogleReceipts.imapUid, imapUid))
  if (messageId) conds.push(eq(claimedGoogleReceipts.messageId, messageId))
  const rows = await db
    .select({ id: claimedGoogleReceipts.id })
    .from(claimedGoogleReceipts)
    .where(and(eq(claimedGoogleReceipts.accountEmail, accountEmail.trim().toLowerCase()), or(...conds)))
    .limit(1)
  return Boolean(rows[0])
}

export async function fetchAndRenderGoogleReceipt(opts?: {
  uid?: string | null
  allowClaimed?: boolean
  maxAgeMinutes?: number
}): Promise<{
  ok: true
  uid: string
  accountEmail: string
  receiptKey: string
  orderNumber: string | null
  subject: string
  date: string
  messageId: string | null
  receipt: ParsedGooglePlayReceipt
  buffer: Buffer
  mimeType: "image/png"
} | { ok: false; error: string }> {
  const account = await getActiveGoogleReceiptAccount()
  if (!account) {
    return { ok: false, error: "No Google receipt account configured in Settings." }
  }

  let targetUid = opts?.uid?.trim() || null
  if (!targetUid) {
    const summaries = await listGmailReceiptSummaries(account.email, account.appPassword, 15)
    if (summaries.length === 0) {
      return { ok: false, error: `No Google Play receipts found in ${account.email}.` }
    }
    const claimed = opts?.allowClaimed ? [] : await getClaimedRecordsForAccount(account.email)
    const claimedUids = new Set(claimed.map((c) => c.imapUid).filter(Boolean))
    const claimedMsgIds = new Set(claimed.map((c) => c.messageId).filter(Boolean))
    const now = Date.now()

    for (const s of summaries) {
      if (!opts?.allowClaimed) {
        if (claimedUids.has(s.uid)) continue
        if (s.messageId && claimedMsgIds.has(s.messageId)) continue
      }
      if (opts?.maxAgeMinutes && opts.maxAgeMinutes > 0) {
        const ts = parseSummaryTimestampMs(s.dateHeader, s.internalDate)
        if (ts && now - ts > opts.maxAgeMinutes * 60_000) {
          continue
        }
      }
      targetUid = s.uid
      break
    }

    if (!targetUid) {
      return {
        ok: false,
        error: opts?.maxAgeMinutes
          ? `No new unclaimed Google Play receipt found in the last ${opts.maxAgeMinutes} minutes.`
          : "All recent Google Play receipts have already been claimed.",
      }
    }
  }

  const fetched = await fetchGmailRawMessageByUid(account.email, account.appPassword, targetUid)
  if (!fetched) {
    return { ok: false, error: `Could not load Google Play receipt email (UID ${targetUid}).` }
  }

  const receipt = parseGooglePlayReceipt(fetched.raw, account.email)
  if (!opts?.allowClaimed && !opts?.uid) {
    const already = await isReceiptKeyClaimed(
      account.email,
      receipt.receiptKey,
      fetched.uid,
      receipt.messageId,
    )
    if (already) {
      return { ok: false, error: "Latest Google Play receipt was already claimed." }
    }
  }

  const buffer = await renderGooglePlayReceiptPng(receipt)
  return {
    ok: true,
    uid: fetched.uid,
    accountEmail: account.email,
    receiptKey: receipt.receiptKey,
    orderNumber: receipt.orderNumber,
    subject: receipt.subject,
    date: receipt.orderDate || fetched.internalDate || "",
    messageId: receipt.messageId,
    receipt,
    buffer,
    mimeType: "image/png",
  }
}

export async function autoDetectAndAttachGoogleReceiptForOrder(
  orderId: number,
  opts?: {
    uid?: string | null
    requireEnabled?: boolean
    waitIfNoneMs?: number
    maxAgeMinutes?: number
  },
): Promise<{
  ok: true
  buffer: Buffer
  mimeType: "image/png"
  url: string
  receiptKey: string
  orderNumber: string | null
  uid: string
} | { ok: false; skipped?: boolean; error: string }> {
  const requireEnabled = opts?.requireEnabled !== false
  if (!opts?.uid && requireEnabled) {
    const enabled = await getAutoReceiptEnabled()
    if (!enabled) {
      return { ok: false, skipped: true, error: "Auto receipt detector is disabled." }
    }
  }

  const account = await getActiveGoogleReceiptAccount()
  if (!account) {
    return { ok: false, skipped: true, error: "No Google receipt account configured." }
  }

  const explicitUid = opts?.uid?.trim() || null
  let rendered = await fetchAndRenderGoogleReceipt({
    uid: explicitUid,
    allowClaimed: Boolean(explicitUid),
    maxAgeMinutes: explicitUid ? undefined : opts?.maxAgeMinutes,
  })

  if (!rendered.ok && !explicitUid && opts?.waitIfNoneMs && opts.waitIfNoneMs > 0) {
    const waitMs = Math.min(4000, Math.max(500, Math.floor(opts.waitIfNoneMs)))
    await new Promise((resolve) => setTimeout(resolve, waitMs))
    rendered = await fetchAndRenderGoogleReceipt({
      allowClaimed: false,
      maxAgeMinutes: opts.maxAgeMinutes,
    })
  }

  if (!rendered.ok) {
    return { ok: false, error: rendered.error }
  }

  const saved = await saveBotMedia({
    orderId,
    kind: "receipt",
    buffer: rendered.buffer,
    mimeType: rendered.mimeType,
  })

  await db
    .update(entries)
    .set({ receiptImageUrl: saved.url })
    .where(eq(entries.id, orderId))

  await markGoogleReceiptClaimed({
    accountEmail: rendered.accountEmail,
    receiptKey: rendered.receiptKey,
    imapUid: rendered.uid,
    messageId: rendered.messageId,
    orderId,
    subject: rendered.subject,
    receiptDate: rendered.date,
  }).catch(() => {})

  return {
    ok: true,
    buffer: rendered.buffer,
    mimeType: rendered.mimeType,
    url: saved.url,
    receiptKey: rendered.receiptKey,
    orderNumber: rendered.orderNumber,
    uid: rendered.uid,
  }
}
