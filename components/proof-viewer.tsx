"use client"

import { type ChangeEvent, useEffect, useRef, useState } from "react"
import { Check, Copy, Download, Eye, ImagePlus, LoaderCircle, Send, X } from "lucide-react"
import { prepareProofFile } from "@/components/confirm-order-completion-dialog"
import {
  blobToBase64Payload,
  hasGameboostOrderRelay,
  isMarketplaceSessionErrorMessage,
  requestExtensionCookieSync,
  requestGameboostCompleteSale,
  requestGameboostSessionSync,
  requestU7buySessionSync,
} from "@/lib/playerok-extension-bridge"

function extensionFromMime(mimeType?: string): string {
  const clean = (mimeType || "").toLowerCase()
  if (clean.includes("jpeg") || clean.includes("jpg")) return "jpg"
  if (clean.includes("webp")) return "webp"
  return "png"
}

async function convertBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob

  const objectUrl = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = () => reject(new Error("Could not decode proof image"))
      image.src = objectUrl
    })

    const canvas = document.createElement("canvas")
    canvas.width = img.naturalWidth || img.width
    canvas.height = img.naturalHeight || img.height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Canvas context unavailable")
    ctx.drawImage(img, 0, 0)

    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((result) => resolve(result), "image/png"),
    )
    if (!pngBlob) throw new Error("Could not encode PNG for clipboard")
    return pngBlob
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

