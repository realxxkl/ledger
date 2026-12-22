import crypto from "node:crypto"

export type ParsedGooglePlayReceipt = {
  receiptKey: string
  orderNumber: string | null
  orderDate: string | null
  merchant: string
  accountEmail: string | null
  subject: string
  messageId: string | null
  items: Array<{ name: string; price: string }>
  tax: string | null
  taxLabel?: "VAT" | "Tax"
  total: string | null
  paymentMethod: string | null
  rawFallbackLines: string[]
}

const GPA_ORDER_RE = /\b(GPA\.\d{4}-\d{4}-\d{4}-\d{5}(?:\.\.\d+)?)\b/i
const PRICE_VALUE_RE =
  /(?:[£€$₽₹]|EGP|USD|EUR|GBP|RUB|TRY|TL|SAR|AED|BRL|CAD|AUD|PLN|UAH|JPY|KRW|ج\.م)\s*\d[\d.,\s]*|\d[\d.,\s]*\s*(?:[£€$₽₹]|EGP|USD|EUR|GBP|RUB|TRY|TL|SAR|AED|BRL|CAD|AUD|PLN|UAH|JPY|KRW|ج\.م)/i

export function decodeQuotedPrintable(input: string, charset = "utf-8"): string {
  const softUnwrapped = input.replace(/=\r?\n/g, "")
  const bytes: number[] = []
  for (let i = 0; i < softUnwrapped.length; i++) {
    const ch = softUnwrapped[i]
    if (
      ch === "=" &&
      i + 2 < softUnwrapped.length &&
      /^[0-9a-fA-F]{2}$/.test(softUnwrapped.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(softUnwrapped.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(softUnwrapped.charCodeAt(i))
    }
  }
  const buf = Buffer.from(bytes)
  const cs = charset.trim().toLowerCase()
  try {
    if (!cs || cs === "utf-8" || cs === "utf8" || cs === "us-ascii") {
      return buf.toString("utf8")
    }
    return new TextDecoder(cs).decode(buf)
  } catch {
    return buf.toString("utf8")
  }
}

export function decodeRfc2047(value: string): string {
  if (!value) return ""
  const collapsed = value.replace(/(\?=)\s+(=\?)/g, "$1$2")
  return collapsed.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_m, charset, encoding, text) => {
    const cs = String(charset).trim().toLowerCase()
    if (String(encoding).toUpperCase() === "B") {
      try {
        const buf = Buffer.from(String(text), "base64")
        return cs === "utf-8" || cs === "utf8" || cs === "us-ascii"
          ? buf.toString("utf8")
          : new TextDecoder(cs).decode(buf)
      } catch {
        return text
      }
    }
    return decodeQuotedPrintable(String(text).replace(/_/g, " "), cs)
  })
}

function splitHeadersAndBody(raw: string): { headers: Map<string, string>; body: string } {
  const sepMatch = raw.match(/\r?\n\r?\n/)
  if (!sepMatch || sepMatch.index === undefined) {
    return { headers: new Map(), body: raw }
  }
  const headerPart = raw.slice(0, sepMatch.index)
  const bodyPart = raw.slice(sepMatch.index + sepMatch[0].length)
  const unfolded = headerPart.replace(/\r?\n[ \t]+/g, " ")
  const headers = new Map<string, string>()
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":")
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (!headers.has(key)) {
      headers.set(key, value)
    } else if (key === "to") {
      headers.set(key, `${headers.get(key)}, ${value}`)
    }
  }
  return { headers, body: bodyPart }
}

function parseHeaderParam(headerVal: string | undefined, param: string): string | null {
  if (!headerVal) return null
  const re = new RegExp(`${param}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^;\\s]+))`, "i")
  const m = headerVal.match(re)
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : null
}

function decodeMimeBody(body: string, transferEncoding: string, charset: string): string {
  const enc = transferEncoding.trim().toLowerCase()
  if (enc === "base64") {
    try {
      const buf = Buffer.from(body.replace(/\s+/g, ""), "base64")
      const cs = charset.trim().toLowerCase()
      return !cs || cs === "utf-8" || cs === "utf8" || cs === "us-ascii"
        ? buf.toString("utf8")
        : new TextDecoder(cs).decode(buf)
    } catch {
      return body
    }
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body, charset)
  }
  return body
}

function collectMimeParts(raw: string, out: { html: string[]; plain: string[] }) {
  const { headers, body } = splitHeadersAndBody(raw)
  const contentType = headers.get("content-type") || "text/plain; charset=utf-8"
  const transferEncoding = headers.get("content-transfer-encoding") || ""
  const charset = parseHeaderParam(contentType, "charset") || "utf-8"

  if (/^multipart\//i.test(contentType)) {
    const boundary = parseHeaderParam(contentType, "boundary")
    if (!boundary) return
    const marker = `--${boundary}`
    const sections = body.split(marker)
    for (let i = 1; i < sections.length; i++) {
      const section = sections[i]
      if (section.startsWith("--")) break
      const trimmed = section.replace(/^\r?\n/, "").replace(/\r?\n$/, "")
      if (trimmed) collectMimeParts(trimmed, out)
    }
    return
  }

  if (/^text\/html/i.test(contentType)) {
    out.html.push(decodeMimeBody(body, transferEncoding, charset))
  } else if (/^text\/plain/i.test(contentType)) {
    out.plain.push(decodeMimeBody(body, transferEncoding, charset))
  }
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

function stripTagsToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<\/t[dh]>/gi, " | ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim()
}

