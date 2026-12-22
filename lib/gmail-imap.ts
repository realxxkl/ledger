import tls from "node:tls"

export const DEFAULT_GMAIL_IMAP_HOST = "imap.gmail.com"
export const DEFAULT_GMAIL_IMAP_PORT = 993
export const GOOGLE_PLAY_SENDER_EMAIL = "googleplay-noreply@google.com"

export type ImapSegment =
  | { kind: "text"; value: string }
  | { kind: "literal"; data: Buffer }

export type ImapConnectionOptions = {
  host?: string
  port?: number
  rejectUnauthorized?: boolean
  timeoutMs?: number
  senderEmail?: string
}

export type GmailReceiptSummary = {
  uid: string
  subject: string
  dateHeader: string
  internalDate: string | null
  messageId: string | null
  from: string | null
}

/**
 * Stateful IMAP4rev1 wire decoder that honors exact `{N}\r\n` octet literals
 * so multiline HTML bodies and UTF-8 bytes are never split mid-payload.
 */
export class ImapFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  private currentSegments: ImapSegment[] = []
  private waitingLiteralBytes = 0

  push(chunk: Buffer): ImapSegment[][] {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    }
    const frames: ImapSegment[][] = []

    while (true) {
      if (this.waitingLiteralBytes > 0) {
        if (this.buffer.length < this.waitingLiteralBytes) {
          break
        }
        const literalData = Buffer.from(this.buffer.subarray(0, this.waitingLiteralBytes))
        this.buffer = this.buffer.subarray(this.waitingLiteralBytes)
        this.currentSegments.push({ kind: "literal", data: literalData })
        this.waitingLiteralBytes = 0
        continue
      }

      const crlfIdx = this.buffer.indexOf("\r\n")
      if (crlfIdx === -1) {
        break
      }

      const line = this.buffer.subarray(0, crlfIdx).toString("utf8")
      this.buffer = this.buffer.subarray(crlfIdx + 2)
      this.currentSegments.push({ kind: "text", value: line })

      const literalMatch = line.match(/\{(\d+)\}$/)
      if (literalMatch) {
        this.waitingLiteralBytes = Number(literalMatch[1])
        continue
      }

      frames.push(this.currentSegments)
      this.currentSegments = []
    }

    return frames
  }
}

export function frameFirstText(segments: ImapSegment[]): string {
  const first = segments[0]
  return first?.kind === "text" ? first.value : ""
}

export function frameCombinedText(segments: ImapSegment[]): string {
  return segments
    .map((seg) => (seg.kind === "text" ? seg.value : seg.data.toString("utf8")))
    .join("\n")
}

export function quoteImapString(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  return `"${escaped}"`
}

export function normalizeAppPassword(appPassword: string): string {
  return appPassword.replace(/\s+/g, "").trim()
}

function formatImapAuthError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase()
  if (
    lower.includes("authenticationfailed") ||
    lower.includes("invalid credentials") ||
    lower.includes("application-specific password") ||
    lower.includes("web login required")
  ) {
    return "Gmail rejected the login. Make sure 2-Step Verification is enabled and enter a 16-character Google App Password (myaccount.google.com/apppasswords)."
  }
  return rawMessage || "Gmail IMAP command failed."
}

class ImapClient {
  private socket: tls.TLSSocket
  private decoder = new ImapFrameDecoder()
  private queuedFrames: ImapSegment[][] = []
  private waiter: ((frame: ImapSegment[]) => void) | null = null
  private waiterReject: ((err: Error) => void) | null = null
  private closedError: Error | null = null
  private tagCounter = 0
  private timeoutMs: number

  private constructor(socket: tls.TLSSocket, timeoutMs: number) {
    this.socket = socket
    this.timeoutMs = timeoutMs

    socket.on("data", (chunk: Buffer) => {
      const frames = this.decoder.push(chunk)
      for (const frame of frames) {
        if (this.waiter) {
          const resolve = this.waiter
          this.waiter = null
          this.waiterReject = null
          resolve(frame)
        } else {
          this.queuedFrames.push(frame)
        }
      }
    })

    const fail = (err: Error) => {
      if (!this.closedError) {
        this.closedError = err
      }
      if (this.waiterReject) {
        const reject = this.waiterReject
        this.waiter = null
        this.waiterReject = null
        reject(this.closedError)
      }
    }

    socket.on("error", (err) => fail(err))
    socket.on("end", () => fail(new Error("IMAP connection closed unexpectedly")))
    socket.on("close", () => fail(new Error("IMAP connection closed")))
  }