export function ProofViewer({
  proofImageUrl,
  orderLabel,
  externalOrderId,
  vbucksAfter,
  orderId,
  isPlayerokOrder,
  marketplace,
  playerokMessageSent,
  playerokDealCompleted,
  playerokDeliveryError,
  onChange,
}: {
  proofImageUrl?: string
  orderLabel: string
  externalOrderId?: string
  vbucksAfter?: number
  orderId?: string
  isPlayerokOrder?: boolean
  marketplace?: "playerok" | "u7buy" | "gameboost" | null
  playerokMessageSent?: boolean
  playerokDealCompleted?: boolean
  playerokDeliveryError?: string
  onChange?: () => void | Promise<unknown>
}) {
  const effectiveMarketplace: "playerok" | "u7buy" | "gameboost" | null =
    marketplace ?? (isPlayerokOrder ? "playerok" : null)
  const hasMarketplace = effectiveMarketplace !== null
  const isU7buy = effectiveMarketplace === "u7buy"
  const isGameboost = effectiveMarketplace === "gameboost"
  const marketplaceLabel = isGameboost ? "GameBoost" : isU7buy ? "U7BUY" : "PlayerOK"
  const deliverEndpoint = orderId
    ? isGameboost
      ? `/api/orders/${orderId}/gameboost-deliver`
      : isU7buy
        ? `/api/orders/${orderId}/u7buy-deliver`
        : `/api/orders/${orderId}/playerok-deliver`
    : ""
  const syncSessionForMarketplace = () =>
    isGameboost
      ? requestGameboostSessionSync()
      : isU7buy
        ? requestU7buySessionSync()
        : requestExtensionCookieSync({ refreshFirst: true })
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "error">("idle")
  const [copyError, setCopyError] = useState("")
  const [sendingToPlayerok, setSendingToPlayerok] = useState(false)
  const [uploadingProof, setUploadingProof] = useState(false)
  const [playerokActionError, setPlayerokActionError] = useState("")
  const [previewOpen, setPreviewOpen] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (previewOpen && !dialog.open) dialog.showModal()
    if (!previewOpen && dialog.open) dialog.close()
  }, [previewOpen])

  async function handleCopyImage() {
    if (!proofImageUrl || copyState === "copying") return
    setCopyError("")

    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      setCopyState("error")
      setCopyError("Image clipboard is not supported here. Use Download instead.")
      return
    }

    setCopyState("copying")
    try {
      const response = await fetch(proofImageUrl)
      if (!response.ok) throw new Error("Could not fetch proof screenshot")
      const blob = await response.blob()
      const pngBlob = await convertBlobToPng(blob)
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })])
      setCopyState("copied")
      window.setTimeout(() => {
        setCopyState((current) => (current === "copied" ? "idle" : current))
      }, 2000)
    } catch (err) {
      setCopyState("error")
      setCopyError(
        err instanceof Error
          ? `${err.message}. Use Download instead.`
          : "Could not copy image. Use Download instead.",
      )
    }
  }

  const downloadHref = proofImageUrl ? `${proofImageUrl}?download=1` : undefined
  const playerokDone = Boolean(playerokMessageSent && playerokDealCompleted)
  const playerokStatusText = playerokMessageSent
    ? `${marketplaceLabel}: Message sent, deal not marked yet`
    : playerokDealCompleted
      ? `${marketplaceLabel}: Deal marked, message not sent`
      : `${marketplaceLabel}: Not delivered yet`

  async function tryGameboostExtensionCompleteSale(
    proofSource: Blob | string | undefined,
    messageAlreadySent: boolean,
    allowWithoutImage: boolean,
    forceMsg: boolean,
  ): Promise<
    | { handled: false }
    | { handled: true; ok: true; response: Response; payload: Record<string, unknown> }
    | { handled: true; ok: false; error: string }
  > {
    if (!orderId || !deliverEndpoint || !isGameboost || !hasGameboostOrderRelay()) {
      return { handled: false }
    }
    let proofBlob: Blob | null = null
    if (proofSource instanceof Blob) {
      proofBlob = proofSource
    } else if (typeof proofSource === "string" && proofSource.trim()) {
      const imgResp = await fetch(proofSource).catch(() => null)
      if (imgResp?.ok) {
        proofBlob = await imgResp.blob().catch(() => null)
      }
    }
    if (!proofBlob) {
      return { handled: false }
    }
    if (!messageAlreadySent) {
      await requestGameboostSessionSync().catch(() => null)
    }
    let encoded: { base64: string; mimeType: string }
    try {
      encoded = await blobToBase64Payload(proofBlob)
    } catch (err) {
      return {
        handled: true,
        ok: false,
        error: err instanceof Error ? err.message : "Could not read proof screenshot.",
      }
    }
    const rawId = externalOrderId || orderLabel || orderId
    const cleanId = rawId.replace(/^gb:/i, "").replace(/^#/, "").trim() || orderId
    const filename = `proof-${cleanId}.${extensionFromMime(encoded.mimeType)}`
    const saleRes = await requestGameboostCompleteSale({
      orderId: rawId,
      proofBase64: encoded.base64,
      mimeType: encoded.mimeType,
      filename,
    })
    if (!saleRes.ok) {
      return {
        handled: true,
        ok: false,
        error: saleRes.error || "Could not complete order on GameBoost via extension.",
      }
    }
    const finalRes = await fetch(deliverEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dealCompletedByExtension: true,
        ...(saleRes.chatId ? { chatId: saleRes.chatId } : {}),
        allowWithoutImage,
        forceSendMessage: forceMsg,
      }),
    })
    const finalPayload = (await finalRes.json().catch(() => ({}))) as Record<string, unknown>
    return { handled: true, ok: true, response: finalRes, payload: finalPayload }
  }

  async function handleDeliverToPlayerok() {
    if (!orderId || !deliverEndpoint || sendingToPlayerok || uploadingProof) return
    setSendingToPlayerok(true)
    setPlayerokActionError("")
    try {
      let response = await fetch(deliverEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowWithoutImage: !proofImageUrl }),
      })
      let payload = await response.json().catch(() => ({}))
      if ((!response.ok || payload?.error) && isMarketplaceSessionErrorMessage(payload?.error)) {
        if (isGameboost && !payload?.dealCompleted && hasGameboostOrderRelay()) {
          const relayed = await tryGameboostExtensionCompleteSale(
            proofImageUrl,
            Boolean(payload?.messageSent ?? playerokMessageSent),
            !proofImageUrl,
            false,
          )
          if (relayed.handled) {
            if (!relayed.ok) {
              await onChange?.()
              throw new Error(relayed.error)
            }
            response = relayed.response
            payload = relayed.payload
          } else {
            const synced = await syncSessionForMarketplace()
            if (synced.ok) {
              response = await fetch(deliverEndpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ allowWithoutImage: !proofImageUrl }),
              })
              payload = await response.json().catch(() => ({}))
            }
          }
        } else {
          const synced = await syncSessionForMarketplace()
          if (synced.ok) {
            response = await fetch(deliverEndpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ allowWithoutImage: !proofImageUrl }),
            })
            payload = await response.json().catch(() => ({}))
          }
        }
      }
      await onChange?.()
      if (!response.ok || payload?.error) {
        throw new Error(payload?.error || `Could not send proof and complete deal on ${marketplaceLabel}`)
      }
    } catch (err) {
      setPlayerokActionError(
        err instanceof Error ? err.message : `Could not send proof and complete deal on ${marketplaceLabel}`,
      )
    } finally {
      setSendingToPlayerok(false)
    }
  }

  async function handleUploadAndSendProof(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0]
    event.target.value = ""
    if (!selected || !orderId || !deliverEndpoint || uploadingProof || sendingToPlayerok) return
    setUploadingProof(true)
    setPlayerokActionError("")
    try {
      const prepared = await prepareProofFile(selected)
      const sendFormData = () => {
        const formData = new FormData()
        formData.append("proof", prepared)
        formData.append("allowWithoutImage", "false")
        return fetch(deliverEndpoint, {
          method: "POST",
          body: formData,
        })
      }
      let response = await sendFormData()
      let payload = await response.json().catch(() => ({}))
      if ((!response.ok || payload?.error) && isMarketplaceSessionErrorMessage(payload?.error)) {
        if (isGameboost && !payload?.dealCompleted && hasGameboostOrderRelay()) {
          const relayed = await tryGameboostExtensionCompleteSale(
            prepared,
            Boolean(payload?.messageSent ?? playerokMessageSent),
            false,
            true,
          )
          if (relayed.handled) {
            if (!relayed.ok) {
              await onChange?.()
              throw new Error(relayed.error)
            }
            response = relayed.response
            payload = relayed.payload
          } else {
            const synced = await syncSessionForMarketplace()
            if (synced.ok) {
              response = payload?.proofImageUrl
                ? await fetch(deliverEndpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ allowWithoutImage: false, forceSendMessage: true }),
                  })
                : await sendFormData()
              payload = await response.json().catch(() => ({}))
            }
          }
        } else {
          const synced = await syncSessionForMarketplace()
          if (synced.ok) {
            response = payload?.proofImageUrl
              ? await fetch(deliverEndpoint, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ allowWithoutImage: false, forceSendMessage: true }),
                })
              : await sendFormData()
            payload = await response.json().catch(() => ({}))
          }
        }
      }
      await onChange?.()
      if (!response.ok || payload?.error) {
        throw new Error(payload?.error || `Could not upload proof and send to ${marketplaceLabel}`)
      }
    } catch (err) {
      setPlayerokActionError(
        err instanceof Error ? err.message : `Could not upload proof and send to ${marketplaceLabel}`,
      )
    } finally {
      setUploadingProof(false)
    }
  }

  return (
    <div className="border-2 border-positive/40 bg-positive/5 p-3">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        disabled={uploadingProof || sendingToPlayerok}
        onChange={handleUploadAndSendProof}
        className="hidden"
      />
      <div className="flex flex-wrap items-center gap-4">
        {proofImageUrl ? (
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            className="group relative shrink-0 border-2 border-border bg-background"
            aria-label={`Preview fulfillment proof for order ${orderLabel}`}
          >
            <img
              src={proofImageUrl}
              alt={`Fulfillment lobby proof for ${orderLabel}`}
              className="h-20 w-36 object-cover transition-opacity group-hover:opacity-85"
            />
            <span className="absolute right-1 bottom-1 inline-flex items-center gap-1 border border-border bg-background/90 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-foreground">
              <Eye className="size-2.5" aria-hidden="true" />
              Zoom
            </span>
          </button>
        ) : (
          hasMarketplace &&
          orderId && (
            <button
              type="button"
              disabled={uploadingProof || sendingToPlayerok}
              onClick={() => fileInputRef.current?.click()}
              className="flex h-20 w-36 shrink-0 flex-col items-center justify-center gap-1 border-2 border-dashed border-border bg-background/70 px-2 text-center text-[10px] font-bold uppercase tracking-wider text-muted-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
            >
              {uploadingProof ? (
                <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <ImagePlus className="size-4" aria-hidden="true" />
              )}
              <span>{uploadingProof ? "Uploading…" : "Add screenshot"}</span>
            </button>
          )
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[10px] font-black uppercase tracking-[0.16em] text-positive">
              {proofImageUrl ? "Fulfillment Proof" : `${marketplaceLabel} Delivery`}
            </p>
            {vbucksAfter !== undefined && (
              <span className="border border-positive/50 bg-positive/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-positive">
                Final balance: {vbucksAfter} V-Bucks
              </span>
            )}
            {hasMarketplace && (
              <span
                className={`inline-flex items-center gap-1 border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                  playerokDone
                    ? "border-positive/50 bg-positive/10 text-positive"
                    : "border-fee/60 bg-fee/10 text-fee"
                }`}
              >
                {playerokDone && <Check className="size-3" aria-hidden="true" />}
                {playerokDone
                  ? proofImageUrl
                    ? `${marketplaceLabel}: Proof sent & marked completed`
                    : `${marketplaceLabel}: Done message sent & marked completed`
                  : playerokStatusText}
              </span>
            )}
          </div>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {proofImageUrl && (
              <>
                <button
                  type="button"
                  disabled={copyState === "copying"}
                  onClick={handleCopyImage}
                  className="inline-flex items-center gap-1.5 border-2 border-primary bg-primary px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-60"
                >
                  {copyState === "copying" ? (
                    <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : copyState === "copied" ? (
                    <Check className="size-3" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3" aria-hidden="true" />
                  )}
                  {copyState === "copying"
                    ? "Copying…"
                    : copyState === "copied"
                      ? "Copied!"
                      : "Copy Image"}
                </button>
                <a
                  href={downloadHref}
                  download={`order-${orderLabel}-proof.png`}
                  className="inline-flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary"
                >
                  <Download className="size-3" aria-hidden="true" />
                  Download
                </a>
              </>
            )}
            {hasMarketplace && orderId && (!proofImageUrl || !playerokDone) && (
              <button
                type="button"
                disabled={uploadingProof || sendingToPlayerok}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60"
              >
                {uploadingProof ? (
                  <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : (
                  <ImagePlus className="size-3" aria-hidden="true" />
                )}
                {uploadingProof
                  ? "Uploading & sending…"
                  : proofImageUrl
                    ? "Replace proof & send"
                    : "Add screenshot & send"}
              </button>
            )}
            {hasMarketplace && orderId && !playerokDone && (
              <button
                type="button"
                disabled={sendingToPlayerok || uploadingProof}
                onClick={handleDeliverToPlayerok}
                className="inline-flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-wait disabled:opacity-60"
              >
                {sendingToPlayerok ? (
                  <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : (
                  <Send className="size-3" aria-hidden="true" />
                )}
                {sendingToPlayerok
                  ? `Sending to ${marketplaceLabel}…`
                  : playerokDeliveryError || playerokMessageSent || playerokDealCompleted
                    ? `Retry ${marketplaceLabel}`
                    : `Send & Complete on ${marketplaceLabel}`}
              </button>
            )}
          </div>
          {copyState === "error" && copyError && (
            <p role="alert" className="mt-2 text-xs font-bold text-destructive">
              {copyError}
            </p>
          )}
          {hasMarketplace && (playerokActionError || (!playerokDone && playerokDeliveryError)) && (
            <p role="alert" className="mt-2 text-xs font-bold text-destructive">
              {playerokActionError || playerokDeliveryError}
            </p>
          )}
        </div>
      </div>

      {proofImageUrl && previewOpen && (
        <dialog
          ref={dialogRef}
          onCancel={(event) => {
            event.preventDefault()
            setPreviewOpen(false)
          }}
          className="m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-3xl border-2 border-primary bg-card p-0 text-foreground shadow-2xl backdrop:bg-background/85 backdrop:backdrop-blur-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-border px-4 py-3">
            <span className="text-xs font-black uppercase tracking-wider text-primary">
              Fulfillment Proof · {orderLabel}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={copyState === "copying"}
                onClick={handleCopyImage}
                className="inline-flex items-center gap-1.5 border border-primary bg-primary px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary-foreground"
              >
                {copyState === "copied" ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                {copyState === "copied" ? "Copied!" : "Copy Image"}
              </button>
              <a
                href={downloadHref}
                download={`order-${orderLabel}-proof.png`}
                className="inline-flex items-center gap-1.5 border border-border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary"
              >
                <Download className="size-3" aria-hidden="true" />
                Download
              </a>
              <button
                type="button"
                onClick={() => setPreviewOpen(false)}
                className="border border-border p-1 text-muted-foreground hover:border-primary hover:text-foreground"
                aria-label="Close proof preview"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="p-4">
            <img
              src={proofImageUrl}
              alt={`Full size fulfillment proof for ${orderLabel}`}
              className="mx-auto max-h-[75vh] w-auto border border-border object-contain"
            />
          </div>
        </dialog>
      )}
    </div>
  )
}
