import { FitAddon } from './xterm/xterm-addon-fit.js'
import { Stk500, SignatureError, VerifyError, toHex } from './lib/stk500.js'
import { Stk500v2 } from './lib/stk500v2.js'
import { Avr109 } from './lib/avr109.js'
import { Updi, ATMEGA4809, hidTransfer } from './lib/updi.js'
import { parseIntelHex } from './lib/intel-hex.js'
import { SerialTransport, resetIntoBootloader } from './lib/serial-transport.js'
import { loadEsptool, isUsb, touch1200, waitForPort, flashImages, leaveBootloader, ChipMismatchError } from './lib/esp32.js'
import { RawRepl, PythonError, NoReplError, SlowBootError } from './lib/micropython.js'
// timers that keep their pace while the station tab is in the background
import { serial } from './lib/serial.js'
import { after, sleep } from './lib/timers.js'
import { t, translatePage } from './i18n.js'

// ---------------------------------------------------------------------
// Contract

// Messages of this module (same URL, so no promiscuous listener needed)
const OUTPUT = 'station-flasher.output' // station -> room: text for the terminal
const INPUT = 'station-flasher.input' // room -> station: keystrokes for the board
const DENIED = 'station-flasher.denied' // station -> one peer: it may not control the board
// Room state: what the station is doing, so late joiners see it
const STATUS = 'station-flasher.status'

// Uploads come from the editor module: Edrys.sendMessage(runCommand, code),
// code = the sketch, or JSON {file: {name: content}} in multi-file mode.
const DEFAULT_RUN_COMMAND = 'execute'
const DEFAULT_BAUD = 9600
const DEFAULT_ESP32_BAUD = 115200
// MicroPython boards: student code is saved under this name (not main.py, so
// a board's own start-up program stays) and imported
const MICROPYTHON_FILE = 'student.py'
// The public compile server's address goes here once it is deployed; until
// then a server on the station computer (edrys-compile-server).
const DEFAULT_SERVER = 'http://localhost:8080'

const ATMEGA328P = [0x1e, 0x95, 0x0f]
// protocol: stk500v1 (optiboot, ATmegaBOOT), stk500v2 (the Mega's stk500boot),
// avr109 (Caterina on ATmega32U4 boards), updi (no bootloader: the board's
// debugger over WebHID, lib/updi.js),
// esptool (ESP32, lib/esp32.js; `chip` as the compile server names it) or
// micropython (no compile server: .py files over the raw REPL, lib/micropython.js;
// `chunkSize` bytes of a file per command). `compiler`: the board in the browser
// compiler (avr-gcc-wasm); boards without it compile on the compile server.
const BOARDS = {
  uno: {
    name: 'Arduino Uno',
    fqbn: 'arduino:avr:uno',
    compiler: 'uno',
    protocol: 'stk500v1',
    uploadBaud: 115200,
    signature: ATMEGA328P,
    pageSize: 128,
    maxSize: 32256,
  },
  nano: {
    name: 'Arduino Nano',
    fqbn: 'arduino:avr:nano',
    compiler: 'nano',
    protocol: 'stk500v1',
    uploadBaud: 115200,
    signature: ATMEGA328P,
    pageSize: 128,
    maxSize: 30720,
  },
  // Same chip and program as the Nano (the server compiles it the same way);
  // only the bootloader is older and slower.
  'nano-old': {
    name: 'Arduino Nano (old bootloader)',
    fqbn: 'arduino:avr:nano',
    compiler: 'nano',
    protocol: 'stk500v1',
    uploadBaud: 57600,
    signature: ATMEGA328P,
    pageSize: 128,
    maxSize: 30720,
  },
  mega: {
    name: 'Arduino Mega 2560',
    fqbn: 'arduino:avr:mega',
    compiler: 'mega',
    protocol: 'stk500v2',
    uploadBaud: 115200,
    signature: [0x1e, 0x98, 0x01],
    pageSize: 256,
    maxSize: 253952,
    // 128K words: addresses carry the extended flag, as avrdude sends them
    extendedAddress: true,
    // Its bootloader ignores everything if the first bytes come within
    // ~100 ms of the reset, and starts the program after ~1 s: measured on a
    // Mega 2560 (2341:0010), it answers when the first message comes
    // 100–800 ms after the reset.
    bootDelay: 200,
  },
  // Native USB: the sketch reboots into Caterina when its port is opened at
  // 1200 baud; the bootloader is another USB device (239a:0011, measured) and
  // starts the program again after ~8 s or when told to
  circuitplay: {
    name: 'Adafruit Circuit Playground Classic',
    fqbn: 'adafruit:avr:circuitplay32u4cat',
    compiler: 'circuitplay',
    protocol: 'avr109',
    uploadBaud: 57600,
    signature: [0x1e, 0x95, 0x87],
    pageSize: 128,
    maxSize: 28672,
    nativeUsb: true,
    usb: { vendor: 0x239a, product: 0x8011 },
    bootUsb: { vendor: 0x239a, product: 0x0011 },
    // neither USB device has a serial number, so Chrome forgets a port's
    // permission when the board switches: only a policy keeps it (POLICY_HINT)
    noUsbSerial: true,
  },
  // The serial monitor is the mEDBG debugger's serial port; uploads go
  // through the same debugger's HID interface (same USB id) to the chip's
  // UPDI pin, with the fuses the Arduino IDE writes (avrdude -e, then fuse2,
  // fuse5, fuse8)
  unowifi: {
    name: 'Arduino UNO WiFi Rev2',
    fqbn: 'arduino:megaavr:uno2018',
    compiler: 'unowifi',
    protocol: 'updi',
    chip: ATMEGA4809,
    fuses: { 0x1282: 0x01, 0x1285: 0xc9, 0x1288: 0x02 },
    // the IDE writes Arduino's bootloader below the sketch (BOOTEND 0x02: 512 bytes); this keeps the board's
    keep: 0x200,
    // the program counts from address 0, the sketch from 0x200 (48640 bytes)
    maxSize: 0xc000,
    usb: { vendor: 0x03eb, product: 0x2145 },
  },
  // USB-serial chip (CH340, CP2102): esptool-js resets it into the
  // bootloader with DTR/RTS, on the same port
  esp32: {
    name: 'ESP32 (classic devkit)',
    fqbn: 'esp32:esp32:esp32',
    protocol: 'esptool',
    chip: 'esp32',
  },
  // Native USB: the sketch reboots into the ROM bootloader when its port is
  // opened at 1200 baud; the bootloader is another USB device (303a:1001)
  'nano-esp32': {
    name: 'Arduino Nano ESP32',
    fqbn: 'esp32:esp32:nano_nora',
    protocol: 'esptool',
    chip: 'esp32s3',
    nativeUsb: true,
    usb: { vendor: 0x2341, product: 0x0070 },
    bootUsb: { vendor: 0x303a, product: 0x1001 },
  },
  // nRF51822 with 16 KB RAM (9 KB free) and Calliope's MicroPython 1.9.2
  'calliope-v2': {
    name: 'Calliope mini 1.x/2.x (MicroPython)',
    protocol: 'micropython',
    chunkSize: 128,
    noMicroPython: 'To install it, drag a Calliope MicroPython .hex file onto the board\'s MINI drive.',
  },
  // nRF52833 with 128 KB RAM: the same as "Other MicroPython board", only
  // named. Not tested on a real v3. Its USB id (DAPLink, 0d28:0204) is shared
  // with the micro:bit and others, so it isn't in SUPPORTED_USB.
  'calliope-v3': {
    name: 'Calliope mini 3 (MicroPython)',
    protocol: 'micropython',
    chunkSize: 256,
    generic: true,
    noMicroPython: 'To install it, drag a Calliope mini 3 MicroPython .hex file onto the board\'s MINI drive.',
  },
  pico: {
    name: 'Raspberry Pi Pico (MicroPython)',
    protocol: 'micropython',
    chunkSize: 512,
    noMicroPython: 'To install it, hold BOOTSEL while plugging the Pico in and copy the MicroPython .uf2 file onto its RPI-RP2 drive.',
  },
  // any other board running MicroPython (ESP32, …). The Arduino Alvik is
  // used with module-micropython-webrepl instead: its boot.py waits for Wi-Fi,
  // which makes every soft reset slow (15 s measured without a network).
  micropython: {
    name: 'Other MicroPython board',
    protocol: 'micropython',
    chunkSize: 256,
    generic: true,
  },
}
const NANO_ESP32_USB = BOARDS['nano-esp32'].usb
const POLICY_HINT =
  'The station\'s Chrome needs the policy SerialAllowUsbDevicesForUrls for this board\'s two USB ids (see the module\'s README).'
