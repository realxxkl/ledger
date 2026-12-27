import type { NextRequest } from "next/server"
import { auth } from "@/lib/auth"
import { ensureWorkerSchema } from "@/lib/worker/store"

/** Live control is only for the signed-in owner. The shared webhook secret is deliberately not accepted. */
export async function isOwner(request: NextRequest): Promise<boolean> {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null)
  if (!session?.user) return false
  await ensureWorkerSchema()
  return true
}
