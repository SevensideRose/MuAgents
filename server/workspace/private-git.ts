import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join, posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deflateSync, inflateSync } from 'node:zlib'
import { Hash, Id } from '../../shared/base.ts'
import { createdIdentity, inspectPath, listDirectory, readRegular, removeOwned, withDirectory } from './platform.ts'
import { loadSnapshot, type Snapshot } from './snapshot.ts'

const config = Buffer.from(`[core]
  repositoryFormatVersion = 1
  bare = true
  autocrlf = false
  longpaths = true
  hooksPath = disabled-hooks
[extensions]
  objectFormat = sha256
`)

function digest(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex') }
function fault(code: 'HASH_MISMATCH' | 'UNSAFE_PATH' | 'STORAGE_UNAVAILABLE'): never {
  throw Object.assign(new Error(code), { code })
}

function trustedSnapshot(storage: string, snapshot: Snapshot) {
  const saved = loadSnapshot(storage, snapshot.id, snapshot.manifestHash)
  if (!isDeepStrictEqual(saved, snapshot)) fault('HASH_MISMATCH')
  return saved
}

interface TreeEntry { sortKey: Buffer; data: Buffer }
type Emit = (path: string, bytes: Buffer, loose: boolean) => void

// https://git-scm.com/docs/gitformat-loose 及 hash-function-transition。
// 每个冻结版本建立独立的 SHA-256 裸仓库。路径只作为 tree 数据，绝不作为 Git 指令或磁盘名。
function repository(storage: string, snapshot: Snapshot, repoId: Id, emit: Emit) {
  const seen = new Set<Hash>()
  function object(type: 'blob' | 'tree' | 'commit', data: Buffer) {
    const raw = Buffer.concat([Buffer.from(type + ' ' + data.length + '\0'), data])
    const oid = digest(raw)
    if (!seen.has(oid)) {
      emit('objects/' + oid.slice(0, 2) + '/' + oid.slice(2), raw, true)
      seen.add(oid)
    }
    return oid
  }

  const trees = new Map<string, TreeEntry[]>(snapshot.directories.map(d => [d.path, []]))
  function add(path: string, mode: '40000' | '100644' | '100755', oid: Hash) {
    const name = posix.basename(path)
    const group = trees.get(posix.dirname(path))
    if (!group) fault('HASH_MISMATCH')
    group.push({
      sortKey: Buffer.from(name + (mode === '40000' ? '/' : '')),
      data: Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(oid, 'hex')]),
    })
  }
  const blobs = new Map<Hash, Hash>()
  for (const file of snapshot.files) {
    let oid = blobs.get(file.hash)
    if (!oid) {
      const bytes = readRegular(storage, snapshot.id + '/' + file.hash)
      if (digest(bytes) !== file.hash || bytes.length !== file.length) fault('HASH_MISMATCH')
      oid = object('blob', bytes)
      blobs.set(file.hash, oid)
    }
    add(file.path, file.executable ? '100755' : '100644', oid)
  }

  // 清单已保证父目录先于子目录出现。逆序生成 tree，保留空目录和空项目。
  let root = ''
  for (const { path } of snapshot.directories.toReversed()) {
    const entries = trees.get(path)!
    entries.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey))
    const oid = object('tree', Buffer.concat(entries.map(e => e.data)))
    if (path === '.') root = oid
    else add(path, '40000', oid)
  }

  // 这是一份内部内容索引。固定身份与时间，引用同时绑定仓库和清单，避免同内容的不同基准互换。
  const stamp = 'MuAgents <snapshot@muagents.invalid> 946684800 +0000'
  const commit = object('commit', Buffer.from(
    `tree ${root}\nauthor ${stamp}\ncommitter ${stamp}\n\n${repoId} ${snapshot.manifestHash}\n`))
  emit('config', config, false)
  emit('refs/heads/main', Buffer.from(commit + '\n'), false)
  emit('HEAD', Buffer.from('ref: refs/heads/main\n'), false)
  return commit
}

// 与压缩器版本无关，限制解压后字节数且要求恰好消费一个完整对象。
function verifyObject(data: Buffer, expected: Buffer) {
  try {
    const result: unknown = inflateSync(data, { info: true, maxOutputLength: expected.length })
    if (result && typeof result === 'object' && 'buffer' in result && Buffer.isBuffer(result.buffer) &&
        result.buffer.equals(expected) && 'engine' in result && result.engine && typeof result.engine === 'object' &&
        'bytesWritten' in result.engine && result.engine.bytesWritten === data.length) return
  } catch { /* 损坏或超出预期大小 */ }
  fault('HASH_MISMATCH')
}

