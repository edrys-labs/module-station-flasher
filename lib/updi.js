/*
 * UPDI programmer for boards whose embedded debugger (mEDBG, EDBG) speaks
 * Atmel's JTAGICE3 protocol inside CMSIS-DAP vendor commands over USB HID:
 * the Arduino UNO WiFi Rev2 (ATmega4809), as avrdude's "xplainedmini_updi".
 *
 * Written for this module after avrdude's jtag3.c and jtag3_private.h
 * (GPL-2.0-or-later; commands, parameters and the UPDI device descriptor) and
 * Atmel's AVR067/EDBG protocol notes. One difference: when the debugger has
 * no answer yet, avrdude 8 gives up ("no response available"); this asks again.
 *
 * transfer(report): sends one 64-byte HID report, resolves to the 64-byte
 * answer (WebHID in the browser, /dev/hidraw in a test).
 *
 * Frame: 0E 00 <seq lo hi> <scope> <command> …; answer: 0E <seq lo hi> <scope>
 * <status> …, status 0x80 ok, 0x84 data, 0xA0 failed (+ reason).
 */

import { after, sleep } from './timers.js'
import { SignatureError, VerifyError, toHex } from './stk500.js'

const REPORT = 64
const AVR_CMD = 0x80 // CMSIS-DAP vendor command: a fragment of a frame
const AVR_RSP = 0x81 // CMSIS-DAP vendor command: a fragment of the answer
const TOKEN = 0x0e
const SCOPE_GENERAL = 0x01
const SCOPE_AVR = 0x12
const SET_PARAMETER = 0x01
const SIGN_ON = 0x10
const SIGN_OFF = 0x11
const ENTER_PROGMODE = 0x15
const LEAVE_PROGMODE = 0x16
const ERASE_MEMORY = 0x20
const READ_MEMORY = 0x21
const WRITE_MEMORY = 0x23
const MTYPE_FLASH_PAGE = 0xb0
const MTYPE_FUSE_BITS = 0xb2
const MTYPE_SIGN_JTAG = 0xb4

const u16 = (n) => [n & 0xff, (n >> 8) & 0xff]
const u32 = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]

/**
 * avrdude's struct updi_device_desc for a part (avrdude.conf values), 48 bytes.
 * chip: { flashBase, flashSize, pageSize, eepromBase, eepromSize, eepromPage,
 * userBase, userSize, signatureBase, fusesBase, fusesSize, lockBase, signature }
 */
function deviceDescriptor(c) {
  return Uint8Array.from([
    ...u16(c.flashBase), c.pageSize, c.eepromPage, ...u16(0x1000), ...u16(0x0f80), // NVM and OCD base
    ...u16(4500), ...u16(2700), ...u16(2200), ...u16(1500), ...u16(750), // voltages per clock, UPDI pin fmax
    ...u32(c.flashSize), ...u16(c.eepromSize), ...u16(c.userSize), c.fusesSize,
    5, 0xff, 0x00, 0xff, 0x00, // SYSCFG0 offset, write and erase masks (unchanged)
    ...u16(c.eepromBase), ...u16(c.userBase), ...u16(c.signatureBase), ...u16(c.fusesBase), ...u16(c.lockBase),
    c.signature[1], c.signature[2],
    c.flashBase >> 16, c.pageSize >> 8, 0, 1, // 16-bit addressing; high-voltage UPDI variant 1 (megaAVR 0)
  ])
}

export class Updi {
  constructor(transfer) {
    this.transfer = transfer
    this.seq = 0
  }

