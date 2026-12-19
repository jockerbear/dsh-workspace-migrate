// zipfs.js — minimal zero-dependency ZIP reader/writer for the migration plugin.
// Transport envelope only: the bundle format inside the archive is unchanged.
// Writer: store/deflate entries with UTF-8 names; ZIP64 when any 32-bit field
// overflows (entry extra 0x0001 + ZIP64 EOCD + locator, ZIP32 EOCD sentinels),
// plain ZIP32 layout for ordinary archives. Reader: fd-driven — tail scan for
// EOCD/ZIP64 locator, one central-directory block, then per-entry positioned
// reads (the archive is never slurped into memory); CRC-checked, ZIP64-aware,
// and hardened against zip-slip (entry paths are forced under the destination
// root or refused).

import { promises as fsp, createReadStream, createWriteStream } from 'node:fs'
import { join, resolve, sep, dirname } from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { deflateRawSync, inflateRawSync, createDeflateRaw, createInflateRaw } from 'node:zlib'

// ── CRC32 (table-driven, zip-compatible) ───────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// Incremental CRC + byte counter for streamed entries (source side for
// writers, decompressed side for readers).
function crcTracker() {
  let state = 0xffffffff
  let size = 0
  return {
    update(buffer) {
      for (let i = 0; i < buffer.length; i += 1) state = CRC_TABLE[(state ^ buffer[i]) & 0xff] ^ (state >>> 8)
      size += buffer.length
    },
    size: () => size,
    digest: () => (state ^ 0xffffffff) >>> 0,
  }
}

function countingTransform(tracker) {
  return new Transform({
    transform(chunk, _encoding, callback) {
      tracker.update(chunk)
      callback(null, chunk)
    },
  })
}

// ── DOS time ───────────────────────────────────────────────────────────────

function dosDateTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

// ── shared constants ───────────────────────────────────────────────────────

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const EXTRA_ZIP64 = 0x0001
const FLAG_UTF8 = 0x0800
const U16_MAX = 0xffff
const U32_MAX = 0xffffffff
// Refuse >4GiB-1 entries (zip-bomb guard). Raised from 2 GiB to 4 GiB-1 to
// match the .large/ policy: files bigger than 4 GiB never enter a bundle.
const MAX_ENTRY_BYTES = 4 * 1024 * 1024 * 1024 - 1
// Entries above this size are never held in memory: written/read as streams.
const STREAM_ENTRY_BYTES = 256 * 1024 * 1024
// zipReadEntry only serves small metadata (manifest.json/state.json/
// workspaces.json); bigger entries must go through zipExtract.
const READ_ENTRY_MAX_BYTES = 64 * 1024 * 1024

// Win32 device names are resolved before the filesystem sees them; an entry
// named e.g. "CON" would write to the console device instead of a file.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

