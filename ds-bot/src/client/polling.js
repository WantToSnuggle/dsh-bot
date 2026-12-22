// The client's idle cost, in one place: how often it asks the host for the team, and
// whether the desktop app has to read the OS idle time right now (#1462). Both used to
// run at a fixed cadence while the window sat still — a state request every 1.5 s and an
// idle-time read plus a host call every 2 s — so an idle window kept the renderer
// serialising values over IPC for nothing.

/**
 * The longest wait between two state requests while nothing changes. Kept short because
 * the same poll carries cards and approvals: a window that sits still should not pay 1.5 s
 * for them, but nothing may appear minutes late either.
 */
export const POLL_MAX_MS = 5_000

/**
 * How long to wait before asking the host again.
 * @param {number} base the cadence while something is changing (1.5 s visible, 10 s hidden)
 * @param {number} unchanged how many answers in a row said nothing changed
 * @returns {number} milliseconds to wait
 */
export function pollDelay(base, unchanged) {
  const steps = Math.min(Math.max(unchanged, 0), 8)
  return Math.min(base * 2 ** steps, Math.max(base, POLL_MAX_MS))
}

/**
 * Runs the background roster poll: serializes ticks, backs off while unchanged, resets
 * on visibility wake, aborts an in-flight request when the main view switches Sessions,
 * and stops cleanly on teardown. `pull` receives `{ background: true, signal }`.
 * @returns {{ start: () => void, wake: () => void, stop: () => void, abort: () => void }}
 */
export function createStatePoll({
  pull,
  hidden = () => false,
  list = null,
  shown = null,
  onResult = null,
  onError = null,
  schedule = setTimeout,
  clear = clearTimeout,
} = {}) {
  let stopped = false
  let running = false
  let timer
  let unchanged = 0
  let active = null
  let offList = null
  let lastShown = shown ? shown() : undefined

  const abortActive = () => {
    const control = active
    active = null
    if (control && !control.signal.aborted) control.abort()
  }

  const loop = async () => {
    clear(timer)
    if (running || stopped) return
    running = true
    const control = typeof AbortController === 'function' ? new AbortController() : null
    active = control
    try {
      const changed = await pull({ background: true, signal: control?.signal })
      if (!control?.signal.aborted && changed !== undefined) {
        unchanged = changed ? 0 : unchanged + 1
        onResult?.(changed)
      }
    } catch (error) {
      if (!stopped && !control?.signal.aborted) onError?.(error)
    } finally {
      if (active === control) active = null
      running = false
    }
    if (!stopped) timer = schedule(loop, pollDelay(hidden() ? 10_000 : 1500, unchanged))
  }

  const wake = () => {
    if (hidden()) return
    unchanged = 0
    void loop()
  }

  const onList = () => {
    const next = shown()
    if (next === lastShown) return
    lastShown = next
    abortActive()
  }

  const start = () => {
    if (stopped || offList !== null || running) return
    lastShown = shown ? shown() : undefined
    offList = list?.subscribe?.(onList) ?? (() => {})
    void loop()
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    abortActive()
    clear(timer)
    offList?.()
    offList = null
  }

  return { start, wake, stop, abort: abortActive }
}

/**
 * Whether the desktop app must read the OS idle time now: when any Bot has foreground
 * control (so `userActive` stays fresh before `computerGate` evaluates a foreground call)
 * or is already waiting for the user to step away.
 * @param {{bots?: Record<string, {waitingFor?: string}>}} computer live computer control state
 * @param {{bots?: Record<string, {level?: string}>}} settings roster computer view
 * @returns {boolean}
 */
export function needsIdleSample(computer, settings) {
  return Object.values(computer?.bots ?? {}).some(entry => entry?.waitingFor === 'user-idle')
    || Object.values(settings?.bots ?? {}).some(bot => bot?.level === 'foreground' || bot?.level === 'full')
}
