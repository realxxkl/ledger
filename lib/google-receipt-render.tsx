import { ImageResponse } from "next/og"
import type { ParsedGooglePlayReceipt } from "@/lib/google-receipt-parser"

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
  const fallbackRows = itemRows.length === 0 ? receipt.rawFallbackLines.slice(0, 6) : []
  const merchantName = (receipt.merchant || "Google Play").trim()
  const purchaseSentence =
    merchantName.toLowerCase() === "google play"
      ? "You've made a purchase on Google Play."
      : `You've made a purchase from ${merchantName} on Google Play.`
  const questionsTarget =
    merchantName.toLowerCase() === "google play" ? "Google Play Help Centre" : merchantName
  const copyrightYear = resolveCopyrightYear(receipt.orderDate)
  const taxLabel = receipt.taxLabel || "VAT"

  const extraItemsHeight = Math.max(0, itemRows.length - 1) * 44
  const extraFallbackHeight = fallbackRows.length * 22
  const taxHeight = receipt.tax ? 28 : 0
  const calculatedHeight = 820 + extraItemsHeight + extraFallbackHeight + taxHeight
  const height = Math.max(820, Math.min(1200, calculatedHeight))

  const response = new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          backgroundColor: "#f3f3f3",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "flex-start",
          padding: "24px 28px 36px 28px",
          fontFamily: "sans-serif",
          color: "#4a4a4a",
        }}
      >
        <div
          style={{
            width: "520px",
            backgroundColor: "#ffffff",
            border: "1px solid #e2e2e2",
            boxShadow: "0 4px 14px rgba(0, 0, 0, 0.12)",
            padding: "26px 40px 36px 40px",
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
              paddingBottom: "16px",
              borderBottom: "1px solid #e6e6e6",
              marginBottom: "22px",
            }}
          >
            <GooglePlayTriangleSvg size={28} />
            <div
              style={{
                display: "flex",
                fontSize: "21px",
                fontWeight: 500,
                color: "#6b6b6b",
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
              color: "#4a4a4a",
              marginBottom: "16px",
              letterSpacing: "-0.4px",
            }}
          >
            Thank you
          </div>

          <div
            style={{
              display: "flex",
              fontSize: "13.5px",
              color: "#4a4a4a",
              marginBottom: "18px",
              lineHeight: 1.45,
            }}
          >
            {purchaseSentence}
          </div>

          {/* Order Meta (inline, no card) */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              marginBottom: "22px",
              fontSize: "13.5px",
              color: "#4a4a4a",
              lineHeight: 1.5,
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", marginBottom: "3px" }}>
              <span style={{ fontWeight: 700, color: "#444444" }}>Order number:</span>
              <span style={{ marginLeft: "5px", color: "#4a4a4a" }}>
                {receipt.orderNumber || "Google Play Receipt"}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "row" }}>
              <span style={{ fontWeight: 700, color: "#444444" }}>Order date:</span>
              <span style={{ marginLeft: "5px", color: "#4a4a4a" }}>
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
              borderBottom: "1px solid #e6e6e6",
              paddingBottom: "9px",
              fontSize: "13.5px",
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
                    paddingTop: "12px",
                    paddingBottom: "12px",
                    borderBottom: "1px solid #e6e6e6",
                    fontSize: "13.5px",
                    color: "#4a4a4a",
                  }}
                >
                  <div style={{ display: "flex", maxWidth: "310px", lineHeight: 1.35 }}>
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
                paddingTop: "12px",
                paddingBottom: "12px",
                borderBottom: "1px solid #e6e6e6",
                fontSize: "13px",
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
                <div style={{ display: "flex" }}>{merchantName} purchase</div>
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
              paddingBottom: "12px",
              borderBottom: "1px solid #e6e6e6",
              fontSize: "14px",
              color: "#4a4a4a",
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", alignItems: "center" }}>
              <span style={{ color: "#4a4a4a" }}>Total:</span>
              <span style={{ marginLeft: "6px", color: "#4a4a4a" }}>
                {receipt.total || "See email receipt"}
              </span>
            </div>
            {receipt.tax ? (
              <div
                style={{
                  display: "flex",
                  marginTop: "6px",
                  fontSize: "13px",
                  color: "#5f6368",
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
              fontSize: "13.5px",
            }}
          >
            <span style={{ fontWeight: 700, color: "#444444" }}>Payment method:</span>
            <span style={{ color: "#4a4a4a" }}>{receipt.paymentMethod || "Google Play"}</span>
          </div>

          {/* Questions? Visit Merchant */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              fontSize: "13.5px",
              color: "#4a4a4a",
              marginBottom: "20px",
            }}
          >
            <span>Questions? Visit</span>
            <span
              style={{
                color: "#1155cc",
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
            <div style={{ display: "flex", marginLeft: "14px", marginRight: "20px" }}>
              <GooglePlayTriangleSvg size={44} />
            </div>
            <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
              <div
                style={{
                  display: "flex",
                  fontSize: "14px",
                  fontWeight: 700,
                  color: "#4a4a4a",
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
                  fontSize: "12px",
                  color: "#5f6368",
                  lineHeight: 1.45,
                }}
              >
                <span>All your entertainment in one place, available everywhere. </span>
                <span style={{ color: "#1a73e8", marginLeft: "4px" }}>Learn more &rsaquo;</span>
              </div>
            </div>
          </div>

          {/* Order History & Policy Links */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              fontSize: "11px",
              color: "#5f6368",
              lineHeight: 1.55,
              marginBottom: "26px",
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
              fontSize: "10.5px",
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
      width: 580,
      height,
    },
  )

  return Buffer.from(await response.arrayBuffer())
}
