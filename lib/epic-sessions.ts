import { eq, sql } from "drizzle-orm"
import { db } from "@/lib/db"
import { epicOrderSessions } from "@/lib/db/schema"
import type { EpicDeviceAuthClientKey, EpicOAuthClientKey } from "@/lib/epic-clients"

export async function saveEpicSession(input: {
  orderId: number
  accountId: string
  displayName: string
  accessToken: string
  refreshToken?: string | null
  expiresIn?: number
  tokenClient?: EpicOAuthClientKey
  deviceAuthId?: string | null
  deviceAuthSecret?: string | null
  deviceAuthClient?: EpicDeviceAuthClientKey | null
}) {
  const now = new Date()
  const expiresAt = input.expiresIn ? new Date(now.getTime() + input.expiresIn * 1000) : null
  const tokenClient = input.tokenClient ?? "switch"

  await db
    .insert(epicOrderSessions)
    .values({
      id: crypto.randomUUID(),
      orderId: input.orderId,
      accountId: input.accountId,
      displayName: input.displayName,
      accessToken: input.accessToken,
      refreshToken: input.refreshToken ?? null,
      expiresAt,
      tokenClient,
      deviceAuthId: input.deviceAuthId ?? null,
      deviceAuthSecret: input.deviceAuthSecret ?? null,
      deviceAuthClient: input.deviceAuthClient ?? null,
      authLink: null,
      authLinkExpiresAt: null,
      authUserCode: null,
      authDeviceCode: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: epicOrderSessions.orderId,
      set: {
        accountId: input.accountId,
        displayName: input.displayName,
        accessToken: input.accessToken,
        refreshToken: input.refreshToken ?? null,
        expiresAt,
        tokenClient,
        deviceAuthId: input.deviceAuthId ?? null,
        deviceAuthSecret: input.deviceAuthSecret ?? null,
        deviceAuthClient: input.deviceAuthClient ?? null,
        authLink: null,
        authLinkExpiresAt: null,
        authUserCode: null,
        authDeviceCode: null,
        refreshLockId: null,
        refreshLockUntil: null,
        updatedAt: now,
      },
    })
}

export async function acquireEpicRefreshLease(orderId: number, leaseId: string, leaseMs = 30_000) {
  const now = new Date()
  const until = new Date(now.getTime() + leaseMs)
  const rows = await db
    .update(epicOrderSessions)
    .set({ refreshLockId: leaseId, refreshLockUntil: until, updatedAt: now })
    .where(sql`order_id = ${orderId} AND (refresh_lock_until IS NULL OR refresh_lock_until < ${now})`)
    .returning({
      accountId: epicOrderSessions.accountId,
      refreshToken: epicOrderSessions.refreshToken,
      accessToken: epicOrderSessions.accessToken,
      expiresAt: epicOrderSessions.expiresAt,
      tokenClient: epicOrderSessions.tokenClient,
      deviceAuthId: epicOrderSessions.deviceAuthId,
      deviceAuthSecret: epicOrderSessions.deviceAuthSecret,
      deviceAuthClient: epicOrderSessions.deviceAuthClient,
      authDeviceCode: epicOrderSessions.authDeviceCode,
      authLink: epicOrderSessions.authLink,
      displayName: epicOrderSessions.displayName,
    })
  return rows[0] ? rows[0] : null
}

export async function releaseEpicRefreshLease(orderId: number, leaseId: string) {
  await db
    .update(epicOrderSessions)
    .set({ refreshLockId: null, refreshLockUntil: null, updatedAt: new Date() })
    .where(sql`order_id = ${orderId} AND refresh_lock_id = ${leaseId}`)
}