function extractTableRows(html: string): Array<string[]> {
  const rows: Array<string[]> = []
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  let trMatch: RegExpExecArray | null
  while ((trMatch = trRe.exec(html)) !== null) {
    const rowHtml = trMatch[1]
    if (/<tr\b/i.test(rowHtml)) continue
    const cells: string[] = []
    const tdRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi
    let tdMatch: RegExpExecArray | null
    while ((tdMatch = tdRe.exec(rowHtml)) !== null) {
      const cellText = decodeHtmlEntities(
        tdMatch[1]
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<[^>]+>/g, " "),
      )
        .replace(/\s+/g, " ")
        .trim()
      if (cellText) cells.push(cellText)
    }
    if (cells.length >= 2) rows.push(cells)
  }
  return rows
}

function cleanValue(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.replace(/\s+/g, " ").trim()
  return s || null
}

function extractEmailFromHeader(raw: string | undefined): string | null {
  if (!raw) return null
  const match = raw.match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/)
  return match ? match[0].trim() : null
}

export function parseGooglePlayReceipt(
  rawMessage: Buffer | string,
  fallbackAccountEmail?: string | null,
): ParsedGooglePlayReceipt {
  const rawStr = Buffer.isBuffer(rawMessage) ? rawMessage.toString("utf8") : rawMessage
  const { headers } = splitHeadersAndBody(rawStr)
  const subject = decodeRfc2047(headers.get("subject") || "Google Play Order Receipt")
  const messageId = cleanValue(headers.get("message-id"))
  const dateHeader = cleanValue(headers.get("date"))
  const toEmail = extractEmailFromHeader(headers.get("to"))

  const parts = { html: [] as string[], plain: [] as string[] }
  collectMimeParts(rawStr, parts)
  const html = parts.html.join("\n")
  const plainText = parts.plain.join("\n").trim() || (html ? stripTagsToText(html) : rawStr)
  const combinedText = `${subject}\n${html ? stripTagsToText(html) : ""}\n${plainText}`
  const lines = combinedText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s*\|\s*/g, " | ").replace(/\s+/g, " ").trim())
    .filter(Boolean)

  const orderMatch = combinedText.match(GPA_ORDER_RE)
  const orderNumber = orderMatch ? orderMatch[1].trim() : null

  let orderDate: string | null = null
  const dateLineMatch = combinedText.match(/(?:Order date|Дата заказа|Fecha del pedido)\s*[:\-]?\s*([^\n|]{4,60})/i)
  if (dateLineMatch?.[1]) {
    orderDate = cleanValue(dateLineMatch[1])
  } else if (dateHeader) {
    orderDate = dateHeader
  }

  let accountEmail = cleanValue(fallbackAccountEmail) || toEmail
  const accMatch = combinedText.match(/(?:Account|Google account|Аккаунт)\s*[:\-]?\s*([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/i)
  if (accMatch?.[1] && !/googleplay-noreply@google\.com/i.test(accMatch[1])) {
    accountEmail = accMatch[1].trim()
  }

  let merchant = "Google Play"
  const purchaseFromMatch = combinedText.match(
    /You['’]?ve made a purchase from\s+(.+?)\s+on Google Play/i,
  )
  const epicMatch = combinedText.match(
    /(?:from|purchased .*? from)\s+(Epic Games(?:,?\s*Inc\.?)?|Fortnite)/i,
  )
  if (purchaseFromMatch?.[1]) {
    merchant = (cleanValue(purchaseFromMatch[1]) || "").slice(0, 80) || "Google Play"
  } else if (epicMatch?.[1]) {
    merchant = epicMatch[1].trim()
  } else if (/fortnite/i.test(combinedText)) {
    merchant = "Epic Games"
  }

  const items: Array<{ name: string; price: string }> = []
  let tax: string | null = null
  let taxLabel: "VAT" | "Tax" | undefined = undefined
  let total: string | null = null
  let paymentMethod: string | null = null

  const includesTaxMatch = combinedText.match(
    /\(\s*Includes\s+(VAT|Tax)\s+of\s+([^)\r\n]+?)\s*\)/i,
  )
  if (includesTaxMatch?.[1] && includesTaxMatch?.[2]) {
    taxLabel = /^vat$/i.test(includesTaxMatch[1]) ? "VAT" : "Tax"
    const extracted = cleanValue(includesTaxMatch[2])
    if (extracted && PRICE_VALUE_RE.test(extracted)) {
      tax = extracted
    }
  }

  const seenItems = new Set<string>()
  const handlePair = (leftRaw: string, rightRaw: string) => {
    const left = leftRaw.trim()
    const right = rightRaw.trim()
    if (!left || !right) return
    const leftLower = left.toLowerCase()

    if (/^(payment method|paid with|способ оплаты|método de pago)/i.test(leftLower)) {
      if (!paymentMethod) paymentMethod = right.slice(0, 80)
      return
    }
    if (/^(order number|номер заказа|número de pedido)/i.test(leftLower)) return
    if (/^(order date|дата заказа|fecha del pedido)/i.test(leftLower)) {
      if (!orderDate) orderDate = right.slice(0, 80)
      return
    }
    if (/^(account|аккаунт)/i.test(leftLower)) return
    if (/^(item|description|product|товар|price|цена)$/i.test(leftLower)) return

    if (/^(total|итого|всего)\b/i.test(leftLower)) {
      const strippedTotal = right.replace(/\(\s*Includes\s+(?:VAT|Tax)\s+of\s+[^)]+\)/i, "").trim()
      if (PRICE_VALUE_RE.test(strippedTotal)) {
        total = strippedTotal
        return
      }
    }
    if (/^(tax|vat|налог|ндс)\b/i.test(leftLower) && PRICE_VALUE_RE.test(right)) {
      if (!taxLabel) taxLabel = /^vat\b/i.test(leftLower) ? "VAT" : "Tax"
      tax = right
      return
    }
    if (/^subtotal\b/i.test(leftLower)) return
    if (
      PRICE_VALUE_RE.test(right) &&
      left.length >= 2 &&
      left.length <= 160 &&
      !/^total\b/i.test(leftLower)
    ) {
      const key = `${left.toLowerCase()}\0${right.toLowerCase()}`
      if (!seenItems.has(key)) {
        seenItems.add(key)
        items.push({ name: left, price: right })
      }
    }
  }

  if (html) {
    for (const row of extractTableRows(html)) {
      if (row.length === 2) {
        handlePair(row[0], row[1])
      } else if (row.length >= 3) {
        handlePair(row.slice(0, -1).join(" "), row[row.length - 1])
      }
    }
  }

  if (items.length === 0 || !total || !paymentMethod) {
    for (const line of lines) {
      if (line.includes("|")) {
        const segs = line.split("|").map((s) => s.trim()).filter(Boolean)
        if (segs.length >= 2) {
          handlePair(segs.slice(0, -1).join(" "), segs[segs.length - 1])
          continue
        }
      }
      const pmMatch = line.match(/^(?:Payment method|Paid with|Способ оплаты)\s*[:\-]\s*(.+)$/i)
      if (pmMatch?.[1] && !paymentMethod) {
        paymentMethod = cleanValue(pmMatch[1])
        continue
      }
      const totMatch = line.match(/^(?:Total|Итого|Всего)(?:\s*\([^)]*\))?\s*[:\-]?\s*(.+)$/i)
      if (totMatch?.[1] && !total) {
        const cleanedTot = cleanValue(
          totMatch[1].replace(/\(\s*Includes\s+(?:VAT|Tax)\s+of\s+[^)]+\)/i, ""),
        )
        if (cleanedTot && PRICE_VALUE_RE.test(cleanedTot)) {
          total = cleanedTot
          continue
        }
      }
      const taxMatch = line.match(/^(?:Tax|VAT|Налог|НДС)(?:\s*\([^)]*\))?\s*[:\-]?\s*(.+)$/i)
      if (taxMatch?.[1] && PRICE_VALUE_RE.test(taxMatch[1]) && !tax) {
        if (!taxLabel) taxLabel = /^vat\b/i.test(line) ? "VAT" : "Tax"
        tax = cleanValue(taxMatch[1])
        continue
      }
      if (items.length === 0) {
        const colonMatch = line.match(/^([^:]{3,120}):\s*(.+)$/)
        if (colonMatch && PRICE_VALUE_RE.test(colonMatch[2])) {
          handlePair(colonMatch[1], colonMatch[2])
        }
      }
    }
  }

  if (!total && items.length === 1) {
    total = items[0].price
  }

  const rawFallbackLines =
    items.length === 0
      ? lines
          .filter(
            (l) =>
              l.length > 2 &&
              l.length < 180 &&
              !/unsubscribe|google llc|mountain view|do not reply|privacy policy/i.test(l),
          )
          .slice(0, 10)
      : []

  const keySeed =
    orderNumber ||
    messageId ||
    crypto
      .createHash("sha256")
      .update(`${subject}|${orderDate || ""}|${total || ""}|${accountEmail || ""}|${rawStr.slice(0, 500)}`)
      .digest("hex")
      .slice(0, 32)

  return {
    receiptKey: keySeed,
    orderNumber,
    orderDate,
    merchant,
    accountEmail,
    subject,
    messageId,
    items,
    tax,
    ...(taxLabel ? { taxLabel } : {}),
    total,
    paymentMethod,
    rawFallbackLines,
  }
}