// 只接受本服务生成的确切目录结构，拒绝额外配置、hooks、替代对象源及未知文件。
function layout() {
  const children = new Map<string, Set<string>>()
  function register(path: string, directory: boolean) {
    if (path !== '.') children.get(posix.dirname(path))!.add(posix.basename(path))
    if (directory) children.set(path, new Set())
  }
  function record(path: string, make: (path: string) => void) {
    const parent = posix.dirname(path)
    if (!children.has(parent)) {
      record(parent, make)
      make(parent)
      register(parent, true)
    }
    register(path, false)
  }
  register('.', true)
  function check(storage: string, repoId: Id) {
    for (const [path, names] of children) {
      const found = listDirectory(storage, path === '.' ? repoId : repoId + '/' + path)
      if (found.length !== names.size || found.some(name => !names.has(name))) fault('HASH_MISMATCH')
    }
  }
  return { record, check }
}

export function verifyGit(storage: string, snapshot: Snapshot, repoId: Id, commit: Hash) {
  if (!Id.safeParse(repoId).success || !Hash.safeParse(commit).success) fault('UNSAFE_PATH')
  const saved = trustedSnapshot(storage, snapshot)
  const expected = layout()
  withDirectory(storage, repoId, () => {
    const actual = repository(storage, saved, repoId, (path, bytes, loose) => {
      expected.record(path, () => {})
      const stored = readRegular(storage, repoId + '/' + path)
      if (loose) verifyObject(stored, bytes)
      else if (!stored.equals(bytes)) fault('HASH_MISMATCH')
    })
    if (actual !== commit) fault('HASH_MISMATCH')
    expected.check(storage, repoId)
  })
}

interface Created { identity: string; hash?: Hash }

export async function persistGit(storage: string, snapshot: Snapshot) {
  const owner = inspectPath(storage, '.').identity
  const saved = trustedSnapshot(storage, snapshot)
  const repoId = randomUUID()
  const created = new Map<string, Created>()
  const expected = layout()
  let allocated = false

  function create(relative: string, bytes?: Buffer) {
    const parent = posix.dirname(relative)
    withDirectory(storage, parent, (base, identity) => {
      if (identity !== (parent === '.' ? owner : created.get(parent)?.identity)) fault('UNSAFE_PATH')
      const file = join(base, posix.basename(relative))
      let stat: fs.BigIntStats
      try {
        if (bytes === undefined) {
          fs.mkdirSync(file, { mode: 0o700 })
          allocated = true
          stat = fs.lstatSync(file, { bigint: true })
        } else {
          const fd = fs.openSync(file, 'wx', 0o600)
          try {
            fs.writeFileSync(fd, bytes)
            fs.fsyncSync(fd)
            stat = fs.fstatSync(fd, { bigint: true })
          } finally { fs.closeSync(fd) }
        }
      } catch { fault('STORAGE_UNAVAILABLE') }
      const id = createdIdentity(storage, relative, stat)
      created.set(relative, { identity: id, ...(bytes ? { hash: digest(bytes) } : {}) })
    })
  }

  function checkEntries() {
    if (!created.has(repoId) || inspectPath(storage, '.').identity !== owner) fault('UNSAFE_PATH')
    for (const [path, entry] of created) {
      if (entry.hash) {
        if (digest(readRegular(storage, path, entry.identity)) !== entry.hash) fault('HASH_MISMATCH')
      } else if (inspectPath(storage, path).identity !== entry.identity) fault('UNSAFE_PATH')
    }
  }

  function cleanup(complete: boolean) {
    if (!allocated) return
    try {
      checkEntries()
      if (complete) expected.check(storage, repoId)
      for (const [path, entry] of Array.from(created).reverse())
        removeOwned(storage, path, entry.identity, entry.hash ? data => digest(data) === entry.hash : undefined)
      allocated = false
    } catch {
      // 未完整写入、发生替换或多出未登记内容时，保留现场与服务端标识。
      throw Object.assign(new Error('STORAGE_UNAVAILABLE'), { code: 'STORAGE_UNAVAILABLE', cleanupBlocked: true, repoId })
    }
  }

  try {
    create(repoId)
    return withDirectory(storage, repoId, (_, identity) => {
      if (identity !== created.get(repoId)!.identity) fault('UNSAFE_PATH')
      const commit = repository(storage, saved, repoId, (path, raw, loose) => {
        expected.record(path, dir => create(repoId + '/' + dir))
        create(repoId + '/' + path, loose ? deflateSync(raw) : raw)
      })
      expected.check(storage, repoId)
      checkEntries()
      // discard 只用于此新仓库登记失败后的清理，提交后仅持有 repoId 和 commit。
      return { repoId, commit, discard: () => cleanup(true) }
    })
  } catch (error) {
    cleanup(false)
    throw error
  }
}
