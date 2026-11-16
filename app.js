import { FitAddon } from './xterm/xterm-addon-fit.js'
import { Stk500, SignatureError, VerifyError, toHex } from './lib/stk500.js'
import { Stk500v2 } from './lib/stk500v2.js'
import { parseIntelHex } from './lib/intel-hex.js'
import { SerialTransport, resetIntoBootloader } from './lib/serial-transport.js'
// timers that keep their pace while the station tab is in the background
import { after, sleep } from './lib/timers.js'

// ---------------------------------------------------------------------
// Contract

// Messages of this module (same URL, so no promiscuous listener needed)
const OUTPUT = 'station-flasher.output' // station -> room: text for the terminal
const INPUT = 'station-flasher.input' // room -> station: keystrokes for the board
// Room state: what the station is doing, so late joiners see it
const STATUS = 'station-flasher.status'

// Uploads come from the editor module: Edrys.sendMessage(runCommand, code),
// code = the sketch, or JSON {file: {name: content}} in multi-file mode.
const DEFAULT_RUN_COMMAND = 'execute'
const DEFAULT_BAUD = 9600
// The public compile server's address goes here once it is deployed; until
// then a server on the station computer (edrys-compile-server).
const DEFAULT_SERVER = 'http://localhost:8080'

const ATMEGA328P = [0x1e, 0x95, 0x0f]
// protocol: stk500v1 (optiboot, ATmegaBOOT) or stk500v2 (the Mega's stk500boot)
const BOARDS = {
  uno: {
    name: 'Arduino Uno',
    fqbn: 'arduino:avr:uno',
    protocol: 'stk500v1',
    uploadBaud: 115200,
    signature: ATMEGA328P,
    pageSize: 128,
    maxSize: 32256,
  },
  nano: {
    name: 'Arduino Nano',
    fqbn: 'arduino:avr:nano',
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
    protocol: 'stk500v1',
    uploadBaud: 57600,
    signature: ATMEGA328P,
    pageSize: 128,
    maxSize: 30720,
  },
  mega: {
    name: 'Arduino Mega 2560',
    fqbn: 'arduino:avr:mega',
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
}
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
}
const CHIPS = {
  '1e950f': 'ATmega328P (Uno, Nano)',
  '1e9514': 'ATmega328',
  '1e9406': 'ATmega168 (old Nano)',
  '1e9801': 'ATmega2560 (Mega)',
  '1e9587': 'ATmega32U4 (Leonardo, Micro)',
}

const POLL_MS = 1000
const COMPILE_TIMEOUT_MS = 5 * 60_000
// per command; a Mega page is twice as big, and AVR068 allows its bootloader more
const STK_TIMEOUT_MS = { stk500v1: 400, stk500v2: 1000 }
const MAX_CODE = 250_000 // the server takes 256 KB per request
const MAX_LOG = 8000
const OUTPUT_FLUSH_MS = 50

const STATUS_TEXT = {
  off: 'No board connected',
  ready: 'Running',
  compiling: 'Compiling',
  flashing: 'Flashing',
  error: 'Error',
}
// status -> pill colour (edrys-module.css)
const PILL = { off: '', ready: 'ok', compiling: 'warn', flashing: 'warn', error: 'error' }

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

function monitorBaud() {
  const baud = parseInt(setting('baud'))
  return baud > 0 ? baud : DEFAULT_BAUD
}

function runCommand() {
  const value = setting('runCommand')
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_RUN_COMMAND
}

// ---------------------------------------------------------------------
// Status (written by the station, shown by everyone)

// for text the station sends to the whole room
function nameOf(user) {
  const u = Edrys.liveClass.users[user]
  return u?.username || u?.displayName || 'someone'
}

// for this viewer's own screen
function whose(user) {
  return user === Edrys.username ? 'your' : `${nameOf(user)}'s`
}

