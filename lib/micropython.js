import { after, sleep } from './timers.js'

/**
 * MicroPython's raw REPL over an open SerialTransport: stop the running
 * program, soft reset, write files, back to the normal REPL.
 *
 * Only the plain raw REPL (Ctrl-A), which every MicroPython has; raw-paste
 * mode came with 1.14, and the Calliope mini 1.x/2.x runs 1.9.2. A file is
 * written as one `_f.write(b'...')` per chunk, so the board never compiles
 * more than one chunk at a time: the Calliope mini 2 has 9 KB of free RAM
 * and fails with MemoryError on a 2.3 KB block of code.
 *
 * Measured on a Calliope mini 2 (1.9.2): Ctrl-A answers
 * "\r\nraw REPL; CTRL-B to exit\r\n>", code + Ctrl-D answers
 * "OK<stdout>\x04<stderr>\x04>", Ctrl-D alone soft reboots ("soft reboot")
 * without running main.py and stays in the raw REPL.
 */

const RAW_PROMPT = 'raw REPL; CTRL-B to exit\r\n>'

/** The board answered with a Python error (a traceback). */
export class PythonError extends Error {
  constructor(traceback) {
    super(traceback.trim().split(/\r?\n/).pop() || 'Python error')
    this.traceback = traceback
  }
}

/** The board did not answer as MicroPython does. */
export class NoReplError extends Error {}

/** MicroPython answered, but its soft reset (boot.py) took too long. */
export class SlowBootError extends Error {}

export class RawRepl {
  constructor(transport) {
    this.transport = transport
    this.buffer = ''
    this.decoder = new TextDecoder()
    this.wake = null
    this.onData = (bytes) => {
      this.buffer += this.decoder.decode(bytes, { stream: true })
      this.wake?.()
    }
    transport.on('data', this.onData)
  }

  /** Stops listening; the transport stays open. */
  close() {
    this.transport.removeListener('data', this.onData)
    this.wake?.()
  }

  async send(text) {
    await this.transport.write(new TextEncoder().encode(text))
  }

  /** Waits for `marker`, consumes everything up to and including it, returns the text before it. */
  async until(marker, ms) {
    const deadline = Date.now() + ms
    while (true) {
      const at = this.buffer.indexOf(marker)
      if (at >= 0) {
        const before = this.buffer.slice(0, at)
        this.buffer = this.buffer.slice(at + marker.length)
        return before
      }
      const left = deadline - Date.now()
      if (left <= 0) throw new NoReplError(`no ${JSON.stringify(marker)} from the board`)
      await new Promise((resolve) => {
        const cancel = after(left, done)
        function done() {
          cancel()
          resolve()
        }
        this.wake = done
      })
      this.wake = null
    }
  }

  /** Interrupts the running program and enters the raw REPL. */
  async enter() {
    for (let attempt = 0; attempt < 3; attempt++) {
      // two Ctrl-C: the second one also stops a program that caught the first
      await this.send('\r\x03')
      await sleep(100)
      await this.send('\x03')
      await sleep(100)
      this.buffer = ''
      await this.send('\x01')
      try {
        await this.until(RAW_PROMPT, 1000)
        return
      } catch {}
    }
    throw new NoReplError('the board does not answer like MicroPython')
  }

  /**
   * Soft reset in the raw REPL: frees the RAM and ends the old program's
   * threads and timers; main.py does not run, boot.py does. (An Alvik whose
   * boot.py waits for Wi-Fi took 15 s here.)
   */
  async softReset() {
    await this.send('\x04')
    await this.until('soft reboot', 3000)
    try {
      await this.until(RAW_PROMPT, 5000)
    } catch {
      throw new SlowBootError(
        'the board runs MicroPython, but did not come back from its soft reset within 5 s. ' +
          'Does its boot.py wait for something, such as Wi-Fi? A board at a USB station needs no Wi-Fi in boot.py.'
      )
    }
  }

  /** Runs `code` in the raw REPL; returns its output, throws PythonError on a traceback. */
  async exec(code, ms = 5000) {
    await this.send(code + '\x04')
    await this.until('OK', 2000)
    const out = await this.until('\x04', ms)
    const err = await this.until('\x04', ms)
    await this.until('>', 1000)
    if (err) throw new PythonError(err)
    return out
  }

  /** Writes `bytes` to the file `name`, `chunkSize` bytes per exec. */
  async writeFile(name, bytes, chunkSize, onProgress = () => {}) {
    await this.exec(`_f=open(${pyBytes(new TextEncoder().encode(name)).slice(1)},'wb')`)
    try {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        await this.exec(`_f.write(${pyBytes(bytes.subarray(i, i + chunkSize))})`)
        onProgress(Math.min(i + chunkSize, bytes.length))
      }
    } finally {
      await this.exec('_f.close()').catch(() => {})
    }
  }

  /** Back to the normal REPL (Ctrl-B); its banner and ">>> " come as monitor output. */
  async leave() {
    await this.send('\x02')
  }
}

/**
 * A Python bytes literal: printable ASCII as is, everything else as \xNN.
 * (`.slice(1)` turns it into a str literal for ASCII-only text.)
 */
export function pyBytes(bytes) {
  let out = "b'"
  for (const b of bytes) {
    if (b === 0x5c) out += '\\\\'
    else if (b === 0x27) out += "\\'"
    else if (b === 0x0a) out += '\\n'
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b)
    else out += '\\x' + b.toString(16).padStart(2, '0')
  }
  return out + "'"
}