// how long the board may take to come back as the other USB device
const ROM_WAIT_MS = 4000
// the Circuit Playground's Caterina starts the program ~10 s after the touch
// when nobody tells it to (measured), and Chrome lists the port ~1–2 s later
const SKETCH_WAIT_MS = 15000
const a = (name) => (/^[aeiou]/i.test(name) ? `an ${name}` : `a ${name}`)

// what a lab author may write for `board`
const BOARD_NAMES = {
  'arduino uno': 'uno',
  uno: 'uno',
  'arduino:avr:uno': 'uno',
  'arduino nano': 'nano',
  nano: 'nano',
  'arduino:avr:nano': 'nano',
  'arduino nano (old bootloader)': 'nano-old',
  'nano-old': 'nano-old',
  'arduino:avr:nano:cpu=atmega328old': 'nano-old',
  'arduino mega 2560': 'mega',
  'arduino mega': 'mega',
  mega: 'mega',
  mega2560: 'mega',
  'arduino:avr:mega': 'mega',
  'adafruit circuit playground classic': 'circuitplay',
  'circuit playground classic': 'circuitplay',
  'circuit playground': 'circuitplay',
  circuitplay: 'circuitplay',
  'adafruit:avr:circuitplay32u4cat': 'circuitplay',
  'arduino uno wifi rev2': 'unowifi',
  'uno wifi rev2': 'unowifi',
  unowifi: 'unowifi',
  'arduino:megaavr:uno2018': 'unowifi',
  'esp32 (classic devkit)': 'esp32',
  esp32: 'esp32',
  'esp32 devkit': 'esp32',
  'esp32:esp32:esp32': 'esp32',
  'arduino nano esp32': 'nano-esp32',
  'nano esp32': 'nano-esp32',
  'nano-esp32': 'nano-esp32',
  'esp32:esp32:nano_nora': 'nano-esp32',
  'arduino:esp32:nano_nora': 'nano-esp32',
  'calliope mini 1.x/2.x (micropython)': 'calliope-v2',
  'calliope mini 2': 'calliope-v2',
  'calliope-v2': 'calliope-v2',
  calliope: 'calliope-v2',
  'calliope mini 3 (micropython)': 'calliope-v3',
  'calliope mini 3': 'calliope-v3',
  'calliope-v3': 'calliope-v3',
  'raspberry pi pico (micropython)': 'pico',
  pico: 'pico',
  'raspberry pi pico': 'pico',
  'other micropython board': 'micropython',
  micropython: 'micropython',
}
const CHIPS = {
  '1e950f': 'ATmega328P (Uno, Nano)',
  '1e9514': 'ATmega328',
  '1e9406': 'ATmega168 (old Nano)',
  '1e9801': 'ATmega2560 (Mega)',
  '1e9587': 'ATmega32U4 (Leonardo, Micro)',
  '1e9651': 'ATmega4809 (Uno WiFi Rev2, Nano Every)',
}

const POLL_MS = 1000
const COMPILE_TIMEOUT_MS = 5 * 60_000
// per command; a Mega page is twice as big, and AVR068 allows its bootloader more
const STK_TIMEOUT_MS = { stk500v1: 400, stk500v2: 1000, avr109: 400 }
const MAX_CODE = 250_000 // the server takes 256 KB per request
const MAX_LOG = 8000
const OUTPUT_FLUSH_MS = 50

// status -> pill colour (edrys-module.css)
const PILL = { off: '', ready: 'ok', compiling: 'warn', flashing: 'warn', uploading: 'warn', error: 'error' }

// ---------------------------------------------------------------------
// Terminal

// Dark in both classroom themes (--edrys-terminal from edrys-module.css)
function terminalTheme() {
  const css = getComputedStyle(document.documentElement)
  const background = css.getPropertyValue('--edrys-terminal').trim() || '#1b2029'
  const foreground = css.getPropertyValue('--edrys-on-terminal').trim() || '#e4e7eb'
  return {
    background,
    foreground,
    cursor: foreground,
    selection: 'rgba(120, 150, 200, 0.4)',
    red: '#f66d67',
  }
}

const term = new Terminal({
  cursorBlink: true,
  scrollback: 5000,
  // boards send \n, \r\n or a mix
  convertEol: true,
  fontFamily: 'ui-monospace, monospace',
  fontSize: 13,
  theme: terminalTheme(),
})
Edrys.onTheme?.(() => term.setOption('theme', terminalTheme()))
// for debugging, and read by edrys-module-tests
window.term = term
const terminalEl = document.getElementById('terminal')
term.open(terminalEl)
const fitAddon = new FitAddon()
term.loadAddon(fitAddon)
fitAddon.fit()
document.fonts?.load("13px 'JetBrains Mono Variable'").then(() => {
  term.setOption('fontFamily', "'JetBrains Mono Variable', ui-monospace, monospace")
  fitAddon.fit()
})
new ResizeObserver(() => fitAddon.fit()).observe(terminalEl)

const RED = '\x1b[31m'
const DIM = '\x1b[2m'
const RESET = '\x1b[0m'

// Compiler output is untrusted text: drop control characters (escape
// sequences could rewrite the terminal), keep tabs and newlines.
function plain(text, max = MAX_LOG) {
  let clean = String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
  if (clean.length > max) clean = clean.slice(0, max) + `\n… (${clean.length - max} more characters)`
  return clean
}

// ---------------------------------------------------------------------
// Config

function pick(config) {
  return config && typeof config === 'object' ? config : {}
}

// stationConfig, or config for labs written by hand; '' and null = default
function setting(name) {
  for (const c of [Edrys.module.stationConfig, Edrys.module.config]) {
    const value = pick(c)[name]
    if (value !== '' && value !== null && value !== undefined) return value
  }
  return undefined
}

// The sender's role as edrys-Lite verified it from the class, never from the message
function senderRole(from) {
  return Edrys.liveClass?.users?.[from]?.role
}

// Station: may `from` upload and type? The station's own modules always may;
// students and teachers unless unticked (unset = both, as before the setting)
function mayControl(from) {
  const role = senderRole(from)
  if (role === 'station') return true
  return (role === 'student' || role === 'teacher') && pick(setting('enable'))[role] !== false
}

