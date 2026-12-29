import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join, posix, toNamespacedPath } from 'node:path'
import koffi from 'koffi'
import { Hash, Path } from '../../shared/base.ts'
import { failure } from '../storage/transaction.ts'
import { createdIdentity, inspectPath, listDirectory, readRegular, removeOwned, withDirectory } from './platform.ts'
import { hardExclusion, type visibleCopy } from './snapshot.ts'

type View = ReturnType<typeof visibleCopy>
type Transform = (original: Buffer | null) => Buffer | null
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

function mismatch(): never { throw failure(409, 'HASH_MISMATCH') }
function unsafe(): never { throw failure(422, 'UNSAFE_PATH') }
function io(): never { throw failure(503, 'STORAGE_UNAVAILABLE') }

// 只用于已隔离且持锁的私有执行目录。同目录发布，不允许跨卷复制或先删除目标。
// https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-movefileexw
// https://man7.org/linux/man-pages/man2/rename.2.html
function publish(parent: string, from: string, to: string, replace: boolean) {
  if (process.platform === 'win32') {
    const move = koffi.load('kernel32.dll').func('int MoveFileExW(str16, str16, uint32_t)')
    const source = toNamespacedPath(join(parent, from))
    const target = toNamespacedPath(join(parent, to))
    if (!move(source, target, replace ? 1 : 0)) io()
  } else if (process.platform === 'linux') {
    const match = /^\/proc\/self\/fd\/(\d+)$/.exec(parent)
    if (!match) unsafe()
    const fd = Number(match[1])
    const rename = koffi.load(null).func('int renameat2(int, const char *, int, const char *, unsigned int)')
    if (rename(fd, from, fd, to, replace ? 0 : 1) !== 0) io() // RENAME_NOREPLACE
  } else unsafe()
}

function stage(root: string, pinned: string, parent: string, data: Buffer, mode: number) {
  const name = '.muagents-' + randomUUID()
  const path = posix.join(parent, name)
  let stat: fs.BigIntStats | undefined
  let opened = false
  try {
    const fd = fs.openSync(join(pinned, name), 'wx', 0o600)
    opened = true
    try {
      fs.writeFileSync(fd, data)
      if (process.platform === 'linux') fs.fchmodSync(fd, mode)
      fs.fsyncSync(fd)
    } finally {
      try { stat = fs.fstatSync(fd, { bigint: true }) }
      finally { fs.closeSync(fd) }
    }
  } catch {
    if (opened) {
      try {
        if (!stat) unsafe()
        const identity = createdIdentity(root, path, stat)
        removeOwned(root, path, identity, partial => partial.equals(data.subarray(0, partial.length)))
      } catch { throw Object.assign(failure(503, 'STORAGE_UNAVAILABLE'), { cleanupBlocked: true }) }
    }
    io()
  }
  return { path, identity: createdIdentity(root, path, stat), name }
}

function exists(root: string, parent: string, pinned: string, name: string) {
  const present = listDirectory(root, parent).includes(name)
  // 同名大小写别名、短名或扫描期间的变化都不能当作可创建的空位。
  if (!!fs.lstatSync(join(pinned, name), { throwIfNoEntry: false }) !== present) unsafe()
  return present
}

// 服务内部按目录身份操作，模型调用必须先经过 withEditable 和可见范围检查。
export function updatePrivate(root: string, identity: string, path: string, expected: Hash | null,
  transform: Transform, executable?: boolean | null, view?: View): Hash | null {
  if (!Path.safeParse(path).success || !path.isWellFormed() || path.split('/').some(hardExclusion) ||
      view && !view.allowsFile(path)) unsafe()
  if (expected !== null && !Hash.safeParse(expected).success) mismatch()
  const created: { path: string; identity: string }[] = []
  const parents = new Map<string, string>([['.', identity]])
  const name = posix.basename(path)
  const target = posix.dirname(path)
  function verifyParents() {
    for (const [dir, id] of parents) {
      const info = inspectPath(root, dir)
      if (info.kind !== 'directory' || info.identity !== id) unsafe()
    }
  }
  function apply(pinned: string) {
    const present = exists(root, target, pinned, name)
    if (present !== (expected !== null)) mismatch()
    const file = present ? inspectPath(root, path) : null
    if (file && (file.kind !== 'file' || view && view.files.find(f => f.path === path)?.identity !== file.identity))
      unsafe()
    function original() {
      verifyParents()
      if (!file) {
        if (exists(root, target, pinned, name)) mismatch()
        return null
      }
      const bytes = readRegular(root, path, file.identity)
      if (digest(bytes) !== expected) mismatch()
      return bytes
    }
    const data = transform(original())
    if (data === null) {
      if (!file) mismatch()
      verifyParents()
      removeOwned(root, path, file.identity, current => digest(current) === expected)
      return null
    }
    const previous = file && process.platform === 'linux' ? fs.lstatSync(join(pinned, name)).mode & 0o777 : 0o600
    const mode = executable == null ? previous : (previous & ~0o111) | (executable ? 0o100 : 0)
    const staged = stage(root, pinned, target, data, mode)
    try {
      if (!readRegular(root, staged.path, staged.identity).equals(data)) unsafe()
      original()
      if (file && process.platform === 'linux' && (fs.lstatSync(join(pinned, name)).mode & 0o777) !== previous)
        mismatch()
      verifyParents()
      publish(pinned, staged.name, name, !!file)
    } catch (error) {
      try { removeOwned(root, staged.path, staged.identity, current => current.equals(data)) }
      catch { throw Object.assign(failure(503, 'STORAGE_UNAVAILABLE'), { cleanupBlocked: true }) }
      throw error
    }
    return digest(data)
  }
  function visit(parent: string): Hash | null {
    return withDirectory(root, parent, (pinned, current) => {
      if (parents.get(parent) !== current) unsafe()
      if (parent === target) return apply(pinned)
      const child = target.slice(parent === '.' ? 0 : parent.length + 1).split('/')[0]!
      const dir = posix.join(parent, child)
      if (!exists(root, parent, pinned, child)) {
        if (expected !== null) mismatch()
        if (view?.directories.some(item => item.path === dir)) unsafe()
        verifyParents()
        let stat
        try {
          fs.mkdirSync(join(pinned, child), { mode: 0o700 })
          stat = fs.lstatSync(join(pinned, child), { bigint: true })
        } catch { io() }
        const id = createdIdentity(root, dir, stat)
        created.push({ path: dir, identity: id })
        parents.set(dir, id)
        if (listDirectory(root, dir).length) unsafe()
      } else {
        const info = inspectPath(root, dir)
        if (info.kind !== 'directory' || view && view.directories.find(d => d.path === dir)?.identity !== info.identity)
          unsafe()
        parents.set(dir, info.identity)
      }
      return visit(dir)
    })
  }
  try { return visit('.') }
  catch (error) {
    for (const dir of created.reverse()) {
      try { removeOwned(root, dir.path, dir.identity) }
      catch { throw Object.assign(failure(503, 'STORAGE_UNAVAILABLE'), { cleanupBlocked: true }) }
    }
    throw error
  }
}

// 合并器仅在尚未发布的私有副本使用，允许原样提交二进制或使用 null 删除。
export function changePrivateFile(directory: string, identity: string, path: string, expectedHash: Hash | null,
  bytes: Buffer | null, executable?: boolean | null) {
  if (expectedHash === null && bytes === null) mismatch()
  return updatePrivate(directory, identity, path, expectedHash, () => bytes, executable)
}
