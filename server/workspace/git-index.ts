import { createHash } from 'node:crypto'
import { Path } from '../../shared/base.ts'

function invalid(): never {
  throw Object.assign(new Error('Git 索引格式不受支持或校验失败'), { code: 'INDEX_UNREADABLE' })
}

// https://git-scm.com/docs/gitformat-index  仅取路径，不在源目录执行 Git、加载配置或解析对象。
export function trackedPaths(bytes: Buffer): Set<string> {
  if (bytes.length < 32 || bytes.toString('latin1', 0, 4) !== 'DIRC') invalid()
  const version = bytes.readUInt32BE(4)
  if (![2, 3, 4].includes(version)) invalid()
  const width = [20, 32].find(w => createHash(w === 20 ? 'sha1' : 'sha256')
    .update(bytes.subarray(0, -w)).digest().equals(bytes.subarray(-w)))
  if (!width) invalid()
  const data = bytes.subarray(0, -width)
  const paths = new Set<string>()
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const count = data.readUInt32BE(8)
  let previous: Buffer = Buffer.alloc(0)
  let offset = 12
  for (let i = 0; i < count; i++) {
    const start = offset
    offset += 40 + width
    if (offset + 2 > data.length) invalid()
    const flags = data.readUInt16BE(offset)
    offset += 2
    if (flags & 0x4000) {
      if (version < 3) invalid()
      offset += 2
    }
    let trim = 0
    if (version === 4) {
      let b: number
      do {
        if (offset >= data.length) invalid()
        b = data[offset++]!
        trim = trim * 128 + (b & 127) + (b >= 128 ? 1 : 0)
        if (trim > previous.length) invalid()
      } while (b >= 128)
    }
    const end = data.indexOf(0, offset)
    if (end < 0) invalid()
    const name = data.subarray(offset, end)
    previous = version === 4 ? Buffer.concat([previous.subarray(0, previous.length - trim), name]) : name
    if (Math.min(previous.length, 0xfff) !== (flags & 0xfff)) invalid()
    paths.add(Path.parse(decode.decode(previous)))
    offset = version === 4 ? end + 1 : start + Math.ceil((end + 1 - start) / 8) * 8
    if (offset > data.length) invalid()
  }
  // 只跳过 Git 明确标为可选的扩展。拆分、稀疏索引不能被误读成普通索引。
  while (offset < data.length) {
    if (offset + 8 > data.length || !/^[A-Z]/.test(data.toString('latin1', offset, offset + 1))) invalid()
    offset += 8 + data.readUInt32BE(offset + 4)
    if (offset > data.length) invalid()
  }
  return paths
}
