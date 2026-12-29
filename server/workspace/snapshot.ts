import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'
import { z } from 'zod'
import { Directory, Hash, Id, Path, UInt } from '../../shared/base.ts'
import { Exclusion } from '../../shared/domain.ts'
import { trackedPaths } from './git-index.ts'
import { createdIdentity, inspectPath, listDirectory, readRegular, removeOwned, withDirectory } from './platform.ts'

export interface Project {
  projectId: Id
  canonicalPath: string
  identityHash: Hash
}
const confirmed = Symbol('用户已确认项目身份')
type Confirmed = Project & { readonly [confirmed]: true }

const identity = z.string().regex(/^(?:win32:[0-9a-f]{48}|linux:[0-9]+:[1-9][0-9]*)$/)
const FileEntry = z.strictObject({
  path: Path, identity, executable: z.boolean().nullable(), length: UInt, hash: Hash,
})
const manifestFields = {
  directories: z.array(z.strictObject({ path: Directory, identity })),
  files: z.array(FileEntry),
  excluded: z.array(Exclusion),
}
const Document = z.strictObject({ id: Id, projectId: Id, identityHash: Hash, ...manifestFields })
type FileEntry = z.infer<typeof FileEntry>
type Manifest = Pick<z.infer<typeof Document>, keyof typeof manifestFields>
export interface Snapshot extends Manifest {
  id: Id
  projectId: Id
  identityHash: Hash
  manifestHash: Hash
}

