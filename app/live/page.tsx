import Link from "next/link"
import { LiveBoard } from "@/components/live-board"

export const metadata = { title: "Live logins | The Ledger" }

export default function LivePage() {
  return (
    <main className="min-h-screen bg-background">
      <div className="mx-auto max-w-5xl px-3 py-5 sm:px-6 sm:py-8">
        <div className="mb-5 flex items-center justify-between gap-3">
          <h1 className="font-display text-2xl font-black uppercase tracking-tight sm:text-3xl">Live logins</h1>
          <Link href="/" className="py-2 text-sm font-bold uppercase tracking-wider text-primary underline underline-offset-4">
            Orders
          </Link>
        </div>
        <LiveBoard />
      </div>
    </main>
  )
}
