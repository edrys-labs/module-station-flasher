/*
 * AVR109 programmer for Caterina, the bootloader of ATmega32U4 boards with
 * native USB (Adafruit Circuit Playground Classic; avrdude's "avr109"
 * programmer), for the browser.
 *
 * Written for this module after Atmel's AVR109 application note and
 * Caterina.c (Arduino's and Adafruit's 32U4 bootloader). Same stream interface
 * as stk500.js. The caller puts the board into its bootloader (1200-baud
 * touch, then the bootloader's own USB port) and parses the Intel HEX.
 *
 * Commands: s (signature, last byte first), A <word address hi lo>,
 * B <size hi lo> F <bytes> (Caterina erases the page before writing it, so no
 * chip erase), g <size hi lo> F (read back), E (start the program). Every
 * command but s and g answers with a carriage return.
 */

import { after } from './timers.js'
import { SignatureError, VerifyError, toHex } from './stk500.js'

const CR = 0x0d

// Sends `bytes` and collects `length` answer bytes; a late answer to an
// earlier command can't come, as every command waits for its own.
function command(stream, bytes, length, timeout) {
  return new Promise((resolve, reject) => {
    const buffer = []
    const finished = (error) => {
      cancelTimer()
      stream.removeListener('data', onData)
      if (error) reject(error)
      else resolve(Uint8Array.from(buffer.slice(0, length)))
    }
    const onData = (chunk) => {
      buffer.push(...chunk)
      if (buffer.length >= length) finished()
    }
    const cancelTimer = after(timeout, () =>
      finished(new Error(`command ${String.fromCharCode(bytes[0])}: receiveData timeout after ${timeout}ms`))
    )
    stream.on('data', onData)
    stream.write(Uint8Array.from(bytes)).catch((error) => finished(new Error(`Sending ${String.fromCharCode(bytes[0])}: ${error.message}`)))
  })
}

async function ok(stream, bytes, timeout) {
  const [reply] = await command(stream, bytes, 1, timeout)
  if (reply !== CR) throw new Error(`command ${String.fromCharCode(bytes[0])} failed: ${toHex([reply])}`)
}

export class Avr109 {
  /**
   * Writes `hex` (the program as bytes from address 0, even length), reads it
   * back, then starts it. opt: { signature, pageSize, timeout }.
   * onProgress({ phase: 'write' | 'verify', done, total }) in bytes.
   */
  async bootload(stream, hex, opt, onProgress = () => {}) {
    const { timeout, pageSize } = opt
    const actual = (await command(stream, [0x73], 3, timeout)).reverse()
    const want = Uint8Array.from(opt.signature)
    if (actual.some((b, i) => b !== want[i])) throw new SignatureError(want, actual)

    const total = hex.length
    const pages = Math.ceil(total / pageSize)
    for (const phase of ['write', 'verify']) {
      for (let at = 0; at < total; at += pageSize) {
        const bytes = hex.subarray(at, Math.min(at + pageSize, total))
        const size = [bytes.length >> 8, bytes.length & 0xff]
        try {
          await ok(stream, [0x41, (at >> 9) & 0xff, (at >> 1) & 0xff], timeout)
          if (phase === 'write') await ok(stream, [0x42, ...size, 0x46, ...bytes], timeout)
          else {
            const back = await command(stream, [0x67, ...size, 0x46], bytes.length, timeout)
            if (back.some((b, i) => b !== bytes[i])) throw new VerifyError('the flash read back differs from what was written')
          }
        } catch (error) {
          // which page the board stopped at; same error object, so callers still tell the kinds apart
          error.message += ` (page ${at / pageSize + 1} of ${pages}, at 0x${at.toString(16)})`
          throw error
        }
        onProgress({ phase, done: at + bytes.length, total })
      }
    }
    await ok(stream, [0x45], timeout)
  }
}