// Station: tell a blocked sender, at most every 5 s, not on every keystroke;
// the sender shows the text in its own language
const deniedAt = new Map()
function deny(from, subject) {
  console.warn(`station-flasher: ignored ${subject} from a ${senderRole(from) || 'unknown peer'}; see Allowed to control in the station settings`)
  if (Date.now() - (deniedAt.get(from) || 0) < 5000) return
  deniedAt.set(from, Date.now())
  Edrys.sendMessage(DENIED, '', from)
}

function configuredBoard() {
  const value = setting('board')
  if (value === undefined) return { board: BOARDS.uno }
  const key = BOARD_NAMES[String(value).trim().toLowerCase()]
  if (!key) {
    return {
      error: `Unknown board "${value}". Set board in the module's station settings to one of: ${Object.values(BOARDS)
        .map((b) => b.name)
        .join(', ')}.`,
    }
  }
  return { board: BOARDS[key] }
}

// empty: 9600 on AVR boards, 115200 on ESP32 (what nearly all ESP32 examples
// use, and the speed of the chip's own boot messages) and MicroPython (its REPL)
function monitorBaud() {
  const baud = parseInt(setting('baud'))
  if (baud > 0) return baud
  const protocol = configuredBoard().board?.protocol
  return protocol === 'esptool' || protocol === 'micropython' ? DEFAULT_ESP32_BAUD : DEFAULT_BAUD
}

function runCommand() {
  const value = setting('runCommand')
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_RUN_COMMAND
}

// AVR boards compile in the station's browser unless `compiler` is "server";
// ESP32 boards always on the compile server, MicroPython boards need none
function inBrowser(board) {
  return !!board?.compiler && String(setting('compiler') || '').trim().toLowerCase() !== 'server'
}

function usesServer(board) {
  return !!board && board.protocol !== 'micropython' && !inBrowser(board)
}

// ---------------------------------------------------------------------
// Status (written by the station, shown by everyone)

// for text the station sends to the whole room
function nameOf(user) {
  const u = Edrys.liveClass.users[user]
  return u?.username || u?.displayName || 'someone'
}

// for this viewer's own screen: the key's "Yours" or "Of" text, e.g. compilingYours
function whose(key, user) {
  if (user === Edrys.username) return t(key + 'Yours')
  const u = Edrys.liveClass.users[user]
  return t(key + 'Of', { name: u?.username || u?.displayName || t('someone') })
}

function renderStatus() {
  const status = Edrys.getState(STATUS, 'Value')
  const badge = document.getElementById('badge')
  const queue = document.getElementById('queue')
  if (!status) {
    badge.className = 'edrys-pill'
    badge.textContent = t('waitingStation')
    queue.textContent = ''
    return
  }

  // the other phases get their text below
  let text = ['off', 'ready', 'error'].includes(status.phase) ? t(status.phase) : status.phase
  if (status.phase === 'ready') text += ' · ' + t('readyInfo', { board: status.board, baud: status.baud })
  if (status.phase === 'compiling') {
    text = whose('compiling', status.user)
    if (status.position) text += ' · ' + t('serverQueue', { n: status.position })
  }
  if (status.phase === 'flashing') text = `${whose('flashing', status.user)} · ${status.percent || 0} %`
  if (status.phase === 'uploading') text = `${whose('uploading', status.user)} · ${status.percent || 0} %`
  // written by the station for the whole room, so it stays as sent
  if (status.phase === 'error') text = status.message || text
  badge.className = ('edrys-pill ' + (PILL[status.phase] || '')).trim()
  badge.textContent = text

  const waiting = status.queue || []
  const mine = waiting.indexOf(Edrys.username)
  queue.textContent = !waiting.length
    ? ''
    : mine >= 0
      ? t('queueMine', { n: mine + 1 })
      : t('queueWaiting', { n: waiting.length })
}

// ---------------------------------------------------------------------
// Station: board, queue, compile, flash

let port = null
let transport = null // open at the monitor baud while no flash runs
let flashing = false
const waiting = [] // [{ user, code }], at most one per user
let busy = false
let status = { phase: 'off' }

function publish(changes = {}) {
  status = { ...status, ...changes, queue: waiting.map((job) => job.user) }
  Edrys.getState(STATUS, 'Value', status)
}

function say(text, user) {
  if (user) Edrys.sendMessage(OUTPUT, text, user)
  else Edrys.sendMessage(OUTPUT, text)
}

// Boards the flasher can't flash, by USB id; their serial monitor still
// works. Unknown ids (clones with CH340 or FTDI chips) are tried anyway.
const UNSUPPORTED_USB = {
  '2341:0036': 'Arduino Leonardo',
  '2341:8036': 'Arduino Leonardo',
  '2341:0037': 'Arduino Micro',
  '2341:8037': 'Arduino Micro',
  '2341:0058': 'Arduino Nano Every',
  '2341:0069': 'Arduino Uno R4 Minima',
  '2341:1002': 'Arduino Uno R4 WiFi',
}
// (a Pico running MicroPython, 2e8a:0005, is supported: SUPPORTED_USB)
const UNSUPPORTED_VENDORS = {
  0x2e8a: 'Raspberry Pi board (RP2040) without MicroPython',
}

// Supported boards that can be told apart by their USB id. Nanos, clones and
// classic ESP32 devkits use generic USB chips (FTDI, CH340, CP2102), so they
// aren't listed.
const SUPPORTED_USB = {
  '1366:1025': 'calliope-v2',
  '2e8a:0005': 'pico',
  '2341:0070': 'nano-esp32',
  '2341:0001': 'uno',
  '2341:0043': 'uno',
  '2341:0243': 'uno',
  '2a03:0043': 'uno',
  '2341:0010': 'mega',
  '2341:0042': 'mega',
  '2a03:0042': 'mega',
  '239a:8011': 'circuitplay',
  '03eb:2145': 'unowifi',
}

// The connected port's USB id as "vvvv:pppp" and its vendor id
function usbId() {
  let info = {}
  try {
    info = port?.getInfo?.() || {}
  } catch {}
  const hex = (n) => (typeof n === 'number' ? n.toString(16).padStart(4, '0') : '')
  return { id: `${hex(info.usbVendorId)}:${hex(info.usbProductId)}`, vendor: info.usbVendorId }
}

// The connected board, if its USB id says the flasher can't flash it
function unsupportedBoard() {
  if (!port) return null
  const { id, vendor } = usbId()
  if (SUPPORTED_USB[id]) return null
  return UNSUPPORTED_USB[id] || UNSUPPORTED_VENDORS[vendor] || null
}

// The supported board the connected one looks like, by its USB id, or null
function usbBoard() {
  if (!port) return null
  return BOARDS[SUPPORTED_USB[usbId().id]] || null
}

function unsupportedText(detected) {
  return (
    `the board at the station (${detected}) can't be flashed by this module, only ` +
    `${Object.values(BOARDS)
      .map((b) => b.name)
      .join(', ')}`
  )
}

function boardStatus() {
  const { board } = configuredBoard()
  const detected = unsupportedBoard()
  return port
    ? {
        phase: 'ready',
        board: detected ? `${detected} (can't be flashed)` : board?.name,
        baud: monitorBaud(),
        user: null,
        percent: null,
        position: null,
        message: null,
      }
    : { phase: 'off', board: null, user: null, percent: null, position: null, message: null }
}

// Serial monitor output, batched so a chatty sketch doesn't send a message
// per byte
const decoder = new TextDecoder()
let pending = ''
let cancelFlush = null

