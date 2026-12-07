/*
 * STK500v1 programmer for Arduino bootloaders (optiboot on the Uno and newer
 * Nanos, ATmegaBOOT on older Nanos), for the browser.
 *
 * Vendored from js-stk500v1 (npm "stk500" 2.0.3),
 * https://github.com/jacobrosenthal/js-stk500v1
 * Copyright (c) 2014 Jacob Rosenthal, MIT License (full text at the end).
 *
 * Changes from 2.0.3:
 * - One ES module; promises instead of the `async` library; Uint8Array
 *   instead of Node's Buffer.
 * - receiveData: `data.slice(index, data.length - index)` -> `data.slice(index)`.
 *   The old slice cut the answer short when junk came before INSYNC, so the
 *   command timed out.
 * - sendCommand listens before it writes, so a fast answer is not missed.
 * - upload/verify: the last byte was dropped when the program was shorter
 *   than one page (`hex.length - 1`).
 * - verifySignature and verify compare what the board sends; before, they
 *   only checked its length.
 * - bootload: the page size sent with SET_DEVICE is computed correctly.
 * - bootload: more sync attempts for the first sync (the bootloader needs a
 *   moment after the reset), then late answers to earlier attempts are
 *   dropped before the next command, as avrdude does.
 * - Progress callback instead of logging; getSignature removed (unused, and
 *   its callback used the wrong `this`).
 * - Timers from timers.js, which keep their pace in a background tab; no
 *   4 ms pause between pages (avrdude has none; in a background tab each
 *   pause took a second).
 * - upload/verify: an error names the page the board stopped at.
 *
 * The stream passed in needs `write(bytes): Promise`, `on('data', fn)` and
 * `removeListener('data', fn)`; see serial-transport.js. It does not reset
 * the board or parse Intel HEX; the caller does.
 */

import { after, sleep } from './timers.js'

const Cmnd_STK_GET_SYNC = 0x30
const Cmnd_STK_SET_DEVICE = 0x42
const Cmnd_STK_ENTER_PROGMODE = 0x50
const Cmnd_STK_LEAVE_PROGMODE = 0x51
const Cmnd_STK_LOAD_ADDRESS = 0x55
const Cmnd_STK_PROG_PAGE = 0x64
const Cmnd_STK_READ_PAGE = 0x74
const Cmnd_STK_READ_SIGN = 0x75
const Sync_CRC_EOP = 0x20
const Resp_STK_OK = 0x10
const Resp_STK_INSYNC = 0x14
const MEMTYPE_FLASH = 0x46 // 'F'

