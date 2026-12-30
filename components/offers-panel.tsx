"use client"

import { useState } from "react"
import { GameboostOffersPanel } from "@/components/gameboost-offers-panel"
import { PlayerokOffersPanel } from "@/components/playerok-offers-panel"
import { U7buyOffersPanel } from "@/components/u7buy-offers-panel"

export function OffersPanel() {
  const [activePlatform, setActivePlatform] = useState<"playerok" | "u7buy" | "gameboost">("playerok")

  return (
    <section className="border-2 border-border bg-card">
      <div className="flex border-b-2 border-border bg-background/40 px-5 pt-3">
        {(
          [
            { id: "playerok", label: "PlayerOK" },
            { id: "u7buy", label: "U7BUY" },
            { id: "gameboost", label: "GameBoost" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActivePlatform(tab.id)}
            className={`-mb-[2px] border-2 border-b-0 px-4 py-2 text-xs font-black uppercase tracking-wider transition-colors ${
              activePlatform === tab.id
                ? "border-border bg-card text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activePlatform === "u7buy" ? <U7buyOffersPanel /> : activePlatform === "gameboost" ? <GameboostOffersPanel /> : <PlayerokOffersPanel />}
    </section>
  )
}
