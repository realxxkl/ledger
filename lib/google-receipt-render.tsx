import { ImageResponse } from "next/og"
import type { ParsedGooglePlayReceipt } from "@/lib/google-receipt-parser"

export async function renderGooglePlayReceiptPng(
  receipt: ParsedGooglePlayReceipt,
): Promise<Buffer> {
  const itemRows = receipt.items.slice(0, 8)
  const fallbackRows = itemRows.length === 0 ? receipt.rawFallbackLines.slice(0, 6) : []
  const calculatedHeight =
    460 +
    itemRows.length * 44 +
    (receipt.tax ? 34 : 0) +
    (receipt.paymentMethod ? 44 : 0) +
    fallbackRows.length * 24
  const height = Math.max(540, Math.min(1100, calculatedHeight))

  const response = new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          backgroundColor: "#f3f4f6",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "flex-start",
          padding: "24px",
          fontFamily: "sans-serif",
          color: "#202124",
        }}
      >
        <div
          style={{
            width: "512px",
            backgroundColor: "#ffffff",
            border: "1px solid #dadce0",
            borderRadius: "8px",
            padding: "28px 28px 24px 28px",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {/* Header */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              marginBottom: "18px",
            }}
          >
            <svg width="28" height="28" viewBox="0 0 24 24" style={{ marginRight: "10px" }}>
              <path d="M3 2.5L13.5 12L3 21.5V2.5Z" fill="#4285F4" />
              <path d="M3 2.5L17 10L13.5 12L3 2.5Z" fill="#34A853" />
              <path d="M13.5 12L17 14L3 21.5L13.5 12Z" fill="#EA4335" />
              <path d="M17 10L21 12L17 14L13.5 12L17 10Z" fill="#FBBC04" />
            </svg>
            <div
              style={{
                display: "flex",
                fontSize: "22px",
                fontWeight: 700,
                color: "#202124",
              }}
            >
              Google Play
            </div>
          </div>

          <div
            style={{
              display: "flex",
              fontSize: "24px",
              fontWeight: 700,
              color: "#202124",
              marginBottom: "6px",
            }}
          >
            Thank you.
          </div>
          <div
            style={{
              display: "flex",
              fontSize: "13px",
              color: "#5f6368",
              marginBottom: "18px",
              lineHeight: 1.4,
            }}
          >
            {receipt.subject || `You've made a purchase from ${receipt.merchant} on Google Play.`}
          </div>

          {/* Order Meta Block */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              backgroundColor: "#f8f9fa",
              border: "1px solid #e8eaed",
              borderRadius: "6px",
              padding: "12px 14px",
              marginBottom: "18px",
              fontSize: "12px",
              color: "#3c4043",
            }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "row",
                justifyContent: "space-between",
                marginBottom: "6px",
              }}
            >
              <span style={{ fontWeight: 700, color: "#5f6368" }}>Order number:</span>
              <span style={{ fontWeight: 700, color: "#202124" }}>
                {receipt.orderNumber || "Google Play Receipt"}
              </span>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "row",
                justifyContent: "space-between",
                marginBottom: receipt.accountEmail ? "6px" : "0px",
              }}
            >
              <span style={{ fontWeight: 700, color: "#5f6368" }}>Order date:</span>
              <span style={{ color: "#202124" }}>{receipt.orderDate || "N/A"}</span>
            </div>
            {receipt.accountEmail ? (
              <div
                style={{
                  display: "flex",
                  flexDirection: "row",
                  justifyContent: "space-between",
                }}
              >
                <span style={{ fontWeight: 700, color: "#5f6368" }}>Account:</span>
                <span style={{ color: "#202124" }}>{receipt.accountEmail}</span>
              </div>
            ) : null}
          </div>

          {/* Items Header */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              justifyContent: "space-between",
              borderBottom: "2px solid #dadce0",
              paddingBottom: "8px",
              marginBottom: "8px",
              fontSize: "12px",
              fontWeight: 700,
              color: "#5f6368",
            }}
          >
            <span>Item</span>
            <span>Price</span>
          </div>

          {/* Line Items */}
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
                    paddingTop: "8px",
                    paddingBottom: "8px",
                    borderBottom: "1px solid #e8eaed",
                    fontSize: "13px",
                    color: "#202124",
                  }}
                >
                  <div style={{ display: "flex", maxWidth: "330px", lineHeight: 1.35 }}>
                    {item.name}
                  </div>
                  <div style={{ display: "flex", fontWeight: 600 }}>{item.price}</div>
                </div>
              ))}
            </div>
          ) : (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                paddingTop: "8px",
                paddingBottom: "10px",
                borderBottom: "1px solid #e8eaed",
                fontSize: "12px",
                color: "#3c4043",
              }}
            >
              {fallbackRows.length > 0 ? (
                fallbackRows.map((line, idx) => (
                  <div key={idx} style={{ display: "flex", marginBottom: "4px", lineHeight: 1.35 }}>
                    {line}
                  </div>
                ))
              ) : (
                <div style={{ display: "flex" }}>{receipt.merchant} purchase</div>
              )}
            </div>
          )}

          {/* Optional Tax */}
          {receipt.tax ? (
            <div
              style={{
                display: "flex",
                flexDirection: "row",
                justifyContent: "space-between",
                paddingTop: "8px",
                fontSize: "13px",
                color: "#5f6368",
              }}
            >
              <span>Tax</span>
              <span>{receipt.tax}</span>
            </div>
          ) : null}

          {/* Total */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              borderTop: "2px solid #202124",
              marginTop: "10px",
              paddingTop: "12px",
              fontSize: "16px",
              fontWeight: 700,
              color: "#202124",
            }}
          >
            <span>Total</span>
            <span>{receipt.total || "See email receipt"}</span>
          </div>

          {/* Payment Method */}
          {receipt.paymentMethod ? (
            <div
              style={{
                display: "flex",
                flexDirection: "row",
                justifyContent: "space-between",
                marginTop: "12px",
                paddingTop: "10px",
                borderTop: "1px solid #e8eaed",
                fontSize: "12px",
                color: "#5f6368",
              }}
            >
              <span>Payment method</span>
              <span style={{ color: "#202124", fontWeight: 600 }}>{receipt.paymentMethod}</span>
            </div>
          ) : null}

          {/* Footer */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              marginTop: "20px",
              paddingTop: "12px",
              borderTop: "1px solid #e8eaed",
              fontSize: "11px",
              color: "#70757a",
              lineHeight: 1.4,
            }}
          >
            <div style={{ display: "flex" }}>
              Google LLC · 1600 Amphitheatre Parkway, Mountain View, CA 94043, USA
            </div>
            <div style={{ display: "flex", marginTop: "2px" }}>
              Rendered from your Google Play Order Receipt email
            </div>
          </div>
        </div>
      </div>
    ),
    {
      width: 560,
      height,
    },
  )

  return Buffer.from(await response.arrayBuffer())
}
