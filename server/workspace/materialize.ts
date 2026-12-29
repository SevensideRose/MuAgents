import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { Id } from '../../shared/base.ts'
import { createdIdentity, inspectPath, listDirectory, readRegular, removeOwned, withDirectory } from './platform.ts'
import { openSnapshot, type Snapshot } from './snapshot.ts'

export { freezeCopy, visibleCopy } from './snapshot.ts'

interface Created {
  path: string
  identity: string
  hash?: string
  executable?: boolean | null
}

export interface Materialized {
  storageRef: Id
  identity: string
  created: readonly Created[]
}

function fail(code: 'UNSAFE_PATH' | 'STORAGE_UNAVAILABLE' | 'HASH_MISMATCH'): never {
  throw Object.assign(new Error(code), { code })
}

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function createFile(file: string, bytes: Buffer, executable: boolean | null) {
  try {
    const mode = executable ? 0o700 : 0o600
    const fd = fs.openSync(file, 'wx', mode)
    try {
      fs.writeFileSync(fd, bytes)
      if (executable !== null) fs.fchmodSync(fd, mode)
      fs.fsyncSync(fd)
      return fs.fstatSync(fd, { bigint: true })
    } finally { fs.closeSync(fd) }
  } catch { fail('STORAGE_UNAVAILABLE') }
}

function createDirectory(dir: string) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
    return fs.lstatSync(dir, { bigint: true })
  } catch { fail('STORAGE_UNAVAILABLE') }
}

// 只用于尚未交付给工具或容器的执行目录。额外条目、内容漂移和同名替换均阻止回收。
function verify(storage: string, copy: Materialized) {
  const { storageRef, identity, created } = copy
  if (!Id.safeParse(storageRef).success || created[0]?.path !== storageRef || created[0].identity !== identity)
    fail('UNSAFE_PATH')
  const paths = new Set(created.map(entry => entry.path))
  for (const entry of created) {
    if (entry.path !== storageRef && !entry.path.startsWith(storageRef + '/')) fail('UNSAFE_PATH')
    const item = inspectPath(storage, entry.path)
    if (item.identity !== entry.identity) fail('UNSAFE_PATH')
    if (entry.hash === undefined) {
      if (item.kind !== 'directory' ||
          listDirectory(storage, entry.path).some(name => !paths.has(entry.path + '/' + name))) fail('UNSAFE_PATH')
    } else {
      if (item.kind !== 'file' || item.executable !== entry.executable) fail('UNSAFE_PATH')
      if (digest(readRegular(storage, entry.path, entry.identity)) !== entry.hash) fail('HASH_MISMATCH')
    }
  }
}

export function removeMaterialized(storage: string, copy: Materialized) {
  verify(storage, copy)
  for (const entry of copy.created.toReversed()) {
    if (inspectPath(storage, copy.storageRef).identity !== copy.identity) fail('UNSAFE_PATH')
    removeOwned(storage, entry.path, entry.identity,
      entry.hash === undefined ? undefined : data => digest(data) === entry.hash)
  }
}

export function materialize(storage: string, source: Snapshot): Materialized {
  const { manifest, read } = openSnapshot(storage, source)
  const storageRef = randomUUID()
  const created: Created[] = []
  const directories = new Map<string, string>()
  const owner = inspectPath(storage, '.').identity
  directories.set('.', owner)
  const copy = { storageRef, identity: '', created }
  let madeRoot = false

  function create(relative: string, file?: Snapshot['files'][number]) {
    const path = relative === '.' ? storageRef : storageRef + '/' + relative
    const split = path.lastIndexOf('/')
    const parent = split === -1 ? '.' : path.slice(0, split)
    const name = path.slice(split + 1)
    withDirectory(storage, parent, (pinned, current) => {
      if (current !== directories.get(parent)) fail('UNSAFE_PATH')
      const target = join(pinned, name)
      if (file) {
        const stat = createFile(target, read(relative), file.executable)
        const identity = createdIdentity(storage, path, stat)
        created.push({ path, identity, hash: file.hash, executable: file.executable })
      } else {
        const stat = createDirectory(target)
        if (relative === '.') madeRoot = true
        const identity = createdIdentity(storage, path, stat)
        if (relative === '.') copy.identity = identity
        created.push({ path, identity })
        directories.set(path, identity)
        if (listDirectory(storage, path).length) fail('UNSAFE_PATH')
      }
    })
  }

  try {
    return withDirectory(storage, '.', (_, current) => {
      if (current !== owner) fail('UNSAFE_PATH')
      for (const dir of manifest.directories) create(dir.path)
      for (const file of manifest.files) create(file.path, file)
      verify(storage, copy)
      return copy
    })
  } catch (error) {
    if (!madeRoot) throw error
    try {
      if (inspectPath(storage, '.').identity !== owner) fail('UNSAFE_PATH')
      removeMaterialized(storage, copy)
    } catch {
      throw Object.assign(error instanceof Error ? error : new Error('STORAGE_UNAVAILABLE'),
        { cleanupBlocked: true, storageRef })
    }
    throw error
  }
}
