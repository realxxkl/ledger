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

const BIDI_AND_INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF]/g

export function stripBidiChars(input: string): string {
  return input
    .replace(BIDI_AND_INVISIBLE_RE, "")
    .replace(/[\u00A0\u202F]/g, " ")
}

export function normalizeDigitsForMatch(input: string): string {
  return stripBidiChars(input)
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/\u066B/g, ".")
    .replace(/\u066C/g, ",")
}

const CURRENCY_TOKEN =
  "(?:[$€£₽₹₺₴₩¥₦₫₱฿₪₡₲]|EGP|L\\.E\\.|LE|USD|EUR|GBP|RUB|руб\\.?|TRY|TL|SAR|AED|KWD|QAR|BHD|OMR|JOD|LBP|IQD|BRL|R\\$|CAD|CA\\$|AUD|A\\$|NZD|NZ\\$|PLN|zł|UAH|JPY|KRW|INR|Rs\\.?|IDR|Rp|MYR|RM|SGD|S\\$|HKD|HK\\$|TWD|NT\\$|PHP|THB|VND|ZAR|CHF|SEK|NOK|DKK|CZK|HUF|RON|BGN|MXN|ARS|CLP|COP|PEN|ج\\.م\\.?|جم|ر\\.س\\.?|د\\.إ\\.?|د\\.ك|ر\\.ق|د\\.ب|ر\\.ع|د\\.أ)"

const PRICE_PREFIX_RE = new RegExp(`(?:^|\\s)${CURRENCY_TOKEN}\\s*\\d[\\d.,\\s]*`, "i")
const PRICE_SUFFIX_RE = new RegExp(`\\d[\\d.,\\s]*\\s*${CURRENCY_TOKEN}(?:$|\\s|[).,])`, "i")
const BARE_DECIMAL_PRICE_RE = /^\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})$|^\d+[.,]\d{2}$/

function isPriceValue(raw: string, allowBareDecimal = false): boolean {
  const normalized = normalizeDigitsForMatch(raw).trim()
  if (!normalized) return false
  if (PRICE_PREFIX_RE.test(normalized) || PRICE_SUFFIX_RE.test(normalized)) {
    return true
  }
  if (allowBareDecimal && BARE_DECIMAL_PRICE_RE.test(normalized)) {
    return true
  }
  return false
}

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
  return stripBidiChars(
    raw
      .replace(/&nbsp;/gi, " ")
      .replace(/&rlm;|&lrm;/gi, "")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#0*39;/gi, "'")
      .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
        const cp = parseInt(hex, 16)
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : ""
      })
      .replace(/&#(\d+);/g, (_m, dec) => {
        const cp = parseInt(dec, 10)
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : ""
      }),
  )
}

function cleanHtmlFragmentToText(fragment: string, preserveLineBreaks = false): string {
  const withoutScripts = fragment
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
  const withBreaks = withoutScripts
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
  const decoded = decodeHtmlEntities(withBreaks)
  if (!preserveLineBreaks) {
    return decoded.replace(/\s+/g, " ").trim()
  }
  return decoded
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim()
}

function stripTagsToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/t[dh]>\s*(?=<t[dh]\b)/gi, " | ")
      .replace(/<\/t[dh]>/gi, "\n")
      .replace(/<\/?(tr|table|tbody|thead|tfoot)\b[^>]*>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim()
}

type TableRowFrame = {
  cells: string[]
  hasNestedTable: boolean
}

/**
 * Stack-based HTML table extractor so nested outer layout tables never
 * cause `/<tr...>...</tr>/` regexes to swallow inner receipt rows.
 */
