import { basename, dirname, join, resolve, toNamespacedPath } from 'node:path'
import koffi from 'koffi'
import { inspectPath, listDirectory, withDirectory } from '../workspace/platform.ts'

const DACL = 4
const READ_EXECUTE = 0x1200a9
const MODIFY = 0x1301bf
const DELETE = 0x10000
const INHERIT = 3 // OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
const PACKAGE = Buffer.from('010800000000000f02000000', 'hex') // S-1-15-2-<7 DWORD>

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error('无法安全核验沙箱目录或文件权限')
}

interface Entry {
  parent: string
  parentId: string
  name: string
  identity: string
  directory: boolean
}

// 修改前检查整棵树，包括被忽略的依赖目录。任何未知类型、硬链或重解析点都阻止授权。
function inventory(base: string, name: string, parentId: string) {
  const items: Entry[] = []
  const seen = new Set<string>()
  function visit(parent: string, id: string, name: string) {
    requireSafe(name.toLowerCase() !== '.git')
    const path = parent === '.' ? name : parent + '/' + name
    const { identity, kind } = inspectPath(base, path)
    requireSafe(kind !== 'excluded' && !seen.has(identity))
    seen.add(identity)
    items.push({ parent, parentId: id, name, identity, directory: kind === 'directory' })
    if (kind === 'directory') {
      for (const child of listDirectory(base, path)) visit(path, identity, child)
    }
  }
  visit('.', parentId, name)
  requireSafe(items[0]?.directory)
  return items
}

function allow(sid: Buffer, mask: number, flags: number) {
  const ace = Buffer.alloc(8 + sid.length)
  ace[1] = flags // ACCESS_ALLOWED_ACE_TYPE = 0
  ace.writeUInt16LE(ace.length, 2)
  ace.writeUInt32LE(mask, 4)
  sid.copy(ace, 8)
  return ace
}

type Grant = { root: boolean, directory: boolean, readonly: boolean }

// 保留其他 ACE 的内容与顺序，显式授权放在继承项之前。撤销也识别新建条目上的继承 ACE。
export function packageAcl(acl: Buffer, sid: Buffer, grant?: Grant) {
  requireSafe(sid.length === 40 && sid.subarray(0, 12).equals(PACKAGE))
  requireSafe(acl.length >= 8 && acl.readUInt16LE(2) === acl.length)
  const entries: Buffer[] = []
  let offset = 8
  let firstInherited: number | undefined
  let removed = false
  for (let n = acl.readUInt16LE(4); n; n--) {
    const size = acl.readUInt16LE(offset + 2)
    requireSafe(size >= 4 && offset + size <= acl.length)
    const ace = acl.subarray(offset, offset + size)
    offset += size
    if (ace[0] === 0 && ace.subarray(8).equals(sid)) {
      requireSafe(!grant)
      removed = true
    } else {
      requireSafe(!ace.includes(sid))
      if (ace[1]! & 0x10) firstInherited ??= entries.length
      entries.push(ace)
    }
  }
  if (grant) {
    // 根目录本身不授予 DELETE，继承的新条目仍能重命名和删除。
    const { root, directory, readonly } = grant
    const mask = readonly ? READ_EXECUTE : root ? MODIFY & ~DELETE : MODIFY
    const add = [allow(sid, mask, directory ? INHERIT : 0)]
    if (root && !readonly) add.push(allow(sid, DELETE, INHERIT | 8)) // INHERIT_ONLY_ACE
    entries.splice(firstInherited ?? entries.length, 0, ...add)
  } else if (!removed) return
  const next = Buffer.concat([acl.subarray(0, 8), ...entries])
  next.writeUInt16LE(next.length, 2)
  next.writeUInt16LE(entries.length, 4)
  return next
}