export async function updateEpicSessionTokens(
  orderId: number,
  leaseId: string,
  input: {
    accessToken: string
    refreshToken?: string | null
    expiresIn?: number
    tokenClient?: EpicOAuthClientKey
    deviceAuthId?: string | null
    deviceAuthSecret?: string | null
    deviceAuthClient?: EpicDeviceAuthClientKey | null
  },
) {
  const now = new Date()
  const updates: Partial<typeof epicOrderSessions.$inferInsert> = {
    accessToken: input.accessToken,
    updatedAt: now,
    ...(input.refreshToken !== undefined ? { refreshToken: input.refreshToken } : {}),
    ...(input.expiresIn !== undefined
      ? { expiresAt: input.expiresIn ? new Date(now.getTime() + input.expiresIn * 1000) : null }
      : {}),
    ...(input.tokenClient !== undefined ? { tokenClient: input.tokenClient } : {}),
    ...(input.deviceAuthId !== undefined ? { deviceAuthId: input.deviceAuthId } : {}),
    ...(input.deviceAuthSecret !== undefined ? { deviceAuthSecret: input.deviceAuthSecret } : {}),
    ...(input.deviceAuthClient !== undefined ? { deviceAuthClient: input.deviceAuthClient } : {}),
  }

  const updated = await db
    .update(epicOrderSessions)
    .set(updates)
    .where(sql`order_id = ${orderId} AND refresh_lock_id = ${leaseId}`)
    .returning({ orderId: epicOrderSessions.orderId })
  if (!updated[0]) throw new Error("Epic refresh session changed before refreshed tokens could be saved")
}

export async function saveEpicAuthLink(
  orderId: number,
  authLink: string,
  expiresIn?: number,
  userCode?: string,
  deviceCode?: string,
) {
  const now = new Date()
  const authLinkExpiresAt = expiresIn ? new Date(now.getTime() + expiresIn * 1000) : null
  await db
    .insert(epicOrderSessions)
    .values({
      id: crypto.randomUUID(),
      orderId,
      authLink,
      authLinkExpiresAt,
      authUserCode: userCode ?? null,
      authDeviceCode: deviceCode ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: epicOrderSessions.orderId,
      set: {
        authLink,
        authLinkExpiresAt,
        authUserCode: userCode ?? null,
        authDeviceCode: deviceCode ?? null,
        updatedAt: now,
      },
    })
}

export async function clearExpiredEpicAuthLink(orderId: number, expectedDeviceCode?: string | null) {
  const now = new Date()
  if (expectedDeviceCode) {
    await db
      .update(epicOrderSessions)
      .set({
        authDeviceCode: null,
        authLinkExpiresAt: new Date(0),
        updatedAt: now,
      })
      .where(
        sql`order_id = ${orderId} AND (auth_device_code = ${expectedDeviceCode} OR auth_device_code IS NULL)`,
      )
    return
  }

  await db
    .update(epicOrderSessions)
    .set({
      authDeviceCode: null,
      authLinkExpiresAt: new Date(0),
      updatedAt: now,
    })
    .where(eq(epicOrderSessions.orderId, orderId))
}

export async function getEpicSession(orderId: number) {
  const rows = await db.select().from(epicOrderSessions).where(eq(epicOrderSessions.orderId, orderId)).limit(1)
  return rows[0] ? rows[0] : null
}

export function hasUsableEpicSession(
  session:
    | {
        accountId?: string | null
        accessToken?: string | null
        refreshToken?: string | null
        deviceAuthId?: string | null
        deviceAuthSecret?: string | null
      }
    | null
    | undefined,
): boolean {
  if (!session) return false
  return Boolean(
    session.accessToken ||
      session.refreshToken ||
      (session.deviceAuthId && session.deviceAuthSecret && session.accountId),
  )
}

export async function getEpicSessionSummary(orderId: number) {
  const session = await getEpicSession(orderId)
  if (!session) return null
  return {
    accountId: session.accountId,
    displayName: session.displayName,
    connected: Boolean(session.accessToken),
    expiresAt: session.expiresAt,
  }
}

export async function clearEpicSession(orderId: number) {
  await db.delete(epicOrderSessions).where(eq(epicOrderSessions.orderId, orderId))
}

export async function saveDeviceAuth(
  orderId: number,
  deviceAuthId: string,
  deviceAuthSecret: string,
  deviceAuthClient?: EpicDeviceAuthClientKey,
) {
  await db
    .update(epicOrderSessions)
    .set({
      deviceAuthId,
      deviceAuthSecret,
      ...(deviceAuthClient !== undefined ? { deviceAuthClient } : {}),
      updatedAt: new Date(),
    })
    .where(eq(epicOrderSessions.orderId, orderId))
}