function extractTableRows(html: string): Array<string[]> {
  const cleanedHtml = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")

  const rows: Array<string[]> = []
  const tagRe = /<\/?(?:table|tr|td|th)\b[^>]*>/gi
  const trStack: TableRowFrame[] = []
  let activeCell: { row: TableRowFrame; startIdx: number } | null = null

  let m: RegExpExecArray | null
  while ((m = tagRe.exec(cleanedHtml)) !== null) {
    const tagStr = m[0]
    const tagNameMatch = tagStr.match(/^<\/?(table|tr|td|th)\b/i)
    if (!tagNameMatch) continue
    const tag = tagNameMatch[1].toLowerCase()
    const isClose = tagStr.startsWith("</")

    if (tag === "table") {
      if (!isClose) {
        if (trStack.length > 0) {
          trStack[trStack.length - 1].hasNestedTable = true
        }
        // Any outer cell wrapping this nested table should not swallow inner markup as text.
        if (activeCell) {
          activeCell = null
        }
      }
      continue
    }

    if (tag === "tr") {
      if (!isClose) {
        if (trStack.length > 0) {
          trStack[trStack.length - 1].hasNestedTable = true
        }
        trStack.push({ cells: [], hasNestedTable: false })
        activeCell = null
      } else {
        if (activeCell) {
          const text = cleanHtmlFragmentToText(
            cleanedHtml.slice(activeCell.startIdx, m.index),
            true,
          )
          activeCell.row.cells.push(text)
          activeCell = null
        }
        const finished = trStack.pop()
        if (finished && !finished.hasNestedTable) {
          const nonEmpty = finished.cells.map((c) => c.trim()).filter(Boolean)
          if (nonEmpty.length > 0) {
            rows.push(nonEmpty)
          }
        }
      }
      continue
    }

    // td or th
    if (!isClose) {
      const currentRow = trStack[trStack.length - 1]
      if (!currentRow) continue
      if (activeCell && activeCell.row === currentRow) {
        const text = cleanHtmlFragmentToText(
          cleanedHtml.slice(activeCell.startIdx, m.index),
          true,
        )
        currentRow.cells.push(text)
      }
      activeCell = { row: currentRow, startIdx: tagRe.lastIndex }
    } else if (activeCell) {
      const currentRow = trStack[trStack.length - 1]
      if (currentRow && activeCell.row === currentRow) {
        const text = cleanHtmlFragmentToText(
          cleanedHtml.slice(activeCell.startIdx, m.index),
          true,
        )
        currentRow.cells.push(text)
      }
      activeCell = null
    }
  }

  return rows
}

function cleanValue(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = stripBidiChars(raw)
    .replace(/^[\s|:：\-]+/, "")
    .replace(/[\s|]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!s || /^[\s|:.,\-]+$/.test(s)) return null
  return s
}

function extractEmailFromHeader(raw: string | undefined): string | null {
  if (!raw) return null
  const match = raw.match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/)
  return match ? match[0].trim() : null
}

