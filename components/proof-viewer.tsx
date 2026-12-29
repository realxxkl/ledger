"use client"

import { type ChangeEvent, useEffect, useRef, useState } from "react"
import { Check, Copy, Download, Eye, ImagePlus, LoaderCircle, Receipt, Send, X } from "lucide-react"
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
  receiptImageUrl,
  hasActiveReceiptAccount = false,
  gameboostApiConfigured = false,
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
  receiptImageUrl?: string
  hasActiveReceiptAccount?: boolean
  gameboostApiConfigured?: boolean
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
  const showDualProofs = isU7buy || Boolean(receiptImageUrl)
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
  const [copyTarget, setCopyTarget] = useState<"proof" | "receipt" | null>(null)
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "error">("idle")
  const [copyError, setCopyError] = useState("")
  const [sendingToPlayerok, setSendingToPlayerok] = useState(false)
  const [uploadingProof, setUploadingProof] = useState(false)
  const [uploadingReceipt, setUploadingReceipt] = useState(false)
  const [fetchingGoogleReceipt, setFetchingGoogleReceipt] = useState(false)
  const [playerokActionError, setPlayerokActionError] = useState("")
  const [previewTarget, setPreviewTarget] = useState<"proof" | "receipt" | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const receiptInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (previewTarget && !dialog.open) dialog.showModal()
    if (!previewTarget && dialog.open) dialog.close()
  }, [previewTarget])

  async function handleCopyImage(target: "proof" | "receipt" = "proof") {
    const imageUrl = target === "receipt" ? receiptImageUrl : proofImageUrl
    if (!imageUrl || copyState === "copying") return
    setCopyError("")
    setCopyTarget(target)

    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      setCopyState("error")
      setCopyError("Image clipboard is not supported here. Use Download instead.")
      return
    }

    setCopyState("copying")
    try {
      const response = await fetch(imageUrl)
      if (!response.ok) {
        throw new Error(target === "receipt" ? "Could not fetch payment receipt" : "Could not fetch proof screenshot")
      }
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
  const receiptDownloadHref = receiptImageUrl ? `${receiptImageUrl}?download=1` : undefined
  const activePreviewUrl = previewTarget === "receipt" ? receiptImageUrl : proofImageUrl
  const activePreviewDownload = previewTarget === "receipt" ? receiptDownloadHref : downloadHref
  const activePreviewFilename =
    previewTarget === "receipt" ? `order-${orderLabel}-receipt.png` : `order-${orderLabel}-proof.png`
  const activePreviewLabel = previewTarget === "receipt" ? "Payment Receipt" : "In-Game Proof"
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
      const isV2ApiError = typeof payload?.error === "string" && /v2 API key/i.test(payload.error)
      if ((!response.ok || payload?.error) && !isV2ApiError && isMarketplaceSessionErrorMessage(payload?.error)) {
        if (isGameboost && !gameboostApiConfigured && !payload?.dealCompleted && hasGameboostOrderRelay()) {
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
      const isV2ApiError = typeof payload?.error === "string" && /v2 API key/i.test(payload.error)
      if ((!response.ok || payload?.error) && !isV2ApiError && isMarketplaceSessionErrorMessage(payload?.error)) {
        if (isGameboost && !gameboostApiConfigured && !payload?.dealCompleted && hasGameboostOrderRelay()) {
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

  async function handleUploadAndSendReceipt(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0]
    event.target.value = ""
    if (!selected || !orderId || uploadingReceipt || uploadingProof || sendingToPlayerok) return
    setUploadingReceipt(true)
    setPlayerokActionError("")
    try {
      const prepared = await prepareProofFile(selected)
      let response: Response
      if (playerokDone || !isU7buy) {
        const formData = new FormData()
        formData.append("id", orderId)
        formData.append("receipt", prepared)
        formData.append("syncPlayerok", "false")
        response = await fetch("/api/entries", {
          method: "PATCH",
          body: formData,
        })
      } else {
        const formData = new FormData()
        formData.append("receipt", prepared)
        formData.append("allowWithoutImage", "true")
        response = await fetch(`/api/orders/${orderId}/u7buy-deliver`, {
          method: "POST",
          body: formData,
        })
      }
      const payload = await response.json().catch(() => ({}))
      await onChange?.()
      if (!response.ok || payload?.error) {
        throw new Error(payload?.error || "Could not upload payment receipt.")
      }
    } catch (err) {
      setPlayerokActionError(err instanceof Error ? err.message : "Could not upload payment receipt.")
    } finally {
      setUploadingReceipt(false)
    }
  }

  async function handleAttachGoogleReceipt() {
    if (!orderId || fetchingGoogleReceipt || uploadingReceipt || sendingToPlayerok) return
    setFetchingGoogleReceipt(true)
    setPlayerokActionError("")
    try {
      const response = await fetch("/api/receipts/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "attach_to_order",
          orderId: Number(orderId),
        }),
      })
      const payload = await response.json().catch(() => ({}))
      await onChange?.()
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.error || "Could not fetch Google Play receipt.")
      }
    } catch (err) {
      setPlayerokActionError(err instanceof Error ? err.message : "Could not fetch Google Play receipt.")
    } finally {
      setFetchingGoogleReceipt(false)
    }
  }

  const busyAny = uploadingProof || uploadingReceipt || sendingToPlayerok || fetchingGoogleReceipt

  return (
    <div className="border-2 border-positive/40 bg-positive/5 p-3">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        disabled={busyAny}
        onChange={handleUploadAndSendProof}
        className="hidden"
      />
      <input
        ref={receiptInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        disabled={busyAny}
        onChange={handleUploadAndSendReceipt}
        className="hidden"
      />

      {showDualProofs ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[10px] font-black uppercase tracking-[0.16em] text-positive">
              Fulfillment Proofs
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

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {/* In-Game Proof Card */}
            <div className="flex flex-wrap items-center gap-3 border border-border bg-background/40 p-2.5">
              {proofImageUrl ? (
                <button
                  type="button"
                  onClick={() => setPreviewTarget("proof")}
                  className="group relative shrink-0 border-2 border-border bg-background"
                  aria-label={`Preview in-game proof for order ${orderLabel}`}
                >
                  <img
                    src={proofImageUrl}
                    alt={`In-game proof for ${orderLabel}`}
                    className="h-20 w-32 object-cover transition-opacity group-hover:opacity-85"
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
                    disabled={busyAny}
                    onClick={() => fileInputRef.current?.click()}
                    className="flex h-20 w-32 shrink-0 flex-col items-center justify-center gap-1 border-2 border-dashed border-border bg-background/70 px-2 text-center text-[10px] font-bold uppercase tracking-wider text-muted-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
                  >
                    {uploadingProof ? (
                      <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <ImagePlus className="size-4" aria-hidden="true" />
                    )}
                    <span>{uploadingProof ? "Uploading…" : "Add proof"}</span>
                  </button>
                )
              )}

              <div className="min-w-0 grow basis-60">
                <p className="text-[10px] font-black uppercase tracking-[0.14em] text-positive">
                  In-Game Proof
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {proofImageUrl && (
                    <>
                      <button
                        type="button"
                        disabled={copyState === "copying"}
                        onClick={() => void handleCopyImage("proof")}
                        className="inline-flex items-center gap-1 border-2 border-primary bg-primary px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
                      >
                        {copyState === "copying" && copyTarget === "proof" ? (
                          <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        ) : copyState === "copied" && copyTarget === "proof" ? (
                          <Check className="size-3" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3" aria-hidden="true" />
                        )}
                        {copyState === "copying" && copyTarget === "proof"
                          ? "Copying…"
                          : copyState === "copied" && copyTarget === "proof"
                            ? "Copied!"
                            : "Copy Image"}
                      </button>
                      <a
                        href={downloadHref}
                        download={`order-${orderLabel}-proof.png`}
                        className="inline-flex items-center gap-1 border-2 border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary"
                      >
                        <Download className="size-3" aria-hidden="true" />
                        Download
                      </a>
                    </>
                  )}
                  {hasMarketplace && orderId && (
                    <button
                      type="button"
                      disabled={busyAny}
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 border-2 border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-60"
                    >
                      {uploadingProof ? (
                        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : (
                        <ImagePlus className="size-3" aria-hidden="true" />
                      )}
                      {uploadingProof
                        ? "Uploading…"
                        : proofImageUrl
                          ? playerokDone
                            ? "Replace"
                            : "Replace & send"
                          : "Add proof"}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Payment Receipt Card */}
            <div className="flex flex-wrap items-center gap-3 border border-border bg-background/40 p-2.5">
              {receiptImageUrl ? (
                <button
                  type="button"
                  onClick={() => setPreviewTarget("receipt")}
                  className="group relative shrink-0 border-2 border-border bg-white"
                  aria-label={`Preview payment receipt for order ${orderLabel}`}
                >
                  <img
                    src={receiptImageUrl}
                    alt={`Payment receipt for ${orderLabel}`}
                    className="h-20 w-32 object-cover transition-opacity group-hover:opacity-85"
                  />
                  <span className="absolute right-1 bottom-1 inline-flex items-center gap-1 border border-border bg-background/90 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-foreground">
                    <Eye className="size-2.5" aria-hidden="true" />
                    Zoom
                  </span>
                </button>
              ) : (
                orderId && (
                  <button
                    type="button"
                    disabled={busyAny}
                    onClick={() => receiptInputRef.current?.click()}
                    className="flex h-20 w-32 shrink-0 flex-col items-center justify-center gap-1 border-2 border-dashed border-border bg-background/70 px-2 text-center text-[10px] font-bold uppercase tracking-wider text-muted-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
                  >
                    {uploadingReceipt ? (
                      <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <Receipt className="size-4" aria-hidden="true" />
                    )}
                    <span>{uploadingReceipt ? "Uploading…" : "Add receipt"}</span>
                  </button>
                )
              )}

              <div className="min-w-0 grow basis-60">
                <p className="text-[10px] font-black uppercase tracking-[0.14em] text-positive">
                  Payment Receipt
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {receiptImageUrl && (
                    <>
                      <button
                        type="button"
                        disabled={copyState === "copying"}
                        onClick={() => void handleCopyImage("receipt")}
                        className="inline-flex items-center gap-1 border-2 border-primary bg-primary px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
                      >
                        {copyState === "copying" && copyTarget === "receipt" ? (
                          <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        ) : copyState === "copied" && copyTarget === "receipt" ? (
                          <Check className="size-3" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3" aria-hidden="true" />
                        )}
                        {copyState === "copying" && copyTarget === "receipt"
                          ? "Copying…"
                          : copyState === "copied" && copyTarget === "receipt"
                            ? "Copied!"
                            : "Copy Image"}
                      </button>
                      <a
                        href={receiptDownloadHref}
                        download={`order-${orderLabel}-receipt.png`}
                        className="inline-flex items-center gap-1 border-2 border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary"
                      >
                        <Download className="size-3" aria-hidden="true" />
                        Download
                      </a>
                    </>
                  )}
                  {orderId && (
                    <button
                      type="button"
                      disabled={busyAny}
                      onClick={() => receiptInputRef.current?.click()}
                      className="inline-flex items-center gap-1 border-2 border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-60"
                    >
                      {uploadingReceipt ? (
                        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : (
                        <Receipt className="size-3" aria-hidden="true" />
                      )}
                      {uploadingReceipt ? "Uploading…" : receiptImageUrl ? "Replace" : "Add receipt"}
                    </button>
                  )}
                  {isU7buy && hasActiveReceiptAccount && orderId && (
                    <button
                      type="button"
                      disabled={busyAny}
                      onClick={() => void handleAttachGoogleReceipt()}
                      className="inline-flex items-center gap-1 border border-primary/70 bg-primary/10 px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary hover:bg-primary/20 disabled:opacity-60"
                    >
                      {fetchingGoogleReceipt ? (
                        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : (
                        <Receipt className="size-3" aria-hidden="true" />
                      )}
                      {fetchingGoogleReceipt ? "Fetching…" : "Fetch Google Receipt"}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {hasMarketplace && orderId && !playerokDone && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busyAny}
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
            </div>
          )}

          {copyState === "error" && copyError && (
            <p role="alert" className="text-xs font-bold text-destructive">
              {copyError}
            </p>
          )}
          {hasMarketplace && (playerokActionError || (!playerokDone && playerokDeliveryError)) && (
            <p role="alert" className="text-xs font-bold text-destructive">
              {playerokActionError || playerokDeliveryError}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-4">
          {proofImageUrl ? (
            <button
              type="button"
              onClick={() => setPreviewTarget("proof")}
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
                disabled={busyAny}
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

          <div className="min-w-0 grow basis-60">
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
                    onClick={() => void handleCopyImage("proof")}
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
                  disabled={busyAny}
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
                  disabled={busyAny}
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
      )}

      {activePreviewUrl && previewTarget && (
        <dialog
          ref={dialogRef}
          onCancel={(event) => {
            event.preventDefault()
            setPreviewTarget(null)
          }}
          className="m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-3xl border-2 border-primary bg-card p-0 text-foreground shadow-2xl backdrop:bg-background/85 backdrop:backdrop-blur-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-border px-4 py-3">
            <span className="text-xs font-black uppercase tracking-wider text-primary">
              {activePreviewLabel} · {orderLabel}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={copyState === "copying"}
                onClick={() => void handleCopyImage(previewTarget)}
                className="inline-flex items-center gap-1.5 border border-primary bg-primary px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary-foreground"
              >
                {copyState === "copied" && copyTarget === previewTarget ? (
                  <Check className="size-3" aria-hidden="true" />
                ) : (
                  <Copy className="size-3" aria-hidden="true" />
                )}
                {copyState === "copied" && copyTarget === previewTarget ? "Copied!" : "Copy Image"}
              </button>
              <a
                href={activePreviewDownload}
                download={activePreviewFilename}
                className="inline-flex items-center gap-1.5 border border-border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary"
              >
                <Download className="size-3" aria-hidden="true" />
                Download
              </a>
              <button
                type="button"
                onClick={() => setPreviewTarget(null)}
                className="border border-border p-1 text-muted-foreground hover:border-primary hover:text-foreground"
                aria-label="Close preview"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="p-4">
            <img
              src={activePreviewUrl}
              alt={`Full size ${activePreviewLabel.toLowerCase()} for ${orderLabel}`}
              className={`mx-auto max-h-[75vh] w-auto border border-border object-contain ${
                previewTarget === "receipt" ? "bg-white" : ""
              }`}
            />
          </div>
        </dialog>
      )}
    </div>
  )
}
