"use client"

import { ImagePlus, LoaderCircle, Receipt, Trash2 } from "lucide-react"
import { type ChangeEvent, type ClipboardEvent, type DragEvent, useCallback, useEffect, useRef, useState } from "react"
import { PhoneShotButton } from "@/components/phone-shot-button"

export const DEFAULT_PLAYEROK_COMPLETION_MESSAGE =
  "Готово ✅\nМы вышли из вашей учетной записи и удалили ваши данные со своей стороны 😊👍"
export const DEFAULT_U7BUY_COMPLETION_MESSAGE =
  "Done ✅\nWe've logged out of your account and removed your data from our end 😊👍"

export type OrderCompletionSubmission = {
  proofFile: File | null
  receiptFile?: File | null
  googleReceiptUid?: string | null
  googleReceiptKey?: string | null
  syncPlayerok: boolean
  completionMessage: string
}

type RecentReceiptOption = {
  uid: string
  subject: string
  date: string
  claimed: boolean
  orderId: number | null
}

function dataUrlToFile(dataUrl: string, filename: string): File {
  const parts = dataUrl.split(",")
  const mimeMatch = parts[0]?.match(/data:([^;]+);base64/i)
  const mimeType = mimeMatch?.[1] || "image/png"
  const bin = atob(parts[1] || "")
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return new File([bytes], filename, { type: mimeType })
}

const ALLOWED_PROOF_TYPES = new Set(["image/png", "image/jpeg", "image/webp"])
/** Time to look at an automatic phone screenshot before it goes to the buyer. */
const AUTO_SUBMIT_SECONDS = 5
const MAX_INPUT_PROOF_BYTES = 10 * 1024 * 1024
const COMPRESS_ABOVE_BYTES = 3.5 * 1024 * 1024
const MAX_UPLOAD_PROOF_BYTES = 4.2 * 1024 * 1024

function renderCompressedJpeg(file: File, maxDim: number, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      try {
        const w = image.naturalWidth || image.width
        const h = image.naturalHeight || image.height
        const scale = Math.min(1, maxDim / Math.max(w, h, 1))
        const targetW = Math.max(1, Math.round(w * scale))
        const targetH = Math.max(1, Math.round(h * scale))

        const canvas = document.createElement("canvas")
        canvas.width = targetW
        canvas.height = targetH
        const ctx = canvas.getContext("2d")
        if (!ctx) {
          reject(new Error("Canvas context unavailable for image compression."))
          return
        }
        ctx.drawImage(image, 0, 0, targetW, targetH)
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              reject(new Error("Could not compress screenshot."))
              return
            }
            resolve(blob)
          },
          "image/jpeg",
          quality,
        )
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    }
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error("Could not decode image file."))
    }
    image.src = objectUrl
  })
}

export async function prepareProofFile(file: File): Promise<File> {
  if (!ALLOWED_PROOF_TYPES.has(file.type)) {
    throw new Error("Unsupported image format. Please choose a PNG, JPEG, or WebP screenshot.")
  }
  if (file.size <= 0) {
    throw new Error("Selected image file is empty.")
  }
  if (file.size > MAX_INPUT_PROOF_BYTES) {
    throw new Error("Screenshot exceeds 10 MB maximum size.")
  }
  if (file.size <= COMPRESS_ABOVE_BYTES) {
    return file
  }

  const baseName = (file.name || "proof").replace(/\.[^.]+$/, "")
  let compressed = await renderCompressedJpeg(file, 2000, 0.88)
  if (compressed.size > MAX_UPLOAD_PROOF_BYTES) {
    compressed = await renderCompressedJpeg(file, 1600, 0.78)
  }
  if (compressed.size > MAX_UPLOAD_PROOF_BYTES) {
    throw new Error("Screenshot is still too large after compression. Please use a smaller image.")
  }
  return new File([compressed], `${baseName}.jpg`, { type: "image/jpeg" })
}