function onMonitorData(bytes) {
  // the raw REPL's answers while files go to a MicroPython board
  if (flashing) return
  pending += decoder.decode(bytes, { stream: true })
  if (!cancelFlush) cancelFlush = after(OUTPUT_FLUSH_MS, flushOutput)
}

function flushOutput() {
  cancelFlush?.()
  cancelFlush = null
  if (pending) say(pending)
  pending = ''
}

async function startMonitor() {
  await port.open({ baudRate: monitorBaud() })
  const { board } = configuredBoard()
  if (board?.protocol === 'esptool') {
    // Native USB: the Arduino core only sends Serial output while DTR is on.
    // USB-serial chip: DTR/RTS drive EN and IO0; equal lines = run.
    const native = board.nativeUsb || isUsb(port, NANO_ESP32_USB)
    await port.setSignals({ dataTerminalReady: native, requestToSend: false }).catch(() => {})
  } else if (board?.protocol === 'micropython') {
    // MicroPython on native USB (TinyUSB) only talks while DTR is on; both
    // lines on is also "run" for an ESP32 devkit and what pyserial does
    await port.setSignals({ dataTerminalReady: true, requestToSend: true }).catch(() => {})
  }
  transport = new SerialTransport(port, {
    onError: (error) => say(`\n${DIM}[serial error: ${error.message}]${RESET}\n`),
  })
  transport.on('data', onMonitorData)
}

async function stopMonitor() {
  flushOutput()
  const t = transport
  transport = null
  if (t) {
    await t.close()
    await port.close().catch(() => {})
  }
}

// While a Nano ESP32 switches between its sketch and its bootloader (two USB
// devices), its port disappears and comes back on purpose.
let switchingUsb = false
const watched = new WeakSet()

function watchDisconnect(selected) {
  if (watched.has(selected)) return
  watched.add(selected)
  // shortcut: ports from the WebUSB polyfill send no disconnect event; a pulled board shows on the next upload
  selected.addEventListener?.('disconnect', () => {
    if (port !== selected || switchingUsb) return
    port = transport = null
    setButtons()
    publish(boardStatus())
    say(`\n${RED}[board disconnected]${RESET}\n`)
  })
}

async function connectPort(selected) {
  if (port) return
  try {
    port = selected
    await startMonitor()
  } catch (error) {
    port = null
    transport = null
    say(`\n${RED}[could not open the board's port: ${error.message}. Is the Arduino IDE or another tab using it?]${RESET}\n`)
    publish(boardStatus())
    return
  }
  watchDisconnect(selected)
  setButtons()
  publish(boardStatus())
  const detected = unsupportedBoard()
  if (detected) {
    say(`\n${RED}[${unsupportedText(detected)}. Uploads won't work; the serial monitor does (${monitorBaud()} baud).]${RESET}\n`)
  } else {
    const configured = configuredBoard().board
    say(`\n${DIM}[board connected: ${configured?.name || 'unknown board'}, serial monitor at ${monitorBaud()} baud]${RESET}\n`)
    const looksLike = usbBoard()
    // "MicroPython board" covers a Pico too, not a Calliope (it needs smaller chunks)
    const covered =
      configured?.generic && looksLike?.protocol === 'micropython' && looksLike.chunkSize >= configured.chunkSize
    if (configured && looksLike && looksLike !== configured && !covered) {
      say(
        `${RED}[the station's board looks like ${a(looksLike.name)}, but the class is set to ${configured.name}. ` +
          `Uploads will fail until board is set right in the module's station settings.]${RESET}\n`
      )
    }
    if (needsRomPermission()) {
      term.writeln(`\r\n${RED}${t('romOnce', { button: t('allowRom') })}${RESET}`)
    }
  }
}

async function disconnectPort() {
  if (!port || flashing) return
  await stopMonitor()
  port = null
  setButtons()
  publish(boardStatus())
  say(`\n${DIM}[board disconnected at the station]${RESET}\n`)
}

function setButtons() {
  document.getElementById('connect-btn').hidden = !!port
  document.getElementById('disconnect-btn').hidden = !port
  document.getElementById('allow-rom-btn').hidden = !needsRomPermission()
}

// A Nano ESP32 is flashed through its ROM bootloader, another USB device:
// Chrome needs one click at the station before the module may open it.
// The UNO WiFi Rev2 is flashed through its debugger's HID interface: the same.
function needsRomPermission() {
  const { board } = configuredBoard()
  if (!port || Edrys.getItem('romPortAllowed')) return false
  if (board?.protocol === 'updi') return true
  return !!board?.nativeUsb && !board.noUsbSerial && !isUsb(port, board.bootUsb)
}

async function serialWrite(text, from) {
  if (flashing) return say(`\n${DIM}[code is being uploaded to the board, input not sent]${RESET}\n`, from)
  if (!transport) return say(`\n${DIM}[no board connected at the station, input not sent]${RESET}\n`, from)
  try {
    await transport.write(new TextEncoder().encode(text))
  } catch (error) {
    say(`\n${RED}[write failed: ${error.message}]${RESET}\n`)
  }
}

// The editor's message: one program as `text`, or a project's `file`
// ({name: content}, else null)
function parseProject(code) {
  const text = typeof code === 'string' ? code : JSON.stringify(code)
  if (text.length > MAX_CODE) throw new Error(`the code is too long (${text.length} characters, at most ${MAX_CODE})`)
  let file = null
  try {
    file = JSON.parse(text)?.file
  } catch {}
  return { text, file: file && typeof file === 'object' && !Array.isArray(file) ? file : null }
}

// The editor's message -> files for the compile server
function toFiles(code) {
  const { text, file } = parseProject(code)
  if (!file) return { files: [{ name: 'sketch.ino', content: text }] }
  const names = Object.keys(file)
  const inos = names.filter((name) => name.endsWith('.ino'))
  if (!inos.length) throw new Error(`the project has no .ino file (files: ${names.join(', ') || 'none'})`)
  const main = inos.includes('sketch.ino') ? 'sketch.ino' : inos[0]
  return {
    files: names.map((name) => ({ name, content: String(file[name]) })),
    main: inos.length > 1 ? main : undefined,
  }
}

// the class's server (stationConfig), unless this station set its own
function classServer() {
  const value = setting('server')
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_SERVER
}

function serverUrl() {
  return (Edrys.getItem('server') || classServer()).trim().replace(/\/+$/, '')
}

function serverHeaders() {
  const headers = { 'X-Station-Id': stationId() }
  const token = setting('token')
  if (typeof token === 'string' && token.trim()) headers.Authorization = `Bearer ${token.trim()}`
  return headers
}

// Anonymous id the compile server uses to share its queue fairly between
// stations behind one school address
function stationId() {
  let id = Edrys.getItem('stationId')
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id || '')) {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    Edrys.setItem('stationId', id)
  }
  return id
}

class CompileError extends Error {
  constructor(log) {
    super('compile error')
    this.log = log
  }
}

async function readJson(response) {
  try {
    return await response.json()
  } catch {
    return {}
  }
}

// { artifact, log } or a CompileError, from whichever compiler the board uses
function compile(board, request, onPosition) {
  return inBrowser(board) ? compileInBrowser(board, request) : compileOnServer(board, request, onPosition)
}