// Payload that is already compressed gains nothing from deflate.
const STORED_EXT = new Set(['.zst', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.gz', '.br', '.woff', '.woff2'])

async function walkFiles(root, prefix = '') {
  const out = []
  const entries = await fsp.readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await walkFiles(root, rel)))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

function isStoredName(name) {
  const dot = name.lastIndexOf('.')
  return dot >= 0 && STORED_EXT.has(name.slice(dot).toLowerCase())
}

// ── zip64 plumbing ─────────────────────────────────────────────────────────

// 0xFFFFFFFF/0xFFFF double as "see the zip64 extra field" sentinels, so a real
// value at the sentinel boundary must also travel through zip64.
const needsZip64 = (value) => value >= U32_MAX

// Entry-level 0x0001 extra field: 8-byte values in the fixed APPNOTE order
// (original size, compressed size, local header offset), only the ones needed.
function zip64Extra(values) {
  const extra = Buffer.alloc(4 + values.length * 8)
  extra.writeUInt16LE(EXTRA_ZIP64, 0)
  extra.writeUInt16LE(values.length * 8, 2)
  values.forEach((value, index) => extra.writeBigUInt64LE(BigInt(value), 4 + index * 8))
  return extra
}

// ── writer ─────────────────────────────────────────────────────────────────

// Local header. When a zip64 extra is attached both 32-bit size fields become
// sentinels and the extra carries both 8-byte values — self-consistent and
// readable by sentinel-driven readers (e.g. Python zipfile).
function buildLocal(nameBuf, method, time, date, crc, csize, usize, extra) {
  const local = Buffer.alloc(30)
  const zip64 = extra.length > 0
  local.writeUInt32LE(SIG_LOCAL, 0)
  local.writeUInt16LE(zip64 ? 45 : 20, 4)
  local.writeUInt16LE(FLAG_UTF8, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt16LE(time, 10)
  local.writeUInt16LE(date, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(zip64 ? U32_MAX : csize, 18)
  local.writeUInt32LE(zip64 ? U32_MAX : usize, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(extra.length, 28)
  return local
}

// Central header + its zip64 extra (only the fields that overflow, in order).
function buildCentral(nameBuf, method, time, date, crc, csize, usize, offset) {
  const zip64Values = []
  if (needsZip64(usize)) zip64Values.push(usize)
  if (needsZip64(csize)) zip64Values.push(csize)
  if (needsZip64(offset)) zip64Values.push(offset)
  const extra = zip64Values.length > 0 ? zip64Extra(zip64Values) : Buffer.alloc(0)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(SIG_CENTRAL, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(extra.length > 0 ? 45 : 20, 6)
  central.writeUInt16LE(FLAG_UTF8, 8)
  central.writeUInt16LE(method, 10)
  central.writeUInt16LE(time, 12)
  central.writeUInt16LE(date, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(needsZip64(csize) ? U32_MAX : csize, 20)
  central.writeUInt32LE(needsZip64(usize) ? U32_MAX : usize, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  central.writeUInt16LE(extra.length, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt32LE(0, 36)
  central.writeUInt32LE(needsZip64(offset) ? U32_MAX : offset, 42)
  return { central, extra }
}

async function writeAt(fd, position, buffer) {
  let done = 0
  while (done < buffer.length) {
    const { bytesWritten } = await fd.write(buffer, done, buffer.length - done, position + done)
    if (bytesWritten <= 0) throw new Error('zip 写入失败：磁盘写入被中断')
    done += bytesWritten
  }
}

// Sequential positioned sink so streamed payloads never sit in memory.
function fdSink(fd, start) {
  let position = start
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      fd.write(chunk, 0, chunk.length, position).then((result) => {
        position += result.bytesWritten
        callback()
      }, callback)
    },
  })
  return { stream, endPosition: () => position }
}

// Stream one source file into the archive. CRC is taken from the source side;
// the caller patches the local header once the compressed size is known.
async function streamEntry(fd, dataStart, source, method) {
  const tracker = crcTracker()
  const sink = fdSink(fd, dataStart)
  const stages = [createReadStream(source), countingTransform(tracker)]
  if (method === 8) stages.push(createDeflateRaw({ level: 6 }))
  stages.push(sink.stream)
  await pipeline(...stages)
  return { crc: tracker.digest(), csize: sink.endPosition() - dataStart, usize: tracker.size() }
}

/**
 * Compress `srcDir` into `zipPath`. Returns { files, bytes } for the payload.
 * The caller owns atomic placement of the finished archive (tmp+rename).
 */
export async function zipDirectory(srcDir, zipPath) {
  const names = (await walkFiles(srcDir)).sort()
  const fd = await fsp.open(zipPath, 'w')
  try {
    const centrals = []
    let offset = 0
    let bytes = 0
    let anyZip64 = false
    for (const name of names) {
      const source = join(srcDir, ...name.split('/'))
      const { size } = await fsp.stat(source)
      if (size > MAX_ENTRY_BYTES) throw new Error(`zip 条目过大，拒绝打包（超过 4 GiB）：${name}`)
      const nameBuf = Buffer.from(name, 'utf8')
      const { time, date } = dosDateTime()
      const entryOffset = offset
      let method = 0
      let crc = 0
      let csize = 0
      let extra = Buffer.alloc(0)
      if (size <= STREAM_ENTRY_BYTES) {
        const content = await fsp.readFile(source)
        crc = crc32(content)
        let payload = content
        if (!isStoredName(name)) {
          const packed = deflateRawSync(content, { level: 6 })
          if (packed.length < content.length) {
            payload = packed
            method = 8
          }
        }
        csize = payload.length
        const local = buildLocal(nameBuf, method, time, date, crc, csize, size, extra)
        await writeAt(fd, entryOffset, Buffer.concat([local, nameBuf, extra]))
        await writeAt(fd, entryOffset + local.length + nameBuf.length + extra.length, payload)
        offset = entryOffset + local.length + nameBuf.length + extra.length + payload.length
      } else {
        // Big entry: local header first (patched once sizes are known), then
        // the payload straight from the source file — no whole-entry buffer.
        method = isStoredName(name) ? 0 : 8
        if (size >= U32_MAX) extra = zip64Extra([0, 0])
        const placeholder = buildLocal(nameBuf, method, time, date, 0, 0, 0, extra)
        await writeAt(fd, entryOffset, Buffer.concat([placeholder, nameBuf, extra]))
        offset = entryOffset + placeholder.length + nameBuf.length + extra.length
        let streamed = await streamEntry(fd, offset, source, method)
        if (method === 8 && (streamed.csize >= size || needsZip64(streamed.csize))) {
          // deflate did not shrink (or cannot be represented in 32 bits):
          // store the entry instead and drop the compressed tail.
          method = 0
          streamed = await streamEntry(fd, offset, source, 0)
          await fd.truncate(offset + size)
        }
        crc = streamed.crc
        csize = streamed.csize
        const finalLocal = buildLocal(nameBuf, method, time, date, crc, csize, size, extra)
        const finalExtra = size >= U32_MAX ? zip64Extra([size, csize]) : Buffer.alloc(0)
        await writeAt(fd, entryOffset, Buffer.concat([finalLocal, nameBuf, finalExtra]))
        offset += csize
      }
      const { central, extra: centralExtra } = buildCentral(nameBuf, method, time, date, crc, csize, size, entryOffset)
      if (centralExtra.length > 0) anyZip64 = true
      centrals.push(central, nameBuf, centralExtra)
      bytes += size
    }
    const centralBuf = Buffer.concat(centrals)
    const cdOffset = offset
    const cdSize = centralBuf.length
    if (cdSize > 0) await writeAt(fd, cdOffset, centralBuf)
    // ZIP64 (entry count at the 16-bit sentinel, or any 32-bit overflow):
    // zip64 EOCD + locator, then the ZIP32 EOCD with sentinel fields.
    const useZip64 = names.length >= U16_MAX || needsZip64(cdSize) || needsZip64(cdOffset) || anyZip64
    if (useZip64) {
      const zip64Eocd = Buffer.alloc(56)
      zip64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0)
      zip64Eocd.writeBigUInt64LE(44n, 4) // size of record minus these 12 bytes
      zip64Eocd.writeUInt16LE(45, 12) // version made by
      zip64Eocd.writeUInt16LE(45, 14) // version needed
      zip64Eocd.writeUInt32LE(0, 16) // this disk
      zip64Eocd.writeUInt32LE(0, 20) // disk with central directory
      zip64Eocd.writeBigUInt64LE(BigInt(names.length), 24)
      zip64Eocd.writeBigUInt64LE(BigInt(names.length), 32)
      zip64Eocd.writeBigUInt64LE(BigInt(cdSize), 40)
      zip64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48)
      const locator = Buffer.alloc(20)
      locator.writeUInt32LE(SIG_ZIP64_LOCATOR, 0)
      locator.writeUInt32LE(0, 4) // disk with zip64 EOCD
      locator.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8)
      locator.writeUInt32LE(1, 16) // total disks
      await writeAt(fd, cdOffset + cdSize, Buffer.concat([zip64Eocd, locator]))
    }
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(SIG_EOCD, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(names.length >= U16_MAX ? U16_MAX : names.length, 8)
    eocd.writeUInt16LE(names.length >= U16_MAX ? U16_MAX : names.length, 10)
    eocd.writeUInt32LE(needsZip64(cdSize) ? U32_MAX : cdSize, 12)
    eocd.writeUInt32LE(needsZip64(cdOffset) ? U32_MAX : cdOffset, 16)
    eocd.writeUInt16LE(0, 20)
    await writeAt(fd, cdOffset + cdSize + (useZip64 ? 76 : 0), eocd)
    return { files: names.length, bytes }
  } finally {
    await fd.close()
  }
}

// ── reader ─────────────────────────────────────────────────────────────────

async function readExact(fd, position, length) {
  const buffer = Buffer.alloc(length)
  let done = 0
  while (done < length) {
    const { bytesRead } = await fd.read(buffer, done, length - done, position + done)
    if (bytesRead <= 0) return null
    done += bytesRead
  }
  return buffer
}

function safeInt(value, what) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`zip 结构损坏：${what}超出范围`)
  return Number(value)
}

// Parse the entry-level 0x0001 (zip64) extra field. Which 8-byte values are
// present is decided by the 32-bit sentinels in the central record, in the
// fixed APPNOTE order: original size, compressed size, local offset, disk.
function applyZip64Extra(extra, fields, name) {
  const wantDisk = fields.diskStart === U16_MAX
  if (fields.diskStart !== 0 && !wantDisk) throw new Error(`zip 结构损坏：多卷 zip 不支持（${name}）`)
  const wantAny = fields.usize === U32_MAX || fields.csize === U32_MAX || fields.localOffset === U32_MAX || wantDisk
  if (!wantAny) return fields
  let cursor = 0
  let patched = false
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor)
    const len = extra.readUInt16LE(cursor + 2)
    cursor += 4
    if (cursor + len > extra.length) throw new Error(`zip 结构损坏：扩展字段越界（${name}）`)
    if (id === EXTRA_ZIP64) {
      let at = cursor
      const take8 = () => {
        if (at + 8 > cursor + len) throw new Error(`zip 结构损坏：zip64 扩展字段非法（${name}）`)
        const value = safeInt(extra.readBigUInt64LE(at), 'zip64 字段')
        at += 8
        return value
      }
      if (fields.usize === U32_MAX) fields.usize = take8()
      if (fields.csize === U32_MAX) fields.csize = take8()
      if (fields.localOffset === U32_MAX) fields.localOffset = take8()
      if (wantDisk) {
        if (at + 4 > cursor + len) throw new Error(`zip 结构损坏：zip64 扩展字段非法（${name}）`)
        if (extra.readUInt32LE(at) !== 0) throw new Error(`zip 结构损坏：多卷 zip 不支持（${name}）`)
      }
      patched = true
      break
    }
    cursor += len
  }
  if (!patched) throw new Error(`zip 结构损坏：zip64 扩展字段缺失（${name}）`)
  return fields
}