function hash(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

function fault(code: string, path?: string): never {
  throw Object.assign(new Error(code), { code, details: { paths: path && path !== '.' ? [path] : [] } })
}

function contains(root: string, path: string) {
  const sub = relative(root, path)
  return !isAbsolute(sub) && sub !== '..' && !sub.startsWith('..' + sep)
}

function rootHash(root: string) {
  const identity = inspectPath(root, '.')
  return hash(JSON.stringify([root, identity.identity]))
}

function checkRoots(project: string, storage: string) {
  if (!isAbsolute(storage) || !isAbsolute(project) || contains(storage, project) || contains(project, storage))
    fault('UNSAFE_PATH')
  return inspectPath(storage, '.').identity
}

export function hardExclusion(name: string) {
  const lower = name.toLowerCase()
  if (['.git','.hg','.svn'].includes(lower)) return '版本管理元数据'
  if (['node_modules','.venv'].includes(lower)) return '依赖目录'
  if (['.env','.ssh','.npmrc','.netrc'].includes(lower) || lower.startsWith('.env.') ||
      lower.endsWith('.key') || lower.endsWith('.pem')) return '凭据文件'
}

function gitIndex(root: string, names: string[]) {
  const tracked = new Set<string>()
  const directories = new Set<string>()
  if (names.includes('.git')) {
    try {
      // 不跟随 .git 文件所指向的外部目录，不读取仓库配置、过滤器和钩子。
      if (inspectPath(root, '.git').kind !== 'directory') fault('INDEX_UNREADABLE')
      if (listDirectory(root, '.git').includes('index')) {
        for (const path of trackedPaths(readRegular(root, '.git/index'))) {
          tracked.add(path)
          for (let index = path.indexOf('/'); index >= 0; index = path.indexOf('/', index + 1))
            directories.add(path.slice(0, index))
        }
      }
    } catch { fault('INDEX_UNREADABLE', '.git/index') }
  }
  return { tracked, directories }
}

interface Rule { prefix: string; match: ReturnType<typeof ignore> }
interface CopyPolicy {
  tracked: Set<string>
  directories: Set<string>
  blocked: Set<string>
  ruleSets: Rule[][]
}

function ignoreRule(prefix: string, bytes: Buffer): Rule {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { prefix, match: ignore({ ignorecase: process.platform === 'win32' }).add(text) }
}

function pathKey(path: string) {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

// 冻结输入中的文件在私有 Git 中已被跟踪。另行固定基准和分派时的规则，
// 不允许副本内的 .git 或后来写入的反向规则扩大可见范围。
function copyPolicy(storage: string, source: Snapshot, baseline: Snapshot): CopyPolicy {
  if (source.projectId !== baseline.projectId || source.identityHash !== baseline.identityHash)
    fault('HASH_MISMATCH')
  const policy: CopyPolicy = { tracked: new Set(), directories: new Set(), blocked: new Set(), ruleSets: [] }
  for (const snapshot of new Set([source, baseline])) {
    const { manifest, read } = openSnapshot(storage, snapshot)
    const rules: Rule[] = []
    for (const { path } of manifest.excluded) policy.blocked.add(pathKey(path))
    for (const { path } of manifest.directories) policy.directories.add(pathKey(path))
    for (const { path } of manifest.files) {
      policy.tracked.add(pathKey(path))
      if (path === '.gitignore' || path.endsWith('/.gitignore'))
        rules.push(ignoreRule(path.slice(0, -'.gitignore'.length), read(path)))
    }
    policy.ruleSets.push(rules.sort((a, b) => a.prefix.length - b.prefix.length))
  }
  return policy
}

function ignored(path: string, rules: Rule[]) {
  for (let i = rules.length - 1; i >= 0; i--) {
    const { prefix, match } = rules[i]!
    const result = match.test(path.slice(prefix.length))
    if (result.ignored || result.unignored) return result.ignored
  }
  return false
}

function frozenIgnored(policy: CopyPolicy, path: string) {
  const key = pathKey(path)
  return policy.ruleSets.some(set => ignored(path, set.filter(rule =>
    path.length > rule.prefix.length && key.startsWith(pathKey(rule.prefix)))))
}

// 验证期间只使用冻结时的忽略规则。目录路径以 / 结尾。
export function frozenExclusions(storage: string, source: Snapshot) {
  const policy = copyPolicy(storage, source, source)
  return (path: string) => frozenIgnored(policy, path)
}

type Listed = Pick<FileEntry, 'path' | 'identity'>
function scan(root: string, store?: (entry: FileEntry, data: Buffer) => void, inspectOnly = false,
  policy?: CopyPolicy, visible?: Listed[], rulesByDir?: Map<string, Rule[]>): Manifest {
  const manifest: Manifest = { directories: [], files: [], excluded: [] }
  const top = listDirectory(root, '.')
  const index = policy ?? gitIndex(root, top)
  const skip = (path: string, reason: string) => manifest.excluded.push({ path, reason })
  function walk(dir: string, inherited: Rule[], underIgnored: boolean) {
    const before = inspectPath(root, dir)
    const prefix = dir === '.' ? '' : dir + '/'
    const names = (dir === '.' ? top : listDirectory(root, dir)).sort()
    manifest.directories.push({ path: dir, identity: before.identity })
    let rules = inherited
    const ruleFile = prefix + '.gitignore'
    let ruleBytes: Buffer | undefined
    if (!underIgnored && names.includes('.gitignore') && inspectPath(root, ruleFile).kind === 'file') {
      try {
        ruleBytes = readRegular(root, ruleFile)
        rules = [...inherited, ignoreRule(prefix, ruleBytes)]
      } catch { fault('WORKSPACE_UNREADABLE', ruleFile) }
    }
    rulesByDir?.set(dir, rules)
    for (const name of names) {
      const path = prefix + name
      if (!Path.safeParse(path).success) fault('UNSAFE_PATH', dir)
      const reason = hardExclusion(name)
      if (reason) { skip(path, reason); continue }
      if (policy?.blocked.has(pathKey(path))) { skip(path, '基准排除项'); continue }
      let item
      try { item = inspectPath(root, path) } catch { fault('UNSAFE_PATH', path) }
      if (item.kind === 'excluded') {
        // 已有源码或父目录被换成链接时，不能把跳过链接误当作一批删除操作。
        if (policy && !inspectOnly && (policy.tracked.has(pathKey(path)) || policy.directories.has(pathKey(path))))
          fault('UNSAFE_PATH', path)
        skip(path, '链接或特殊文件')
        continue
      }
      const directory = item.kind === 'directory'
      const candidate = path + (directory ? '/' : '')
      const isIgnored = underIgnored || ignored(candidate, rules) || !!policy && frozenIgnored(policy, candidate)
      if (isIgnored && !(directory ? index.directories : index.tracked).has(policy ? pathKey(path) : path)) {
        skip(path, '.gitignore')
        continue
      }
      if (directory) walk(path, rules, isIgnored)
      else if (inspectOnly) visible?.push({ path, identity: item.identity })
      else {
        let bytes
        try { bytes = path === ruleFile && ruleBytes ? ruleBytes : readRegular(root, path, item.identity) }
        catch { fault('WORKSPACE_UNREADABLE', path) }
        if (inspectPath(root, path).identity !== item.identity) fault('WORKSPACE_CHANGED', path)
        const entry = { path, identity: item.identity, executable: item.executable, length: bytes.length, hash: hash(bytes) }
        manifest.files.push(entry)
        store?.(entry, bytes)
      }
    }
    if (inspectPath(root, dir).identity !== before.identity) fault('WORKSPACE_CHANGED', dir)
  }
  walk('.', [], false)
  return manifest
}

export function inspectProject(path: string, storage: string): Project & { excluded: Exclusion[] } {
  if (!isAbsolute(path)) fault('UNSAFE_PATH')
  const canonicalPath = resolve(path)
  checkRoots(canonicalPath, storage)
  const identityHash = rootHash(canonicalPath)
  const { excluded } = scan(canonicalPath, undefined, true)
  if (rootHash(canonicalPath) !== identityHash) fault('WORKSPACE_CHANGED')
  return { projectId: randomUUID(), canonicalPath, identityHash, excluded }
}

// project 从服务端登记的检查结果取得，用户只能传回 projectId 和 identityHash。
export function confirmProject(project: Project, expectedHash: Hash): Confirmed {
  const { projectId, canonicalPath, identityHash } = project
  if (expectedHash !== identityHash || rootHash(canonicalPath) !== expectedHash) fault('WORKSPACE_CHANGED')
  return Object.freeze({ projectId, canonicalPath, identityHash, [confirmed]: true as const })
}

function verifySame(a: Manifest, b: Manifest) {
  for (const group of ['directories','files','excluded'] as const) {
    const right = new Map(b[group].map(row => [row.path, JSON.stringify(row)]))
    for (const row of a[group]) {
      if (right.get(row.path) !== JSON.stringify(row)) fault('WORKSPACE_CHANGED', row.path)
      right.delete(row.path)
    }
    if (right.size) fault('WORKSPACE_CHANGED', right.keys().next().value)
  }
}

function writeExclusive(path: string, bytes: Buffer): fs.BigIntStats {
  try {
    const fd = fs.openSync(path, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, bytes)
      fs.fsyncSync(fd)
      return fs.fstatSync(fd, { bigint: true })
    } finally { fs.closeSync(fd) }
  } catch { fault('STORAGE_UNAVAILABLE') }
}

// storage 是已配置的用户私有目录。磁盘名只使用服务器 UUID、摘要和固定的清单名。
export function capture(project: Confirmed, storage: string, betweenScans?: () => void): Snapshot {
  const { canonicalPath: root, identityHash, projectId } = project
  if (!project[confirmed]) fault('UNSAFE_PATH')
  const owner = checkRoots(root, storage)
  return captureTree(root, storage, owner, projectId, identityHash, () => {
    if (rootHash(root) !== identityHash) fault('WORKSPACE_CHANGED')
  }, undefined, betweenScans)
}

// 私有副本只能通过服务端登记的 UUID 和目录身份访问，不能用用户项目检查接口放宽包含关系。
function copyRoot(storage: string, storageRef: Id, expected: string, source: Snapshot, baseline: Snapshot) {
  if (!Id.safeParse(storageRef).success || storageRef === source.id || storageRef === baseline.id)
    fault('UNSAFE_PATH')
  const root = join(storage, storageRef)
  const verify = () => {
    const actual = inspectPath(storage, storageRef)
    if (actual.kind !== 'directory' || actual.identity !== expected) fault('UNSAFE_PATH')
  }
  verify()
  return { root, verify, policy: copyPolicy(storage, source, baseline) }
}

export function visibleCopy(storage: string, storageRef: Id, expected: string, source: Snapshot, baseline = source) {
  const { root, verify, policy } = copyRoot(storage, storageRef, expected, source, baseline)
  const files: Listed[] = []
  const rulesByDir = new Map<string, Rule[]>()
  const { directories, excluded } = scan(root, undefined, true, policy, files, rulesByDir)
  verify()
  // 对尚不存在的路径也应用同一份规则。新目录继承最近的现有父目录规则。
  const skipped = new Set(excluded.map(item => pathKey(item.path)))
  function allowsFile(path: string) {
    if (!Path.safeParse(path).success || !path.isWellFormed()) return false
    const names = path.split('/')
    let parent = '.', hidden = false, rules: Rule[] = []
    for (const [i, name] of names.entries()) {
      rules = rulesByDir.get(parent) ?? rules
      const relative = parent === '.' ? name : parent + '/' + name
      const key = pathKey(relative)
      if (hardExclusion(name) || policy.blocked.has(key) || skipped.has(key)) return false
      const dir = i < names.length - 1
      const candidate = relative + (dir ? '/' : '')
      hidden = hidden || ignored(candidate, rules) || frozenIgnored(policy, candidate)
      if (hidden && !(dir ? policy.directories : policy.tracked).has(key)) return false
      parent = relative
    }
    return true
  }
  return { directories, files, excluded, allowsFile }
}

export function freezeCopy(storage: string, storageRef: Id, expected: string, source: Snapshot, baseline = source,
  rollback?: (discard: () => void) => void) {
  const { root, verify, policy } = copyRoot(storage, storageRef, expected, source, baseline)
  const owner = inspectPath(storage, '.').identity
  return captureTree(root, storage, owner, source.projectId, source.identityHash, verify, policy, undefined, rollback)
}

function captureTree(root: string, storage: string, owner: string, projectId: Id, identityHash: Hash,
  verify: () => void, policy?: CopyPolicy, betweenScans?: () => void, rollback?: (discard: () => void) => void): Snapshot {
  verify()
  return storeManifest(storage, owner, projectId, identityHash, store => {
    const manifest = scan(root, (file, bytes) => store(file.hash, bytes, file.hash), false, policy)
    betweenScans?.()
    verify()
    verifySame(manifest, scan(root, undefined, false, policy))
    verify()
    return manifest
  }, rollback)
}

// 合并只组合已批准的不可变输入。当前执行目录不参与构造，失败不会改动旧头。
export function composeSnapshot(storage: string, source: Snapshot, paths: ReadonlyMap<string, {
  bytes: Buffer; executable: boolean | null
} | null>, rollback: (discard: () => void) => void): Snapshot {
  const { manifest, read } = openSnapshot(storage, source)
  const owner = inspectPath(storage, '.').identity
  return storeManifest(storage, owner, source.projectId, source.identityHash, (store, folder) => {
    const names = new Set([...manifest.files.map(f => f.path), ...paths.keys()])
    const directories = new Map(manifest.directories.map(dir => [dir.path, dir.identity]))
    const old = new Map(manifest.files.map(file => [file.path, file]))
    const files: FileEntry[] = []
    for (const path of [...names].sort()) {
      Path.parse(path)
      const replacement = paths.get(path)
      if (replacement === null) continue
      const bytes = replacement ? replacement.bytes : read(path)
      const executable = replacement ? replacement.executable : old.get(path)!.executable
      const digest = hash(bytes)
      const identity = store(digest, bytes, digest)
      files.push({ path, identity, executable, hash: digest, length: bytes.length })
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        const parent = path.slice(0, i)
        if (!directories.has(parent)) directories.set(parent, folder)
      }
    }
    const next = { files, directories: Array.from(directories, ([path, identity]) => ({ path, identity })),
      excluded: manifest.excluded }
    validatePaths(next)
    return { directories: next.directories, files, excluded: next.excluded }
  }, rollback)
}

