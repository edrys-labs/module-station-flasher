/**
 * Intel HEX -> the program as bytes from address 0, gaps filled with 0xff
 * (erased flash), padded to an even length (the bootloader writes words).
 * Throws on a malformed file, so a broken download is never flashed.
 */
export function parseIntelHex(text, maxSize = 0x40000) {
  const chunks = []
  let base = 0
  let end = 0
  let sawEof = false

  const lines = String(text).split(/\r?\n/)
  for (let n = 0; n < lines.length && !sawEof; n++) {
    const line = lines[n].trim()
    if (!line) continue
    const where = `line ${n + 1}`
    if (!/^:([0-9a-fA-F]{2})+$/.test(line)) throw new Error(`hex file, ${where}: not a record`)

    const bytes = new Uint8Array((line.length - 1) / 2)
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(line.substr(1 + i * 2, 2), 16)
    const count = bytes[0]
    if (bytes.length !== count + 5) throw new Error(`hex file, ${where}: wrong length`)
    if (bytes.reduce((sum, b) => sum + b, 0) & 0xff) throw new Error(`hex file, ${where}: bad checksum`)

    const offset = (bytes[1] << 8) | bytes[2]
    const type = bytes[3]
    const data = bytes.subarray(4, 4 + count)

    if (type === 0x00) {
      const address = base + offset
      if (address + count > maxSize) throw new Error(`hex file, ${where}: address 0x${address.toString(16)} is too high`)
      chunks.push({ address, data })
      end = Math.max(end, address + count)
    } else if (type === 0x01) {
      sawEof = true
    } else if (type === 0x02) {
      base = ((data[0] << 8) | data[1]) * 16 // extended segment address
    } else if (type === 0x04) {
      base = ((data[0] << 8) | data[1]) * 65536 // extended linear address
    } else if (type !== 0x03 && type !== 0x05) {
      throw new Error(`hex file, ${where}: unknown record type ${type}`)
    } // 03/05: start address, not needed for flashing
  }
  if (!sawEof) throw new Error('hex file is incomplete (no end-of-file record)')
  if (!end) throw new Error('hex file contains no program')

  const program = new Uint8Array(end + (end % 2)).fill(0xff)
  for (const { address, data } of chunks) program.set(data, address)
  return program
}