function parseCentralDirectory(buffer, count, strictTail = false) {
  const entries = []
  const seenNames = new Set()
  let cursor = 0
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== SIG_CENTRAL) {
      throw new Error('zip 结构损坏：中央目录条目非法')
    }
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    let csize = buffer.readUInt32LE(cursor + 20)
    let usize = buffer.readUInt32LE(cursor + 24)
    const nameLen = buffer.readUInt16LE(cursor + 28)
    const extraLen = buffer.readUInt16LE(cursor + 30)
    const commentLen = buffer.readUInt16LE(cursor + 32)
    const diskStart = buffer.readUInt16LE(cursor + 34)
    let localOffset = buffer.readUInt32LE(cursor + 42)
    if (cursor + 46 + nameLen + extraLen + commentLen > buffer.length) {
      throw new Error('zip 结构损坏：中央目录条目越界')
    }
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen)
    const fixed = applyZip64Extra(
      buffer.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen),
      { usize, csize, localOffset, diskStart },
      name,
    )
    // Duplicate / case-colliding names are ambiguous: zipReadEntry takes the
    // first match while extraction lets the last one win, so different
    // readers can see different payloads for one archive. Refuse outright.
    const collisionKey = name.toLowerCase()
    if (seenNames.has(collisionKey)) throw new Error(`zip 条目名重复或大小写冲突：${name}`)
    seenNames.add(collisionKey)
    entries.push({ name, method, crc, csize: fixed.csize, usize: fixed.usize, localOffset: fixed.localOffset })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  if (strictTail && cursor !== buffer.length) throw new Error('zip 结构损坏：中央目录条目数非法')
  return entries
}