function renderStatus() {
  const status = Edrys.getState(STATUS, 'Value')
  const badge = document.getElementById('badge')
  const queue = document.getElementById('queue')
  if (!status) {
    badge.className = 'edrys-pill'
    badge.textContent = 'Waiting for the station…'
    queue.textContent = ''
    return
  }

  let text = STATUS_TEXT[status.phase] || status.phase
  if (status.phase === 'ready') text += ` · ${status.board} · ${status.baud} baud`
  if (status.phase === 'compiling') {
    text = `Compiling ${whose(status.user)} code`
    if (status.position) text += ` · server queue #${status.position}`
  }
  if (status.phase === 'flashing') text = `Flashing ${whose(status.user)} code · ${status.percent || 0} %`
  if (status.phase === 'error') text = status.message || text
  badge.className = ('edrys-pill ' + (PILL[status.phase] || '')).trim()
  badge.textContent = text

  const waiting = status.queue || []
  const mine = waiting.indexOf(Edrys.username)
  queue.textContent = !waiting.length
    ? ''
    : mine >= 0
      ? `Your code is #${mine + 1} in line`
      : `${waiting.length} waiting`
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
  '2341:0070': 'Arduino Nano ESP32',
  '2341:0036': 'Arduino Leonardo',
  '2341:8036': 'Arduino Leonardo',
  '2341:0037': 'Arduino Micro',
  '2341:8037': 'Arduino Micro',
  '2341:0058': 'Arduino Nano Every',
  '2341:0069': 'Arduino Uno R4 Minima',
  '2341:1002': 'Arduino Uno R4 WiFi',
}
const UNSUPPORTED_VENDORS = {
  0x2e8a: 'Raspberry Pi board (RP2040)',
  0x303a: 'Espressif board (ESP32)',
}