// The browser compiler (Arduino's avr-gcc as wasm, built and published by avr-gcc-wasm) runs in a
// worker, so the station's page stays responsive. Loaded once; later builds reuse it.
// stationConfig compilerUrl replaces it (a local build, a copy on the school's own server).
const COMPILER_URL = 'https://edrys-labs.github.io/avr-gcc-wasm/v1/compiler.js'
// as edrys-compile-server's JOB_TIMEOUT_S: uploads wait in one line, a stuck compile would block it
const BROWSER_COMPILE_TIMEOUT_MS = 120_000
let worker = null
let nextJob = 0
const jobs = new Map() // id -> { resolve, reject }

function compilerWorker() {
  if (worker) return worker
  const compiler = new URL(setting('compilerUrl') || COMPILER_URL, location.href).href
  const script = new URL(`./compile-worker.js?compiler=${encodeURIComponent(compiler)}`, import.meta.url)
  worker = new Worker(script, { type: 'module' })
  worker.onmessage = ({ data }) => {
    const job = jobs.get(data.id)
    jobs.delete(data.id)
    if (!job) return
    if (data.ok) job.resolve(data)
    else if (data.log !== undefined) job.reject(new CompileError(data.log))
    else {
      // not the sketch's fault (download failed, compiler crashed): the next job starts a fresh worker
      job.reject(new Error(data.error))
      stopWorker(data.error)
    }
  }
  worker.onerror = (event) => stopWorker(`the compiler stopped: ${event.message || 'worker error'}`)
  return worker
}

function stopWorker(reason) {
  worker?.terminate()
  worker = null
  for (const job of jobs.values()) job.reject(new Error(reason))
  jobs.clear()
}

function askCompiler(message, timeout) {
  return new Promise((resolve, reject) => {
    const id = ++nextJob
    jobs.set(id, { resolve, reject })
    compilerWorker().postMessage({ id, ...message })
    if (timeout) {
      after(timeout, () => {
        if (jobs.has(id)) stopWorker(`the compiler took longer than ${timeout / 1000} s and was stopped`)
      })
    }
  })
}

async function compileInBrowser(board, { files, main }) {
  const result = await askCompiler({ type: 'compile', board: board.compiler, sketch: { files, main } }, BROWSER_COMPILE_TIMEOUT_MS)
  return { artifact: { type: 'hex', data: result.hex }, log: result.log }
}

// at the station's start, so the first upload doesn't wait for the download
async function preloadCompiler() {
  const started = performance.now()
  term.writeln(`\r\n${DIM}[${t('compilerLoading')}]${RESET}`)
  try {
    await askCompiler({ type: 'preload' })
    term.writeln(`${DIM}[${t('compilerReady', { s: ((performance.now() - started) / 1000).toFixed(1) })}]${RESET}`)
  } catch (error) {
    term.writeln(`${RED}[${t('compilerFailed', { error: error.message })}]${RESET}`)
  }
}

async function compileOnServer(board, { files, main }, onPosition) {
  const server = serverUrl()
  const unreachable = `compile server not reachable at ${server}. Is the address right (Settings), is the server running, and does it allow this page?`
  let response
  try {
    response = await fetch(`${server}/compile`, {
      method: 'POST',
      headers: { ...serverHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ fqbn: board.fqbn, files, main }),
    })
  } catch {
    throw new Error(unreachable)
  }
  const accepted = await readJson(response)
  if (response.status !== 202 || !accepted.jobId) {
    throw new Error(`compile server: ${accepted.error || `${response.status} ${response.statusText}`}`)
  }

  const deadline = Date.now() + COMPILE_TIMEOUT_MS
  let failures = 0
  while (true) {
    await sleep(POLL_MS)
    if (Date.now() > deadline) throw new Error('no answer from the compile server after 5 minutes')
    let r
    try {
      r = await fetch(`${server}/jobs/${encodeURIComponent(accepted.jobId)}`, { headers: serverHeaders() })
    } catch {
      // a short network hiccup shouldn't lose the job
      if (++failures >= 5) throw new Error(unreachable)
      continue
    }
    failures = 0
    const job = await readJson(r)
    if (!r.ok) throw new Error(`compile server: ${job.error || `${r.status} ${r.statusText}`}`)
    if (job.status === 'queued') onPosition(job.position || null)
    else if (job.status === 'compiling') onPosition(null)
    else if (job.status === 'error') throw new CompileError(job.log || '')
    else if (job.status === 'done') {
      const artifact = job.artifact
      const want = board.protocol === 'esptool' ? 'esp32' : 'hex'
      const valid =
        want === 'hex'
          ? artifact?.type === 'hex' && typeof artifact.data === 'string'
          : artifact?.type === 'esp32' &&
            Array.isArray(artifact.images) &&
            artifact.images.length > 0 &&
            artifact.images.every((i) => Number.isInteger(i?.offset) && i.offset >= 0 && typeof i.data === 'string')
      if (!valid) throw new Error(`compile server sent no ${want === 'hex' ? 'hex file' : 'ESP32 images'}`)
      return { artifact, log: job.log || '' }
    }
  }
}

async function flash(board, program, onProgress) {
  if (board.protocol === 'updi') return flashUpdi(board, program, onProgress)
  flashing = true
  // `port` becomes null if the board is unplugged meanwhile
  const p = port
  if (board.nativeUsb) switchingUsb = true
  await stopMonitor()
  try {
    const target = board.nativeUsb ? await bootloaderPort(board, p) : p
    await target.open({ baudRate: board.uploadBaud })
    const t = new SerialTransport(target)
    try {
      if (!board.nativeUsb) await resetIntoBootloader(target)
      if (board.bootDelay) await sleep(board.bootDelay)
      const programmer = { stk500v2: Stk500v2, avr109: Avr109 }[board.protocol] || Stk500
      await new programmer().bootload(
        t,
        program,
        {
          signature: board.signature,
          pageSize: board.pageSize,
          timeout: STK_TIMEOUT_MS[board.protocol],
          extendedAddress: board.extendedAddress,
        },
        onProgress
      )
    } finally {
      await t.close()
      await target.close().catch(() => {})
    }
  } finally {
    flashing = false
    await reconnectBoard(board, p)
  }
}

const NO_HID = 'uploads to this board need WebHID, which this browser lacks (e.g. Chrome on Android): use Chrome or Edge on a desktop'

// The chip stops while it is programmed; the serial monitor stays open (another interface)
async function flashUpdi(board, program, onProgress) {
  if (!navigator.hid) throw new StationError(NO_HID)
  flashing = true
  try {
    const { vendor, product } = board.usb
    const device = (await navigator.hid.getDevices())?.find((d) => d.vendorId === vendor && d.productId === product)
    if (!device) {
      Edrys.setItem('romPortAllowed', '')
      setButtons()
      throw new StationError(
        'this browser may not open the board\'s debugger: click "Allow bootloader port" at the station once (in edrys, the module\'s frame needs allow="hid"), then upload again.'
      )
    }
    if (!device.opened) await device.open()
    try {
      await new Updi(hidTransfer(device)).bootload(program, board.chip, { fuses: board.fuses, keep: board.keep }, onProgress)
    } finally {
      await device.close().catch(() => {})
    }
  } finally {
    flashing = false
  }
}