function native() {
  const kernel = koffi.load('kernel32.dll')
  const adv = koffi.load('advapi32.dll')
  const open = kernel.func('void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
  const info = kernel.func('int GetFileInformationByHandleEx(void *, int, void *, uint32_t)')
  const lastError = kernel.func('uint32_t GetLastError()')
  const dispose = kernel.func('int SetFileInformationByHandle(void *, int, void *, uint32_t)')
  const close = kernel.func('int CloseHandle(void *)')
  const read = adv.func('int GetKernelObjectSecurity(void *, uint32_t, void *, uint32_t, void *)')
  const valid = adv.func('int IsValidAcl(void *)')
  const write = adv.func('int SetKernelObjectSecurity(void *, uint32_t, void *)')

  // 直接读取内核保存的安全描述符。GetSecurityInfo 会按当前父目录重新推断继承关系，
  // 而父目录的临时授权不应影响其他主体已有 ACE 的 INHERITED_ACE 位。
  const sd = Buffer.alloc(20 + 65536)
  function dacl(handle: bigint) {
    const used = Buffer.alloc(4)
    requireSafe(read(handle, DACL, sd, sd.length, used) && used.readUInt32LE() >= 20 &&
      sd[0] === 1 && (sd.readUInt16LE(2) & 0x8004) === 0x8004)
    const offset = sd.readUInt32LE(16)
    requireSafe(offset >= 20 && offset + 8 <= used.readUInt32LE())
    const size = sd.readUInt16LE(offset + 2)
    requireSafe(size >= 8 && offset + size <= used.readUInt32LE())
    const acl = Buffer.from(sd.subarray(offset, offset + size))
    requireSafe(valid(acl))
    return { flags: sd.readUInt16LE(2) & 0x1400, acl }
  }

  // 父目录链已固定。叶子以 OPEN_REPARSE_POINT 打开，不共享删除或写入。
  return (path: string, item: Entry, sid?: Buffer, grant?: Grant, touched?: Entry[]) => {
    const access = 0x80 | (sid ? 0x60000 : DELETE) // FILE_READ_ATTRIBUTES 加 READ_CONTROL|WRITE_DAC 或 DELETE
    const handle = open(toNamespacedPath(path), access, 1, null, 3, 0x02200000, null)
    requireSafe(handle && handle !== 0xffffffffffffffffn)
    try {
      const id = Buffer.alloc(24), tag = Buffer.alloc(8), standard = Buffer.alloc(24)
      requireSafe(info(handle, 18, id, 24) && info(handle, 9, tag, 8) && info(handle, 1, standard, 24) &&
        !(tag.readUInt32LE() & 0x400) && !standard[20] && !!standard[21] === item.directory &&
        (item.directory || standard.readUInt32LE(16) === 1) && 'win32:' + id.toString('hex') === item.identity)
      if (!sid) {
        requireSafe(dispose(handle, 4, Buffer.from([1]), 1))
        return
      }
      if (grant) {
        // 快照和审批只覆盖未命名数据流。FileStreamInfo 中普通文件必须恰有 ::$DATA，
        // 目录必须无流。缓冲不足、未知文件系统或额外流均拒绝，不影响撤销与清理。
        const stream = Buffer.alloc(48)
        const ok = info(handle, 7, stream, stream.length)
        if (item.directory) requireSafe(!ok && lastError() === 38) // ERROR_HANDLE_EOF
        else requireSafe(ok && stream.readUInt32LE() === 0 && stream.readUInt32LE(4) === 14 &&
          stream.toString('utf16le', 24, 38) === '::$DATA')
      }
      const before = dacl(handle)
      const next = packageAcl(before.acl, sid, grant)
      if (!next) return
      // SetKernelObjectSecurity 仅修改当前句柄，不递归传播到未经核验的对象。
      const descriptor = Buffer.concat([Buffer.alloc(20), next]) // SECURITY_DESCRIPTOR_RELATIVE
      descriptor[0] = 1
      descriptor.writeUInt16LE(0x8004 | before.flags | (before.flags & 0x400 ? 0x100 : 0), 2)
      descriptor.writeUInt32LE(20, 16)
      requireSafe(valid(next) && write(handle, DACL, descriptor))
      touched?.push(item)
      const real = dacl(handle)
      requireSafe(real.flags === before.flags && real.acl.equals(next))
    } finally { requireSafe(close(handle)) }
  }
}

let apply: ReturnType<typeof native> | undefined

function change(directory: string, action: 'grant' | 'revoke' | 'remove', sid?: Buffer,
  readonly = false, identity?: string) {
  requireSafe(process.platform === 'win32' && process.arch === 'x64' &&
    resolve(directory) === directory && dirname(directory) !== directory)
  if (action !== 'remove') requireSafe(sid?.length === 40 && sid.subarray(0, 12).equals(PACKAGE))
  const edit = apply ??= native()
  const base = dirname(directory)
  withDirectory(base, '.', (_, parentId) => {
    // 固定根直到所有子项处理完毕。删除临时根前须释放不共享删除的句柄，再按原身份打开。
    const root = withDirectory(directory, '.', (_, currentRoot) => {
      if (action === 'remove') requireSafe(currentRoot === identity)
      const items = inventory(base, basename(directory), parentId)
      const root = items[0]!
      requireSafe(root.identity === currentRoot)
      const modify = (item: Entry, touched?: Entry[]) => withDirectory(base, item.parent, (pinned, current) => {
        requireSafe(item.parentId === current)
        const grant = touched ? { root: item === root, directory: item.directory, readonly } : undefined
        edit(join(pinned, item.name), item, sid, grant, touched)
      })
      if (action !== 'grant') {
        for (const item of items.reverse()) {
          if (action === 'remove' && item === root) return item
          modify(item)
        }
        return
      }
      const touched: Entry[] = []
      try {
        for (const item of items) modify(item, touched)
      } catch (error) {
        // 调用方仍须复核整树撤销，无法确认时保留锁。
        for (const item of touched.reverse()) {
          try { modify(item) } catch { /* 继续撤销其余已授权条目 */ }
        }
        throw error
      }
    })
    if (root) edit(directory, root)
  })
}

export function grantTree(directory: string, sid: Buffer, readonly = false): void {
  change(directory, 'grant', sid, readonly)
}

export function revokeTree(directory: string, sid: Buffer): void {
  change(directory, 'revoke', sid)
}

export function removeTemporary(directory: string, identity: string): void {
  change(directory, 'remove', undefined, false, identity)
}
