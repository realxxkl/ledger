const COOKIE_ERROR_PATTERN =
  /401|403|cookie|expired|sync cookies|unauthenticated|unauthorized|cloudflare|ddos-guard/i

export function isPlayerokCookieErrorMessage(message?: string | null): boolean {
  if (!message || typeof message !== "string") return false
  return COOKIE_ERROR_PATTERN.test(message)
}

/**
 * Asks the PlayerOK Chrome extension (when present in this browser tab) to silently refresh and
 * re-upload PlayerOK cookies to Ledger so server sync calls can immediately retry.
 */
export function requestExtensionCookieSync(opts?: {
  refreshFirst?: boolean
}): Promise<{ ok: boolean; error?: string }> {
  if (
    typeof window === "undefined" ||
    document.documentElement?.dataset?.playerokBridge !== "1"
  ) {
    return Promise.resolve({ ok: false })
  }

  return new Promise((resolve) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage)
      resolve({ ok: false, error: "Timed out waiting for extension cookie sync." })
    }, 12000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_PLAYEROK_SYNC_COOKIES_RESULT" ||
        event.data?.requestId !== requestId
      ) {
        return
      }

      window.clearTimeout(timeout)
      window.removeEventListener("message", handleMessage)

      const payload: unknown = event.data.payload
      if (!payload || typeof payload !== "object") {
        resolve({ ok: false, error: "Invalid extension response." })
        return
      }

      const record = payload as { success?: unknown; ok?: unknown; error?: unknown }
      if (record.success === true || (record.ok === true && !record.error)) {
        resolve({ ok: true })
        return
      }

      resolve({
        ok: false,
        error: typeof record.error === "string" ? record.error : "Extension cookie sync failed.",
      })
    }

    window.addEventListener("message", handleMessage)
    window.postMessage(
      {
        source: "LEDGER_PLAYEROK_SYNC_COOKIES_REQUEST",
        requestId,
        refreshFirst: opts?.refreshFirst !== false,
      },
      window.location.origin,
    )
  })
}
