/**
 * setTimeout that keeps its pace in a background tab. Chrome slows the
 * timers of a hidden tab to once a second (later even less often); the
 * station tab is usually in the background, which made flashing take
 * ~40 s instead of ~2 s and the compile result arrive late. A worker's
 * timers aren't slowed, so the worker keeps time and the callbacks run
 * here when its (unthrottled) messages arrive.
 *
 * The same approach as edrys-Lite's src/ts/WorkerTimers.ts, which does this
 * for the app page; a module's iframe has its own timers, so it needs its
 * own. Unlike WorkerTimers it doesn't replace the global setTimeout: only
 * the waits that matter use it.
 */

const WORKER_SRC = `
const timers = new Map()
onmessage = ({ data: { op, id, ms } }) => {
  if (op === 'clear') {
    clearTimeout(timers.get(id))
    timers.delete(id)
  } else {
    timers.set(id, setTimeout(() => { timers.delete(id); postMessage(id) }, ms))
  }
}
`

function createWorker() {
  const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }))
  try {
    return new Worker(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

let worker = null
try {
  worker = createWorker()
} catch {
  worker = null // no worker: the page's timers
}

let nextId = 0
const pending = new Map() // id -> { fn, ms }
// After the worker failed: id -> the page timer that took over
const moved = new Map()

if (worker) {
  worker.onmessage = ({ data: id }) => {
    const timer = pending.get(id)
    if (!timer) return
    pending.delete(id)
    timer.fn()
  }
  // A worker that fails (e.g. blocked by a CSP) never fires: hand what is
  // still pending to the page's timers, with its full delay, so a timeout
  // doesn't fire early.
  worker.onerror = () => {
    worker.onmessage = worker.onerror = null
    worker.terminate()
    worker = null
    for (const [id, { fn, ms }] of pending) {
      moved.set(
        id,
        setTimeout(() => {
          moved.delete(id)
          fn()
        }, ms)
      )
    }
    pending.clear()
  }
}

/** Calls `fn` after `ms`; returns a function that cancels it. */
export function after(ms, fn) {
  ms = Math.max(0, Number(ms) || 0)
  if (!worker) {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  }
  const id = nextId++
  pending.set(id, { fn, ms })
  worker.postMessage({ op: 'timeout', id, ms })
  return () => {
    if (pending.delete(id)) worker?.postMessage({ op: 'clear', id })
    else if (moved.has(id)) {
      clearTimeout(moved.get(id))
      moved.delete(id)
    }
  }
}

export function sleep(ms) {
  return new Promise((resolve) => after(ms, resolve))
}