  static async connect(opts?: ImapConnectionOptions): Promise<ImapClient> {
    const host = opts?.host || DEFAULT_GMAIL_IMAP_HOST
    const port = opts?.port || DEFAULT_GMAIL_IMAP_PORT
    const timeoutMs = opts?.timeoutMs ?? 15_000

    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error(`Timed out connecting to ${host}:${port}`))
      }, timeoutMs)

      const sock = tls.connect(
        {
          host,
          port,
          servername: host,
          rejectUnauthorized: opts?.rejectUnauthorized !== false,
        },
        () => {
          clearTimeout(timer)
          resolve(sock)
        },
      )
      sock.once("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    const client = new ImapClient(socket, timeoutMs)
    const greeting = await client.nextFrame()
    const greetingText = frameFirstText(greeting)
    if (!/^\*\s+(OK|PREAUTH)/i.test(greetingText)) {
      client.destroy()
      throw new Error(`Unexpected IMAP greeting: ${greetingText.slice(0, 120)}`)
    }
    return client
  }

  private nextFrame(): Promise<ImapSegment[]> {
    if (this.queuedFrames.length > 0) {
      return Promise.resolve(this.queuedFrames.shift()!)
    }
    if (this.closedError) {
      return Promise.reject(this.closedError)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        this.waiterReject = null
        reject(new Error("Gmail IMAP command timed out."))
      }, this.timeoutMs)

      this.waiter = (frame) => {
        clearTimeout(timer)
        resolve(frame)
      }
      this.waiterReject = (err) => {
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  async command(cmd: string): Promise<{ status: "OK" | "NO" | "BAD"; message: string; untagged: ImapSegment[][] }> {
    this.tagCounter += 1
    const tag = `A${String(this.tagCounter).padStart(4, "0")}`
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${tag} ${cmd}\r\n`, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })

    const untagged: ImapSegment[][] = []
    while (true) {
      const frame = await this.nextFrame()
      const firstLine = frameFirstText(frame)
      if (firstLine.startsWith(`${tag} `)) {
        const rest = firstLine.slice(tag.length + 1)
        const match = rest.match(/^(OK|NO|BAD)\b\s*(.*)$/i)
        const status = (match?.[1]?.toUpperCase() as "OK" | "NO" | "BAD") || "BAD"
        const message = match?.[2]?.trim() || rest.trim()
        return { status, message, untagged }
      }
      untagged.push(frame)
    }
  }

  async logout(): Promise<void> {
    try {
      await this.command("LOGOUT")
    } catch {
      // ignore close errors
    } finally {
      this.destroy()
    }
  }

  destroy(): void {
    try {
      this.socket.end()
      this.socket.destroy()
    } catch {
      // ignore
    }
  }
}

function decodeHeaderField(rawHeaders: string, name: string): string | null {
  const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ")
  const regex = new RegExp(`^${name}:\\s*(.*)$`, "im")
  const match = unfolded.match(regex)
  if (!match?.[1]) return null
  return decodeRfc2047Inline(match[1].trim())
}

function decodeRfc2047Inline(value: string): string {
  const collapsed = value.replace(/(\?=)\s+(=\?)/g, "$1$2")
  return collapsed.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_m, charset, encoding, text) => {
    try {
      const cs = String(charset).toLowerCase()
      const bytes =
        String(encoding).toUpperCase() === "B"
          ? Buffer.from(text, "base64")
          : decodeQpBytes(String(text).replace(/_/g, " "))
      if (cs === "utf-8" || cs === "utf8" || cs === "us-ascii") {
        return bytes.toString("utf8")
      }
      return new TextDecoder(cs).decode(bytes)
    } catch {
      return text
    }
  })
}

function decodeQpBytes(input: string): Buffer {
  const out: number[] = []
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === "=" && i + 2 < input.length && /^[0-9a-fA-F]{2}$/.test(input.slice(i + 1, i + 3))) {
      out.push(parseInt(input.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      out.push(input.charCodeAt(i))
    }
  }
  return Buffer.from(out)
}

function extractUidAndInternalDate(segments: ImapSegment[]): { uid: string | null; internalDate: string | null } {
  const text = segments
    .filter((s): s is { kind: "text"; value: string } => s.kind === "text")
    .map((s) => s.value)
    .join(" ")
  const uidMatch = text.match(/\bUID\s+(\d+)\b/i)
  const dateMatch = text.match(/\bINTERNALDATE\s+"([^"]+)"/i)
  return {
    uid: uidMatch?.[1] ?? null,
    internalDate: dateMatch?.[1] ?? null,
  }
}

async function withAuthenticatedInbox<T>(
  email: string,
  appPassword: string,
  fn: (client: ImapClient, senderEmail: string) => Promise<T>,
  opts?: ImapConnectionOptions,
): Promise<T> {
  const cleanEmail = email.trim()
  const cleanPwd = normalizeAppPassword(appPassword)
  if (!cleanEmail || !cleanPwd) {
    throw new Error("Both Gmail address and Google App Password are required.")
  }

  const client = await ImapClient.connect(opts)
  try {
    const login = await client.command(`LOGIN ${quoteImapString(cleanEmail)} ${quoteImapString(cleanPwd)}`)
    if (login.status !== "OK") {
      throw new Error(formatImapAuthError(login.message))
    }
    const examine = await client.command("EXAMINE INBOX")
    if (examine.status !== "OK") {
      throw new Error(examine.message || "Could not open Gmail INBOX (read-only).")
    }
    return await fn(client, opts?.senderEmail || GOOGLE_PLAY_SENDER_EMAIL)
  } finally {
    await client.logout()
  }
}

export async function verifyGmailImapLogin(
  email: string,
  appPassword: string,
  opts?: ImapConnectionOptions,
): Promise<{ ok: true; totalReceipts: number }> {
  return withAuthenticatedInbox(
    email,
    appPassword,
    async (client, senderEmail) => {
      const search = await client.command(`UID SEARCH FROM ${quoteImapString(senderEmail)}`)
      if (search.status !== "OK") {
        throw new Error(search.message || "Failed to search Gmail INBOX.")
      }
      const uids = parseSearchUids(search.untagged)
      return { ok: true, totalReceipts: uids.length }
    },
    opts,
  )
}

function parseSearchUids(untagged: ImapSegment[][]): string[] {
  const uids: string[] = []
  for (const frame of untagged) {
    const line = frameFirstText(frame)
    const match = line.match(/^\*\s+SEARCH\b(.*)$/i)
    if (!match) continue
    const tokens = match[1].trim().split(/\s+/).filter((t) => /^\d+$/.test(t))
    uids.push(...tokens)
  }
  return uids
}

export async function listGmailReceiptSummaries(
  email: string,
  appPassword: string,
  maxCount = 20,
  opts?: ImapConnectionOptions,
): Promise<GmailReceiptSummary[]> {
  const limit = Math.max(1, Math.min(50, Math.floor(maxCount)))
  return withAuthenticatedInbox(
    email,
    appPassword,
    async (client, senderEmail) => {
      const search = await client.command(`UID SEARCH FROM ${quoteImapString(senderEmail)}`)
      if (search.status !== "OK") {
        throw new Error(search.message || "Failed to search Gmail receipts.")
      }
      const allUids = parseSearchUids(search.untagged)
      if (allUids.length === 0) return []

      const selected = allUids
        .sort((a, b) => Number(b) - Number(a))
        .slice(0, limit)
      const fetchCmd = `UID FETCH ${selected.join(",")} (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (SUBJECT DATE MESSAGE-ID FROM)])`
      const fetchRes = await client.command(fetchCmd)
      if (fetchRes.status !== "OK") {
        throw new Error(fetchRes.message || "Failed to fetch Gmail receipt headers.")
      }

      const summaries: GmailReceiptSummary[] = []
      for (const frame of fetchRes.untagged) {
        const first = frameFirstText(frame)
        if (!/^\*\s+\d+\s+FETCH\b/i.test(first)) continue
        const { uid, internalDate } = extractUidAndInternalDate(frame)
        const literal = frame.find((s): s is { kind: "literal"; data: Buffer } => s.kind === "literal")
        const rawHeaders = literal ? literal.data.toString("utf8") : ""
        if (!uid) continue
        summaries.push({
          uid,
          subject: decodeHeaderField(rawHeaders, "Subject") || "Google Play Order Receipt",
          dateHeader: decodeHeaderField(rawHeaders, "Date") || internalDate || "",
          internalDate,
          messageId: decodeHeaderField(rawHeaders, "Message-ID"),
          from: decodeHeaderField(rawHeaders, "From"),
        })
      }

      summaries.sort((a, b) => Number(b.uid) - Number(a.uid))
      return summaries
    },
    opts,
  )
}

export async function fetchGmailRawMessageByUid(
  email: string,
  appPassword: string,
  uid: string,
  opts?: ImapConnectionOptions,
): Promise<{ uid: string; internalDate: string | null; raw: Buffer } | null> {
  const cleanUid = uid.trim()
  if (!/^\d+$/.test(cleanUid)) {
    throw new Error("Invalid Gmail message UID.")
  }

  return withAuthenticatedInbox(
    email,
    appPassword,
    async (client) => {
      const fetchRes = await client.command(`UID FETCH ${cleanUid} (UID INTERNALDATE BODY.PEEK[])`)
      if (fetchRes.status !== "OK") {
        throw new Error(fetchRes.message || "Failed to fetch Gmail receipt message.")
      }

      for (const frame of fetchRes.untagged) {
        const first = frameFirstText(frame)
        if (!/^\*\s+\d+\s+FETCH\b/i.test(first)) continue
        const { uid: foundUid, internalDate } = extractUidAndInternalDate(frame)
        const literals = frame.filter((s): s is { kind: "literal"; data: Buffer } => s.kind === "literal")
        if (literals.length === 0) continue
        const biggest = literals.reduce((acc, cur) => (cur.data.length > acc.data.length ? cur : acc))
        return {
          uid: foundUid || cleanUid,
          internalDate,
          raw: biggest.data,
        }
      }
      return null
    },
    opts,
  )
}