function explainFlashError(error, board) {
  if (error instanceof StationError) return error.message
  if (!port) return 'the board was unplugged'
  if (error instanceof SignatureError) {
    const chip = CHIPS[toHex(error.actual)] || `unknown chip ${toHex(error.actual)}`
    return `the board is ${a(chip)}, not ${a(board.name)}. Check board in the station settings.`
  }
  if (error instanceof VerifyError) return 'the program read back from the board differs from what was written. Try again.'
  if (/timeout/.test(error.message)) {
    const looksLike = usbBoard()
    if (looksLike && looksLike !== board) {
      return `the board did not answer (${error.message}). It looks like ${a(looksLike.name)}: set board in the station settings.`
    }
    if (board.protocol === 'updi') return `the board's debugger did not answer (${error.message}). Plug the board in again and upload again.`
    if (board.protocol !== 'stk500v1') return `the board did not answer (${error.message}). Press its reset button twice and upload again.`
    const other = board.uploadBaud === 57600 ? 'Arduino Nano' : 'Arduino Nano (old bootloader)'
    return (
      `the board did not answer (${error.message}). Is it ${a(board.name)}? ` +
      `For a Nano, try "${other}" as board in the station settings.`
    )
  }
  return error.message
}

async function runJob({ user, code }) {
  const name = nameOf(user)
  const { board, error: configError } = configuredBoard()
  if (configError) {
    say(`\n${RED}[${configError}]${RESET}\n`)
    publish({ ...boardStatus(), phase: 'error', message: 'Board not configured' })
    return
  }
  if (!port) {
    say(`\n${RED}[no board connected at the station, ${name}'s code was not uploaded]${RESET}\n`)
    return
  }
  const detected = unsupportedBoard()
  if (detected) {
    say(`\n${RED}[${unsupportedText(detected)}. ${name}'s code was not uploaded.]${RESET}\n`)
    return
  }
  if (needsRomPermission()) {
    say(`\n${RED}[${name}'s code was not uploaded: ${ROM_NOT_ALLOWED}]${RESET}\n`)
    return
  }
  if (board.protocol === 'micropython') return runMicroPython(board, code, user)

  let request
  try {
    request = toFiles(code)
  } catch (error) {
    say(`\n${RED}[${name}'s code: ${error.message}]${RESET}\n`)
    return
  }

  say(`\n${DIM}[compiling ${name}'s code for the ${board.name}…]${RESET}\n`)
  publish({ phase: 'compiling', user, position: null, percent: null, message: null })
  let result
  try {
    result = await compile(board, request, (position) => publish({ position }))
  } catch (error) {
    if (error instanceof CompileError) {
      say(`${RED}${plain(error.log)}${RESET}\n${RED}[compile error, the board still runs the previous program]${RESET}\n`)
      publish({ ...boardStatus(), phase: 'error', message: `Compile error in ${name}'s code` })
    } else {
      say(`${RED}[${plain(error.message, 500)}]${RESET}\n`)
      publish({ ...boardStatus(), phase: 'error', message: inBrowser(board) ? 'Compiler problem' : 'Compile server problem' })
    }
    return
  }
  if (result.log.trim()) say(`${DIM}${plain(result.log)}${RESET}\n`)

  if (board.protocol === 'esptool') return runEsp32(board, result.artifact, name)

  let program
  try {
    program = parseIntelHex(result.artifact.data)
    if (program.length > board.maxSize) {
      throw new Error(`the program needs ${program.length} bytes, the ${board.name} holds ${board.maxSize}`)
    }
  } catch (error) {
    say(`${RED}[${error.message}]${RESET}\n`)
    publish({ ...boardStatus(), phase: 'error', message: 'Bad program from the compiler' })
    return
  }
  return flashAndReport(board, name, `${program.length} bytes`, explainFlashError, (onPercent) =>
    flash(board, program, ({ phase, done, total }) => {
      // writing is the first half, reading back the second
      onPercent((((phase === 'write' ? 0 : total) + done) / (2 * total)) * 100)
    })
  )
}

// The end of an AVR or ESP32 upload: flash with `doFlash(onPercent)`, tell the room
async function flashAndReport(board, name, what, explain, doFlash) {
  if (!port) {
    say(`\n${RED}[the board was unplugged, ${name}'s code was not uploaded]${RESET}\n`)
    return
  }
  say(`${DIM}[flashing ${what}…]${RESET}\n`)
  publish({ phase: 'flashing', position: null, percent: 0 })
  try {
    await doFlash((value) => {
      // in steps of 5, so the room state changes 20 times, not per page
      const percent = Math.floor(value / 5) * 5
      if (percent !== status.percent) publish({ percent })
    })
  } catch (error) {
    say(`${RED}[flashing failed: ${explain(error, board)}]${RESET}\n`)
    publish({ ...boardStatus(), phase: port ? 'error' : 'off', message: port ? 'Flashing failed' : null })
    return
  }
  say(`${DIM}[uploaded ${name}'s code, the board runs it now]${RESET}\n`)
  publish(boardStatus())
}

// ---------------------------------------------------------------------
// MicroPython: no compile server; the station writes the .py files to the
// board through its raw REPL and imports the main one in the normal REPL,
// so the program's output and students' typing go through the monitor.

// a file name the board's file system and `import` take
const PY_FILE = /^[A-Za-z0-9_-]{1,40}(\.[A-Za-z0-9]{1,8})?$/
const PY_MODULE = /^[A-Za-z_][A-Za-z0-9_]*\.py$/

/**
 * The editor's message -> files for the board and the module to import.
 * One file is saved as student.py; in a project, main.py (or else the first
 * .py file) is the one that runs, and main.py is saved as student.py too.
 */
function toPythonFiles(code) {
  const { text, file } = parseProject(code)
  if (!file) return { files: [{ name: MICROPYTHON_FILE, content: text }], module: MICROPYTHON_FILE.slice(0, -3) }
  const names = Object.keys(file)
  const bad = names.find((name) => !PY_FILE.test(name))
  if (bad !== undefined) throw new Error(`"${plain(bad, 60)}" is no file name a MicroPython board takes (letters, digits, _ and -, no folders)`)
  const main = names.includes('main.py') ? 'main.py' : names.find((name) => PY_MODULE.test(name))
  if (!main) throw new Error(`the project has no .py file to run (files: ${names.join(', ') || 'none'})`)
  if (main === 'main.py' && names.includes(MICROPYTHON_FILE)) {
    throw new Error(`a project with main.py can't also have ${MICROPYTHON_FILE} (main.py is saved under that name)`)
  }
  const saved = (name) => (name === 'main.py' ? MICROPYTHON_FILE : name)
  return {
    files: names.map((name) => ({ name: saved(name), content: String(file[name]) })),
    module: saved(main).slice(0, -3),
  }
}

function explainMicroPythonError(error, board) {
  if (!port) return 'the board was unplugged'
  if (error instanceof SlowBootError) return error.message
  if (error instanceof NoReplError) {
    return `the board does not answer like MicroPython (${error.message}). Does it run MicroPython? ${board.noMicroPython || ''}`.trim()
  }
  if (error instanceof PythonError) {
    if (/OSError.*\b(28|ENOSPC)\b/.test(error.message)) return `the board's flash is full (${plain(error.message, 200)})`
    return `the board refused the file: ${plain(error.message, 200)}`
  }
  return error.message
}