async function readCentralDirectory(fd, size) {
  if (size < 22) throw new Error('zip 结构损坏：文件过短')
  const tailLength = Math.min(size, 22 + 0xffff)
  const tail = await readExact(fd, size - tailLength, tailLength)
  let found = -1
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === SIG_EOCD) {
      found = i
      break
    }
  }
  if (found < 0) throw new Error('zip 结构损坏：找不到中央目录结尾')
  const eocdAt = size - tailLength + found
  let count = tail.readUInt16LE(found + 10)
  let cdSize = tail.readUInt32LE(found + 12)
  let cdOffset = tail.readUInt32LE(found + 16)
  let strictTail = false
  // zip64 sentinels mean the real values live in the zip64 end record, found
  // through the locator that sits right before the EOCD.
  if (count === U16_MAX || cdSize === U32_MAX || cdOffset === U32_MAX) {
    const locator = eocdAt >= 20 ? await readExact(fd, eocdAt - 20, 20) : null
    const hasLocator = Boolean(locator) && locator.readUInt32LE(0) === SIG_ZIP64_LOCATOR
    if (hasLocator) {
      const zip64At = safeInt(locator.readBigUInt64LE(8), 'zip64 偏移')
      const record = await readExact(fd, zip64At, 56)
      if (!record || record.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
        throw new Error('zip 结构损坏：zip64 结尾记录缺失或非法')
      }
      const recordSize = record.readBigUInt64LE(4)
      if (recordSize < 44n || BigInt(zip64At) + 12n + recordSize > BigInt(eocdAt)) {
        throw new Error('zip 结构损坏：zip64 结尾记录非法')
      }
      count = safeInt(record.readBigUInt64LE(32), 'zip64 条目数')
      cdSize = safeInt(record.readBigUInt64LE(40), 'zip64 中央目录大小')
      cdOffset = safeInt(record.readBigUInt64LE(48), 'zip64 中央目录偏移')
    } else if (count === U16_MAX && cdSize !== U32_MAX && cdOffset !== U32_MAX && cdSize >= U16_MAX * 46) {
      // 0xFFFF is both the sentinel and a legal entry count: a plain ZIP32
      // archive may hold exactly 65,535 entries. Only believe that when the
      // central directory could physically hold that many 46-byte headers
      // (verified by exact consumption below); every real zip64 writer
      // ships the locator, so corrupt zip64 archives still fail here.
      count = U16_MAX
      strictTail = true
    } else {
      throw new Error('zip 结构损坏：zip64 定位记录缺失或非法')
    }
  }
  if (cdOffset + cdSize > eocdAt) throw new Error('zip 结构损坏：中央目录越界')
  if (count > Math.floor(cdSize / 46)) throw new Error('zip 结构损坏：中央目录条目数非法')
  const buffer = await readExact(fd, cdOffset, cdSize)
  if (!buffer) throw new Error('zip 结构损坏：中央目录缺失')
  return parseCentralDirectory(buffer, count, strictTail)
}

