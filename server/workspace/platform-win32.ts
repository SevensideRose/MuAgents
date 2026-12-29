import fs from 'node:fs'
import { join } from 'node:path'
import koffi from 'koffi'
import type { Reader, FileIdentity } from './platform.ts'
import { win32Failure, WindowsBusy } from './publish.ts'

const FILE_OPEN_REPARSE_POINT = 0x00200000
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const READ = 0x100000 | 0x80 | 1  // SYNCHRONIZE、FILE_READ_ATTRIBUTES、FILE_READ_DATA/LIST_DIRECTORY
const SHARE_READ = 1
const SHARE_WRITE = 2
const DELETE = 0x10000

// Win64 结构布局以 winternl.h、winbase.h 为准。同步 API 不跨调用保留 Buffer 指针。
export function windowsReader(): Reader {
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error()
  const kernel = koffi.load('kernel32.dll')
  const nt = koffi.load('ntdll.dll')
  const create = kernel.func('void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
  const close = kernel.func('int CloseHandle(void *)')
  const lastError = kernel.func('uint32_t GetLastError()')
  const get = kernel.func('int GetFileInformationByHandleEx(void *, int, void *, uint32_t)')
  const set = kernel.func('int SetFileInformationByHandle(void *, int, void *, uint32_t)')
  const pathOf = kernel.func('uint32_t GetFinalPathNameByHandleW(void *, void *, uint32_t, uint32_t)')
  const read = kernel.func('int ReadFile(void *, void *, uint32_t, void *, void *)')
  const unicode = koffi.struct({ length: 'uint16_t', maximum: 'uint16_t', data: 'str16' })
  const attributes = koffi.struct({
    size: 'uint32_t', parent: 'void *', name: koffi.pointer(unicode), flags: 'uint32_t',
    securityDescriptor: 'void *', securityQoS: 'void *',
  })
  const open = nt.func('NtOpenFile', 'int32_t', [
    koffi.out('void **'), 'uint32_t', koffi.pointer(attributes), 'void *', 'uint32_t', 'uint32_t',
  ])
  const query = nt.func('uint32_t NtQueryDirectoryFile(void *, void *, void *, void *, void *, void *, uint32_t, int, uint8_t, void *, uint8_t)')

  function child(parent: bigint, name: string, share: number, deleting: boolean) {
    const out: [bigint | null] = [null]
    const length = name.length * 2
    if (length > 0xfffc) throw new Error()
    const status = open(out, READ | (deleting ? DELETE : 0), {
      size: attributes.size, parent, name: { length, maximum: length + 2, data: name }, flags: 0,
    }, Buffer.alloc(16), share, FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT)
    // NtOpenFile 返回 NTSTATUS，不经过 GetLastError。
    if ((status >>> 0) === 0xc0000043 || (status >>> 0) === 0xc0000054 || (status >>> 0) === 0xc0000055)
      throw new WindowsBusy()
    if (status !== 0 || !out[0]) throw new Error()
    return out[0]
  }

  function verify(h: bigint, path: string, before: fs.BigIntStats): FileIdentity {
    const id = Buffer.alloc(24) // FILE_ID_INFO，卷序号 64 位，文件 ID 128 位
    const tag = Buffer.alloc(8)
    const standard = Buffer.alloc(24)
    if (!get(h, 18, id, id.length) || !get(h, 9, tag, tag.length) || !get(h, 1, standard, standard.length))
      throw new Error()
    // libuv 的 dev 与 ino 分别为卷序号低 32 位和文件 ID 低 64 位。
    if (!before.ino || before.dev !== BigInt(id.readUInt32LE()) || before.ino !== id.readBigUInt64LE(8) ||
        standard[20] !== 0) throw new Error()
    const identity = 'win32:' + id.toString('hex')
    if (tag.readUInt32LE() & 0x400) return { identity, executable: null, kind: 'excluded' }
    if (before.isSymbolicLink()) throw new Error()

    // 句柄的规范全路径必须逐字匹配，拒绝 8.3 短名和大小写别名。
    const expected = '\\\\?\\' + path
    const normalized = Buffer.alloc((expected.length + 1) * 2)
    if (pathOf(h, normalized, expected.length + 1, 0) !== expected.length ||
        normalized.toString('utf16le', 0, expected.length * 2) !== expected) throw new Error()
    const directory = standard[21] !== 0
    if (directory !== before.isDirectory()) throw new Error()
    const regular = before.isFile() && before.nlink === 1n && standard.readUInt32LE(16) === 1
    return { identity, executable: null, kind: directory ? 'directory' : regular ? 'file' : 'excluded' }
  }

  function list(h: bigint) {
    const names: string[] = []
    const data = Buffer.alloc(64 * 1024)
    const statusBlock = Buffer.alloc(16)
    for (;;) {
      // 用同一目录句柄按页读取 FILE_DIRECTORY_INFORMATION，避免重新解析路径。
      const status = query(h, null, null, null, statusBlock, data, data.length, 1, 0, null, 0)
      if (status === 0x80000006) return names // STATUS_NO_MORE_FILES
      const bytes = Number(statusBlock.readBigUInt64LE(8))
      if (status !== 0 || bytes < 64 || bytes > data.length) throw new Error()
      for (let offset = 0; ; ) {
        const next = data.readUInt32LE(offset)
        const length = data.readUInt32LE(offset + 60)
        if (length % 2 || offset + 64 + length > bytes) throw new Error()
        const name = data.toString('utf16le', offset + 64, offset + 64 + length)
        if (name !== '.' && name !== '..') names.push(name)
        if (!next) break
        if (next < 64 + length || offset + next + 64 > bytes) throw new Error()
        offset += next
      }
    }
  }

  function contents(h: bigint, size: bigint) {
    const result = Buffer.alloc(Number(size))
    const count = Buffer.alloc(4)
    for (let pos = 0; pos < result.length;) {
      const part = result.subarray(pos, pos + 128 * 1024)
      if (!read(h, part, part.length, count, null)) win32Failure(lastError())
      if (!count.readUInt32LE()) throw new Error()
      pos += count.readUInt32LE()
    }
    const standard = Buffer.alloc(24)
    if (!get(h, 1, standard, standard.length) || standard.readBigInt64LE(8) !== size ||
        standard.readUInt32LE(16) !== 1 || standard[20] !== 0) throw new Error()
    return result
  }

  return (root, components, use, deleting = false) => {
    if (!/^[A-Za-z]:\\/.test(root) || /[:/]/.test(root.slice(3))) throw new Error()
    let path = root.slice(0, 3)
    const names = [...(root.length > 3 ? root.slice(3).split('\\') : []), ...components]
    const handles: bigint[] = []
    try {
      // 所有祖先都持有不含 FILE_SHARE_DELETE 的目录句柄，末尾文件不共享写入。
      for (let i = -1; i < names.length; i++) {
        if (i >= 0) path = join(path, names[i]!)
        const before = fs.lstatSync(path, { bigint: true })
        const share = SHARE_READ | (before.isDirectory() ? SHARE_WRITE : 0)
        const h: bigint = i < 0
          ? create(path, READ, share, null, 3, FILE_FLAG_BACKUP_SEMANTICS | FILE_OPEN_REPARSE_POINT, null)
          : child(handles[i]!, names[i]!, share, deleting && i === names.length - 1)
        if (!h || h === 0xffffffffffffffffn) throw new Error()
        handles.push(h)
        const info = verify(h, path, before)
        if (i === names.length - 1) {
          if (!components.length && info.kind !== 'directory') throw new Error()
          return use({ ...info, pinnedPath: path, list: () => list(h), read: () => contents(h, before.size),
            remove() {
              // FileDispositionInfo 直接作用于刚核验的句柄，关闭时删除，无须按名称重开。
              if (!deleting || !components.length || info.kind === 'excluded') throw new Error()
              if (!set(h, 4, Buffer.from([1]), 1)) win32Failure(lastError())
            },
          })
        }
        if (info.kind !== 'directory') throw new Error()
      }
      throw new Error()
    } finally {
      for (const h of handles.reverse()) close(h)
    }
  }
}