export function ConfirmOrderCompletionDialog({
  open,
  orderLabel,
  isPlayerokOrder = false,
  marketplace,
  existingProofUrl,
  existingReceiptUrl,
  autoReceiptEnabled = false,
  activeReceiptEmail = null,
  gameboostApiConfigured = false,
  submitting = false,
  submitError = "",
  autoPhoneShot = false,
  onCancel,
  onConfirm,
}: {
  open: boolean
  orderLabel: string
  isPlayerokOrder?: boolean
  marketplace?: "playerok" | "u7buy" | "gameboost" | null
  existingProofUrl?: string
  existingReceiptUrl?: string
  autoReceiptEnabled?: boolean
  activeReceiptEmail?: string | null
  gameboostApiConfigured?: boolean
  submitting?: boolean
  submitError?: string
  /** Takes a phone screenshot on opening and completes the order after a short look at it. */
  autoPhoneShot?: boolean
  onCancel: () => void
  onConfirm: (submission: OrderCompletionSubmission) => void
}) {
  const effectiveMarketplace: "playerok" | "u7buy" | "gameboost" | null =
    marketplace ?? (isPlayerokOrder ? "playerok" : null)
  const hasMarketplaceSync = effectiveMarketplace !== null
  const isU7buy = effectiveMarketplace === "u7buy"
  const isGameboost = effectiveMarketplace === "gameboost"
  const marketplaceLabel = isGameboost ? "GameBoost" : isU7buy ? "U7BUY" : "PlayerOK"
  const defaultMsg = isU7buy || isGameboost
    ? DEFAULT_U7BUY_COMPLETION_MESSAGE
    : DEFAULT_PLAYEROK_COMPLETION_MESSAGE

  const dialogRef = useRef<HTMLDialogElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const receiptInputRef = useRef<HTMLInputElement>(null)
  const [proofFile, setProofFile] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [receiptFile, setReceiptFile] = useState<File | null>(null)
  const [receiptPreviewUrl, setReceiptPreviewUrl] = useState<string | null>(null)
  const [googleReceiptUid, setGoogleReceiptUid] = useState<string | null>(null)
  const [googleReceiptKey, setGoogleReceiptKey] = useState<string | null>(null)
  const [pasteTarget, setPasteTarget] = useState<"proof" | "receipt" | null>(null)
  const [fetchingReceipt, setFetchingReceipt] = useState(false)
  const [recentPickerOpen, setRecentPickerOpen] = useState(false)
  const [loadingRecent, setLoadingRecent] = useState(false)
  const [recentReceipts, setRecentReceipts] = useState<RecentReceiptOption[]>([])
  const [fileError, setFileError] = useState("")
  const [receiptError, setReceiptError] = useState("")
  const [syncPlayerok, setSyncPlayerok] = useState(hasMarketplaceSync)
  const [completionMessage, setCompletionMessage] = useState(defaultMsg)
  const [dragActive, setDragActive] = useState(false)
  const [receiptDragActive, setReceiptDragActive] = useState(false)
  const [countdown, setCountdown] = useState<number | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  useEffect(() => {
    if (!open) return
    setProofFile(null)
    setReceiptFile(null)
    setGoogleReceiptUid(null)
    setGoogleReceiptKey(null)
    setPasteTarget(null)
    setRecentPickerOpen(false)
    setRecentReceipts([])
    setFileError("")
    setReceiptError("")
    setDragActive(false)
    setReceiptDragActive(false)
    setCountdown(null)
    setSyncPlayerok(hasMarketplaceSync)
    setCompletionMessage(defaultMsg)
    if (fileInputRef.current) fileInputRef.current.value = ""
    if (receiptInputRef.current) receiptInputRef.current.value = ""
  }, [open, hasMarketplaceSync, defaultMsg, orderLabel])

  useEffect(() => {
    if (!proofFile) {
      setPreviewUrl(null)
      return
    }
    const url = URL.createObjectURL(proofFile)
    setPreviewUrl(url)
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [proofFile])

  useEffect(() => {
    if (!receiptFile) {
      setReceiptPreviewUrl(null)
      return
    }
    const url = URL.createObjectURL(receiptFile)
    setReceiptPreviewUrl(url)
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [receiptFile])

  const handleSelectedFile = useCallback(async (file: File | null | undefined) => {
    if (!file) return
    setFileError("")
    setCountdown(null)
    try {
      const prepared = await prepareProofFile(file)
      setProofFile(prepared)
    } catch (err) {
      setFileError(err instanceof Error ? err.message : "Could not attach screenshot.")
    }
  }, [])

  const autoShotUsed = useRef(false)
  useEffect(() => {
    if (!open) autoShotUsed.current = false
  }, [open])
  const handlePhoneShot = useCallback(
    async (file: File) => {
      await handleSelectedFile(file)
      // Only the first, automatic screenshot completes the order. Retakes wait for the button.
      if (autoPhoneShot && !autoShotUsed.current) setCountdown(AUTO_SUBMIT_SECONDS)
      autoShotUsed.current = true
    },
    [autoPhoneShot, handleSelectedFile],
  )

  const handleSelectedReceipt = useCallback(async (file: File | null | undefined) => {
    if (!file) return
    setReceiptError("")
    setCountdown(null)
    try {
      const prepared = await prepareProofFile(file)
      setReceiptFile(prepared)
      setGoogleReceiptUid(null)
      setGoogleReceiptKey(null)
    } catch (err) {
      setReceiptError(err instanceof Error ? err.message : "Could not attach receipt screenshot.")
    }
  }, [])

  const applyPastedFile = useCallback(
    (pastedFile: File) => {
      if (!isU7buy) {
        void handleSelectedFile(pastedFile)
        return
      }
      if (pasteTarget === "receipt") {
        void handleSelectedReceipt(pastedFile)
        return
      }
      if (pasteTarget === "proof") {
        void handleSelectedFile(pastedFile)
        return
      }
      if (!proofFile && !existingProofUrl) {
        void handleSelectedFile(pastedFile)
      } else {
        void handleSelectedReceipt(pastedFile)
      }
    },
    [isU7buy, pasteTarget, proofFile, existingProofUrl, handleSelectedFile, handleSelectedReceipt],
  )

  useEffect(() => {
    if (!open) return
    const handleWindowPaste = (event: globalThis.ClipboardEvent) => {
      const items = event.clipboardData?.items
      if (!items) return
      const imageItem = Array.from(items).find((item) => item.type.startsWith("image/"))
      if (!imageItem) return
      const pastedFile = imageItem.getAsFile()
      if (!pastedFile) return
      event.preventDefault()
      applyPastedFile(pastedFile)
    }
    window.addEventListener("paste", handleWindowPaste)
    return () => window.removeEventListener("paste", handleWindowPaste)
  }, [open, applyPastedFile])

  async function handleFetchGoogleReceipt(uid?: string) {
    if (fetchingReceipt || submitting) return
    setFetchingReceipt(true)
    setCountdown(null)
    setReceiptError("")
    try {
      const res = await fetch("/api/receipts/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_latest",
          ...(uid ? { uid } : {}),
        }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok || !payload?.ok || typeof payload.imageBase64 !== "string") {
        throw new Error(payload?.error || "Could not fetch Google Play receipt.")
      }
      const fname = `google-receipt-${payload.orderNumber || payload.uid || "latest"}.png`
      const file = dataUrlToFile(payload.imageBase64, fname)
      setReceiptFile(file)
      setGoogleReceiptUid(typeof payload.uid === "string" ? payload.uid : null)
      setGoogleReceiptKey(typeof payload.receiptKey === "string" ? payload.receiptKey : null)
      setRecentPickerOpen(false)
    } catch (err) {
      setReceiptError(err instanceof Error ? err.message : "Could not fetch Google Play receipt.")
    } finally {
      setFetchingReceipt(false)
    }
  }

  async function handleToggleRecentPicker() {
    if (recentPickerOpen) {
      setRecentPickerOpen(false)
      return
    }
    setRecentPickerOpen(true)
    setLoadingRecent(true)
    setReceiptError("")
    try {
      const res = await fetch("/api/receipts/google?limit=12")
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not load recent Google Play receipts.")
      setRecentReceipts(Array.isArray(payload.receipts) ? payload.receipts : [])
    } catch (err) {
      setReceiptError(err instanceof Error ? err.message : "Could not load recent Google Play receipts.")
      setRecentPickerOpen(false)
    } finally {
      setLoadingRecent(false)
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0]
    event.target.value = ""
    void handleSelectedFile(selected)
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragActive(false)
    if (submitting) return
    const dropped = event.dataTransfer?.files?.[0]
    void handleSelectedFile(dropped)
  }

  function handleReceiptDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setReceiptDragActive(false)
    if (submitting) return
    const dropped = event.dataTransfer?.files?.[0]
    void handleSelectedReceipt(dropped)
  }

  function handleDialogPaste(event: ClipboardEvent<HTMLDialogElement>) {
    const items = event.clipboardData?.items
    if (!items) return
    const imageItem = Array.from(items).find((item) => item.type.startsWith("image/"))
    if (!imageItem) return
    const pastedFile = imageItem.getAsFile()
    if (!pastedFile) return
    event.preventDefault()
    event.stopPropagation()
    applyPastedFile(pastedFile)
  }

  const receiptMissing =
    isU7buy && syncPlayerok && !receiptFile && !existingReceiptUrl && !(autoReceiptEnabled && activeReceiptEmail)

  function submit() {
    setCountdown(null)
    onConfirm({
      proofFile,
      receiptFile: isU7buy ? receiptFile : null,
      googleReceiptUid: isU7buy ? googleReceiptUid : null,
      googleReceiptKey: isU7buy ? googleReceiptKey : null,
      syncPlayerok: hasMarketplaceSync ? syncPlayerok : false,
      completionMessage: completionMessage.trim() || defaultMsg,
    })
  }

  const submitRef = useRef(submit)
  useEffect(() => {
    submitRef.current = submit
  })
  const counting = open && countdown !== null && !receiptMissing && Boolean(proofFile) && !submitting
  useEffect(() => {
    if (!counting) return
    const timer = setTimeout(() => {
      if (countdown! > 1) setCountdown(countdown! - 1)
      else submitRef.current()
    }, 1000)
    return () => clearTimeout(timer)
  }, [counting, countdown])

  if (!open) return null

  const willHaveProof = Boolean(proofFile || existingProofUrl)
  const willHaveReceipt = Boolean(receiptFile || existingReceiptUrl)
  const helperText = hasMarketplaceSync
    ? syncPlayerok
      ? isU7buy
        ? `Marks completed on the ledger, uploads In-Game Proof and Payment Receipt, sends your done message on U7BUY, and marks the deal delivered.`
        : willHaveProof
          ? `Marks completed on the ledger, uploads this screenshot, sends your done message to the buyer on ${marketplaceLabel}, and marks the ${marketplaceLabel} deal as delivered.`
          : `Marks completed on the ledger, sends your done message to the buyer on ${marketplaceLabel}, and marks the ${marketplaceLabel} deal as delivered (no screenshot attached).`
      : "This updates the ledger only; the saved Epic session will remain available."
    : `Mark ${orderLabel} as completed? This updates the ledger; the saved Epic session will remain available.`

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="complete-order-title"
      aria-describedby="complete-order-description"
      onPaste={handleDialogPaste}
      // Changing anything by hand means the person is taking over.
      onInput={() => setCountdown(null)}
      onCancel={(event) => {
        event.preventDefault()
        if (!submitting) onCancel()
      }}
      className={`m-auto max-h-[90vh] w-[calc(100%-2rem)] ${
        isU7buy ? "max-w-2xl" : "max-w-lg"
      } overflow-y-auto border-2 border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-background/80 backdrop:backdrop-blur-sm`}
    >
      {counting && previewUrl && (
        <div role="status" className="sticky top-0 z-10 border-b-2 border-primary bg-card p-5 sm:p-6">
          <img src={previewUrl} alt="Phone screenshot about to be sent" className="max-h-[40vh] w-full bg-background object-contain" />
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm font-bold">Completing in {countdown}s with this screenshot</p>
            <button
              type="button"
              onClick={() => setCountdown(null)}
              className="min-h-11 border-2 border-border px-4 text-xs font-bold uppercase tracking-wider hover:border-primary hover:text-primary"
            >
              Stop, let me check
            </button>
          </div>
        </div>
      )}

      <div className="border-b-2 border-border p-5 sm:p-6">
        <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-primary">Confirm order update</p>
        <h2 id="complete-order-title" className="mt-2 font-display text-2xl font-black uppercase tracking-tight">
          Mark {orderLabel} completed?
        </h2>
        <p id="complete-order-description" className="mt-2 text-sm leading-relaxed text-muted-foreground">
          {helperText}
        </p>

        <div className={`mt-4 ${isU7buy ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : ""}`}>
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                {isU7buy ? "1. In-Game Proof Screenshot" : "Proof screenshot (optional)"}
              </p>
              {isU7buy && pasteTarget === "proof" && (
                <span className="border border-primary/60 bg-primary/10 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider text-primary">
                  Paste target
                </span>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={submitting}
              onChange={handleFileChange}
              className="hidden"
            />

            {previewUrl && proofFile ? (
              <div
                onClick={() => setPasteTarget("proof")}
                className={`mt-2 flex items-center gap-3 border-2 p-3 ${
                  isU7buy && pasteTarget === "proof"
                    ? "border-primary bg-primary/5"
                    : "border-positive/50 bg-positive/5"
                }`}
              >
                <img
                  src={previewUrl}
                  alt="Attached proof screenshot preview"
                  className="h-16 w-24 shrink-0 border border-border bg-background object-cover"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-bold text-foreground">{proofFile.name}</p>
                  <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                    {(proofFile.size / 1024).toFixed(0)} KB · Ready
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={(e) => {
                        e.stopPropagation()
                        setPasteTarget("proof")
                        fileInputRef.current?.click()
                      }}
                      className="border border-border bg-background px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
                    >
                      Replace
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={(e) => {
                        e.stopPropagation()
                        setProofFile(null)
                        setCountdown(null)
                        setFileError("")
                      }}
                      className="inline-flex items-center gap-1 border border-border bg-background px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground hover:border-destructive hover:text-destructive disabled:opacity-50"
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                      Remove
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div
                role="button"
                tabIndex={submitting ? -1 : 0}
                onClick={() => {
                  setPasteTarget("proof")
                  if (!submitting) fileInputRef.current?.click()
                }}
                onKeyDown={(event) => {
                  if (!submitting && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault()
                    setPasteTarget("proof")
                    fileInputRef.current?.click()
                  }
                }}
                onDragOver={(event) => {
                  event.preventDefault()
                  if (!submitting) setDragActive(true)
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={handleDrop}
                className={`mt-2 flex min-h-[96px] cursor-pointer items-center gap-3 border-2 border-dashed p-3 transition-colors outline-none focus:border-primary ${
                  dragActive || (isU7buy && pasteTarget === "proof")
                    ? "border-primary bg-primary/10"
                    : "border-border bg-background/60 hover:border-primary/70"
                }`}
              >
                {existingProofUrl ? (
                  <img
                    src={existingProofUrl}
                    alt="Existing proof screenshot"
                    className="h-14 w-20 shrink-0 border border-border bg-background object-cover"
                  />
                ) : (
                  <div className="flex size-10 shrink-0 items-center justify-center border border-border bg-card text-primary">
                    <ImagePlus className="size-5" aria-hidden="true" />
                  </div>
                )}
                <div className="min-w-0 flex-1 text-left">
                  <p className="text-xs font-bold text-foreground">
                    {existingProofUrl ? "Using saved proof · Click or Ctrl+V to replace" : "Click, drop, or Ctrl+V in-game proof"}
                  </p>
                  <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                    PNG, JPEG, or WebP
                  </p>
                </div>
              </div>
            )}
            <PhoneShotButton auto={autoPhoneShot} disabled={submitting} onShot={handlePhoneShot} />
            {countdown !== null && receiptMissing && proofFile && (
              <p role="status" className="mt-2 text-xs font-bold text-fee">
                Screenshot added. U7BUY also needs the payment receipt, so add it and press complete.
              </p>
            )}
            {fileError && (
              <p role="alert" className="mt-2 text-xs font-bold text-destructive">
                {fileError}
              </p>
            )}
            {isGameboost && syncPlayerok && !willHaveProof && (
              <p role="note" className="mt-2 text-[11px] font-bold text-fee">
                {gameboostApiConfigured
                  ? "GameBoost v2 API can mark this order delivered without a screenshot (add one to also send proof in buyer chat if TalkJS is connected)."
                  : "GameBoost extension fallback requires a proof screenshot to mark an order as delivered (or add a GameBoost v2 API key in Settings)."}
              </p>
            )}
          </div>

          {isU7buy && (
            <div>
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  2. Payment Receipt Screenshot
                </p>
                {pasteTarget === "receipt" && (
                  <span className="border border-primary/60 bg-primary/10 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider text-primary">
                    Paste target
                  </span>
                )}
              </div>
              <input
                ref={receiptInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={submitting}
                onChange={(event) => {
                  const selected = event.target.files?.[0]
                  event.target.value = ""
                  void handleSelectedReceipt(selected)
                }}
                className="hidden"
              />

              {receiptPreviewUrl && receiptFile ? (
                <div
                  onClick={() => setPasteTarget("receipt")}
                  className={`mt-2 flex items-center gap-3 border-2 p-3 ${
                    pasteTarget === "receipt"
                      ? "border-primary bg-primary/5"
                      : "border-positive/50 bg-positive/5"
                  }`}
                >
                  <img
                    src={receiptPreviewUrl}
                    alt="Attached payment receipt preview"
                    className="h-16 w-24 shrink-0 border border-border bg-white object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-bold text-foreground">{receiptFile.name}</p>
                    <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                      {(receiptFile.size / 1024).toFixed(0)} KB · {googleReceiptUid ? `Google UID ${googleReceiptUid}` : "Ready"}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={(e) => {
                          e.stopPropagation()
                          setPasteTarget("receipt")
                          receiptInputRef.current?.click()
                        }}
                        className="border border-border bg-background px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={(e) => {
                          e.stopPropagation()
                          setReceiptFile(null)
                          setGoogleReceiptUid(null)
                          setGoogleReceiptKey(null)
                          setReceiptError("")
                        }}
                        className="inline-flex items-center gap-1 border border-border bg-background px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground hover:border-destructive hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                        Remove
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  role="button"
                  tabIndex={submitting ? -1 : 0}
                  onClick={() => {
                    setPasteTarget("receipt")
                    if (!submitting) receiptInputRef.current?.click()
                  }}
                  onKeyDown={(event) => {
                    if (!submitting && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault()
                      setPasteTarget("receipt")
                      receiptInputRef.current?.click()
                    }
                  }}
                  onDragOver={(event) => {
                    event.preventDefault()
                    if (!submitting) setReceiptDragActive(true)
                  }}
                  onDragLeave={() => setReceiptDragActive(false)}
                  onDrop={handleReceiptDrop}
                  className={`mt-2 flex min-h-[96px] cursor-pointer items-center gap-3 border-2 border-dashed p-3 transition-colors outline-none focus:border-primary ${
                    receiptDragActive || pasteTarget === "receipt"
                      ? "border-primary bg-primary/10"
                      : "border-border bg-background/60 hover:border-primary/70"
                  }`}
                >
                  {existingReceiptUrl ? (
                    <img
                      src={existingReceiptUrl}
                      alt="Existing payment receipt"
                      className="h-14 w-20 shrink-0 border border-border bg-white object-cover"
                    />
                  ) : (
                    <div className="flex size-10 shrink-0 items-center justify-center border border-border bg-card text-primary">
                      <Receipt className="size-5" aria-hidden="true" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 text-left">
                    <p className="text-xs font-bold text-foreground">
                      {existingReceiptUrl ? "Using saved receipt · Click or Ctrl+V to replace" : "Click, drop, or Ctrl+V payment receipt"}
                    </p>
                    <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                      {autoReceiptEnabled && activeReceiptEmail
                        ? "Auto-detect ON if left empty"
                        : "PNG, JPEG, or WebP"}
                    </p>
                  </div>
                </div>
              )}

              {activeReceiptEmail && (
                <div className="mt-2 space-y-2">
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={submitting || fetchingReceipt}
                      onClick={() => void handleFetchGoogleReceipt()}
                      className="inline-flex items-center gap-1.5 border border-primary/70 bg-primary/10 px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-primary hover:bg-primary/20 disabled:opacity-50"
                    >
                      {fetchingReceipt ? (
                        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : (
                        <Receipt className="size-3" aria-hidden="true" />
                      )}
                      {fetchingReceipt ? "Fetching…" : "Fetch Latest Google Receipt"}
                    </button>
                    <button
                      type="button"
                      disabled={submitting || fetchingReceipt || loadingRecent}
                      onClick={() => void handleToggleRecentPicker()}
                      className="border border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
                    >
                      {loadingRecent ? "Loading…" : recentPickerOpen ? "Hide recent" : "Pick recent"}
                    </button>
                  </div>
                  {autoReceiptEnabled && !willHaveReceipt && (
                    <p className="text-[10px] font-bold text-positive">
                      Auto-detect active ({activeReceiptEmail}) — if left empty, Ledger will attach the newest unclaimed Google Play receipt automatically.
                    </p>
                  )}
                  {recentPickerOpen && (
                    <div className="max-h-40 overflow-y-auto border border-border bg-background/90">
                      {recentReceipts.length === 0 && !loadingRecent ? (
                        <p className="px-3 py-2 text-[10px] text-muted-foreground">No receipts found.</p>
                      ) : (
                        <ul className="divide-y divide-border">
                          {recentReceipts.map((r) => (
                            <li key={r.uid}>
                              <button
                                type="button"
                                disabled={fetchingReceipt}
                                onClick={() => void handleFetchGoogleReceipt(r.uid)}
                                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11px] hover:bg-card disabled:opacity-50"
                              >
                                <div className="min-w-0 flex-1">
                                  <p className="truncate font-bold text-foreground">{r.subject}</p>
                                  <p className="truncate text-[10px] text-muted-foreground">{r.date}</p>
                                </div>
                                <span
                                  className={`shrink-0 border px-1.5 py-0.5 text-[9px] font-black uppercase ${
                                    r.claimed
                                      ? "border-border text-muted-foreground"
                                      : "border-positive/60 text-positive"
                                  }`}
                                >
                                  {r.claimed ? "Claimed" : "New"}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {receiptError && (
                <p role="alert" className="mt-2 text-xs font-bold text-destructive">
                  {receiptError}
                </p>
              )}
            </div>
          )}
        </div>

        {hasMarketplaceSync && (
          <div className="mt-4 space-y-3 border-2 border-border bg-background/50 p-3">
            <label className="flex cursor-pointer items-center gap-2.5 text-xs font-bold text-foreground">
              <input
                type="checkbox"
                checked={syncPlayerok}
                disabled={submitting}
                onChange={(event) => setSyncPlayerok(event.target.checked)}
                className="size-4 accent-primary"
              />
              <span>Also mark completed on {marketplaceLabel} &amp; send done message</span>
            </label>

            {syncPlayerok && (
              <label className="block">
                <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  {marketplaceLabel} completion message
                </span>
                <textarea
                  rows={2}
                  value={completionMessage}
                  disabled={submitting}
                  maxLength={500}
                  onChange={(event) => setCompletionMessage(event.target.value)}
                  placeholder={defaultMsg}
                  className="field-sizing-content mt-1.5 block max-h-60 min-h-16 w-full resize-y border-2 border-border bg-card px-3 py-2 text-sm font-bold text-foreground outline-none focus:border-primary disabled:opacity-60"
                />
              </label>
            )}
          </div>
        )}

        {submitError && (
          <p role="alert" className="mt-3 text-xs font-bold text-destructive">
            {submitError}
          </p>
        )}
      </div>

      <div className="flex flex-col-reverse gap-2 p-5 sm:flex-row sm:justify-end sm:p-6">
        <button
          type="button"
          autoFocus
          disabled={submitting}
          onClick={onCancel}
          className="border-2 border-border px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          Keep order open
        </button>
        <button
          type="button"
          disabled={submitting}
          onClick={submit}
          className="inline-flex items-center justify-center gap-2 border-2 border-primary bg-primary px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-60"
        >
          {submitting && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {submitting
            ? hasMarketplaceSync && syncPlayerok
              ? `Completing & sending to ${marketplaceLabel}…`
              : "Completing…"
            : hasMarketplaceSync && syncPlayerok
              ? `Complete & Send to ${marketplaceLabel}`
              : "Yes, complete order"}
        </button>
      </div>
    </dialog>
  )
}
