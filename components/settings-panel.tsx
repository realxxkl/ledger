"use client"

import { useRef, useState } from "react"
import { Plus, Trash2, Download, Upload, LoaderCircle, Check } from "lucide-react"
import type { LedgerData } from "@/lib/types"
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
        <OrderNavigationSection data={data} onChange={onChange} />
      </div>
      <div className="flex flex-col gap-6">
        <PresetsSection data={data} onChange={onChange} />
        <BackupSection data={data} onChange={onChange} />
      </div>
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
      <form onSubmit={save} className="grid grid-cols-3 gap-3 border-b-2 border-border p-5">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Platform" className={`${inputCls} col-span-3`} />
        <input type="number" step="0.01" min="0" value={percent} onChange={(e) => setPercent(e.target.value)} placeholder="Percent %" className={inputCls} />
        <input type="number" step="0.01" min="0" value={flat} onChange={(e) => setFlat(e.target.value)} placeholder="Flat $" className={inputCls} />
        <button type="submit" disabled={pendingAction !== null} className={primaryBtn}>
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
      <form onSubmit={add} className="grid grid-cols-3 gap-3 border-b-2 border-border p-5">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Service name" className={`${inputCls} col-span-2`} />
        <input type="number" step="0.01" min="0" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="Cost (USD)" className={inputCls} />
        <button type="submit" disabled={pendingAction !== null} className={`${primaryBtn} col-span-3 justify-self-start`}>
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
                <div className="grid flex-1 gap-2 sm:grid-cols-[1fr_120px_auto_auto]">
                  <input value={editingName} onChange={(e) => setEditingName(e.target.value)} className={inputCls} aria-label="Product name" />
                  <input type="number" min="0" step="0.01" value={editingCost} onChange={(e) => setEditingCost(e.target.value)} className={inputCls} aria-label="Product cost" />
                  <button type="button" disabled={pendingAction !== null} onClick={saveEdit} className={primaryBtn}>
                    {pendingAction === "Saving service preset" && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                    {pendingAction ? "Saving…" : "Save"}
                  </button>

                  <button type="button" disabled={pendingAction !== null} onClick={() => setEditingId(null)} className={outlineBtn}>Cancel</button>
                </div>
              ) : (
                <>
                  <span className="font-bold">{p.name}</span>
                  <div className="flex items-center gap-2">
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
