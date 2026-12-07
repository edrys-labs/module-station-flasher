/*
 * STK500v2 programmer for the Arduino Mega 2560's bootloader (stk500boot,
 * avrdude's "wiring" programmer), for the browser.
 *
 * Written for this module after Atmel's AVR068 (STK500 communication
 * protocol) and what avrdude's stk500v2.c sends to this bootloader. The
 * parameter bytes of ENTER_PROGMODE_ISP and PROGRAM_FLASH_ISP are those of
 * js-stk500 by Pinoccio (npm "stk500-v2" 1.0.4, MIT License, notice at the
 * end); that package itself was unfinished (no verify, no bootload) and is
 * not used.
 *
 * Same stream interface as stk500.js: `write(bytes): Promise`,
 * `on('data', fn)`, `removeListener('data', fn)`. It does not reset the
 * board or parse Intel HEX; the caller does.
 *
 * Message: 1B <seq> <size hi> <size lo> 0E <body> <checksum: XOR of all>.
 * The answer echoes the sequence number; its body starts with the command
 * and a status byte (00 = ok).
 */

import { after, sleep } from './timers.js'
import { SignatureError, VerifyError, toHex } from './stk500.js'

const MESSAGE_START = 0x1b
const TOKEN = 0x0e
const CMD_SIGN_ON = 0x01
const CMD_LOAD_ADDRESS = 0x06
const CMD_ENTER_PROGMODE_ISP = 0x10
const CMD_LEAVE_PROGMODE_ISP = 0x11
const CMD_PROGRAM_FLASH_ISP = 0x13
const CMD_READ_FLASH_ISP = 0x14
const CMD_SPI_MULTI = 0x1d
const STATUS_CMD_OK = 0x00

function checksum(bytes) {
  return bytes.reduce((sum, b) => sum ^ b, 0)
}

// Collects the answer with sequence number `seq`. Bytes before the start of
// a message, and answers with another sequence number (to an attempt that
// timed out), are skipped.
function receiveMessage(stream, seq, timeout) {
  return new Promise((resolve, reject) => {
    let buffer = []
    const finished = (error, body) => {
      cancelTimer()
      stream.removeListener('data', onData)
      if (error) reject(error)
      else resolve(body)
    }
    const onData = (chunk) => {
      buffer.push(...chunk)
      while (buffer.length) {
        const start = buffer.indexOf(MESSAGE_START)
        if (start === -1) {
          buffer = []
          return
        }
        if (start > 0) buffer = buffer.slice(start)
        if (buffer.length < 5) return
        if (buffer[4] !== TOKEN) {
          buffer = buffer.slice(1) // not a message start after all
          continue
        }
        const size = (buffer[2] << 8) | buffer[3]
        const total = 5 + size + 1
        if (buffer.length < total) return
        const message = buffer.slice(0, total)
        buffer = buffer.slice(total)
        if (checksum(message) !== 0) return finished(new Error('answer with a wrong checksum'))
        if (message[1] !== seq) continue // a late answer to an earlier attempt
        return finished(null, Uint8Array.from(message.slice(5, 5 + size)))
      }
    }
    const cancelTimer = after(timeout, () => finished(new Error(`receiveData timeout after ${timeout}ms`)))
    stream.on('data', onData)
  })
}

export class Stk500v2 {
  constructor() {
    this.seq = 0
  }

  async command(stream, body, timeout) {
    this.seq = (this.seq + 1) & 0xff
    const seq = this.seq
    const head = [MESSAGE_START, seq, (body.length >> 8) & 0xff, body.length & 0xff, TOKEN, ...body]
    const message = Uint8Array.from([...head, checksum(head)])

    const answer = receiveMessage(stream, seq, timeout)
    try {
      await stream.write(message)
    } catch (error) {
      answer.catch(() => {})
      throw new Error(`Sending ${toHex(body.slice(0, 1))}: ${error.message}`)
    }
    let reply
    try {
      reply = await answer
    } catch (error) {
      throw new Error(`Sending ${toHex(body.slice(0, 1))}: ${error.message}`)
    }
    if (reply[0] !== body[0] || reply[1] !== STATUS_CMD_OK) {
      throw new Error(`command ${toHex(body.slice(0, 1))} failed: ${toHex(reply.slice(0, 2))}`)
    }
    return reply
  }

  async signOn(stream, attempts, timeout) {
    for (let tries = 1; ; tries++) {
      try {
        return await this.command(stream, [CMD_SIGN_ON], timeout)
      } catch (error) {
        if (tries >= attempts) throw error
      }
    }
  }