function storeManifest(storage: string, owner: string, projectId: Id, identityHash: Hash,
  build: (store: (name: string, bytes: Buffer, digest: string) => string, folder: string) => Manifest,
  rollback?: (discard: () => void) => void): Snapshot {
  const id = randomUUID()
  const stored = new Map<string, { identity: string; digest: string }>()
  let created = false
  let folderId: string | undefined
  function discard() {
    if (!created) return
    if (!folderId || inspectPath(storage, '.').identity !== owner) fault('UNSAFE_PATH')
    withDirectory(storage, id, (_, current) => {
      if (current !== folderId) fault('UNSAFE_PATH')
      const names = listDirectory(storage, id)
      if (names.length !== stored.size || names.some(name => !stored.has(name))) fault('UNSAFE_PATH')
      for (const [name, saved] of stored)
        if (hash(readRegular(storage, id + '/' + name, saved.identity)) !== saved.digest) fault('HASH_MISMATCH')
      for (const [name, saved] of stored)
        removeOwned(storage, id + '/' + name, saved.identity, bytes => hash(bytes) === saved.digest)
    })
    removeOwned(storage, id, folderId)
    created = false
  }
  try {
    return withDirectory(storage, '.', (base, rootId) => {
      if (rootId !== owner) fault('UNSAFE_PATH')
      const folder = join(base, id)
      let stat
      try {
        fs.mkdirSync(folder, { mode: 0o700 })
        created = true
        stat = fs.lstatSync(folder, { bigint: true })
      } catch { fault('STORAGE_UNAVAILABLE') }
      folderId = createdIdentity(storage, id, stat)
      return withDirectory(storage, id, (pinned, current) => {
        if (current !== folderId || listDirectory(storage, id).length) fault('UNSAFE_PATH')
        function store(name: string, bytes: Buffer, digest: string) {
          const previous = stored.get(name)
          if (previous) return previous.identity
          if (inspectPath(storage, id).identity !== current) fault('UNSAFE_PATH')
          const written = writeExclusive(join(pinned, name), bytes)
          const identity = createdIdentity(storage, id + '/' + name, written)
          stored.set(name, { identity, digest })
          return identity
        }
        const manifest = build(store, current)
        for (const [name, saved] of stored) {
          const path = id + '/' + name
          if (hash(readRegular(storage, path, saved.identity)) !== saved.digest)
            fault('HASH_MISMATCH')
        }
        // 采集和合并构造字段的顺序不同，签发与读取必须使用同一份规范化清单。
        const body = Document.parse({ id, projectId, identityHash, ...manifest })
        const document = Buffer.from(JSON.stringify(body))
        const manifestHash = hash(document)
        store('manifest.json', document, manifestHash)
        if (listDirectory(storage, id).length !== stored.size ||
            hash(readRegular(storage, id + '/manifest.json', stored.get('manifest.json')!.identity)) !== manifestHash)
          fault('HASH_MISMATCH')
        rollback?.(discard)
        return { ...body, manifestHash }
      })
    })
  } catch (error) {
    if (!created) throw error
    try {
      discard()
    } catch {
      // 保留原始错误和服务端定位信息。残片、额外条目或身份变化都不能触发递归删除。
      throw Object.assign(error instanceof Error ? error : new Error('STORAGE_UNAVAILABLE'),
        { cleanupBlocked: true, snapshotId: id })
    }
    throw error
  }
}