function isReceiptChromeLine(line: string): boolean {
  const clean = line.replace(/\s*\|\s*/g, " ").trim()
  if (!clean || /^[\s|:.,\-]+$/.test(clean)) return true
  return /^(?:Your Google Play Order Receipt|Thank you\.?$|You['’]?ve made a purchase|Order number\b|Order date\b|Account\b|Item\s*(?:Price)?$|Price$|Total\b|Tax\b|VAT\b|\(\s*Includes\s+(?:VAT|Tax)\b|Payment method\b|Questions\?\s*Visit\b|All your entertainment|Learn more\b|See your Google Play|View the Google Play|Need help\?|To find out more|Please do not reply|©\s*20\d{2}|Google Commerce|Google LLC|Google Play$|unsubscribe|privacy policy)/i.test(
    clean,
  )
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
  const htmlText = html ? stripTagsToText(html) : ""
  const plainText = parts.plain.join("\n").trim() || htmlText || stripBidiChars(rawStr)
  const combinedText = stripBidiChars(`${subject}\n${htmlText}\n${plainText}`)

  const lines = combinedText
    .split(/\r?\n/)
    .map((l) =>
      stripBidiChars(l)
        .replace(/\s*\|\s*/g, " | ")
        .replace(/\s+/g, " ")
        .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
        .trim(),
    )
    .filter((l) => Boolean(l) && !/^\|+$/.test(l))

  const orderMatch = combinedText.match(GPA_ORDER_RE)
  const orderNumber = orderMatch ? orderMatch[1].trim() : null

  let orderDate: string | null = null
  const dateLineMatch = combinedText.match(
    /(?:Order date|Дата заказа|Fecha del pedido)\s*[:\-]?\s*([^\n|]{4,60})/i,
  )
  if (dateLineMatch?.[1]) {
    orderDate = cleanValue(dateLineMatch[1])
  }

  let accountEmail = cleanValue(fallbackAccountEmail) || toEmail
  const accMatch = combinedText.match(
    /(?:Account|Google account|Аккаунт)\s*[:\-]?\s*([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/i,
  )
  if (accMatch?.[1] && !/googleplay-noreply@google\.com/i.test(accMatch[1])) {
    accountEmail = accMatch[1].trim()
  }

  let merchant = "Google Play"
  const purchaseFromMatch = combinedText.match(
    /You['’]?ve made a purchase from\s+([^\n\r]+?)\s+on Google Play/i,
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
  let sawItemPriceHeader = false

  const captureIncludesTax = (text: string) => {
    const m = text.match(/\(\s*Includes\s+(VAT|Tax)\s+of\s+([^)\r\n]+?)\s*\)/i)
    if (m?.[1] && m?.[2]) {
      taxLabel = /^vat$/i.test(m[1]) ? "VAT" : "Tax"
      const extracted = cleanValue(m[2])
      if (extracted && isPriceValue(extracted, true)) {
        tax = extracted
      }
    }
  }

  captureIncludesTax(combinedText)

  const seenItems = new Set<string>()
  const handlePair = (leftRaw: string, rightRaw: string) => {
    const left = cleanValue(leftRaw.replace(/\n+/g, " ")) || ""
    const right = cleanValue(rightRaw.replace(/\n+/g, " ")) || ""
    if (!left || !right) return
    const leftLower = left.toLowerCase()

    if (/^(payment method|paid with|способ оплаты|método de pago)\b/i.test(leftLower)) {
      if (!paymentMethod) paymentMethod = right.slice(0, 80)
      return
    }
    if (/^(order number|номер заказа|número de pedido)\b/i.test(leftLower)) return
    if (/^(order date|дата заказа|fecha del pedido)\b/i.test(leftLower)) {
      if (!orderDate) orderDate = right.slice(0, 80)
      return
    }
    if (/^(account|аккаунт)\b/i.test(leftLower)) return
    if (/^(item|description|product|товар)$/i.test(leftLower) && /^(price|цена)$/i.test(right.toLowerCase())) {
      sawItemPriceHeader = true
      return
    }
    if (/^(item|description|product|товар|price|цена)$/i.test(leftLower)) return

    if (/^(total|итого|всего)\b/i.test(leftLower)) {
      captureIncludesTax(right)
      const strippedTotal = cleanValue(
        right.replace(/\(\s*Includes\s+(?:VAT|Tax)\s+of\s+[^)]+\)/i, ""),
      )
      if (strippedTotal && isPriceValue(strippedTotal, true)) {
        total = strippedTotal
      }
      return
    }
    if (/^(tax|vat|налог|ндс)\b/i.test(leftLower) && isPriceValue(right, true)) {
      if (!taxLabel) taxLabel = /^vat\b/i.test(leftLower) ? "VAT" : "Tax"
      tax = right
      return
    }
    if (/^subtotal\b/i.test(leftLower)) return

    if (
      isPriceValue(right, sawItemPriceHeader) &&
      left.length >= 2 &&
      left.length <= 160 &&
      !/^(total|tax|vat|subtotal|order|payment)\b/i.test(leftLower) &&
      !isReceiptChromeLine(left)
    ) {
      const normalizedItemName = left.replace(/\s+/g, " ").trim()
      const key = `${normalizedItemName.toLowerCase()}\0${right.toLowerCase()}`
      if (!seenItems.has(key)) {
        seenItems.add(key)
        items.push({ name: normalizedItemName, price: right })
      }
    }
  }

  const handleInlineLine = (rawLine: string, allowBarePrice = false) => {
    const clean = stripBidiChars(rawLine).trim()
    if (!clean) return
    captureIncludesTax(clean)

    const pmMatch = clean.match(
      /^(?:Payment method|Paid with|Способ оплаты)\s*[:\-]\s*(.+)$/i,
    )
    if (pmMatch?.[1] && !paymentMethod) {
      const val = cleanValue(pmMatch[1])
      if (val) paymentMethod = val.slice(0, 80)
      return
    }

    const totMatch = clean.match(
      /^(?:Total|Итого|Всего)(?:\s*\([^)]*\))?\s*[:\-]?\s*(.+)$/i,
    )
    if (totMatch?.[1] && !total) {
      const stripped = cleanValue(
        totMatch[1].replace(/\(\s*Includes\s+(?:VAT|Tax)\s+of\s+[^)]+\)/i, ""),
      )
      if (stripped && isPriceValue(stripped, allowBarePrice || sawItemPriceHeader)) {
        total = stripped
        return
      }
    }

    const taxMatch = clean.match(
      /^(?:Tax|VAT|Налог|НДС)(?:\s*\([^)]*\))?\s*[:\-]?\s*(.+)$/i,
    )
    if (taxMatch?.[1] && !tax) {
      const val = cleanValue(taxMatch[1])
      if (val && isPriceValue(val, allowBarePrice || sawItemPriceHeader)) {
        if (!taxLabel) taxLabel = /^vat\b/i.test(clean) ? "VAT" : "Tax"
        tax = val
      }
    }
  }

  if (html) {
    for (const row of extractTableRows(html)) {
      if (row.length === 1) {
        const subLines = row[0].split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        for (let k = 0; k < subLines.length; k++) {
          const cur = subLines[k]
          handleInlineLine(cur, sawItemPriceHeader)
          if (k + 1 < subLines.length) {
            const nxt = subLines[k + 1]
            if (/^(?:Total|Итого|Всего)\s*[:\-]?$/i.test(cur) && !total) {
              captureIncludesTax(nxt)
              const stripped = cleanValue(
                nxt.replace(/\(\s*Includes\s+(?:VAT|Tax)\s+of\s+[^)]+\)/i, ""),
              )
              if (stripped && isPriceValue(stripped, sawItemPriceHeader)) {
                total = stripped
              }
            } else if (/^(?:Payment method|Paid with|Способ оплаты)\s*[:\-]?$/i.test(cur) && !paymentMethod) {
              if (!isReceiptChromeLine(nxt)) {
                const val = cleanValue(nxt)
                if (val) paymentMethod = val.slice(0, 80)
              }
            } else if (/^(?:Order date|Дата заказа|Fecha del pedido)\s*[:\-]?$/i.test(cur) && !orderDate) {
              if (!isReceiptChromeLine(nxt)) {
                const val = cleanValue(nxt)
                if (val) orderDate = val.slice(0, 80)
              }
            }
          }
        }
        continue
      }
      if (row.length === 2) {
        handlePair(row[0], row[1])
      } else {
        handlePair(row.slice(0, -1).join(" "), row[row.length - 1])
      }
    }
  }

  if (items.length === 0 || !total || !paymentMethod) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^Item$/i.test(line) && i + 1 < lines.length && /^Price$/i.test(lines[i + 1])) {
        sawItemPriceHeader = true
      }

      if (line.includes("|")) {
        const segs = line.split("|").map((s) => s.trim()).filter(Boolean)
        if (segs.length >= 2) {
          handlePair(segs.slice(0, -1).join(" "), segs[segs.length - 1])
          continue
        }
      }

      // Check 2+ spaces or tab-delimited columns in text/plain emails
      const colMatch = line.match(/^(.+?)(?:\t+|\s{2,})(.+)$/)
      if (colMatch?.[1] && colMatch?.[2]) {
        const c1 = colMatch[1].trim()
        const c2 = colMatch[2].trim()
        if (
          /^(?:Payment method|Total|Tax|VAT|Order date|Item)\b/i.test(c1) ||
          isPriceValue(c2, sawItemPriceHeader)
        ) {
          handlePair(c1, c2)
        }
      }

      handleInlineLine(line, true)

      // Handle label-on-one-line, value-on-next-line layouts from narrow HTML/plaintext tables
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1]
        if (/^(?:Payment method|Paid with|Способ оплаты)\s*[:\-]?$/i.test(line) && !paymentMethod) {
          if (!isReceiptChromeLine(nextLine)) {
            const val = cleanValue(nextLine)
            if (val) paymentMethod = val.slice(0, 80)
          }
          continue
        }
        if (/^(?:Order date|Дата заказа|Fecha del pedido)\s*[:\-]?$/i.test(line) && !orderDate) {
          if (!isReceiptChromeLine(nextLine)) {
            const val = cleanValue(nextLine)
            if (val) orderDate = val.slice(0, 80)
          }
          continue
        }
        if (/^(?:Total|Итого|Всего)\s*[:\-]?$/i.test(line) && !total) {
          const stripped = cleanValue(
            nextLine.replace(/\(\s*Includes\s+(?:VAT|Tax)\s+of\s+[^)]+\)/i, ""),
          )
          captureIncludesTax(nextLine)
          if (stripped && isPriceValue(stripped, sawItemPriceHeader)) {
            total = stripped
          }
          continue
        }
        if (/^(?:Tax|VAT|Налог|НДС)\s*[:\-]?$/i.test(line) && !tax) {
          const val = cleanValue(nextLine)
          if (val && isPriceValue(val, sawItemPriceHeader)) {
            if (!taxLabel) taxLabel = /^vat\b/i.test(line) ? "VAT" : "Tax"
            tax = val
          }
          continue
        }
        if (
          items.length === 0 &&
          !isReceiptChromeLine(line) &&
          !isPriceValue(line, false) &&
          isPriceValue(nextLine, sawItemPriceHeader) &&
          line.length >= 2 &&
          line.length <= 160
        ) {
          handlePair(line, nextLine)
          continue
        }
      }

      if (items.length === 0) {
        const colonMatch = line.match(/^([^:]{3,120}):\s*(.+)$/)
        if (colonMatch && isPriceValue(colonMatch[2], false)) {
          handlePair(colonMatch[1], colonMatch[2])
        }
      }
    }
  }

  if (!orderDate && dateHeader) {
    orderDate = dateHeader
  }
  if (!total && items.length === 1) {
    total = items[0].price
  }

  const rawFallbackLines =
    items.length === 0
      ? lines
          .filter((l) => l.length > 2 && l.length < 180 && !isReceiptChromeLine(l))
          .slice(0, 8)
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
