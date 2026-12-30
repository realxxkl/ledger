// One shared ping for the whole page, however many orders it shows. It tells the phone to listen
// closely, and rests after a while without mouse or keyboard so the phone's battery does too.
const REST_AFTER_MS = 90_000
let users = 0
let timer: ReturnType<typeof setInterval> | undefined
let lastActive = 0

export const resting = () => document.visibilityState !== "visible" || Date.now() - lastActive >= REST_AFTER_MS
const ping = () => {
  if (!resting()) void fetch("/api/live/phone?ready=1").catch(() => undefined)
}
const wake = () => {
  const rested = Date.now() - lastActive >= REST_AFTER_MS
  lastActive = Date.now()
  if (rested) ping()
}
const EVENTS = ["pointermove", "pointerdown", "keydown", "focus"] as const

/** For an effect: keeps the phone ready while this part of the page is shown. */
export function keepPhoneListening() {
  users += 1
  if (users === 1) {
    lastActive = Date.now()
    ping()
    timer = setInterval(ping, 5000)
    for (const name of EVENTS) window.addEventListener(name, wake, { passive: true })
  }
  return () => {
    users -= 1
    if (users > 0) return
    clearInterval(timer)
    for (const name of EVENTS) window.removeEventListener(name, wake)
  }
}
