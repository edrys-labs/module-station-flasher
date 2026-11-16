import { sleep, withWorkerTimers } from './timers.js'

/**
 * Flashing ESP32 boards with esptool-js (Espressif, Apache-2.0), loaded from
 * jsdelivr only when a class uses an ESP32 board.
 *
 * Tested on real boards (classic ESP32 devkit with CH340; Arduino Nano ESP32).
 * Three things esptool-js doesn't do by itself:
 * - its after("hard_reset") never raises RTS, so there is no reset pulse:
 *   we reset like Python esptool's HardReset (RTS on with DTR off, then off);
 * - on an ESP32-S3 the Arduino core's 1200-baud reboot sets a "force download
 *   boot" flag; unless it is cleared (as Python esptool's ESP32S3ROM does),
 *   the reset lands in the bootloader again;
 * - it polls with sleep(1) on the global timers, which a background tab slows
 *   to a second each: the flash runs with the worker timers (timers.js).
 */

export const ESPTOOL_URL = 'https://cdn.jsdelivr.net/npm/esptool-js@0.7.1/bundle.js'

const RTC_CNTL_OPTION1_REG = 0x6000812c // ESP32-S3
const FORCE_DOWNLOAD_BOOT = 0x1

let esptool = null

/** esptool-js, imported once */
export async function loadEsptool() {
  if (!esptool) {
    try {
      esptool = await import(ESPTOOL_URL)
    } catch (error) {
      throw new Error(`could not load esptool-js from ${new URL(ESPTOOL_URL).host} (${error.message})`)
    }
  }
  return esptool
}

export class ChipMismatchError extends Error {
  constructor(actual, expected) {
    super(`the board is an ${actual}, the program is for an ${expected}`)
    this.actual = actual
    this.expected = expected
  }
}

/**
 * Does esptool-js's chip description ("ESP32-S3 (QFN56) (revision v0.2)",
 * "ESP32-D0WD-V3 (revision v3.1)") belong to the core's chip name ("esp32s3",
 * "esp32")?
 */
export function chipMatches(description, chip) {
  const family = String(description).split(' ')[0].toLowerCase() // "esp32-s3", "esp32-d0wd-v3"
  const target = String(chip).toLowerCase()
  const newer = /^esp32-(s2|s3|c\d|h\d|p\d)/.test(family)
  // the classic ESP32 comes as D0WD, D2WD, S0WD, U4WDH, PICO-D4, …
  if (target === 'esp32') return family === 'esp32' || (family.startsWith('esp32-') && !newer)
  return newer && family.replace(/-/g, '').startsWith(target)
}

/**
 * Asks a board with native USB running an Arduino sketch to reboot into its
 * ROM bootloader: the Arduino core does that when the port is opened at
 * 1200 baud. The port disappears right away, so errors after opening are
 * expected.
 */
export async function touch1200(port) {
  await port.open({ baudRate: 1200 })
  try {
    await port.setSignals({ dataTerminalReady: false })
  } catch {}
  await sleep(100)
  try {
    await port.close()
  } catch {}
}

const sameUsb = (port, { vendor, product }) => {
  const info = port.getInfo?.() || {}
  return info.usbVendorId === vendor && info.usbProductId === product
}

/** Waits until a granted port with this USB id is there; null after `ms`. */
export async function waitForPort(usb, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const found = (await navigator.serial.getPorts()).find((p) => sameUsb(p, usb))
    if (found) return found
    await sleep(100)
  }
  return null
}

/**
 * Writes the compile server's images ({chip, images: [{name, offset, data}]},
 * data in base64) to the board on `port` (closed; esptool-js opens it), then
 * starts the new program. `onProgress(percent)` gets 0–100.
 */
export async function flashImages(port, artifact, onProgress = () => {}) {
  const { ESPLoader, Transport } = await loadEsptool()
  const fileArray = artifact.images.map((image) => ({
    data: Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0)),
    address: image.offset,
  }))
  const sizes = fileArray.map((f) => f.data.length)
  const total = sizes.reduce((a, b) => a + b, 0)

  return withWorkerTimers(async () => {
    const transport = new Transport(port, false)
    const quiet = { clean() {}, writeLine() {}, write() {} }
    const loader = new ESPLoader({ transport, baudrate: 921600, terminal: quiet })
    try {
      const chip = await loader.main()
      if (!chipMatches(chip, artifact.chip)) throw new ChipMismatchError(chip, artifact.chip)
      await loader.writeFlash({
        fileArray,
        flashMode: 'keep',
        flashFreq: 'keep',
        flashSize: 'keep',
        eraseAll: false,
        compress: true,
        // written/total of one file, in compressed bytes
        reportProgress: (index, written, of) => {
          const before = sizes.slice(0, index).reduce((a, b) => a + b, 0)
          onProgress(Math.floor(((before + (sizes[index] * written) / (of || 1)) / total) * 100))
        },
      })
      await startProgram(loader, chip)
      return chip
    } finally {
      try {
        await transport.disconnect()
      } catch {}
    }
  })
}

/** Leaves the bootloader on a board on `port` without writing anything. */
export async function leaveBootloader(port) {
  const { ESPLoader, Transport } = await loadEsptool()
  return withWorkerTimers(async () => {
    const transport = new Transport(port, false)
    const quiet = { clean() {}, writeLine() {}, write() {} }
    const loader = new ESPLoader({ transport, baudrate: 115200, terminal: quiet })
    try {
      // already in the bootloader: no reset before connecting
      const chip = await loader.main('no_reset')
      await startProgram(loader, chip)
    } finally {
      try {
        await transport.disconnect()
      } catch {}
    }
  })
}

async function startProgram(loader, chip) {
  if (chip.startsWith('ESP32-S3')) {
    try {
      await loader.writeReg(RTC_CNTL_OPTION1_REG, 0, FORCE_DOWNLOAD_BOOT)
    } catch {}
  }
  const t = loader.transport
  await t.setDTR(false)
  await t.setRTS(true)
  await sleep(200)
  try {
    // releasing EN starts the chip; a native USB board drops this port right
    // away, so esptool-js's follow-up DTR write may fail: the reset happened
    await t.setRTS(false)
  } catch {}
  await sleep(200)
}