// Supported boards that can be told apart by their USB id. Nanos and clones
// use generic USB chips (FTDI, CH340), so they aren't listed.
const SUPPORTED_USB = {
  '2341:0001': 'uno',
  '2341:0043': 'uno',
  '2341:0243': 'uno',
  '2a03:0043': 'uno',
  '2341:0010': 'mega',
  '2341:0042': 'mega',
  '2a03:0042': 'mega',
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
  selected.addEventListener('disconnect', () => {
    if (port !== selected) return
    port = transport = null
    publish(boardStatus())
    say(`\n${RED}[board disconnected]${RESET}\n`)
  })
  setButtons()
  publish(boardStatus())
  const detected = unsupportedBoard()
  if (detected) {
    say(`\n${RED}[${unsupportedText(detected)}. Uploads won't work; the serial monitor does (${monitorBaud()} baud).]${RESET}\n`)
  } else {
    const configured = configuredBoard().board
    say(`\n${DIM}[board connected: ${configured?.name || 'unknown board'}, serial monitor at ${monitorBaud()} baud]${RESET}\n`)
    const looksLike = usbBoard()
    if (configured && looksLike && looksLike !== configured) {
      say(
        `${RED}[the station's board looks like an ${looksLike.name}, but the class is set to ${configured.name}. ` +
          `Uploads will fail until board is set right in the module's station settings.]${RESET}\n`
      )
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
}

async function serialWrite(text, from) {
  if (flashing) return say(`\n${DIM}[the board is being flashed, input not sent]${RESET}\n`, from)
  if (!transport) return say(`\n${DIM}[no board connected at the station, input not sent]${RESET}\n`, from)
  try {
    await transport.write(new TextEncoder().encode(text))
  } catch (error) {
    say(`\n${RED}[write failed: ${error.message}]${RESET}\n`)
  }
}

// The editor's message -> files for the compile server
function toFiles(code) {
  const text = typeof code === 'string' ? code : JSON.stringify(code)
  if (text.length > MAX_CODE) throw new Error(`the code is too long (${text.length} characters, at most ${MAX_CODE})`)
  let project = null
  try {
    project = JSON.parse(text)
  } catch {}
  if (!project || typeof project.file !== 'object' || project.file === null || Array.isArray(project.file)) {
    return { files: [{ name: 'sketch.ino', content: text }] }
  }
  const names = Object.keys(project.file)
  const inos = names.filter((name) => name.endsWith('.ino'))
  if (!inos.length) throw new Error(`the project has no .ino file (files: ${names.join(', ') || 'none'})`)
  const main = inos.includes('sketch.ino') ? 'sketch.ino' : inos[0]
  return {
    files: names.map((name) => ({ name, content: String(project.file[name]) })),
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

async function compile(board, { files, main }, onPosition) {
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
      if (job.artifact?.type !== 'hex' || typeof job.artifact.data !== 'string') {
        throw new Error('compile server sent no hex file')
      }
      return { hex: job.artifact.data, log: job.log || '' }
    }
  }
}

async function flash(board, program, onProgress) {
  flashing = true
  // `port` becomes null if the board is unplugged meanwhile
  const p = port
  await stopMonitor()
  try {
    await p.open({ baudRate: board.uploadBaud })
    const t = new SerialTransport(p)
    try {
      await resetIntoBootloader(p)
      if (board.bootDelay) await sleep(board.bootDelay)
      const programmer = board.protocol === 'stk500v2' ? new Stk500v2() : new Stk500()
      await programmer.bootload(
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
      await p.close().catch(() => {})
    }
  } finally {
    flashing = false
    // unplugged during the flash: the disconnect handler cleared `port`
    if (port) {
      try {
        await startMonitor()
      } catch (error) {
        say(`\n${RED}[could not reopen the serial monitor: ${error.message}]${RESET}\n`)
      }
    }
  }
}

function explainFlashError(error, board) {
  if (!port) return 'the board was unplugged'
  if (error instanceof SignatureError) {
    const chip = CHIPS[toHex(error.actual)] || `unknown chip ${toHex(error.actual)}`
    return `the board is a ${chip}, not a ${board.name}. Check board in the station settings.`
  }
  if (error instanceof VerifyError) return 'the program read back from the board differs from what was written. Try again.'
  if (/timeout/.test(error.message)) {
    const looksLike = usbBoard()
    if (looksLike && looksLike !== board) {
      return `the board did not answer (${error.message}). It looks like an ${looksLike.name}: set board in the station settings.`
    }
    const other = board.uploadBaud === 57600 ? 'Arduino Nano' : 'Arduino Nano (old bootloader)'
    return (
      `the board did not answer (${error.message}). Is it an ${board.name}? ` +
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
      publish({ ...boardStatus(), phase: 'error', message: 'Compile server problem' })
    }
    return
  }
  if (result.log.trim()) say(`${DIM}${plain(result.log)}${RESET}\n`)

  let program
  try {
    program = parseIntelHex(result.hex)
    if (program.length > board.maxSize) {
      throw new Error(`the program needs ${program.length} bytes, the ${board.name} holds ${board.maxSize}`)
    }
  } catch (error) {
    say(`${RED}[${error.message}]${RESET}\n`)
    publish({ ...boardStatus(), phase: 'error', message: 'Bad program from the server' })
    return
  }
  if (!port) {
    say(`\n${RED}[the board was unplugged, ${name}'s code was not uploaded]${RESET}\n`)
    return
  }

  say(`${DIM}[flashing ${program.length} bytes…]${RESET}\n`)
  publish({ phase: 'flashing', position: null, percent: 0 })
  try {
    await flash(board, program, ({ phase, done, total }) => {
      // writing is the first half, reading back the second
      const percent = Math.floor(((phase === 'write' ? 0 : total) + done) / (2 * total) * 20) * 5
      if (percent !== status.percent) publish({ percent })
    })
  } catch (error) {
    say(`${RED}[flashing failed: ${explainFlashError(error, board)}]${RESET}\n`)
    publish({ ...boardStatus(), phase: port ? 'error' : 'off', message: port ? 'Flashing failed' : null })
    return
  }
  say(`${DIM}[uploaded ${name}'s code, the board runs it now]${RESET}\n`)
  publish(boardStatus())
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

  if (!('serial' in navigator)) {
    say(`${RED}[this station's browser has no Web Serial: open the station in Chrome or Edge]${RESET}\n`)
    document.getElementById('connect-btn').disabled = true
    return
  }

  const { error } = configuredBoard()
  if (error) term.writeln(`\r\n${RED}[${error}]${RESET}`)

  document.getElementById('connect-btn').addEventListener('click', async () => {
    try {
      await connectPort(await navigator.serial.requestPort())
    } catch (error) {
      term.writeln(`\r\n[no port chosen: ${error.message}]`)
    }
  })
  document.getElementById('disconnect-btn').addEventListener('click', disconnectPort)

  // a port granted once is reopened without a click, after a reload or replug
  navigator.serial.addEventListener?.('connect', (event) => {
    if (!port) connectPort(event.target)
  })
  const [granted] = await navigator.serial.getPorts()
  if (granted) await connectPort(granted)
  else term.writeln('\r\nConnect the board with USB and click "Connect board".')
}

function setupSettings() {
  const panel = document.getElementById('settings')
  const button = document.getElementById('settings-btn')
  const server = document.getElementById('server')
  const { board, error } = configuredBoard()

  document.getElementById('board-info').textContent = board
    ? `Board: ${board.name}, serial monitor ${monitorBaud()} baud (set by the teacher in the module's station settings).`
    : error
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
  })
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
    } else if (Edrys.role !== 'station') return
    else if (subject === INPUT) serialWrite(String(body), from)
    else if (subject === runCommand() && body !== undefined && body !== null) enqueue(from, body)
  }, true)

  // the status, and names that change
  Edrys.onUpdate(renderStatus)
  renderStatus()

  if (Edrys.role === 'station') startStation()
  else term.writeln('Upload code with the editor. The board\'s serial output appears here; type here to send to it.')
})