// Validate an entry before touching its payload: bomb guard, method, and the
// cheap structural bounds (a deflate stream cannot balloon past ~0.1%).
function validateEntry(entry) {
  if (entry.usize > MAX_ENTRY_BYTES) throw new Error(`zip 条目过大，拒绝解压：${entry.name}`)
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`zip 条目压缩方式不支持（${entry.method}）：${entry.name}`)
  }
  if (entry.method === 0 && entry.csize !== entry.usize) {
    throw new Error(`zip 条目校验失败（内容损坏）：${entry.name}`)
  }
  if (entry.method === 8 && entry.csize > entry.usize + Math.ceil(entry.usize / 1000) + 65536) {
    throw new Error(`zip 结构损坏：条目压缩尺寸异常（${entry.name}）`)
  }
}

async function entryDataStart(fd, entry, size) {
  const header = await readExact(fd, entry.localOffset, 30)
  if (!header || header.readUInt32LE(0) !== SIG_LOCAL) {
    throw new Error(`zip 结构损坏：条目头部非法（${entry.name}）`)
  }
  const start = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
  if (start + entry.csize > size) throw new Error(`zip 结构损坏：条目数据缺失（${entry.name}）`)
  return start
}

function inflateEntry(entry, payload) {
  if (entry.method === 0) return Buffer.from(payload)
  try {
    return inflateRawSync(payload)
  } catch {
    throw new Error(`zip 条目解压失败（数据损坏）：${entry.name}`)
  }
}

async function readEntryBuffered(fd, entry, start) {
  const payload = await readExact(fd, start, entry.csize)
  if (!payload || payload.length !== entry.csize) throw new Error(`zip 结构损坏：条目数据缺失（${entry.name}）`)
  const content = inflateEntry(entry, payload)
  if (content.length !== entry.usize || crc32(content) !== entry.crc) {
    throw new Error(`zip 条目校验失败（内容损坏）：${entry.name}`)
  }
  return content
}

// Pull one entry from the archive as a bounded chunk stream.
function fdSource(fd, start, length, name) {
  let position = start
  let remaining = length
  return Readable.from(
    (async function* () {
      const CHUNK = 1024 * 1024
      while (remaining > 0) {
        const wanted = Math.min(CHUNK, remaining)
        const buffer = Buffer.alloc(wanted)
        const { bytesRead } = await fd.read(buffer, 0, wanted, position)
        if (bytesRead <= 0) throw new Error(`zip 结构损坏：条目数据缺失（${name}）`)
        position += bytesRead
        remaining -= bytesRead
        yield buffer.subarray(0, bytesRead)
      }
    })(),
  )
}