async function runMicroPython(board, code, user) {
  const name = nameOf(user)
  let project
  try {
    project = toPythonFiles(code)
  } catch (error) {
    say(`\n${RED}[${name}'s code: ${error.message}]${RESET}\n`)
    return
  }
  const t = transport
  if (!t) {
    say(`\n${RED}[no board connected at the station, ${name}'s code was not uploaded]${RESET}\n`)
    return
  }
  const encoder = new TextEncoder()
  const files = project.files.map((f) => ({ name: f.name, bytes: encoder.encode(f.content) }))
  const total = files.reduce((n, f) => n + f.bytes.length, 0)

  say(`\n${DIM}[uploading ${name}'s code to the ${board.name} (${files.length > 1 ? `${files.length} files, ` : ''}${total} bytes)…]${RESET}\n`)
  publish({ phase: 'uploading', user, position: null, percent: 0, message: null })
  flushOutput()
  flashing = true
  const repl = new RawRepl(t)
  let inRawRepl = false
  try {
    await repl.enter()
    inRawRepl = true
    await repl.softReset()
    let done = 0
    for (const f of files) {
      await repl.writeFile(f.name, f.bytes, board.chunkSize, (n) => {
        const percent = total ? Math.floor(((done + n) / total) * 20) * 5 : 100
        if (percent !== status.percent) publish({ percent })
      })
      done += f.bytes.length
    }
  } catch (error) {
    say(`${RED}[uploading failed: ${explainMicroPythonError(error, board)}]${RESET}\n`)
    publish({ ...boardStatus(), phase: port ? 'error' : 'off', message: port ? 'Upload failed' : null })
    return
  } finally {
    repl.close()
    flashing = false
    // back to the normal REPL; its banner and prompt show in the terminal
    if (inRawRepl && transport === t) await repl.leave().catch(() => {})
  }
  if (transport !== t) {
    say(`\n${RED}[the board was unplugged, ${name}'s code was not started]${RESET}\n`)
    return
  }
  try {
    await t.write(encoder.encode(`import ${project.module}\r`))
  } catch (error) {
    say(`${RED}[could not start the program: ${error.message}]${RESET}\n`)
    publish({ ...boardStatus(), phase: 'error', message: 'Upload failed' })
    return
  }
  say(`${DIM}[uploaded ${name}'s code, the board runs it now; Ctrl-C in the terminal stops it]${RESET}\n`)
  publish(boardStatus())
}

// ---------------------------------------------------------------------
// ESP32

class StationError extends Error {}

async function runEsp32(board, artifact, name) {
  if (artifact.chip !== board.chip) {
    say(`${RED}[the compile server built the program for ${plain(artifact.chip, 40)}, the ${board.name} has an ${board.chip}]${RESET}\n`)
    publish({ ...boardStatus(), phase: 'error', message: 'Bad program from the server' })
    return
  }
  const bytes = artifact.images.reduce((n, i) => n + Math.floor((i.data.length * 3) / 4), 0)
  const what = `${artifact.images.length} images, about ${Math.round(bytes / 1024)} KB`
  return flashAndReport(board, name, what, explainEsp32Error, (onPercent) => flashEsp32(board, artifact, onPercent))
}

const ROM_NOT_ALLOWED =
  'the station has not allowed the board\'s bootloader port yet: click "Allow bootloader port" at the station once, then upload again'

/**
 * A native USB board (board.nativeUsb) running its sketch reboots into its
 * bootloader, another USB device: its port, once there (runJob checked that
 * the station may open it). The caller set switchingUsb.
 */
async function bootloaderPort(board, p) {
  if (isUsb(p, board.bootUsb)) return p
  await touch1200(p)
  const target = await waitForPort(board.bootUsb, ROM_WAIT_MS)
  if (target) return target
  // still its sketch's USB device: it ignored the 1200-baud signal
  if ((await serial.getPorts()).some((x) => isUsb(x, board.usb))) {
    throw new StationError(
      'the board did not switch to its bootloader. Double-tap its reset button (a board running MicroPython, e.g. an Alvik, needs that), then upload again.'
    )
  }
  // it switched, but this browser may not open the bootloader (any more)
  if (board.noUsbSerial) throw new StationError(`this browser may not open the board's bootloader. ${POLICY_HINT}`)
  Edrys.setItem('romPortAllowed', '')
  throw new StationError(
    'this browser may not open the board\'s bootloader. Press the board\'s reset button, click "Allow bootloader port" at the station, then upload again.'
  )
}

async function flashEsp32(board, artifact, onProgress) {
  const p = port
  flashing = true
  // the Nano ESP32 leaves as one USB device and comes back as the other
  if (board.nativeUsb) switchingUsb = true
  await stopMonitor()
  try {
    const target = board.nativeUsb ? await bootloaderPort(board, p) : p
    await flashImages(target, artifact, onProgress)
  } finally {
    flashing = false
    await reconnectBoard(board, p)
  }
}

/**
 * After a flash or the bootloader setup: reopen the monitor. A Nano ESP32
 * comes back as its sketch's USB device, maybe as a new port object.
 */
async function reconnectBoard(board, previous) {
  try {
    if (board.nativeUsb && switchingUsb) {
      const back = await waitForPort(board.usb, SKETCH_WAIT_MS)
      if (!back) {
        port = transport = null
        const hint = board.noUsbSerial ? ` ${POLICY_HINT}` : ''
        say(`\n${RED}[the board did not come back with its program; press its reset button or plug it in again.${hint}]${RESET}\n`)
        return
      }
      port = back
      watchDisconnect(back)
    } else if (port !== previous || previous.connected === false) {
      return
    }
    try {
      await startMonitor()
    } catch (error) {
      say(`\n${RED}[could not reopen the serial monitor: ${error.message}]${RESET}\n`)
    }
  } finally {
    switchingUsb = false
    setButtons()
  }
}

function explainEsp32Error(error, board) {
  // before `!port`: a Nano ESP32 left in its bootloader has no port either
  if (error instanceof StationError) return error.message
  if (error instanceof ChipMismatchError) {
    return `${error.message}. Check board in the station settings (it is set to ${board.name}).`
  }
  if (!port) return 'the board was unplugged'
  if (/failed to connect|timeout|timed out/i.test(error.message)) {
    return board.nativeUsb
      ? `the board did not answer (${error.message}). Press its reset button and upload again.`
      : `the board did not answer (${error.message}). Some boards need the BOOT button held while the upload starts.`
  }
  return error.message
}

// Sends Caterina's E (start the program); its answer is not needed
async function leaveCaterina(rom, board) {
  await rom.open({ baudRate: board.uploadBaud })
  const writer = rom.writable.getWriter()
  try {
    await writer.write(Uint8Array.of(0x45))
  } finally {
    writer.releaseLock()
    await rom.close().catch(() => {})
  }
}

// The one click Chrome needs before the module may open the Nano ESP32's ROM
// bootloader: reboot into it, let the station pick it, start the sketch again.
async function allowRomPort() {
  const { board } = configuredBoard()
  if (port && !busy && board?.protocol === 'updi') return allowDebugger(board)
  if (!port || busy || !board?.nativeUsb) return
  busy = true
  flashing = true
  switchingUsb = true
  const p = port
  document.getElementById('allow-rom-btn').disabled = true
  await stopMonitor()
  let rom = null
  try {
    await touch1200(p)
    // the chooser lists the bootloader as soon as the board has switched
    rom = await serial.requestPort({
      filters: [{ usbVendorId: board.bootUsb.vendor, usbProductId: board.bootUsb.product }],
    })
    Edrys.setItem('romPortAllowed', '1')
    if (board.protocol === 'esptool') await leaveBootloader(rom)
    // Caterina: E starts the program now instead of after ~10 s
    if (board.protocol === 'avr109') await leaveCaterina(rom, board)
    say(`\n${DIM}[bootloader port allowed: uploads to the ${board.name} work from now on]${RESET}\n`)
  } catch (error) {
    say(
      `\n${RED}[${rom ? `could not start the program again: ${error.message.replace(/\.+$/, '')}` : 'no bootloader port chosen'}. ` +
        `If the board stays silent, press its reset button.]${RESET}\n`
    )
  } finally {
    flashing = false
    document.getElementById('allow-rom-btn').disabled = false
    await reconnectBoard(board, p)
    busy = false
    publish(boardStatus())
    pump()
  }
}

