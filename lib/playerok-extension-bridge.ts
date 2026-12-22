const COOKIE_ERROR_PATTERN =
  /401|403|409|419|cookie|expired|sync cookies|sync u7buy|sync gameboost|gameboost|xsrf|inertia|talkjs|token|unauthenticated|unauthorized|cloudflare|ddos-guard/i

export function isPlayerokCookieErrorMessage(message?: string | null): boolean {
  if (!message || typeof message !== "string") return false
  return COOKIE_ERROR_PATTERN.test(message)
}

export function isMarketplaceSessionErrorMessage(message?: string | null): boolean {
  return isPlayerokCookieErrorMessage(message)
}

export function requestU7buySessionSync(): Promise<{ ok: boolean; error?: string }> {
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
      resolve({ ok: false, error: "Timed out waiting for extension U7BUY session sync." })
    }, 12000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_U7BUY_SYNC_SESSION_RESULT" ||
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
      const record = payload as { ok?: unknown; success?: unknown; error?: unknown }
      if (record.ok === true || record.success === true) {
        resolve({ ok: true })
        return
      }
      resolve({
        ok: false,
        error: typeof record.error === "string" ? record.error : "U7BUY session sync failed.",
      })
    }

    window.addEventListener("message", handleMessage)
    window.postMessage(
      {
        source: "LEDGER_U7BUY_SYNC_SESSION_REQUEST",
        requestId,
      },
      window.location.origin,
    )
  })
}

export function requestU7buyOffersAction(
  action: "detect" | "onSale" | "updateData",
  payload?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (
    typeof window === "undefined" ||
    document.documentElement?.dataset?.playerokBridge !== "1"
  ) {
    return Promise.reject(new Error("Chrome extension not detected on this tab."))
  }

  return new Promise((resolve, reject) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", listener)
      reject(new Error("Timed out waiting for the extension to reach U7BUY Supply Management."))
    }, 45_000)

    function listener(event: MessageEvent<unknown>) {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        !event.data ||
        typeof event.data !== "object" ||
        (event.data as { source?: string }).source !== "LEDGER_U7BUY_OFFERS_RESULT" ||
        (event.data as { requestId?: string }).requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", listener)
      const resPayload = (event.data as { payload?: unknown }).payload
      if (!resPayload || typeof resPayload !== "object") {
        reject(new Error("Extension returned an invalid U7BUY offers response."))
        return
      }
      resolve(resPayload as Record<string, unknown>)
    }

    window.addEventListener("message", listener)
    window.postMessage(
      {
        source: "LEDGER_U7BUY_OFFERS_REQUEST",
        requestId,
        action,
        payload: payload ?? {},
      },
      window.location.origin,
    )
  })
}

export function requestU7buyMessages(
  recipients: Array<{ buyerUsername: string; orderId?: string; chatId?: string }>,
  message: string,
): Promise<{
  results: Array<{ buyerUsername: string; status: "sent" | "failed" | "not_found" | "uncertain"; detail: string }>
  stopped: boolean
}> {
  if (
    typeof window === "undefined" ||
    document.documentElement?.dataset?.playerokBridge !== "1"
  ) {
    return Promise.reject(new Error("Chrome extension not detected on this tab."))
  }

  return new Promise((resolve, reject) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", listener)
      reject(new Error("Timed out waiting for the extension to send U7BUY messages."))
    }, 60_000)

    function listener(event: MessageEvent<unknown>) {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        !event.data ||
        typeof event.data !== "object" ||
        (event.data as { source?: string }).source !== "LEDGER_U7BUY_SEND_MESSAGES_RESULT" ||
        (event.data as { requestId?: string }).requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", listener)
      const resPayload = (event.data as { payload?: unknown }).payload as
        | { results?: unknown; stopped?: unknown; error?: unknown }
        | undefined
      if (!resPayload || typeof resPayload !== "object") {
        reject(new Error("Extension returned an invalid U7BUY message response."))
        return
      }
      if (typeof resPayload.error === "string") {
        reject(new Error(resPayload.error))
        return
      }
      resolve({
        results: Array.isArray(resPayload.results) ? (resPayload.results as Array<{ buyerUsername: string; status: "sent" | "failed" | "not_found" | "uncertain"; detail: string }>) : [],
        stopped: Boolean(resPayload.stopped),
      })
    }

    window.addEventListener("message", listener)
    window.postMessage(
      {
        source: "LEDGER_U7BUY_SEND_MESSAGES_REQUEST",
        requestId,
        recipients,
        message,
      },
      window.location.origin,
    )
  })
}