function validatePaths(manifest: Manifest) {
  const paths = new Set<string>()
  const directories = new Set<string>()
  if (manifest.directories[0]?.path !== '.') fault('UNSAFE_PATH')
  for (const group of ['directories', 'files', 'excluded'] as const) {
    for (const { path } of manifest[group]) {
      const key = pathKey(path)
      if (!path.isWellFormed() || paths.has(key)) fault('UNSAFE_PATH')
      paths.add(key)
      const index = path.lastIndexOf('/')
      const parent = index === -1 ? '.' : path.slice(0, index)
      if (path !== '.' && !directories.has(parent)) fault('UNSAFE_PATH')
      if (group !== 'excluded' && hardExclusion(path.slice(index + 1))) fault('UNSAFE_PATH')
      if (group === 'directories') directories.add(path)
    }
  }
}

function readBlob(storage: string, id: Id, file: FileEntry) {
  const bytes = readRegular(storage, id + '/' + Hash.parse(file.hash))
  if (bytes.length !== file.length || hash(bytes) !== file.hash) fault('HASH_MISMATCH', file.path)
  return bytes
}

function loadManifest(storage: string, id: string, manifestHash: string): Snapshot {
  if (!Id.safeParse(id).success || !Hash.safeParse(manifestHash).success) fault('UNSAFE_PATH')
  const bytes = readRegular(storage, id + '/manifest.json')
  if (hash(bytes) !== manifestHash) fault('HASH_MISMATCH')
  let body
  try {
    body = Document.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  } catch { fault('HASH_MISMATCH') }
  if (body.id !== id || hash(JSON.stringify(body)) !== manifestHash) fault('HASH_MISMATCH')
  validatePaths(body)
  return { ...body, manifestHash }
}

