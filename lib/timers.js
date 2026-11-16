/**
 * setTimeout that keeps its pace in a background tab. Chrome slows the
 * timers of a hidden tab to once a second (later even less often); the
 * station tab is usually in the background, which made flashing take
 * ~30 s instead of ~2 s and the compile result arrive late. A worker's
 * timers aren't slowed, so the waits run there.
 */

let worker = null
let nextId = 0
const callbacks = new Map()

try {
  worker = new Worker(new URL('./timer-worker.js', import.meta.url))
  worker.onmessage = ({ data: id }) => {
    const fn = callbacks.get(id)
    callbacks.delete(id)
    fn?.()
  }
  worker.onerror = () => {
    // fall back to the page's timers; pending ones fire now rather than never
    worker = null
    for (const fn of callbacks.values()) setTimeout(fn)
    callbacks.clear()
  }
} catch {
  worker = null
}

/** Calls `fn` after `ms`; returns a function that cancels it. */
export function after(ms, fn) {
  if (!worker) {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  }
  const id = nextId++
  callbacks.set(id, fn)
  worker.postMessage({ id, ms })
  return () => {
    if (callbacks.delete(id)) worker?.postMessage({ id, cancel: true })
  }
}

export function sleep(ms) {
  return new Promise((resolve) => after(ms, resolve))
}
