import fs from "node:fs"
import path from "node:path"
import { ImageResponse } from "next/og"
import type { ParsedGooglePlayReceipt } from "@/lib/google-receipt-parser"

type FontOption = {
  name: string
  data: Buffer
  weight: 400 | 700
  style: "normal"
}

let cachedFonts: FontOption[] | null = null

function getReceiptFonts(): FontOption[] {
  if (cachedFonts !== null) return cachedFonts

  let regular: Buffer | null = null
  let bold: Buffer | null = null

  const regularCandidates = [
    path.join(process.cwd(), "lib", "fonts", "DejaVuSans.ttf"),
    typeof __dirname === "string"
      ? path.join(/*turbopackIgnore: true*/ __dirname, "fonts", "DejaVuSans.ttf")
      : "",
  ]
  for (const p of regularCandidates) {
    if (!p) continue
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ p)) {
        regular = fs.readFileSync(/*turbopackIgnore: true*/ p)
        break
      }
    } catch {
      // Ignore unreadable path candidate
    }
  }

  const boldCandidates = [
    path.join(process.cwd(), "lib", "fonts", "DejaVuSans-Bold.ttf"),
    typeof __dirname === "string"
      ? path.join(/*turbopackIgnore: true*/ __dirname, "fonts", "DejaVuSans-Bold.ttf")
      : "",
  ]
  for (const p of boldCandidates) {
    if (!p) continue
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ p)) {
        bold = fs.readFileSync(/*turbopackIgnore: true*/ p)
        break
      }
    } catch {
      // Ignore unreadable path candidate
    }
  }

  const loaded: FontOption[] = []
  if (regular) {
    loaded.push({ name: "ReceiptSans", data: regular, weight: 400, style: "normal" })
  }
  if (bold) {
    loaded.push({ name: "ReceiptSans", data: bold, weight: 700, style: "normal" })
  }
  cachedFonts = loaded
  return loaded
}

function GooglePlayTriangleSvg({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ flexShrink: 0 }}>
      <path d="M3.2 2.4C2.95 2.66 2.8 3.06 2.8 3.58V20.42C2.8 20.94 2.95 21.34 3.2 21.6L3.28 21.68L12.71 12.25V11.75L3.28 2.32L3.2 2.4Z" fill="#00C3FF" />
      <path d="M15.85 15.39L12.71 12.25V11.75L15.85 8.61L15.94 8.66L19.66 10.78C20.72 11.38 20.72 12.37 19.66 12.97L15.94 15.09L15.85 15.39Z" fill="#FFCE00" />
      <path d="M15.94 15.09L12.71 11.86L3.2 21.6C3.55 21.97 4.13 22.02 4.78 21.65L15.94 15.09Z" fill="#FF3A44" />
      <path d="M15.94 8.66L4.78 2.35C4.13 1.98 3.55 2.03 3.2 2.4L12.71 11.86L15.94 8.66Z" fill="#00E676" />
    </svg>
  )
}

function resolveCopyrightYear(orderDate?: string | null): number {
  const match = orderDate?.match(/\b(20\d{2})\b/)
  if (match) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed) && parsed >= 2020) return parsed
  }
  return new Date().getUTCFullYear()
}

