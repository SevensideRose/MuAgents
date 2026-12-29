import { isUtf8 } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import type { Id } from '../../shared/base.ts'
import type { ChangeSet } from '../../shared/domain.ts'
import { FileDetail } from '../../shared/http.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import { delta } from '../workspace/integrate.ts'
import { verifyGit } from '../workspace/private-git.ts'
import { loadSnapshot, readSnapshotFile, type Snapshot } from '../workspace/snapshot.ts'
import { reviewHash, verifyHistoryIdentity } from './integrity.ts'

function stale(): never { throw failure(409, 'REVIEW_STALE') }

function content(storage: string, snapshot: Snapshot, path: string): FileDetail['before'] {
  const entry = snapshot.files.find(f => f.path === path)
  if (!entry) return null
  const { executable } = entry
  const bytes = readSnapshotFile(storage, snapshot, path)
  // 预览不去除 BOM、不折叠行尾。二进制仅返回 JSON 内的字节，不信任扩展名推断可执行 MIME。
  if (!bytes.includes(0) && isUtf8(bytes)) return { type: 'text', executable, text: bytes.toString('utf8') }
  return { type: 'binary', executable, mediaType: 'application/octet-stream',
    size: bytes.length, base64: bytes.toString('base64') }
}

// 以所选修订的不可变引用为准。旧任务可能已换过工作区、更新 result 或清理了可写副本。
function snapshots(db: Journal, storage: string, change: ChangeSet) {
  const { sessionId, rootId, baseSnapshotId, resultSnapshotId } = change
  const session = db.get('session', sessionId, sessionId) ?? stale()
  const project = db.getProject(session.projectId) ?? stale()
  const baseline = db.baseline(sessionId, rootId) ?? stale()
  const source = db.snapshotRef(sessionId, rootId, baseSnapshotId)
  const target = db.snapshotRef(sessionId, rootId, resultSnapshotId)
  if (baseline.id !== baseSnapshotId || source?.sourceWorkspace !== null ||
      source.manifestHash !== baseline.manifestHash || !target?.sourceWorkspace) stale()
  const owner = db.get('workspace', sessionId, target.sourceWorkspace)
  const copy = db.copyRef(sessionId, rootId, target.sourceWorkspace)
  if (owner?.kind !== 'integration' || owner.ownerTaskId !== rootId || owner.rootId !== rootId ||
      owner.headSnapshotId !== target.id || owner.manifestHash !== target.manifestHash ||
      owner.rootSnapshotId !== baseSnapshotId || copy?.taskId !== rootId ||
      copy.storageRef !== owner.storageRef || copy.baseSnapshotId !== owner.baseSnapshotId) stale()

  const load = (ref: NonNullable<typeof source>) => {
    verifyHistoryIdentity(db,storage,ref)
    const snap = loadSnapshot(storage, ref.id, ref.manifestHash)
    if (snap.projectId !== project.projectId || snap.identityHash !== project.identityHash) stale()
    if (change.state !== 'pending') verifyGit(storage, snap, ref.repoId, ref.commit)
    return snap
  }
  const base = load(source), head = load(target)
  // 待审版已通过 reviewHash 校验。历史版需重新核对逐文件贡献、模式位和派生的 fileId。
  if (change.state !== 'pending') {
    const files = delta(storage, base, head, new Map(db.sources(sessionId, rootId, head.id)))
    if (!isDeepStrictEqual(files, change.files) ||
        !isDeepStrictEqual([...new Set(files.flatMap(f => f.sourceTaskIds))], change.sourceTaskIds)) stale()
  }
  return { base, head }
}

function lookup(db: Journal, storage: string, sid: Id, id: Id) {
  const change = db.get('change', sid, id)
  if (!change || change.id !== id || change.sessionId !== sid ||
      db.get('task', sid, change.rootId)?.rootId !== change.rootId) throw failure(404, 'NOT_FOUND')
  // 终态或待恢复操作的状态与错误仍应可查，即便对应文件已经受损。
  if (change.state === 'pending' && reviewHash(db, storage, change) !== change.reviewHash) stale()
  return change
}

export function readChange(db: Journal, storage: string, sessionId: Id, changeId: Id) {
  return db.read(() => lookup(db, storage, sessionId, changeId))
}

export function readFile(db: Journal, storage: string, sessionId: Id, changeId: Id, fileId: Id) {
  return db.read(() => {
    const change = lookup(db, storage, sessionId, changeId)
    const file = change.files.find(f => f.fileId === fileId)
    if (!file) throw failure(404, 'NOT_FOUND')
    try {
      const { base, head } = snapshots(db, storage, change)
      return FileDetail.parse({ delta: file, before: content(storage, base, file.path),
        after: content(storage, head, file.path) })
    } catch { stale() }
  })
}