// Chrome's chooser for the debugger's HID interface (needs this click)
async function allowDebugger(board) {
  if (!navigator.hid) return say(`\n${RED}[${NO_HID}]${RESET}\n`)
  const { vendor, product } = board.usb
  let devices = []
  try {
    devices = await navigator.hid.requestDevice({ filters: [{ vendorId: vendor, productId: product }] })
  } catch (error) {
    say(`\n${RED}[this browser may not use the debugger: ${error.message}]${RESET}\n`)
    return
  }
  if (!devices.length) return say(`\n${RED}[no debugger chosen]${RESET}\n`)
  Edrys.setItem('romPortAllowed', '1')
  setButtons()
  say(`\n${DIM}[debugger allowed: uploads to the ${board.name} work from now on]${RESET}\n`)
}

// One flash at a time; a user's newer code replaces their waiting one and
// keeps its place in line.
function enqueue(user, code) {
  const job = waiting.find((j) => j.user === user)
  if (job) job.code = code
  else waiting.push({ user, code })
  publish()
  pump()
}

async function pump() {
  if (busy) return
  const job = waiting.shift()
  if (!job) return
  busy = true
  publish()
  try {
    await runJob(job)
  } catch (error) {
    say(`${RED}[unexpected error: ${error.message}]${RESET}\n`)
    publish(boardStatus())
  } finally {
    busy = false
    pump()
  }
}

async function startStation() {
  // After a reload the port is closed, whatever the state says
  publish(boardStatus())
  document.getElementById('station-controls').hidden = false
  setupSettings()

  if (!serial) {
    say(`${RED}[this station's browser has no Web Serial: open the station in Chrome, Edge or Firefox]${RESET}\n`)
    document.getElementById('connect-btn').disabled = true
    return
  }

  const { board, error } = configuredBoard()
  if (error) term.writeln(`\r\n${RED}[${error}]${RESET}`)
  if (board?.protocol === 'esptool') {
    // early, so a blocked CDN shows before the first upload
    loadEsptool().catch((e) => term.writeln(`\r\n${RED}[${e.message}: ESP32 uploads won't work]${RESET}`))
  }
  // early, so a compiler or server problem shows before the first upload
  if (inBrowser(board)) preloadCompiler()
  checkServer()
  document.getElementById('allow-rom-btn').addEventListener('click', allowRomPort)

  document.getElementById('connect-btn').addEventListener('click', async () => {
    try {
      await connectPort(await serial.requestPort())
    } catch (error) {
      term.writeln(`\r\n${t('noPort', { error: error.message })}`)
    }
  })
  document.getElementById('disconnect-btn').addEventListener('click', disconnectPort)

  // a port granted once is reopened without a click, after a reload or replug
  serial.addEventListener?.('connect', (event) => {
    if (!port && !switchingUsb) connectPort(event.target)
  })
  const ports = await serial.getPorts()
  // the board's sketch rather than its bootloader, if both were granted
  const bootUsb = board?.bootUsb || {}
  const granted = ports.find((p) => !isUsb(p, bootUsb)) || ports[0]
  if (granted) await connectPort(granted)
  else term.writeln('\r\n' + t('connectHint', { button: t('connect') }))
}

function drawBoardInfo() {
  const { board, error } = configuredBoard()
  document.getElementById('board-info').textContent = board ? t('boardInfo', { board: board.name, baud: monitorBaud() }) : error
}

function setupSettings() {
  const panel = document.getElementById('settings')
  const button = document.getElementById('settings-btn')
  const server = document.getElementById('server')
  const { board, error } = configuredBoard()

  drawBoardInfo()
  // the panel only holds the compile server's address; the pill already shows board and baud
  button.hidden = !usesServer(board)
  server.value = Edrys.getItem('server') || ''
  server.placeholder = classServer()

  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden
    button.setAttribute('aria-expanded', String(!panel.hidden))
  })
  panel.addEventListener('submit', (event) => event.preventDefault())
  server.addEventListener('change', () => {
    const value = server.value.trim()
    // the class's own address is no override: later changes of it apply again
    Edrys.setItem('server', value && value.replace(/\/+$/, '') !== classServer().replace(/\/+$/, '') ? value : '')
    checkServer()
  })
}

// the last check's text key and address, drawn again when the language changes
let serverCheck = null

function drawServerCheck() {
  document.getElementById('server-check').textContent = serverCheck ? t(serverCheck.key, { server: serverCheck.server }) : ''
}

// Station only: is the compile server reachable? (GET /health; a server that
// refuses this page sends no CORS headers, which also reads as "not reachable")
async function checkServer() {
  const info = document.getElementById('server-check')
  const { board } = configuredBoard()
  // MicroPython boards and the browser compiler need no compile server
  if (!usesServer(board)) {
    serverCheck = null
    drawServerCheck()
    return
  }
  const server = serverUrl()
  serverCheck = { key: 'checking', server }
  drawServerCheck()
  let ok = false
  try {
    const response = await fetch(`${server}/health`, { cache: 'no-store' })
    ok = response.ok
  } catch {}
  // the address was changed again meanwhile: that check reports
  if (serverUrl() !== server) return
  serverCheck = { key: ok ? 'reachable' : 'unreachable', server }
  drawServerCheck()
  info.classList.toggle('error', !ok)
  term.writeln(`\r\n${ok ? DIM : RED}[${t(serverCheck.key, { server })}]${RESET}`)
}

// ---------------------------------------------------------------------
// Every role

// onKey, not onData: onData also carries xterm's automatic replies to
// terminal queries, which every peer would send.
term.onKey((e) => Edrys.sendMessage(INPUT, e.key))

Edrys.onReady(() => {
  Edrys.onMessage(({ from, subject, body }) => {
    // only the station speaks for the board (`from` is signed)
    if (subject === OUTPUT) {
      if (Edrys.liveClass.users[from]?.role === 'station') term.write(String(body))
    } else if (subject === DENIED) {
      if (senderRole(from) === 'station') term.write(`\r\n${DIM}[${t('notAllowed')}]${RESET}\r\n`)
    } else if (Edrys.role !== 'station') return
    // the listener also hears other modules: check only what controls the board
    else if (subject !== INPUT && subject !== runCommand()) return
    else if (!mayControl(from)) deny(from, subject)
    else if (subject === INPUT) serialWrite(String(body), from)
    else if (subject === runCommand() && body !== undefined && body !== null) enqueue(from, body)
  }, true)

  // the status, and names that change
  Edrys.onUpdate(renderStatus)
  renderStatus()

  if (Edrys.role === 'station') startStation()
  else term.writeln(t('intro'))
})

// Text already in the terminal stays as written
Edrys.onLanguage?.(() => {
  translatePage()
  if (!Edrys.ready) {
    document.getElementById('badge').textContent = t('loading')
    return
  }
  renderStatus()
  if (Edrys.role === 'station') {
    drawBoardInfo()
    drawServerCheck()
  }
})
