export type PlatformFeeRow = {
  key: string
  name: string
  percent: string | number
  flat: string | number
}

export type FeePresetPlatform = "u7buy" | "gameboost" | "playerok"

function normalizeFeeToken(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, "")
}

export function findPlatformFeePreset(
  platform: FeePresetPlatform,
  rows: PlatformFeeRow[],
): { percent: number; flat: number } | null {
  if (!Array.isArray(rows) || rows.length === 0) return null

  const matchRow = rows.find((row) => {
    const keyNorm = normalizeFeeToken(row.key || "")
    const nameNorm = normalizeFeeToken(row.name || "")
    if (platform === "u7buy") {
      return (
        keyNorm === "u7buy" ||
        nameNorm === "u7buy" ||
        keyNorm === "u7" ||
        nameNorm === "u7" ||
        keyNorm.includes("u7buy") ||
        nameNorm.includes("u7buy")
      )
    }
    if (platform === "gameboost") {
      return (
        keyNorm === "gameboost" ||
        nameNorm === "gameboost" ||
        keyNorm === "gb" ||
        nameNorm === "gb" ||
        keyNorm.includes("gameboost") ||
        nameNorm.includes("gameboost")
      )
    }
    return (
      keyNorm === "playerok" ||
      nameNorm === "playerok" ||
      keyNorm === "po" ||
      nameNorm === "po" ||
      keyNorm.includes("playerok") ||
      nameNorm.includes("playerok")
    )
  })

  if (!matchRow) return null
  const percent = Number(matchRow.percent)
  const flat = Number(matchRow.flat)
  return {
    percent: Number.isFinite(percent) && percent > 0 ? percent : 0,
    flat: Number.isFinite(flat) && flat > 0 ? flat : 0,
  }
}

export function calculatePlatformFee(
  amountUsd: number,
  preset: { percent: number; flat: number } | null,
): { feeUsd: number; feePercent: number } {
  if (!preset || !Number.isFinite(amountUsd) || amountUsd <= 0) {
    return { feeUsd: 0, feePercent: preset ? Number(preset.percent.toFixed(2)) : 0 }
  }
  const percent = Math.max(0, Number(preset.percent) || 0)
  const flat = Math.max(0, Number(preset.flat) || 0)
  return {
    feeUsd: Number((amountUsd * (percent / 100) + flat).toFixed(2)),
    feePercent: Number(percent.toFixed(2)),
  }
}

export function resolveOrderPlatformFee(
  platform: FeePresetPlatform,
  amountUsd: number,
  rows: PlatformFeeRow[],
  fallback?: { feeUsd?: number; feePercent?: number },
): { feeUsd: number; feePercent: number } {
  const preset = findPlatformFeePreset(platform, rows)
  if (preset && (preset.percent > 0 || preset.flat > 0)) {
    return calculatePlatformFee(amountUsd, preset)
  }
  const fallbackFee = Number(fallback?.feeUsd ?? 0)
  const fallbackPct = Number(fallback?.feePercent ?? 0)
  return {
    feeUsd: Number.isFinite(fallbackFee) && fallbackFee >= 0 ? Number(fallbackFee.toFixed(2)) : 0,
    feePercent: Number.isFinite(fallbackPct) && fallbackPct >= 0 ? Number(fallbackPct.toFixed(2)) : 0,
  }
}