export function hasGameboostOrderRelay(): boolean {
  return (
    typeof window !== "undefined" &&
    document.documentElement?.dataset?.gameboostOrderRelay === "1"
  )
}

export function blobToBase64Payload(blob: Blob): Promise<{ base64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : ""
      const base64 = result.replace(/^data:[^;]+;base64,/i, "")
      if (!base64) {
        reject(new Error("Could not encode proof screenshot."))
        return
      }
      resolve({
        base64,
        mimeType: blob.type || "image/png",
      })
    }
    reader.onerror = () => reject(new Error("Could not read proof screenshot."))
    reader.readAsDataURL(blob)
  })
}

export function requestGameboostOrderDetail(orderId: string): Promise<{
  ok: boolean
  order?: Record<string, unknown>
  eurToUsdRate?: number | null
  error?: string
}> {
  if (!hasGameboostOrderRelay()) {
    return Promise.resolve({ ok: false, error: "Reload the Chrome extension (v1.2.2+) and refresh this page." })
  }
  return new Promise((resolve) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage)
      resolve({ ok: false, error: "Timed out waiting for extension GameBoost order fetch." })
    }, 25000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_GAMEBOOST_SYNC_ORDER_RESULT" ||
        event.data?.requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", handleMessage)
      const payload = event.data.payload
      if (!payload || typeof payload !== "object") {
        resolve({ ok: false, error: "Invalid extension response." })
        return
      }
      resolve(payload as { ok: boolean; order?: Record<string, unknown>; eurToUsdRate?: number | null; error?: string })
    }

    window.addEventListener("message", handleMessage)
    window.postMessage(
      {
        source: "LEDGER_GAMEBOOST_SYNC_ORDER_REQUEST",
        requestId,
        orderId,
      },
      window.location.origin,
    )
  })
}

export function requestGameboostOrdersSync(): Promise<{
  ok: boolean
  orders?: Array<Record<string, unknown>>
  ordersFound?: number
  eurToUsdRate?: number | null
  error?: string
}> {
  if (!hasGameboostOrderRelay()) {
    return Promise.resolve({ ok: false, error: "Reload the Chrome extension (v1.2.2+) and refresh this page." })
  }
  return new Promise((resolve) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage)
      resolve({ ok: false, error: "Timed out waiting for extension GameBoost orders sync." })
    }, 30000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_GAMEBOOST_SYNC_ORDERS_RESULT" ||
        event.data?.requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", handleMessage)
      const payload = event.data.payload
      if (!payload || typeof payload !== "object") {
        resolve({ ok: false, error: "Invalid extension response." })
        return
      }
      resolve(
        payload as {
          ok: boolean
          orders?: Array<Record<string, unknown>>
          ordersFound?: number
          eurToUsdRate?: number | null
          error?: string
        },
      )
    }

    window.addEventListener("message", handleMessage)
    window.postMessage(
      {
        source: "LEDGER_GAMEBOOST_SYNC_ORDERS_REQUEST",
        requestId,
      },
      window.location.origin,
    )
  })
}

export function requestGameboostCompleteSale(payload: {
  orderId: string
  proofBase64: string
  mimeType: string
  filename: string
}): Promise<{
  ok: boolean
  dealCompleted?: boolean
  alreadyCompleted?: boolean
  chatId?: string | null
  error?: string
}> {
  if (!hasGameboostOrderRelay()) {
    return Promise.resolve({ ok: false, error: "Reload the Chrome extension (v1.2.2+) and refresh this page." })
  }
  return new Promise((resolve) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage)
      resolve({ ok: false, error: "Timed out waiting for extension GameBoost order completion." })
    }, 45000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_GAMEBOOST_COMPLETE_SALE_RESULT" ||
        event.data?.requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", handleMessage)
      const resPayload = event.data.payload
      if (!resPayload || typeof resPayload !== "object") {
        resolve({ ok: false, error: "Invalid extension response." })
        return
      }
      resolve(
        resPayload as {
          ok: boolean
          dealCompleted?: boolean
          alreadyCompleted?: boolean
          chatId?: string | null
          error?: string
        },
      )
    }

    window.addEventListener("message", handleMessage)
    window.postMessage(
      {
        source: "LEDGER_GAMEBOOST_COMPLETE_SALE_REQUEST",
        requestId,
        payload,
      },
      window.location.origin,
    )
  })
}