  async readSignature(stream, timeout) {
    const signature = []
    for (let i = 0; i < 3; i++) {
      // SPI "read signature byte" 30 00 <i> 00; the byte comes back fourth
      const reply = await this.command(stream, [CMD_SPI_MULTI, 4, 4, 0, 0x30, 0x00, i, 0x00], timeout)
      signature.push(reply[5])
    }
    return Uint8Array.from(signature)
  }

  async verifySignature(stream, expected, timeout) {
    const actual = await this.readSignature(stream, timeout)
    const want = Uint8Array.from(expected)
    if (actual.length !== want.length || actual.some((b, i) => b !== want[i])) throw new SignatureError(want, actual)
  }

  async enterProgrammingMode(stream, timeout) {
    // timeout, stabDelay, cmdexeDelay, synchLoops, byteDelay, pollValue, pollIndex, AC 53 00 00
    await this.command(stream, [CMD_ENTER_PROGMODE_ISP, 0xc8, 0x64, 0x19, 0x20, 0x00, 0x53, 0x03, 0xac, 0x53, 0x00, 0x00], timeout)
  }

  async exitProgrammingMode(stream, timeout) {
    await this.command(stream, [CMD_LEAVE_PROGMODE_ISP, 0x01, 0x01], timeout)
  }

  // `wordAddress` = bytes / 2; bit 31 asks for extended addressing, which
  // chips with more than 64K words (the ATmega2560) need above 128 KB
  async loadAddress(stream, wordAddress, extended, timeout) {
    await this.command(
      stream,
      [
        CMD_LOAD_ADDRESS,
        ((wordAddress >>> 24) & 0xff) | (extended ? 0x80 : 0),
        (wordAddress >>> 16) & 0xff,
        (wordAddress >>> 8) & 0xff,
        wordAddress & 0xff,
      ],
      timeout
    )
  }

  async programPage(stream, bytes, timeout) {
    // mode C1: paged, write page, ready/busy polling; then the SPI commands
    // load page 40, write page 4C, read 20, poll values 00 00
    await this.command(
      stream,
      [CMD_PROGRAM_FLASH_ISP, (bytes.length >> 8) & 0xff, bytes.length & 0xff, 0xc1, 0x0a, 0x40, 0x4c, 0x20, 0x00, 0x00, ...bytes],
      timeout
    )
  }

  async verifyPage(stream, expected, timeout) {
    const reply = await this.command(stream, [CMD_READ_FLASH_ISP, (expected.length >> 8) & 0xff, expected.length & 0xff, 0x20], timeout)
    const data = reply.slice(2, 2 + expected.length)
    if (reply[reply.length - 1] !== STATUS_CMD_OK || data.length !== expected.length || data.some((b, i) => b !== expected[i])) {
      throw new VerifyError('the flash read back differs from what was written')
    }
  }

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

  /**
   * Writes `hex` (the program as bytes from address 0) and reads it back.
   * opt: { signature, pageSize, timeout, extendedAddress?, syncAttempts? }
   * onProgress({ phase: 'write' | 'verify', done, total }) in bytes.
   */
  async bootload(stream, hex, opt, onProgress = () => {}) {
    const { timeout, pageSize } = opt
    const extended = !!opt.extendedAddress
    // the bootloader needs a moment after the reset; sign-on answers fast
    await this.signOn(stream, opt.syncAttempts || 10, 200)
    await sleep(50)

    await this.verifySignature(stream, opt.signature, timeout)
    await this.enterProgrammingMode(stream, timeout)
    const total = hex.length
    await this.eachPage(hex, pageSize, async (pageaddr, bytes) => {
      await this.loadAddress(stream, pageaddr >> 1, extended, timeout)
      await this.programPage(stream, bytes, timeout)
      onProgress({ phase: 'write', done: pageaddr + bytes.length, total })
    })
    await this.eachPage(hex, pageSize, async (pageaddr, bytes) => {
      await this.loadAddress(stream, pageaddr >> 1, extended, timeout)
      await this.verifyPage(stream, bytes, timeout)
      onProgress({ phase: 'verify', done: pageaddr + bytes.length, total })
    })
    await this.exitProgrammingMode(stream, timeout)
  }
}

/*
 * js-stk500 (npm "stk500-v2"):
 *
 * The MIT License (MIT)
 *
 * Copyright (c) 2014 Pinoccio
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