// Big entry: inflate straight to disk (never a whole-entry buffer), verify
// length + CRC afterwards, and only then move the file into place.
async function streamEntryToDisk(fd, entry, start, target) {
  const partial = `${target}.zipfs-partial`
  const tracker = crcTracker()
  const stages = [fdSource(fd, start, entry.csize, entry.name)]
  if (entry.method === 8) stages.push(createInflateRaw())
  stages.push(countingTransform(tracker), createWriteStream(partial))
  try {
    await pipeline(...stages)
    if (tracker.size() !== entry.usize || tracker.digest() !== entry.crc) {
      throw new Error(`zip 条目校验失败（内容损坏）：${entry.name}`)
    }
  } catch (error) {
    await fsp.rm(partial, { force: true }).catch(() => {})
    if (error instanceof Error && error.message.startsWith('zip ')) throw error
    throw new Error(`zip 条目解压失败（数据损坏）：${entry.name}`)
  }
  await fsp.rename(partial, target)
}

/**
 * Entry path must stay under destDir; refuse traversal/absolute names (zip-slip).
 * Names are also checked for portability: Windows silently maps reserved DOS
 * device names, strips trailing dots/spaces and rejects `< > : " | ? *`, so an
 * archive entry spelled that way could land on a different file (or a device)
 * than the sealed one. Refusing is fail-closed and keeps extraction identical
 * to the tree that was hashed.
 */
function safeEntryTarget(destDir, name) {
  const rel = String(name).replace(/\\/g, '/')
  if (!rel || rel.includes('\0')) throw new Error(`zip 条目路径非法：${name}`)
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new Error(`zip 条目路径非法：${name}`)
  const segments = rel.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`zip 条目路径非法：${name}`)
  }
  for (const segment of segments) {
    if (/[<>:"|?*\x00-\x1f]/.test(segment)) throw new Error(`zip 条目路径非法（含 Windows 非法字符）：${name}`)
    if (/[. ]$/.test(segment)) throw new Error(`zip 条目路径非法（Windows 会去掉末尾的句点或空格）：${name}`)
    if (WINDOWS_RESERVED_NAME.test(segment.split('.')[0])) {
      throw new Error(`zip 条目路径非法（Windows 保留设备名）：${name}`)
    }
  }
  const root = resolve(destDir)
  const target = resolve(root, segments.join(sep))
  if (target !== root && !target.startsWith(root + sep)) throw new Error(`zip 条目越界：${name}`)
  return target
}

/** Extract `zipPath` under `destDir`. Returns { files, bytes }. Throws on any violation. */
export async function zipExtract(zipPath, destDir) {
  const fd = await fsp.open(zipPath, 'r')
  try {
    const size = (await fd.stat()).size
    const entries = await readCentralDirectory(fd, size)
    let files = 0
    let bytes = 0
    const madeDirs = new Set()
    for (const entry of entries) {
      if (entry.name.endsWith('/')) continue // directory marker
      const target = safeEntryTarget(destDir, entry.name)
      validateEntry(entry)
      const start = await entryDataStart(fd, entry, size)
      const parent = dirname(target)
      if (!madeDirs.has(parent)) {
        await fsp.mkdir(parent, { recursive: true })
        madeDirs.add(parent)
      }
      if (entry.usize > STREAM_ENTRY_BYTES) await streamEntryToDisk(fd, entry, start, target)
      else await fsp.writeFile(target, await readEntryBuffered(fd, entry, start))
      files += 1
      bytes += entry.usize
    }
    return { files, bytes }
  } finally {
    await fd.close()
  }
}

/** Read one entry's raw content (e.g. manifest.json) without a full extract. */
export async function zipReadEntry(zipPath, wanted) {
  const fd = await fsp.open(zipPath, 'r')
  try {
    const size = (await fd.stat()).size
    const entries = await readCentralDirectory(fd, size)
    const entry = entries.find((candidate) => candidate.name === wanted)
    if (!entry) return null
    if (entry.usize > READ_ENTRY_MAX_BYTES) {
      throw new Error(`zip 条目过大，拒绝按条读取（超过 64 MiB，仅支持小元数据）：${entry.name}`)
    }
    validateEntry(entry)
    const start = await entryDataStart(fd, entry, size)
    return await readEntryBuffered(fd, entry, start)
  } finally {
    await fd.close()
  }
}

/** Entry count without extracting (status surfaces). */
export async function zipCountEntries(zipPath) {
  const fd = await fsp.open(zipPath, 'r')
  try {
    const size = (await fd.stat()).size
    const entries = await readCentralDirectory(fd, size)
    return entries.filter((entry) => !entry.name.endsWith('/')).length
  } finally {
    await fd.close()
  }
}