export function requestGameboostSessionSync(): Promise<{ ok: boolean; error?: string }> {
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
      resolve({ ok: false, error: "Timed out waiting for extension GameBoost session sync." })
    }, 12000)

    const handleMessage = (event: MessageEvent) => {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        event.data?.source !== "LEDGER_GAMEBOOST_SYNC_SESSION_RESULT" ||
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
      const record = payload as { ok?: unknown; success?: unknown; error?: unknown }
      if (record.ok === true || record.success === true) {
        resolve({ ok: true })
        return
      }
      resolve({
        ok: false,
        error: typeof record.error === "string" ? record.error : "GameBoost session sync failed.",
      })
    }

    window.addEventListener("message", handleMessage)
    window.postMessage(
      {
        source: "LEDGER_GAMEBOOST_SYNC_SESSION_REQUEST",
        requestId,
      },
      window.location.origin,
    )
  })
}

export function requestGameboostOffersAction(
  action: "detect" | "list" | "unlist" | "edit",
  payload?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (
    typeof window === "undefined" ||
    document.documentElement?.dataset?.playerokBridge !== "1"
  ) {
    return Promise.reject(new Error("Chrome extension not detected on this tab."))
  }

  return new Promise((resolve, reject) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", listener)
      reject(new Error("Timed out waiting for the extension to reach GameBoost Partner offers."))
    }, 45_000)

    function listener(event: MessageEvent<unknown>) {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        !event.data ||
        typeof event.data !== "object" ||
        (event.data as { source?: string }).source !== "LEDGER_GAMEBOOST_OFFERS_RESULT" ||
        (event.data as { requestId?: string }).requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", listener)
      const resPayload = (event.data as { payload?: unknown }).payload
      if (!resPayload || typeof resPayload !== "object") {
        reject(new Error("Extension returned an invalid GameBoost offers response."))
        return
      }
      resolve(resPayload as Record<string, unknown>)
    }

    window.addEventListener("message", listener)
    window.postMessage(
      {
        source: "LEDGER_GAMEBOOST_OFFERS_REQUEST",
        requestId,
        action,
        payload: payload ?? {},
      },
      window.location.origin,
    )
  })
}

export function requestGameboostMessages(
  recipients: Array<{ buyerUsername: string; orderId?: string; chatId?: string }>,
  message: string,
): Promise<{
  results: Array<{ buyerUsername: string; status: "sent" | "failed" | "not_found" | "uncertain"; detail: string }>
  stopped: boolean
}> {
  if (
    typeof window === "undefined" ||
    document.documentElement?.dataset?.playerokBridge !== "1"
  ) {
    return Promise.reject(new Error("Chrome extension not detected on this tab."))
  }

  return new Promise((resolve, reject) => {
    const requestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", listener)
      reject(new Error("Timed out waiting for the extension to send GameBoost messages."))
    }, 60_000)

    function listener(event: MessageEvent<unknown>) {
      if (
        event.source !== window ||
        event.origin !== window.location.origin ||
        !event.data ||
        typeof event.data !== "object" ||
        (event.data as { source?: string }).source !== "LEDGER_GAMEBOOST_SEND_MESSAGES_RESULT" ||
        (event.data as { requestId?: string }).requestId !== requestId
      ) {
        return
      }
      window.clearTimeout(timeout)
      window.removeEventListener("message", listener)
      const resPayload = (event.data as { payload?: unknown }).payload as
        | { results?: unknown; stopped?: unknown; error?: unknown }
        | undefined
      if (!resPayload || typeof resPayload !== "object") {
        reject(new Error("Extension returned an invalid GameBoost message response."))
        return
      }
      if (typeof resPayload.error === "string") {
        reject(new Error(resPayload.error))
        return
      }
      resolve({
        results: Array.isArray(resPayload.results)
          ? (resPayload.results as Array<{ buyerUsername: string; status: "sent" | "failed" | "not_found" | "uncertain"; detail: string }>)
          : [],
        stopped: Boolean(resPayload.stopped),
      })
    }

    window.addEventListener("message", listener)
    window.postMessage(
      {
        source: "LEDGER_GAMEBOOST_SEND_MESSAGES_REQUEST",
        requestId,
        recipients,
        message,
      },
      window.location.origin,
    )
  })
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
