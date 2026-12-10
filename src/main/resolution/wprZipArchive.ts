import zlib from 'node:zlib'

export interface ZipEntryInput {
  name: string
  data: Buffer
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getUTCFullYear())
  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  const hours = date.getUTCHours()
  const mins = date.getUTCMinutes()
  const secs = Math.floor(date.getUTCSeconds() / 2)
  const dosTime = (hours << 11) | (mins << 5) | secs
  const dosDate = ((year - 1980) << 9) | (month << 5) | day
  return { dosTime, dosDate }
}

/**
 * Validates archive entry names against path traversal, null bytes, backslashes, and absolute paths.
 */
export function sanitizeZipEntryName(rawName: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0') || normalized.includes(':')) {
    throw new Error(`UNSAFE_ZIP_PATH: "${rawName}"`)
  }
  const parts = normalized.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`UNSAFE_ZIP_PATH: "${rawName}"`)
  }
  return normalized
}

/**
 * Pure Node.js standard PKZIP builder (UTF-8 filenames, Deflate compression)
 * compatible with Python zipfile, macOS unzip, Windows Explorer, and Expand-Archive.
 */
export function buildZipBuffer(entries: ZipEntryInput[], mtime: Date = new Date()): Buffer {
  const { dosTime, dosDate } = dosDateTime(mtime)
  const UTF8_FLAG = 0x0800
  const localChunks: Buffer[] = []
  const centralChunks: Buffer[] = []
  const seenNames = new Set<string>()
  let offset = 0

  for (const entry of entries) {
    const cleanName = sanitizeZipEntryName(entry.name)
    if (seenNames.has(cleanName)) {
      throw new Error(`DUPLICATE_ZIP_ENTRY: "${cleanName}"`)
    }
    seenNames.add(cleanName)

    const nameBuf = Buffer.from(cleanName, 'utf8')
    const rawData = entry.data
    const crc = (zlib as any).crc32 ? (zlib as any).crc32(rawData) >>> 0 : crc32Fallback(rawData)
    const compressed = zlib.deflateRawSync(rawData, { level: 6 })
    const useDeflate = compressed.length < rawData.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? compressed : rawData

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0) // Local file header signature
    localHeader.writeUInt16LE(20, 4) // Version needed (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localChunks.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0) // Central file header signature
    centralHeader.writeUInt16LE(0x031e, 4) // Version made by (Unix, 3.0)
    centralHeader.writeUInt16LE(20, 6) // Version needed
    centralHeader.writeUInt16LE(UTF8_FLAG, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38) // Regular file permissions (no symlink)
    centralHeader.writeUInt32LE(offset, 42)

    centralChunks.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + payload.length
  }

  const centralDirBuf = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // EOCD signature
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, centralDirBuf, eocd])
}

/**
 * Pure Node.js PKZIP reader matching buildZipBuffer.
 * Validates entry paths against traversal and verifies CRC32 checksums.
 */
export function readZipBuffer(zipBuffer: Buffer): Map<string, Buffer> {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('INVALID_ZIP: Archive too small.')
  }

  let eocdOffset = -1
  const minOffset = Math.max(0, zipBuffer.length - 65557)
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('INVALID_ZIP: End of central directory not found.')
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10)
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16)
  const out = new Map<string, Buffer>()
  let cursor = centralDirOffset

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > eocdOffset || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`INVALID_ZIP: Corrupt central directory header at index ${idx}.`)
    }
    const method = zipBuffer.readUInt16LE(cursor + 10)
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16)
    const compSize = zipBuffer.readUInt32LE(cursor + 20)
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24)
    const nameLen = zipBuffer.readUInt16LE(cursor + 28)
    const extraLen = zipBuffer.readUInt16LE(cursor + 30)
    const commentLen = zipBuffer.readUInt16LE(cursor + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42)
    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`INVALID_ZIP: Corrupt local header for "${rawName}".`)
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compData = zipBuffer.subarray(dataStart, dataStart + compSize)

    let inflated: Buffer
    if (method === 0) {
      inflated = Buffer.from(compData)
    } else if (method === 8) {
      inflated = zlib.inflateRawSync(compData)
    } else {
      throw new Error(`UNSUPPORTED_ZIP_METHOD: Unsupported compression method ${method} for "${rawName}".`)
    }

    if (inflated.length !== uncompSize) {
      throw new Error(`INVALID_ZIP: Size mismatch for "${rawName}".`)
    }
    const actualCrc = (zlib as any).crc32 ? (zlib as any).crc32(inflated) >>> 0 : crc32Fallback(inflated)
    if (actualCrc !== expectedCrc) {
      throw new Error(`INVALID_ZIP_CRC: CRC32 mismatch for "${rawName}".`)
    }

    const cleanName = sanitizeZipEntryName(rawName)
    out.set(cleanName, inflated)
  }

  return out
}

let crcTable: Uint32Array | null = null
function crc32Fallback(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let j = 0; j < 8; j++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      }
      crcTable[i] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}