  // one frame out, its answer back; `timeout` for the debugger's (and chip's) work
  async command(body, timeout = 1000) {
    const frame = [TOKEN, 0, ...u16(this.seq), ...body]
    const parts = Math.ceil(frame.length / (REPORT - 4))
    for (let i = 0; i < parts; i++) {
      const chunk = frame.slice(i * (REPORT - 4), (i + 1) * (REPORT - 4))
      const report = new Uint8Array(REPORT)
      report.set([AVR_CMD, ((i + 1) << 4) | parts, chunk.length >> 8, chunk.length & 0xff, ...chunk])
      const ack = await this.transfer(report)
      if (ack[0] !== AVR_CMD) throw new Error(`debugger refused command ${toHex(body.slice(0, 2))}`)
    }

    const answer = []
    const deadline = Date.now() + timeout
    for (let got = 0, total = 1; got < total; ) {
      const r = await this.transfer(Uint8Array.of(AVR_RSP, ...new Uint8Array(REPORT - 1)))
      if (r[0] !== AVR_RSP) throw new Error(`unexpected answer ${toHex(r.slice(0, 2))} from the debugger`)
      if (r[1] === 0) {
        // nothing yet: the debugger is still busy
        if (Date.now() > deadline) throw new Error(`no answer from the debugger after ${timeout}ms (timeout)`)
        await sleep(2)
        continue
      }
      if (r[1] >> 4 !== got + 1) throw new Error(`answer fragment ${r[1] >> 4}, expected ${got + 1}`)
      total = r[1] & 0x0f
      answer.push(...r.slice(4, 4 + ((r[2] << 8) | r[3])))
      got++
    }
    const seq = this.seq
    this.seq = (this.seq + 1) & 0xffff
    if (answer[0] !== TOKEN || (answer[1] | (answer[2] << 8)) !== seq) throw new Error('answer to another command')
    const reply = Uint8Array.from(answer.slice(3))
    if ((reply[1] & 0xe0) !== 0x80) {
      const why = { 0x10: 'debugWIRE', 0x1b: 'UPDI', 0x20: 'no answer from the chip', 0x22: 'no target power', 0x32: 'wrong mode', 0x44: 'chip is locked' }
      throw new Error(`command ${toHex(body.slice(0, 2))} failed: ${why[reply[3]] || toHex(reply.slice(3, 4))}`)
    }
    return reply
  }

  setParameter(section, parameter, value) {
    return this.command([SCOPE_AVR, SET_PARAMETER, 0, section, parameter, value.length, ...value])
  }

  async readMemory(type, address, length, timeout) {
    const reply = await this.command([SCOPE_AVR, READ_MEMORY, 0, type, ...u32(address), ...u32(length)], timeout)
    // 12 84 00 <data> <status>
    return reply.slice(3, 3 + length)
  }

  writeMemory(type, address, bytes, timeout) {
    return this.command([SCOPE_AVR, WRITE_MEMORY, 0, type, ...u32(address), ...u32(bytes.length), 0, ...bytes], timeout)
  }

  /** Signs on, describes the chip and enters programming mode (the chip stops). */
  async open(chip) {
    await this.command([SCOPE_GENERAL, SIGN_ON, 0])
    await this.setParameter(0, 0x00, [5]) // architecture: UPDI
    await this.setParameter(0, 0x01, [1]) // session: programming
    await this.setParameter(1, 0x00, [8]) // connection: UPDI
    await this.setParameter(2, 0x00, deviceDescriptor(chip))
    await this.command([SCOPE_AVR, SIGN_ON, 0, 0])
    await this.command([SCOPE_AVR, ENTER_PROGMODE, 0])
  }

  /** Leaves programming mode (the chip runs its program) and signs off. */
  async close() {
    try {
      await this.command([SCOPE_AVR, LEAVE_PROGMODE, 0])
    } finally {
      await this.command([SCOPE_AVR, SIGN_OFF, 0]).catch(() => {})
      await this.command([SCOPE_GENERAL, SIGN_OFF, 0, 0]).catch(() => {})
    }
  }

  readSignature(chip) {
    return this.readMemory(MTYPE_SIGN_JTAG, chip.signatureBase, 3)
  }