export function loadSnapshot(storage: string, id: string, manifestHash: string): Snapshot {
  const manifest = loadManifest(storage, id, manifestHash)
  for (const file of manifest.files) readBlob(storage, id, file)
  return manifest
}

// 批量派生只需核验清单一次，每个文件仍单独核对字节摘要与长度。
export function openSnapshot(storage: string, source: Snapshot) {
  const { manifestHash, ...body } = source
  if (hash(JSON.stringify(body)) !== manifestHash) fault('HASH_MISMATCH')
  const manifest = loadManifest(storage, body.id, manifestHash)
  const files = new Map(manifest.files.map(file => [file.path, file]))
  function read(path: string) {
    const file = files.get(path)
    if (!file) fault('UNSAFE_PATH')
    return readBlob(storage, manifest.id, file)
  }
  return { manifest, read }
}

export function readSnapshotFile(storage: string, snapshot: Snapshot, path: string) {
  const id = Id.parse(snapshot.id)
  if (!Path.safeParse(path).success || !path.isWellFormed()) fault('UNSAFE_PATH')
  const file = snapshot.files.find(file => file.path === path)
  if (!file) fault('UNSAFE_PATH')
  const { manifestHash, ...body } = snapshot
  if (hash(JSON.stringify(body)) !== manifestHash ||
      hash(readRegular(storage, id + '/manifest.json')) !== manifestHash) fault('HASH_MISMATCH', path)
  return readBlob(storage, id, file)
}
