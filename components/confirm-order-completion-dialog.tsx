"use client"

import { ImagePlus, LoaderCircle, Trash2 } from "lucide-react"
import { type ChangeEvent, type ClipboardEvent, type DragEvent, useCallback, useEffect, useRef, useState } from "react"

export const DEFAULT_PLAYEROK_COMPLETION_MESSAGE =
  "Готово ✅\nМы вышли из вашей учетной записи и удалили ваши данные со своей стороны 😊👍"
export const DEFAULT_U7BUY_COMPLETION_MESSAGE =
  "Done ✅\nWe've logged out of your account and removed your data from our end 😊👍"

export type OrderCompletionSubmission = {
  proofFile: File | null
  receiptFile?: File | null
  syncPlayerok: boolean
  completionMessage: string
}

const ALLOWED_PROOF_TYPES = new Set(["image/png", "image/jpeg", "image/webp"])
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
  submitting = false,
  submitError = "",
  onCancel,
  onConfirm,
}: {
  open: boolean
  orderLabel: string
  isPlayerokOrder?: boolean
  marketplace?: "playerok" | "u7buy" | "gameboost" | null
  existingProofUrl?: string
  submitting?: boolean
  submitError?: string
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
  const [fileError, setFileError] = useState("")
  const [receiptError, setReceiptError] = useState("")
  const [syncPlayerok, setSyncPlayerok] = useState(hasMarketplaceSync)
  const [completionMessage, setCompletionMessage] = useState(defaultMsg)
  const [dragActive, setDragActive] = useState(false)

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
    setFileError("")
    setReceiptError("")
    setDragActive(false)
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
    try {
      const prepared = await prepareProofFile(file)
      setProofFile(prepared)
    } catch (err) {
      setFileError(err instanceof Error ? err.message : "Could not attach screenshot.")
    }
  }, [])

  const handleSelectedReceipt = useCallback(async (file: File | null | undefined) => {
    if (!file) return
    setReceiptError("")
    try {
      const prepared = await prepareProofFile(file)
      setReceiptFile(prepared)
    } catch (err) {
      setReceiptError(err instanceof Error ? err.message : "Could not attach receipt screenshot.")
    }
  }, [])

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
      void handleSelectedFile(pastedFile)
    }
    window.addEventListener("paste", handleWindowPaste)
    return () => window.removeEventListener("paste", handleWindowPaste)
  }, [open, handleSelectedFile])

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

  function handleDialogPaste(event: ClipboardEvent<HTMLDialogElement>) {
    const items = event.clipboardData?.items
    if (!items) return
    const imageItem = Array.from(items).find((item) => item.type.startsWith("image/"))
    if (!imageItem) return
    const pastedFile = imageItem.getAsFile()
    if (!pastedFile) return
    event.preventDefault()
    void handleSelectedFile(pastedFile)
  }

  if (!open) return null

  const willHaveProof = Boolean(proofFile || existingProofUrl)
  const helperText = hasMarketplaceSync
    ? syncPlayerok
      ? willHaveProof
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
      onCancel={(event) => {
        event.preventDefault()
        if (!submitting) onCancel()
      }}
      className="m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto border-2 border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-background/80 backdrop:backdrop-blur-sm"
    >
      <div className="border-b-2 border-border p-5 sm:p-6">
        <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-primary">Confirm order update</p>
        <h2 id="complete-order-title" className="mt-2 font-display text-2xl font-black uppercase tracking-tight">
          Mark {orderLabel} completed?
        </h2>
        <p id="complete-order-description" className="mt-2 text-sm leading-relaxed text-muted-foreground">
          {helperText}
        </p>

        <div className="mt-4">
          <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            Proof screenshot (optional)
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            disabled={submitting}
            onChange={handleFileChange}
            className="hidden"
          />

          {previewUrl && proofFile ? (
            <div className="mt-2 flex items-center gap-3 border-2 border-positive/50 bg-positive/5 p-3">
              <img
                src={previewUrl}
                alt="Attached proof screenshot preview"
                className="h-16 w-28 shrink-0 border border-border bg-background object-cover"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-bold text-foreground">{proofFile.name}</p>
                <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                  {(proofFile.size / 1024).toFixed(0)} KB · Ready to send
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => fileInputRef.current?.click()}
                    className="border border-border bg-background px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setProofFile(null)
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
                if (!submitting) fileInputRef.current?.click()
              }}
              onKeyDown={(event) => {
                if (!submitting && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault()
                  fileInputRef.current?.click()
                }
              }}
              onDragOver={(event) => {
                event.preventDefault()
                if (!submitting) setDragActive(true)
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={handleDrop}
              className={`mt-2 flex cursor-pointer items-center gap-3 border-2 border-dashed p-3 transition-colors outline-none focus:border-primary ${
                dragActive
                  ? "border-primary bg-primary/10"
                  : "border-border bg-background/60 hover:border-primary/70"
              }`}
            >
              {existingProofUrl ? (
                <img
                  src={existingProofUrl}
                  alt="Existing proof screenshot"
                  className="h-14 w-24 shrink-0 border border-border bg-background object-cover"
                />
              ) : (
                <div className="flex size-10 shrink-0 items-center justify-center border border-border bg-card text-primary">
                  <ImagePlus className="size-5" aria-hidden="true" />
                </div>
              )}
              <div className="min-w-0 flex-1 text-left">
                <p className="text-xs font-bold text-foreground">
                  {existingProofUrl ? "Using saved proof · Click, drop, or Ctrl+V to replace" : "Click, drag & drop, or press Ctrl+V to attach screenshot"}
                </p>
                <p className="mt-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                  PNG, JPEG, or WebP · Compressed automatically if large
                </p>
              </div>
            </div>
          )}
          {fileError && (
            <p role="alert" className="mt-2 text-xs font-bold text-destructive">
              {fileError}
            </p>
          )}
          {isGameboost && syncPlayerok && !willHaveProof && (
            <p role="note" className="mt-2 text-[11px] font-bold text-fee">
              GameBoost requires a proof screenshot to mark an order as delivered (Done message can still be sent without one).
            </p>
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

            {syncPlayerok && isU7buy && (
              <div className="border border-dashed border-border bg-card/60 p-2.5">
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
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                      Payment receipt screenshot (optional)
                    </p>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">
                      {receiptFile
                        ? `Attached: ${receiptFile.name}`
                        : "If omitted, U7BUY reuses the delivery proof screenshot as the receipt."}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {receiptPreviewUrl && (
                      <img
                        src={receiptPreviewUrl}
                        alt="Receipt preview"
                        className="h-9 w-12 border border-border object-cover"
                      />
                    )}
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => receiptInputRef.current?.click()}
                      className="border border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
                    >
                      {receiptFile ? "Replace" : "Attach receipt"}
                    </button>
                    {receiptFile && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => setReceiptFile(null)}
                        className="text-[10px] font-bold uppercase tracking-wider text-destructive hover:underline"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                {receiptError && (
                  <p role="alert" className="mt-1.5 text-[10px] font-bold text-destructive">
                    {receiptError}
                  </p>
                )}
              </div>
            )}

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
                  className="mt-1.5 block w-full resize-none border-2 border-border bg-card px-3 py-2 text-sm font-bold text-foreground outline-none focus:border-primary disabled:opacity-60"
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
          onClick={() =>
            onConfirm({
              proofFile,
              receiptFile: isU7buy ? receiptFile : null,
              syncPlayerok: hasMarketplaceSync ? syncPlayerok : false,
              completionMessage: completionMessage.trim() || defaultMsg,
            })
          }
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