export async function renderGooglePlayReceiptPng(
  receipt: ParsedGooglePlayReceipt,
): Promise<Buffer> {
  const itemRows = receipt.items.slice(0, 8)
  const fallbackRows = itemRows.length === 0 ? receipt.rawFallbackLines.slice(0, 5) : []
  const merchantName = (receipt.merchant || "Google Play").trim()
  const purchaseSentence =
    merchantName.toLowerCase() === "google play"
      ? "You've made a purchase on Google Play."
      : `You've made a purchase from ${merchantName} on Google Play.`
  const questionsTarget =
    merchantName.toLowerCase() === "google play" ? "Google Play Help Centre" : merchantName
  const copyrightYear = resolveCopyrightYear(receipt.orderDate)
  const taxLabel = receipt.taxLabel || "VAT"
  const fonts = getReceiptFonts()
  const fontFamily = fonts.length > 0 ? "ReceiptSans, sans-serif" : "sans-serif"

  const extraItemsHeight = Math.max(0, itemRows.length - 1) * 40
  const extraFallbackHeight = fallbackRows.length * 20
  const taxHeight = receipt.tax ? 26 : 0
  const calculatedHeight = 760 + extraItemsHeight + extraFallbackHeight + taxHeight
  const height = Math.max(760, Math.min(1200, calculatedHeight))

  const response = new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          backgroundColor: "#f2f2f2",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "flex-start",
          padding: "16px 32px 32px 20px",
          fontFamily,
          color: "#4a4a4a",
        }}
      >
        <div
          style={{
            width: "516px",
            backgroundColor: "#ffffff",
            boxShadow: "4px 6px 18px rgba(0, 0, 0, 0.20)",
            padding: "22px 38px 36px 38px",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {/* Top Brand Header */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              paddingBottom: "14px",
              borderBottom: "1px solid #e6e6e6",
              marginBottom: "20px",
            }}
          >
            <GooglePlayTriangleSvg size={28} />
            <div
              style={{
                display: "flex",
                fontSize: "21px",
                fontWeight: 400,
                color: "#6e6e6e",
                marginLeft: "10px",
                letterSpacing: "-0.2px",
              }}
            >
              Google Play
            </div>
          </div>

          {/* Thank you */}
          <div
            style={{
              display: "flex",
              fontSize: "30px",
              fontWeight: 400,
              color: "#555555",
              marginBottom: "16px",
              letterSpacing: "-0.4px",
            }}
          >
            Thank you
          </div>

          <div
            style={{
              display: "flex",
              fontSize: "12.5px",
              fontWeight: 400,
              color: "#4a4a4a",
              marginBottom: "18px",
              lineHeight: 1.45,
            }}
          >
            {purchaseSentence}
          </div>

          {/* Order Meta (inline, bold labels matching Gmail template) */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              marginBottom: "22px",
              fontSize: "12.5px",
              color: "#4a4a4a",
              lineHeight: 1.55,
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", marginBottom: "2px" }}>
              <span style={{ fontWeight: 700, color: "#444444" }}>Order number:</span>
              <span style={{ fontWeight: 400, marginLeft: "5px", color: "#4a4a4a" }}>
                {receipt.orderNumber || "Google Play Receipt"}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "row" }}>
              <span style={{ fontWeight: 700, color: "#444444" }}>Order date:</span>
              <span style={{ fontWeight: 400, marginLeft: "5px", color: "#4a4a4a" }}>
                {receipt.orderDate || "N/A"}
              </span>
            </div>
          </div>

          {/* Items Header */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              justifyContent: "space-between",
              borderBottom: "1px solid #d8d8d8",
              paddingBottom: "8px",
              fontSize: "12.5px",
              fontWeight: 700,
              color: "#444444",
            }}
          >
            <span>Item</span>
            <span>Price</span>
          </div>

          {/* Items */}
          {itemRows.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column" }}>
              {itemRows.map((item, idx) => (
                <div
                  key={`${item.name}-${idx}`}
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    paddingTop: "11px",
                    paddingBottom: "11px",
                    borderBottom: "1px solid #e6e6e6",
                    fontSize: "12.5px",
                    fontWeight: 400,
                    color: "#4a4a4a",
                  }}
                >
                  <div style={{ display: "flex", maxWidth: "300px", lineHeight: 1.35 }}>
                    {item.name}
                  </div>
                  <div style={{ display: "flex", textAlign: "right", color: "#4a4a4a" }}>
                    {item.price}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                paddingTop: "11px",
                paddingBottom: "11px",
                borderBottom: "1px solid #e6e6e6",
                fontSize: "12.5px",
                color: "#4a4a4a",
              }}
            >
              {fallbackRows.length > 0 ? (
                fallbackRows.map((line, idx) => (
                  <div key={idx} style={{ display: "flex", marginBottom: "4px", lineHeight: 1.35 }}>
                    {line}
                  </div>
                ))
              ) : (
                <div style={{ display: "flex", justifyContent: "space-between", width: "100%" }}>
                  <span>{`${merchantName} purchase`}</span>
                  <span>{receipt.total || ""}</span>
                </div>
              )}
            </div>
          )}

          {/* Right-aligned Total + VAT/Tax sub-line */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-end",
              paddingTop: "10px",
              paddingBottom: "11px",
              borderBottom: "1px solid #e6e6e6",
              fontSize: "13px",
              fontWeight: 400,
              color: "#4a4a4a",
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", alignItems: "center" }}>
              <span style={{ color: "#4a4a4a" }}>Total:</span>
              <span style={{ marginLeft: "8px", color: "#4a4a4a" }}>
                {receipt.total || "See email receipt"}
              </span>
            </div>
            {receipt.tax ? (
              <div
                style={{
                  display: "flex",
                  marginTop: "6px",
                  fontSize: "12.5px",
                  color: "#555555",
                }}
              >
                {`(Includes ${taxLabel} of ${receipt.tax})`}
              </div>
            ) : null}
          </div>

          {/* Payment Method Row */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              paddingTop: "11px",
              paddingBottom: "11px",
              borderBottom: "1px solid #e6e6e6",
              marginBottom: "28px",
              fontSize: "12.5px",
            }}
          >
            <span style={{ fontWeight: 700, color: "#444444" }}>Payment method:</span>
            <span style={{ fontWeight: 400, color: "#4a4a4a" }}>
              {receipt.paymentMethod || "Google Play"}
            </span>
          </div>

          {/* Questions? Visit Merchant */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              fontSize: "12.5px",
              color: "#4a4a4a",
              marginBottom: "20px",
            }}
          >
            <span>Questions? Visit</span>
            <span
              style={{
                color: "#0000ee",
                textDecoration: "underline",
                marginLeft: "4px",
              }}
            >
              {questionsTarget}
            </span>
            {questionsTarget.endsWith(".") ? null : <span>.</span>}
          </div>

          {/* Google Play Promo Banner */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              borderTop: "1px solid #ececec",
              borderBottom: "1px solid #ececec",
              paddingTop: "18px",
              paddingBottom: "18px",
              marginBottom: "16px",
            }}
          >
            <div style={{ display: "flex", marginLeft: "14px", marginRight: "18px" }}>
              <GooglePlayTriangleSvg size={44} />
            </div>
            <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
              <div
                style={{
                  display: "flex",
                  fontSize: "13px",
                  fontWeight: 700,
                  color: "#444444",
                  marginBottom: "5px",
                }}
              >
                Google Play
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "row",
                  flexWrap: "wrap",
                  fontSize: "11.5px",
                  color: "#5f6368",
                  lineHeight: 1.45,
                }}
              >
                <span>All your entertainment in one place, available everywhere.</span>
                <span style={{ color: "#1a73e8" }}>Learn more &rsaquo;</span>
              </div>
            </div>
          </div>

          {/* Order History & Policy Links */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              fontSize: "10.5px",
              color: "#5f6368",
              lineHeight: 1.55,
              marginBottom: "24px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", flexWrap: "wrap" }}>
              <span>See your Google Play </span>
              <span style={{ color: "#1155cc", marginLeft: "3px" }}>Order History</span>
              <span>.</span>
            </div>
            <div style={{ display: "flex", flexDirection: "row", flexWrap: "wrap" }}>
              <span>View the Google Play </span>
              <span style={{ color: "#1155cc", marginLeft: "3px", marginRight: "3px" }}>
                Refund Policy
              </span>
              <span>and the </span>
              <span style={{ color: "#1155cc", marginLeft: "3px" }}>Terms of Service</span>
              <span>.</span>
            </div>
          </div>

          {/* Legal Footer */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              fontSize: "10px",
              color: "#666666",
              lineHeight: 1.5,
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", flexWrap: "wrap" }}>
              <span>Need help? Visit the </span>
              <span style={{ color: "#1155cc", marginLeft: "3px" }}>Google Play Help Centre</span>
              <span>.</span>
            </div>
            <div style={{ display: "flex", flexDirection: "row", flexWrap: "wrap" }}>
              <span>To find out more about Google Payments, visit the </span>
              <span style={{ color: "#1155cc", marginLeft: "3px" }}>
                Google Payments Help Centre
              </span>
              <span>.</span>
            </div>
            <div style={{ display: "flex" }}>Please do not reply to this message.</div>
            <div style={{ display: "flex" }}>{`© ${copyrightYear} Google | All Rights Reserved.`}</div>
            <div style={{ display: "flex" }}>
              Google Commerce Limited, Gordon House, Barrow Street, Dublin 4, Ireland
            </div>
          </div>
        </div>
      </div>
    ),
    {
      width: 560,
      height,
      ...(fonts.length > 0 ? { fonts } : {}),
    },
  )

  return Buffer.from(await response.arrayBuffer())
}
