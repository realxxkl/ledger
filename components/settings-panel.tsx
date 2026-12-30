"use client"

import { useEffect, useRef, useState } from "react"
import { Plus, Trash2, Download, Upload, LoaderCircle, Check, Mail, RefreshCw, Eye, X, Receipt, KeyRound, MessageSquare } from "lucide-react"
import type { GoogleReceiptAccountInfo, LedgerData } from "@/lib/types"
import { currency } from "@/lib/types"
import { apiSend } from "@/lib/use-ledger"
import {
  ORDER_SORT_LABELS,
  ORDER_SORT_OPTIONS,
  normalizeOrderSort,
  type OrderSortOption,
} from "@/lib/order-sort"

const inputCls =
  "w-full border-2 border-input bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary"
const primaryBtn =
  "flex items-center justify-center gap-2 border-2 border-primary bg-primary px-4 py-2 text-sm font-bold uppercase tracking-wider text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
const outlineBtn =
  "flex items-center justify-center gap-2 border-2 border-border px-4 py-2 text-sm font-bold uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary"

export function SettingsPanel({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <div className="flex flex-col gap-6">
        <FeesSection data={data} onChange={onChange} />
        <ExchangeRateSection data={data} onChange={onChange} />
        <OrderNavigationSection data={data} onChange={onChange} />
        <GoogleReceiptDetectorSection data={data} onChange={onChange} />
      </div>
      <div className="flex flex-col gap-6">
        <PresetsSection data={data} onChange={onChange} />
        <GameboostApiSection data={data} onChange={onChange} />
        <BackupSection data={data} onChange={onChange} />
      </div>
    </div>
  )
}

type RecentGoogleReceipt = {
  uid: string
  subject: string
  date: string
  messageId: string | null
  claimed: boolean
  orderId: number | null
}

function GoogleReceiptDetectorSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const [accounts, setAccounts] = useState<GoogleReceiptAccountInfo[]>(data.settings?.receiptAccounts ?? [])
  const [autoEnabled, setAutoEnabled] = useState<boolean>(data.settings?.autoReceiptEnabled ?? true)
  const [email, setEmail] = useState("")
  const [appPassword, setAppPassword] = useState("")
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const [receipts, setReceipts] = useState<RecentGoogleReceipt[]>([])
  const [loadingReceipts, setLoadingReceipts] = useState(false)
  const [receiptsLoadedOnce, setReceiptsLoadedOnce] = useState(false)
  const [previewReceipt, setPreviewReceipt] = useState<RecentGoogleReceipt | null>(null)
  const previewDialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    setAccounts(data.settings?.receiptAccounts ?? [])
  }, [data.settings?.receiptAccounts])

  useEffect(() => {
    if (typeof data.settings?.autoReceiptEnabled === "boolean") {
      setAutoEnabled(data.settings.autoReceiptEnabled)
    }
  }, [data.settings?.autoReceiptEnabled])

  useEffect(() => {
    const dialog = previewDialogRef.current
    if (!dialog) return
    if (previewReceipt && !dialog.open) dialog.showModal()
    if (!previewReceipt && dialog.open) dialog.close()
  }, [previewReceipt])

  const activeAccount = accounts.find((a) => a.isActive) ?? accounts[0] ?? null

  const applyServerState = (payload: {
    accounts?: GoogleReceiptAccountInfo[]
    autoReceiptEnabled?: boolean
  }) => {
    if (Array.isArray(payload.accounts)) setAccounts(payload.accounts)
    if (typeof payload.autoReceiptEnabled === "boolean") setAutoEnabled(payload.autoReceiptEnabled)
  }

  const handleToggleAuto = async () => {
    const next = !autoEnabled
    setBusyAction("toggle")
    setError("")
    setNotice("")
    try {
      const res = await fetch("/api/receipts/google/accounts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoReceiptEnabled: next }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not update auto-receipt setting.")
      applyServerState(payload)
      await onChange()
      setNotice(next ? "Automatic Google Play receipt detection enabled." : "Automatic Google Play receipt detection paused.")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update auto-receipt setting.")
    } finally {
      setBusyAction(null)
    }
  }

  const handleSaveAccount = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!email.trim() || !appPassword.trim()) return
    setBusyAction("save")
    setError("")
    setNotice("")
    try {
      const res = await fetch("/api/receipts/google/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim(),
          appPassword: appPassword.replace(/\s+/g, "").trim(),
          setActive: true,
        }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not verify or save Gmail account.")
      applyServerState(payload)
      setEmail("")
      setAppPassword("")
      await onChange()
      const count = typeof payload.totalReceipts === "number" ? payload.totalReceipts : null
      setNotice(
        count !== null
          ? `Verified and saved active account (${count} Google Play receipt${count === 1 ? "" : "s"} found).`
          : "Verified and saved active Google receipt account.",
      )
      setReceipts([])
      setReceiptsLoadedOnce(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify or save Gmail account.")
    } finally {
      setBusyAction(null)
    }
  }

  const handleSetActive = async (acc: GoogleReceiptAccountInfo) => {
    setBusyAction(`active:${acc.id}`)
    setError("")
    setNotice("")
    try {
      const res = await fetch("/api/receipts/google/accounts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activeId: Number(acc.id) }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not switch active Google account.")
      applyServerState(payload)
      await onChange()
      setNotice(`Switched active receipt account to ${acc.email}.`)
      setReceipts([])
      setReceiptsLoadedOnce(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not switch active Google account.")
    } finally {
      setBusyAction(null)
    }
  }

  const handleDeleteAccount = async (acc: GoogleReceiptAccountInfo) => {
    setBusyAction(`delete:${acc.id}`)
    setError("")
    setNotice("")
    try {
      const res = await fetch(`/api/receipts/google/accounts?id=${encodeURIComponent(acc.id)}`, {
        method: "DELETE",
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not delete Google account.")
      applyServerState(payload)
      await onChange()
      setNotice(`Removed ${acc.email}.`)
      setReceipts([])
      setReceiptsLoadedOnce(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete Google account.")
    } finally {
      setBusyAction(null)
    }
  }

  const handleRefreshReceipts = async () => {
    if (!activeAccount) return
    setLoadingReceipts(true)
    setError("")
    setNotice("")
    try {
      const res = await fetch("/api/receipts/google?limit=15")
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not load Google Play receipts.")
      setReceipts(Array.isArray(payload.receipts) ? payload.receipts : [])
      setReceiptsLoadedOnce(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Google Play receipts.")
    } finally {
      setLoadingReceipts(false)
    }
  }

  return (
    <div className="border-2 border-border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b-2 border-border px-5 py-4">
        <div>
          <h2 className="font-display text-xl font-black uppercase tracking-tight">Google Play Receipt Detector</h2>
          <p className="mt-1 text-xs uppercase tracking-wider text-muted-foreground">
            Connect Gmail (IMAP App Password) to auto-render and attach receipts on U7BUY orders.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoEnabled}
          disabled={busyAction === "toggle"}
          onClick={handleToggleAuto}
          className={`inline-flex items-center gap-2 border-2 px-3 py-1.5 text-[10px] font-black uppercase tracking-wider transition-colors disabled:opacity-50 ${
            autoEnabled
              ? "border-positive bg-positive/15 text-positive"
              : "border-border bg-background text-muted-foreground hover:border-primary hover:text-primary"
          }`}
        >
          {busyAction === "toggle" ? (
            <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : (
            <Receipt className="size-3" aria-hidden="true" />
          )}
          {autoEnabled ? "Auto-Attach: ON" : "Auto-Attach: OFF"}
        </button>
      </div>

      <form onSubmit={handleSaveAccount} className="grid grid-cols-1 gap-3 border-b-2 border-border p-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Gmail address"
            className={inputCls}
          />
          <input
            type="password"
            required
            value={appPassword}
            onChange={(e) => setAppPassword(e.target.value)}
            placeholder="App password"
            className={inputCls}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[11px] text-muted-foreground">
            Requires 2-Step Verification and a Google App Password from{" "}
            <a
              href="https://myaccount.google.com/apppasswords"
              target="_blank"
              rel="noreferrer"
              className="font-bold text-primary underline"
            >
              myaccount.google.com/apppasswords
            </a>
            . Spaces are stripped automatically.
          </p>
          <button type="submit" disabled={busyAction !== null} className={primaryBtn}>
            {busyAction === "save" ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Mail className="size-4" aria-hidden="true" />
            )}
            {busyAction === "save" ? "Verifying…" : "Verify & Save"}
          </button>
        </div>
      </form>

      {notice && (
        <p className="border-b border-border bg-positive/10 px-5 py-2.5 text-xs font-bold text-positive" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="border-b border-border bg-destructive/10 px-5 py-2.5 text-xs font-bold text-destructive" role="alert">
          {error}
        </p>
      )}

      <div className="border-b-2 border-border p-5">
        <p className="text-[10px] font-black uppercase tracking-[0.16em] text-muted-foreground">
          Saved Google Accounts ({accounts.length})
        </p>
        {accounts.length === 0 ? (
          <p className="mt-3 text-xs uppercase tracking-wider text-muted-foreground">
            No Google receipt account added yet.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-border border border-border bg-background/40">
            {accounts.map((acc) => (
              <li key={acc.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-bold text-foreground">{acc.email}</span>
                  {acc.isActive && (
                    <span className="border border-positive/60 bg-positive/15 px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-positive">
                      Active
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {!acc.isActive && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSetActive(acc)}
                      className="border border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
                    >
                      {busyAction === `active:${acc.id}` ? "Switching…" : "Set Active"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => handleDeleteAccount(acc)}
                    className="p-1.5 text-muted-foreground transition-colors hover:text-negative disabled:opacity-50"
                    aria-label={`Delete ${acc.email}`}
                  >
                    {busyAction === `delete:${acc.id}` ? (
                      <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {activeAccount && (
        <div className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.16em] text-muted-foreground">
                Recent Google Play Receipts
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                Reading read-only from <span className="font-bold text-foreground">{activeAccount.email}</span>
              </p>
            </div>
            <button
              type="button"
              disabled={loadingReceipts}
              onClick={handleRefreshReceipts}
              className="inline-flex items-center gap-1.5 border-2 border-border bg-background px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
            >
              {loadingReceipts ? (
                <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <RefreshCw className="size-3" aria-hidden="true" />
              )}
              {loadingReceipts ? "Loading…" : "Refresh"}
            </button>
          </div>

          {receipts.length === 0 ? (
            <p className="mt-3 text-xs text-muted-foreground">
              {receiptsLoadedOnce
                ? "No Google Play receipt emails found in this inbox."
                : "Click Refresh to inspect the latest receipts from this Google account."}
            </p>
          ) : (
            <ul className="mt-3 max-h-72 divide-y divide-border overflow-y-auto border border-border bg-background/40">
              {receipts.map((item) => (
                <li key={item.uid} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-bold text-foreground">{item.subject}</span>
                      <span
                        className={`border px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider ${
                          item.claimed
                            ? "border-border bg-muted text-muted-foreground"
                            : "border-positive/60 bg-positive/10 text-positive"
                        }`}
                      >
                        {item.claimed
                          ? item.orderId
                            ? `Claimed #${item.orderId}`
                            : "Claimed"
                          : "Unclaimed"}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[10px] text-muted-foreground">
                      {item.date || "Unknown date"} · UID {item.uid}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPreviewReceipt(item)}
                    className="inline-flex items-center gap-1 border border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary"
                  >
                    <Eye className="size-3" aria-hidden="true" />
                    Preview PNG
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {previewReceipt && (
        <dialog
          ref={previewDialogRef}
          onCancel={(e) => {
            e.preventDefault()
            setPreviewReceipt(null)
          }}
          className="m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-xl border-2 border-primary bg-card p-0 text-foreground shadow-2xl backdrop:bg-background/85 backdrop:backdrop-blur-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-border px-4 py-3">
            <span className="truncate text-xs font-black uppercase tracking-wider text-primary">
              Google Receipt · UID {previewReceipt.uid}
            </span>
            <div className="flex items-center gap-2">
              <a
                href={`/api/receipts/google/${encodeURIComponent(previewReceipt.uid)}/image`}
                download={`google-receipt-${previewReceipt.uid}.png`}
                className="inline-flex items-center gap-1.5 border border-border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-foreground hover:border-primary hover:text-primary"
              >
                <Download className="size-3" aria-hidden="true" />
                Download
              </a>
              <button
                type="button"
                onClick={() => setPreviewReceipt(null)}
                className="border border-border p-1 text-muted-foreground hover:border-primary hover:text-foreground"
                aria-label="Close receipt preview"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="overflow-y-auto p-4">
            <img
              src={`/api/receipts/google/${encodeURIComponent(previewReceipt.uid)}/image`}
              alt={`Google Play receipt preview UID ${previewReceipt.uid}`}
              className="mx-auto w-full max-w-md border border-border bg-white object-contain"
            />
          </div>
        </dialog>
      )}
    </div>
  )
}

function ExchangeRateSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const current = data.settings?.rubPerUsd ?? 0
  const [value, setValue] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const shown = value ?? String(current)
  const rate = Number(shown.replace(",", "."))
  const valid = Number.isFinite(rate) && rate >= 1 && rate <= 1000

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!valid) return setNote({ text: "Enter how many rubles one dollar is, between 1 and 1000.", bad: true })
    setSaving(true)
    setNote(null)
    try {
      await apiSend("/api/settings", "PATCH", { rubPerUsd: rate })
      await onChange()
      setValue(null)
      setNote({ text: "Saved. New orders use this rate." })
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : "Could not save the rate.", bad: true })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="border-2 border-border bg-card">
      <div className="border-b-2 border-border px-5 py-4">
        <h2 className="font-display text-xl font-black uppercase tracking-tight">Ruble Exchange Rate</h2>
        <p className="mt-1 text-xs text-muted-foreground">Turns Playerok rubles into dollars. Orders already in the ledger keep the rate they came in with.</p>
      </div>
      <form onSubmit={save} className="p-5">
        <label className="flex flex-wrap items-center gap-2 text-sm font-bold">
          1 USD =
          <input
            inputMode="decimal"
            value={shown}
            aria-label="Rubles per dollar"
            onChange={(event) => {
              setValue(event.target.value)
              setNote(null)
            }}
            className={`${inputCls} !w-28 font-bold tabular-nums`}
          />
          RUB
          <button type="submit" disabled={saving || value === null || rate === current} className={primaryBtn}>
            {saving && <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
            Save
          </button>
        </label>
        <p role="status" className={`mt-3 min-h-4 text-xs font-bold ${note ? (note.bad ? "text-negative" : "text-positive") : "font-normal text-muted-foreground"}`}>
          {note?.text ?? (valid ? `A 5,000 ₽ payout counts as ${currency(5000 / rate)}` : "")}
        </p>
      </form>
    </div>
  )
}

function OrderNavigationSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const [optimisticSort, setOptimisticSort] = useState<OrderSortOption | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState("")

  const value = optimisticSort ?? normalizeOrderSort(data.settings?.nextOrderSort)

  const handleSortChange = async (event: React.ChangeEvent<HTMLSelectElement>) => {
    const nextValue = normalizeOrderSort(event.target.value)
    setOptimisticSort(nextValue)
    setSaving(true)
    setSaved(false)
    setError("")
    try {
      await apiSend("/api/settings", "PATCH", { nextOrderSort: nextValue })
      await onChange()
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save next-order sort setting.")
    } finally {
      setSaving(false)
      setOptimisticSort(null)
    }
  }

  return (
    <div className="border-2 border-border bg-card">
      <div className="border-b-2 border-border px-5 py-4">
        <h2 className="font-display text-xl font-black uppercase tracking-tight">Order Navigation</h2>
        <p className="mt-1 text-xs uppercase tracking-wider text-muted-foreground">
          Choose how the Next Order arrow on order pages orders and advances through orders.
        </p>
      </div>
      <div className="p-5">
        <label className="flex flex-col gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
          Next order sort by
          <select
            value={value}
            disabled={saving}
            onChange={handleSortChange}
            className={`${inputCls} font-bold disabled:cursor-wait disabled:opacity-60`}
          >
            {ORDER_SORT_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {ORDER_SORT_LABELS[option]}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-3 min-h-5">
          {saving && (
            <p className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground" role="status">
              <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              Saving…
            </p>
          )}
          {!saving && saved && !error && (
            <p className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-positive" role="status">
              <Check className="size-3.5" aria-hidden="true" />
              Saved
            </p>
          )}
          {error && (
            <p className="text-xs font-bold text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}

function GameboostApiSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const configured = Boolean(data.settings?.gameboostApiConfigured)
  const source = data.settings?.gameboostApiSource ?? null
  const hint = data.settings?.gameboostApiKeyHint ?? null
  const [autoGreeting, setAutoGreeting] = useState<boolean>(data.settings?.autoGreetingEnabled ?? true)
  const [apiKey, setApiKey] = useState("")
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")

  useEffect(() => {
    if (typeof data.settings?.autoGreetingEnabled === "boolean") {
      setAutoGreeting(data.settings.autoGreetingEnabled)
    }
  }, [data.settings?.autoGreetingEnabled])

  const handleSaveApiKey = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!apiKey.trim()) return
    setBusyAction("save")
    setNotice("")
    setError("")
    try {
      const res = await fetch("/api/settings/gameboost-api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: apiKey.trim() }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not verify or save GameBoost API key.")
      setApiKey("")
      await onChange()
      const totalOrders = typeof payload?.totalOrders === "number" ? payload.totalOrders : null
      setNotice(
        totalOrders !== null
          ? `GameBoost v2 API key verified & saved (${totalOrders} currency order${totalOrders === 1 ? "" : "s"} visible).`
          : "GameBoost v2 API key verified & saved.",
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify or save GameBoost API key.")
    } finally {
      setBusyAction(null)
    }
  }

  const handleRemoveApiKey = async () => {
    setBusyAction("delete")
    setNotice("")
    setError("")
    try {
      const res = await fetch("/api/settings/gameboost-api", { method: "DELETE" })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not remove GameBoost API key.")
      await onChange()
      setNotice(
        payload?.source === "env"
          ? "Removed saved GameBoost API key (still using GAMEBOOST_API_KEY environment variable)."
          : "Removed saved GameBoost API key.",
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove GameBoost API key.")
    } finally {
      setBusyAction(null)
    }
  }

  const handleToggleAutoGreeting = async () => {
    const next = !autoGreeting
    setBusyAction("greeting")
    setNotice("")
    setError("")
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoGreetingEnabled: next }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error || "Could not update auto-greeting setting.")
      setAutoGreeting(typeof payload?.autoGreetingEnabled === "boolean" ? payload.autoGreetingEnabled : next)
      await onChange()
      setNotice(
        next
          ? "Auto-greeting enabled for new GameBoost & U7BUY orders."
          : "Auto-greeting paused for GameBoost & U7BUY orders.",
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update auto-greeting setting.")
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div className="border-2 border-border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b-2 border-border px-5 py-4">
        <div>
          <h2 className="font-display text-xl font-black uppercase tracking-tight">GameBoost API &amp; Greetings</h2>
          <p className="mt-1 text-xs uppercase tracking-wider text-muted-foreground">
            Use the official GameBoost v2 REST API (bypasses Cloudflare 403) and configure automatic buyer greetings.
          </p>
        </div>
        <span
          className={`border px-2 py-1 text-[10px] font-black uppercase tracking-wider ${
            configured
              ? "border-positive/60 bg-positive/15 text-positive"
              : "border-border bg-background text-muted-foreground"
          }`}
        >
          {configured ? (source === "env" ? "API: ENV" : "API: Configured") : "API: Not Configured"}
        </span>
      </div>

      <form onSubmit={handleSaveApiKey} className="grid grid-cols-1 gap-3 border-b-2 border-border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold uppercase tracking-wider text-muted-foreground">
            Official v2 Bearer Token
          </span>
          {configured && hint && (
            <span className="font-mono text-[11px] font-bold text-foreground">
              Active key: {hint}
            </span>
          )}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={
              configured
                ? "Paste new GameBoost API key to replace existing"
                : "Paste your API key"
            }
            className={inputCls}
          />
          <button
            type="submit"
            disabled={busyAction !== null || !apiKey.trim()}
            className={`${primaryBtn} shrink-0`}
          >
            {busyAction === "save" ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <KeyRound className="size-4" aria-hidden="true" />
            )}
            {busyAction === "save" ? "Verifying…" : "Verify & Save"}
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-muted-foreground">
            Used for server-side GameBoost order sync, net payout matching, and marking orders delivered without Cloudflare blocks.
          </p>
          {source === "settings" && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={handleRemoveApiKey}
              className="inline-flex items-center gap-1 border border-border bg-background px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground transition-colors hover:border-destructive hover:text-destructive disabled:opacity-50"
            >
              <Trash2 className="size-3" aria-hidden="true" />
              {busyAction === "delete" ? "Removing…" : "Remove Key"}
            </button>
          )}
        </div>
      </form>

      <div className="flex flex-wrap items-center justify-between gap-3 p-5">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-black uppercase tracking-wider text-foreground">
            Auto-Greeting (GameBoost &amp; U7BUY)
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Automatically sends &ldquo;Hey there, thank you so much for your purchase 👋😊&rdquo; on active orders only if you have not sent any message in chat yet.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoGreeting}
          disabled={busyAction !== null}
          onClick={handleToggleAutoGreeting}
          className={`inline-flex shrink-0 items-center gap-2 border-2 px-3 py-1.5 text-[10px] font-black uppercase tracking-wider transition-colors disabled:opacity-50 ${
            autoGreeting
              ? "border-positive bg-positive/15 text-positive"
              : "border-border bg-background text-muted-foreground hover:border-primary hover:text-primary"
          }`}
        >
          {busyAction === "greeting" ? (
            <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : (
            <MessageSquare className="size-3" aria-hidden="true" />
          )}
          {autoGreeting ? "Auto-Greeting: ON" : "Auto-Greeting: OFF"}
        </button>
      </div>

      {notice && (
        <p className="border-t border-border bg-positive/10 px-5 py-2.5 text-xs font-bold text-positive" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="border-t border-border bg-destructive/10 px-5 py-2.5 text-xs font-bold text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

function FeesSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const [name, setName] = useState("")
  const [percent, setPercent] = useState("")
  const [flat, setFlat] = useState("")
  const [pendingAction, setPendingAction] = useState<string | null>(null)

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setPendingAction("Saving platform fees")
    try {
      await apiSend("/api/fees", "PUT", {
        name: name.trim(),
        percent: Number(percent) || 0,
        flat: Number(flat) || 0,
      })
      setName("")
      setPercent("")
      setFlat("")
      await onChange()
    } finally {
      setPendingAction(null)
    }
  }

  const remove = async (key: string) => {
    setPendingAction(`Removing platform fee:${key}`)
    try {
      await apiSend(`/api/fees?key=${encodeURIComponent(key)}`, "DELETE")
      await onChange()
    } finally {
      setPendingAction(null)
    }
  }

  return (
    <div className="border-2 border-border bg-card">
      <div className="border-b-2 border-border px-5 py-4">
        <h2 className="font-display text-xl font-black uppercase tracking-tight">Platform Fees</h2>
        <p className="mt-1 text-xs uppercase tracking-wider text-muted-foreground">
          Percent + flat fee applied per platform.
        </p>
      </div>
      <form onSubmit={save} className="grid grid-cols-2 gap-3 border-b-2 border-border p-5 sm:grid-cols-3">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Platform" className={`${inputCls} col-span-2 sm:col-span-3`} />
        <input type="number" step="0.01" min="0" value={percent} onChange={(e) => setPercent(e.target.value)} placeholder="Percent %" className={inputCls} />
        <input type="number" step="0.01" min="0" value={flat} onChange={(e) => setFlat(e.target.value)} placeholder="Flat $" className={inputCls} />
        <button type="submit" disabled={pendingAction !== null} className={`${primaryBtn} col-span-2 sm:col-span-1`}>
          {pendingAction === "Saving platform fees" ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Plus className="size-4" aria-hidden="true" />}
          {pendingAction === "Saving platform fees" ? "Saving…" : "Save"}
        </button>
      </form>
      {Object.keys(data.feeConfig).length === 0 ? (
        <p className="px-5 py-6 text-center text-sm uppercase tracking-wider text-muted-foreground">
          No platforms configured.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {Object.entries(data.feeConfig).map(([key, cfg]) => (
            <li key={key} className="flex items-center justify-between px-5 py-3 text-sm">
              <span className="font-bold">{cfg.name}</span>
              <div className="flex items-center gap-4">
                <span className="text-muted-foreground">
                  {cfg.percent}%{cfg.flat ? ` + ${currency(cfg.flat)}` : ""}
                </span>
                <button
                  onClick={() => remove(key)}
                  disabled={pendingAction !== null}
                  className="p-1.5 text-muted-foreground transition-colors hover:text-negative disabled:cursor-wait disabled:opacity-50"
                  aria-label={`Delete ${cfg.name} fee`}
                >
                  {pendingAction === `Removing platform fee:${key}` ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}


                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function PresetsSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const [name, setName] = useState("")
  const [cost, setCost] = useState("")
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState("")
  const [editingCost, setEditingCost] = useState("")
  const [pendingAction, setPendingAction] = useState<string | null>(null)

  const startEdit = (preset: (typeof data.servicePresets)[number]) => {
    setEditingId(preset.id)
    setEditingName(preset.name)
    setEditingCost(String(preset.cost))
  }

  const saveEdit = async () => {
    if (editingId === null || !editingName.trim()) return
    setPendingAction("Saving service preset")
    try {
      await apiSend("/api/presets", "PUT", {
        id: Number(editingId),
        name: editingName.trim(),
        cost: Number(editingCost) || 0,
      })
      setEditingId(null)
      await onChange()
    } finally {
      setPendingAction(null)
    }
  }

  const add = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setPendingAction("Adding service preset")
    try {
      await apiSend("/api/presets", "POST", { name: name.trim(), cost: Number(cost) || 0 })
      setName("")
      setCost("")
      await onChange()
    } finally {
      setPendingAction(null)
    }
  }

  const remove = async (id: string) => {
    setPendingAction(`Removing service preset:${id}`)
    try {
      await apiSend(`/api/presets?id=${id}`, "DELETE")
      await onChange()
    } finally {
      setPendingAction(null)
    }
  }

  return (
    <div className="border-2 border-border bg-card">
      <div className="border-b-2 border-border px-5 py-4">
        <h2 className="font-display text-xl font-black uppercase tracking-tight">Service Presets</h2>
      </div>
      <form onSubmit={add} className="grid grid-cols-1 gap-3 sm:grid-cols-3 border-b-2 border-border p-5">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Service name" className={`${inputCls} sm:col-span-2`} />
        <input type="number" step="0.01" min="0" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="Cost (USD)" className={inputCls} />
        <button type="submit" disabled={pendingAction !== null} className={`${primaryBtn} sm:col-span-3 sm:justify-self-start`}>
          {(pendingAction === "Adding service preset" || pendingAction === "Saving service preset") ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Plus className="size-4" aria-hidden="true" />}
          {pendingAction === "Adding service preset" ? "Adding…" : pendingAction === "Saving service preset" ? "Saving…" : "Add Preset"}
        </button>
      </form>
      {data.servicePresets.length === 0 ? (
        <p className="px-5 py-6 text-center text-sm uppercase tracking-wider text-muted-foreground">
          No presets.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {data.servicePresets.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-4 px-5 py-3 text-sm">
              {editingId === p.id ? (
                <div className="grid min-w-0 flex-1 grid-cols-2 gap-2">
                  <input value={editingName} onChange={(e) => setEditingName(e.target.value)} className={`${inputCls} col-span-2 min-w-0`} aria-label="Product name" />
                  <input type="number" min="0" step="0.01" value={editingCost} onChange={(e) => setEditingCost(e.target.value)} className={`${inputCls} col-span-2 min-w-0`} aria-label="Product cost" />
                  <button type="button" disabled={pendingAction !== null} onClick={saveEdit} className={primaryBtn}>
                    {pendingAction === "Saving service preset" && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                    {pendingAction ? "Saving…" : "Save"}
                  </button>

                  <button type="button" disabled={pendingAction !== null} onClick={() => setEditingId(null)} className={outlineBtn}>Cancel</button>
                </div>
              ) : (
                <>
                  <span className="min-w-0 break-words font-bold">{p.name}</span>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-muted-foreground">
                      {currency(p.cost)}
                    </span>
                    <button
                      type="button"
                      onClick={() => startEdit(p)}
                      className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground transition-colors hover:text-primary"
                      aria-label={`Edit ${p.name} preset`}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(String(p.id))}
                      disabled={pendingAction !== null}
                      className="p-1.5 text-muted-foreground transition-colors hover:text-negative disabled:cursor-wait disabled:opacity-50"
                      aria-label={`Delete ${p.name} preset`}
                    >
                  {pendingAction === `Removing service preset:${p.id}` ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
                    </button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function BackupSection({ data, onChange }: { data: LedgerData; onChange: () => void | Promise<unknown> }) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [status, setStatus] = useState("")
  const [isImporting, setIsImporting] = useState(false)

  const exportData = () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `ledger-backup-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const importData = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setStatus("Importing…")
    setIsImporting(true)
    try {
      const parsed = JSON.parse(await file.text())
      await apiSend("/api/import", "POST", parsed)
      await onChange()
      setStatus("Import complete.")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Import failed.")
    } finally {
      setIsImporting(false)
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  return (
    <div className="border-2 border-border bg-card p-5">
      <h2 className="font-display text-xl font-black uppercase tracking-tight">Backup</h2>
      <p className="mb-4 mt-1 text-xs uppercase tracking-wider text-muted-foreground">
        Export or restore all your data as JSON.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={outlineBtn} onClick={exportData}>
          <Download className="size-4" aria-hidden="true" />
          Export
        </button>
        <button type="button" disabled={isImporting} className={outlineBtn} onClick={() => fileRef.current?.click()}>
          {isImporting ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Upload className="size-4" aria-hidden="true" />}
          {isImporting ? "Importing…" : "Import"}
        </button>
        <input ref={fileRef} type="file" accept="application/json" onChange={importData} className="hidden" />
        {status && <span className="text-xs uppercase tracking-wider text-muted-foreground">{status}</span>}
      </div>
    </div>
  )
}