const OK_RESPONSE = Uint8Array.of(Resp_STK_INSYNC, Resp_STK_OK)

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function equal(a, b) {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// Collects one answer: from the first INSYNC byte on, `responseLength` bytes.
function receiveData(stream, timeout, responseLength) {
  return new Promise((resolve, reject) => {
    let buffer = new Uint8Array(0)
    let started = false
    let cancelTimer = () => {}

    const finished = (error) => {
      cancelTimer()
      stream.removeListener('data', onData)
      if (error) reject(error)
      else resolve(buffer)
    }

    const onData = (chunk) => {
      let data = chunk
      if (!started) {
        const index = data.indexOf(Resp_STK_INSYNC)
        if (index === -1) return
        data = data.slice(index)
        started = true
      }
      buffer = concat(buffer, data)
      if (buffer.length > responseLength) {
        finished(new Error(`buffer overflow ${buffer.length} > ${responseLength}`))
      } else if (buffer.length === responseLength) {
        finished()
      }
    }

    if (timeout > 0) {
      cancelTimer = after(timeout, () => finished(new Error(`receiveData timeout after ${timeout}ms`)))
    }
    stream.on('data', onData)
  })
}

async function sendCommand(stream, { cmd, responseData = null, responseLength = 0, timeout = 0 }) {
  if (Array.isArray(cmd)) cmd = Uint8Array.from([...cmd, Sync_CRC_EOP])
  const length = responseLength || (responseData ? responseData.length : 0)

  const answer = receiveData(stream, timeout, length)
  try {
    await stream.write(cmd)
  } catch (error) {
    answer.catch(() => {}) // ends with its timeout
    throw new Error(`Sending ${toHex(cmd)}: ${error.message}`)
  }

  let data
  try {
    data = await answer
  } catch (error) {
    throw new Error(`Sending ${toHex(cmd)}: ${error.message}`)
  }
  if (responseData && !equal(data, responseData)) {
    throw new Error(`${toHex(cmd)} response mismatch: ${toHex(data)}, ${toHex(responseData)}`)
  }
  return data
}

/** Thrown when the board answers with another chip's signature. */
export class SignatureError extends Error {
  constructor(expected, actual) {
    super(`signature mismatch: expected ${toHex(expected)}, got ${toHex(actual)}`)
    this.expected = expected
    this.actual = actual
  }
}

/** Thrown when the flash read back differs from what was written. */
export class VerifyError extends Error {}

export class Stk500 {
  async sync(stream, attempts, timeout) {
    for (let tries = 1; ; tries++) {
      try {
        return await sendCommand(stream, { cmd: [Cmnd_STK_GET_SYNC], responseData: OK_RESPONSE, timeout })
      } catch (error) {
        if (tries >= attempts) throw error
      }
    }
  }

  async verifySignature(stream, signature, timeout) {
    const expected = Uint8Array.from(signature)
    const data = await sendCommand(stream, {
      cmd: [Cmnd_STK_READ_SIGN],
      responseLength: expected.length + 2,
      timeout,
    })
    const actual = data.slice(1, -1)
    if (data[data.length - 1] !== Resp_STK_OK || !equal(actual, expected)) {
      throw new SignatureError(expected, actual)
    }
  }

  async setOptions(stream, options, timeout) {
    const o = (name) => options[name] || 0
    await sendCommand(stream, {
      cmd: [
        Cmnd_STK_SET_DEVICE,
        o('devicecode'),
        o('revision'),
        o('progtype'),
        o('parmode'),
        o('polling'),
        o('selftimed'),
        o('lockbytes'),
        o('fusebytes'),
        o('flashpollval1'),
        o('flashpollval2'),
        o('eeprompollval1'),
        o('eeprompollval2'),
        o('pagesizehigh'),
        o('pagesizelow'),
        o('eepromsizehigh'),
        o('eepromsizelow'),
        o('flashsize4'),
        o('flashsize3'),
        o('flashsize2'),
        o('flashsize1'),
      ],
      responseData: OK_RESPONSE,
      timeout,
    })
  }

  async enterProgrammingMode(stream, timeout) {
    await sendCommand(stream, { cmd: [Cmnd_STK_ENTER_PROGMODE], responseData: OK_RESPONSE, timeout })
  }

  async exitProgrammingMode(stream, timeout) {
    await sendCommand(stream, { cmd: [Cmnd_STK_LEAVE_PROGMODE], responseData: OK_RESPONSE, timeout })
  }

  // `useaddr` is a word address (bytes / 2)
  async loadAddress(stream, useaddr, timeout) {
    await sendCommand(stream, {
      cmd: [Cmnd_STK_LOAD_ADDRESS, useaddr & 0xff, (useaddr >> 8) & 0xff],
      responseData: OK_RESPONSE,
      timeout,
    })
  }

  async loadPage(stream, writeBytes, timeout) {
    const cmd = concat(
      Uint8Array.of(Cmnd_STK_PROG_PAGE, (writeBytes.length >> 8) & 0xff, writeBytes.length & 0xff, MEMTYPE_FLASH),
      writeBytes,
      Uint8Array.of(Sync_CRC_EOP)
    )
    await sendCommand(stream, { cmd, responseData: OK_RESPONSE, timeout })
  }

  async verifyPage(stream, expectedBytes, timeout) {
    const size = expectedBytes.length
    const data = await sendCommand(stream, {
      cmd: [Cmnd_STK_READ_PAGE, (size >> 8) & 0xff, size & 0xff, MEMTYPE_FLASH],
      responseLength: size + 2,
      timeout,
    })
    if (data[data.length - 1] !== Resp_STK_OK || !equal(data.slice(1, -1), expectedBytes)) {
      throw new VerifyError('the flash read back differs from what was written')
    }
  }

  // Calls `fn(stream, pageaddr, bytes)` for each page of `hex`
  async eachPage(hex, pageSize, fn) {
    const pages = Math.ceil(hex.length / pageSize)
    for (let pageaddr = 0; pageaddr < hex.length; ) {
      const bytes = hex.slice(pageaddr, Math.min(pageaddr + pageSize, hex.length))
      try {
        await fn(pageaddr, bytes)
      } catch (error) {
        // which page the board stopped at; same error object, so callers still tell the kinds apart
        error.message += ` (page ${pageaddr / pageSize + 1} of ${pages}, at 0x${pageaddr.toString(16)})`
        throw error
      }
      pageaddr += bytes.length
    }
  }

  async upload(stream, hex, pageSize, timeout, onPage = () => {}) {
    await this.eachPage(hex, pageSize, async (pageaddr, bytes) => {
      await this.loadAddress(stream, pageaddr >> 1, timeout)
      await this.loadPage(stream, bytes, timeout)
      onPage(pageaddr + bytes.length)
    })
  }

  async verify(stream, hex, pageSize, timeout, onPage = () => {}) {
    await this.eachPage(hex, pageSize, async (pageaddr, bytes) => {
      await this.loadAddress(stream, pageaddr >> 1, timeout)
      await this.verifyPage(stream, bytes, timeout)
      onPage(pageaddr + bytes.length)
    })
  }

  /**
   * Writes `hex` (the program as bytes from address 0) and reads it back.
   * opt: { signature, pageSize, timeout, syncAttempts? }
   * onProgress({ phase: 'write' | 'verify', done, total }) in bytes.
   */
  async bootload(stream, hex, opt, onProgress = () => {}) {
    const { timeout, pageSize } = opt
    // the first sync waits for the bootloader to start after the reset
    await this.sync(stream, opt.syncAttempts || 10, timeout)
    // two more, like avrdude
    await this.sync(stream, 3, timeout)
    await this.sync(stream, 3, timeout)
    // answers to timed-out attempts may still arrive: let them pass unread
    await sleep(50)

    await this.verifySignature(stream, opt.signature, timeout)
    await this.setOptions(stream, { pagesizehigh: (pageSize >> 8) & 0xff, pagesizelow: pageSize & 0xff }, timeout)
    await this.enterProgrammingMode(stream, timeout)
    const total = hex.length
    await this.upload(stream, hex, pageSize, timeout, (done) => onProgress({ phase: 'write', done, total }))
    await this.verify(stream, hex, pageSize, timeout, (done) => onProgress({ phase: 'verify', done, total }))
    await this.exitProgrammingMode(stream, timeout)
  }
}

/*
 * The MIT License (MIT)
 *
 * Copyright (c) 2014 Jacob Rosenthal
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
