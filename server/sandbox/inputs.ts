import { createHash } from 'node:crypto'
import { Path } from '../../shared/base.ts'
import { inspectPath, listDirectory, readRegular } from '../workspace/platform.ts'
import { frozenExclusions, type Snapshot } from '../workspace/snapshot.ts'

const caches = new Set(['node_modules', '.venv', '__pycache__', '.pytest_cache'])

// 不读运行中的 .gitignore，也不跳过产物目录的边界检查。冻结时已存在的输入永远优先。
export function frozenInputs(storage: string, source: Snapshot) {
  const ignored = frozenExclusions(storage, source)
  const files = new Map(source.files.map(file => [file.path, file]))
  const dirs = new Set(source.directories.map(dir => dir.path))

  return (directory: string) => {
    const missing = new Set([...files.keys(), ...dirs])
    const drift = new Set<string>()
    function visit(path: string, generated: boolean) {
      try {
        const before = inspectPath(directory, path)
        missing.delete(path)
        const expected = files.get(path)
        const folder = before.kind === 'directory'
        if (before.kind === 'excluded' || expected && folder || dirs.has(path) && !folder) {
          drift.add(path)
          return
        }
        const name = path.slice(path.lastIndexOf('/') + 1)
        if (name.toLowerCase() === '.git') { drift.add(path); return }
        const allowed = generated || folder && caches.has(name) || path !== '.' && ignored(path + (folder ? '/' : ''))
        if (folder) {
          if (!dirs.has(path) && !allowed) drift.add(path)
          const names = listDirectory(directory, path).sort()
          for (const child of names) visit(path === '.' ? child : path + '/' + child, allowed)
          const after = listDirectory(directory, path).sort()
          if (names.length !== after.length || names.some((value, i) => value !== after[i])) drift.add(path)
        } else if (expected) {
          const bytes = readRegular(directory, path, before.identity)
          if (bytes.length !== expected.length || createHash('sha256').update(bytes).digest('hex') !== expected.hash ||
              expected.executable !== null && before.executable !== expected.executable) drift.add(path)
        } else if (!allowed) drift.add(path)
        if (inspectPath(directory, path).identity !== before.identity) drift.add(path)
      } catch { drift.add(path) }
    }
    visit('.', false)
    for (const path of missing) drift.add(path)
    return { valid: drift.size === 0, paths: [...drift].filter(path => Path.safeParse(path).success).sort() }
  }
}