  /**
   * As the Arduino IDE uploads to the UNO WiFi Rev2 (avrdude: chip erase, the
   * sketch, the bootloader below it, the fuses): erases the chip, writes the
   * pages of `program` (bytes from address 0; pages that are all 0xff stay
   * erased) and the first `keep` bytes the flash had before (the board's
   * bootloader, where the program has none), reads them back, sets the fuses
   * ({address: value}) that differ in the bits chip.fuseMasks names, starts
   * the program. onProgress({ phase: 'write' | 'verify', done, total }) in bytes.
   */
  async bootload(program, chip, { fuses = {}, keep = 0 } = {}, onProgress = () => {}) {
    await this.open(chip)
    try {
      const actual = await this.readSignature(chip)
      const want = Uint8Array.from(chip.signature)
      if (actual.some((b, i) => b !== want[i])) throw new SignatureError(want, actual)

      const { pageSize } = chip
      const image = new Uint8Array(Math.max(program.length, keep)).fill(0xff)
      for (let at = 0; at < keep; at += pageSize) image.set(await this.readMemory(MTYPE_FLASH_PAGE, at, pageSize), at)
      program.forEach((b, i) => {
        if (b !== 0xff || i >= keep) image[i] = b
      })
      await this.command([SCOPE_AVR, ERASE_MEMORY, 0, 0, 0, 0, 0, 0], 5000)

      const pages = []
      for (let at = 0; at < image.length; at += pageSize) {
        const page = new Uint8Array(pageSize).fill(0xff)
        page.set(image.subarray(at, at + pageSize))
        if (page.some((b) => b !== 0xff)) pages.push([at, page])
      }
      const total = pages.length * pageSize
      for (const phase of ['write', 'verify']) {
        let done = 0
        for (const [at, page] of pages) {
          try {
            if (phase === 'write') await this.writeMemory(MTYPE_FLASH_PAGE, at, page)
            else {
              const back = await this.readMemory(MTYPE_FLASH_PAGE, at, pageSize)
              if (back.some((b, i) => b !== page[i])) throw new VerifyError('the flash read back differs from what was written')
            }
          } catch (error) {
            error.message += ` (page at 0x${at.toString(16)})`
            throw error
          }
          onProgress({ phase, done: (done += pageSize), total })
        }
      }
      for (const [address, value] of Object.entries(fuses).map(([a, v]) => [Number(a), v])) {
        // unused bits may read otherwise (SYSCFG0 0xcd for 0xc9): compared as avrdude does
        const mask = chip.fuseMasks?.[address] ?? 0xff
        const same = async () => ((await this.readMemory(MTYPE_FUSE_BITS, address, 1))[0] & mask) === (value & mask)
        if (await same()) continue
        await this.writeMemory(MTYPE_FUSE_BITS, address, [value])
        if (!(await same())) throw new VerifyError(`fuse 0x${address.toString(16)} does not keep 0x${value.toString(16)}`)
      }
    } finally {
      await this.close()
    }
  }
}

/**
 * transfer() for an opened WebHID device: the debugger answers every report
 * with exactly one input report (no report ids).
 */
export function hidTransfer(device, timeout = 2000) {
  return async (report) => {
    let onReport
    const answer = new Promise((resolve, reject) => {
      onReport = (e) => resolve(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength))
      device.addEventListener('inputreport', onReport, { once: true })
      after(timeout, () => reject(new Error(`no report from the debugger after ${timeout}ms (timeout)`)))
    })
    try {
      await device.sendReport(0, report)
      return await answer
    } finally {
      device.removeEventListener('inputreport', onReport)
    }
  }
}

// the ATmega4809 as avrdude.conf describes it (m4809, parent .avr8x_mega)
export const ATMEGA4809 = {
  signature: [0x1e, 0x96, 0x51],
  flashBase: 0x4000, flashSize: 0xc000, pageSize: 128,
  eepromBase: 0x1400, eepromSize: 256, eepromPage: 64,
  userBase: 0x1300, userSize: 64,
  signatureBase: 0x1100, fusesBase: 0x1280, fusesSize: 10, lockBase: 0x128a,
  fuseMasks: { 0x1282: 0x83, 0x1285: 0xc9 }, // avrdude.conf's bitmask of fuse2 and fuse5
}
