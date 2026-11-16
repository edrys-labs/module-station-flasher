/**
 * An open Web Serial port as the small stream interface stk500.js uses
 * (`write(bytes)`, `on('data', fn)`, `removeListener('data', fn)`), also
 * used for the serial monitor. Chunks that arrive while nobody listens are
 * dropped.
 */
export class SerialTransport {
  constructor(port, { onError = () => {} } = {}) {
    this.port = port
    this.onError = onError
    this.listeners = new Set()
    this.reader = null
    this.writer = port.writable.getWriter()
    this.closed = false
    this.reading = this.readLoop()
  }

  on(event, fn) {
    if (event === 'data') this.listeners.add(fn)
  }

  removeListener(event, fn) {
    if (event === 'data') this.listeners.delete(fn)
  }

  async write(bytes) {
    await this.writer.write(bytes)
  }

  async readLoop() {
    // A read error (wrong baud, the board resetting) ends only the current
    // stream; port.readable is replaced, so keep reading until the port is
    // closed or gone.
    while (!this.closed && this.port.readable) {
      this.reader = this.port.readable.getReader()
      try {
        while (true) {
          const { value, done } = await this.reader.read()
          if (done) break
          if (value?.length) for (const fn of [...this.listeners]) fn(value)
        }
      } catch (error) {
        if (!this.closed) this.onError(error)
      } finally {
        this.reader.releaseLock()
        this.reader = null
      }
    }
  }

  /** Stops reading and writing, so the port can be closed. */
  async close() {
    if (this.closed) return
    this.closed = true
    this.listeners.clear()
    try {
      await this.reader?.cancel()
    } catch {}
    await this.reading
    try {
      this.writer.releaseLock()
    } catch {}
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Resets an Arduino with an auto-reset circuit into its bootloader: DTR/RTS
 * low, then high again; the falling edge on the reset pin restarts the chip.
 * Same timing as avrdude's "arduino" programmer.
 */
export async function resetIntoBootloader(port) {
  await port.setSignals({ dataTerminalReady: false, requestToSend: false })
  await sleep(250)
  await port.setSignals({ dataTerminalReady: true, requestToSend: true })
  await sleep(50)
}
