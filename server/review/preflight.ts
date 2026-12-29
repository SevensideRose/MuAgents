import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { Path } from '../../shared/base.ts'
import type { FileDelta } from '../../shared/domain.ts'
import { inspectPath, listDirectory, readRegular, withDirectory } from '../workspace/platform.ts'
import { confirmProject, hardExclusion, type Project, type Snapshot } from '../workspace/snapshot.ts'

function belongsTo(project: Project, snapshot: Snapshot) {
  return snapshot.projectId === project.projectId && snapshot.identityHash === project.identityHash
}

// 只索引冻结清单。磁盘上的身份、名称和内容在每次检查时重新取得。
function baseline(project: Project, base: Snapshot, created?: ReadonlyMap<string, string>) {
  const root = project.canonicalPath
  const files = new Map(base.files.map(f => [f.path, f]))
  const dirs = new Map(base.directories.map(d => [d.path, d.identity]))
  const excluded = new Set(base.excluded.map(e => e.path))

  function matches(path: string) {
    if (!Path.safeParse(path).success || !path.isWellFormed() || dirs.has(path) || created?.has(path)) return false
    const names = path.split('/')
    if (names.some(hardExclusion)) return false
    const before = files.get(path)
    let parent = '.'
    const parents: string[] = []
    for (const name of names) {
      parents.push(parent)
      parent = parent === '.' ? name : parent + '/' + name
      if (excluded.has(parent) || parent !== path && files.has(parent)) return false
    }

    // 每个存在的父级都必须在基准或本次新建日志中，不能借用碰巧同名的目录。
    // 祖先句柄保留至本次检查结束，遇到第一个应当不存在的目录就停止访问磁盘。
    function walk(i: number): boolean {
      const dir = parents[i]!, name = names[i]!
      return withDirectory(root, dir, (pinned, identity) => {
        if (identity !== (dirs.get(dir) ?? created?.get(dir))) return false
        const present = listDirectory(root, dir).includes(name)
        // 精确名称与不跟随叶子链接的实际查找必须一致，短名、大小写别名一律拒绝。
        if (present !== !!fs.lstatSync(join(pinned, name), { throwIfNoEntry: false })) return false
        const child = parents[i + 1]
        if (child) {
          if (!present) return !before && parents.slice(i + 1).every(p => !dirs.has(p) && !created?.has(p))
          if (!dirs.has(child) && !created?.has(child)) return false
          return walk(i + 1)
        }
        if (!before) return !present
        if (!present) return false
        const bytes = readRegular(root, path, before.identity)
        const actual = inspectPath(root, path)
        return actual.kind === 'file' && actual.identity === before.identity && actual.executable === before.executable &&
          bytes.length === before.length && createHash('sha256').update(bytes).digest('hex') === before.hash
      })
    }
    try { return walk(0) } catch { return false }
  }
  return { files, matches }
}

// 供每步落盘前复核。created 只能来自当前操作日志中已经核验过的新增目录及其身份。
export function matchesBaseline(project: Project, base: Snapshot, path: string, created?: ReadonlyMap<string, string>) {
  if (!belongsTo(project, base)) return false
  try { confirmProject(project, project.identityHash) } catch { return false }
  return baseline(project, base, created).matches(path)
}

// 预检输入是已核实的两份冻结快照及其完整差异。仅报告目标相对路径，不读取无关文件。
export function preflight(project: Project, base: Snapshot, head: Snapshot, files: readonly FileDelta[]): string[] {
  const paths = [...new Set(files.map(f => f.path))].sort()
  if (!belongsTo(project, base) || !belongsTo(project, head)) return paths
  const before = baseline(project, base)
  const after = new Map(head.files.map(f => [f.path, f]))
  const conflicts = new Set<string>()
  try {
    confirmProject(project, project.identityHash)
    for (const file of files) {
      const { path } = file
      const left = before.files.get(path), right = after.get(path)
      const op = !left ? 'add' : !right ? 'delete' : 'modify'
      if (!left && !right || file.op !== op || file.contentRef !== head.id ||
          file.before !== (left?.hash ?? null) || file.after !== (right?.hash ?? null) ||
          !before.matches(path)) conflicts.add(path)
    }
    confirmProject(project, project.identityHash)
  } catch { return paths }
  return [...conflicts].sort()
}
