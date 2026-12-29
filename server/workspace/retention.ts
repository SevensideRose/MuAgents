import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { Hash, Id, NonBlank, Path } from '../../shared/base.ts'
import { Op, type Workspace } from '../../shared/domain.ts'
import type { Journal } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { inspectPath, listDirectory, readRegular, removeOwned, withDirectory } from './platform.ts'

type Purpose = Parameters<Transaction['holdCopy']>[1]
type Outcome = { workspaceId: Id; state: 'retained' | 'released' | 'cleanup_failed' }
const terminal = new Set(['failed', 'interrupted', 'succeeded', 'cancelled'])
const plan = z.strictObject({
  owner: NonBlank, storageRef: Id, identity: NonBlank,
  entries: z.array(z.strictObject({ path: Path, identity: NonBlank, hash: Hash.nullable() })).min(1),
})
type Plan = z.infer<typeof plan>

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function requireSafe(ok: boolean): asserts ok {
  if (!ok) throw failure(409, 'UNSAFE_PATH')
}

// 按执行目录的登记身份核对。遍历包含依赖及忽略项，但遇见链接或特殊文件就停止整批。
function inventory(db: Journal, root: string, owner: string, storageRef: Id, identity: string): Plan {
  const entries: Plan['entries'] = []
  const seen = new Set<string>()
  const protectedRoots = db.protectedDirectories()
  const identities = new Set(protectedRoots.identities.values())
  // 旧版本没有登记历史目录身份。先查原位置和已知摘要，不能仅凭目录改名推断可删除。
  for (const { id, hash } of protectedRoots.snapshots) {
    if (!protectedRoots.identities.has(id))
      requireSafe(digest(readRegular(root, id + '/manifest.json')) === hash)
  }
  for (const { id, commit } of protectedRoots.repos) {
    if (!protectedRoots.identities.has(id))
      requireSafe(readRegular(root, id + '/refs/heads/main').toString() === commit + '\n')
  }
  function visit(path: string) {
    const item = inspectPath(root, path)
    if (path === storageRef) requireSafe(item.kind === 'directory' && item.identity === identity)
    requireSafe(item.kind !== 'excluded' && !seen.has(item.identity))
    seen.add(item.identity)
    if (process.platform === 'linux') requireSafe(item.identity.split(':')[1] === owner.split(':')[1])
    if (item.kind === 'directory') {
      // 目录被移动后身份不变。即使在本副本下出现，也不能接管其他副本或用户的项目根。
      requireSafe(path === storageRef || !protectedRoots.copies.has(item.identity))
      requireSafe(!identities.has(item.identity))
      requireSafe(!protectedRoots.history.has(path.slice(path.lastIndexOf('/') + 1)))
      requireSafe(!protectedRoots.projects.some(project =>
        digest(Buffer.from(JSON.stringify([project.path, item.identity]))) === project.hash))
      entries.push({ path, identity: item.identity, hash: null })
      for (const name of listDirectory(root, path)) visit(path + '/' + name)
      requireSafe(inspectPath(root, path).identity === item.identity)
    } else {
      entries.push({ path, identity: item.identity, hash: digest(readRegular(root, path, item.identity)) })
    }
  }
  requireSafe(inspectPath(root, '.').identity === owner)
  visit(Id.parse(storageRef))
  return { owner, storageRef, identity, entries }
}

function removeRemaining(db: Journal, root: string, saved: Plan) {
  const { owner, storageRef, identity } = saved
  requireSafe(inspectPath(root, '.').identity === owner)
  // 清理意图已持久化，若上次已移除目录而提交失败，不重新创建它。
  if (!listDirectory(root, '.').includes(storageRef)) return
  const current = inventory(db, root, owner, storageRef, identity)
  const original = new Map(saved.entries.map(item => [item.path, item]))
  requireSafe(original.size === saved.entries.length)
  for (const item of current.entries) {
    const before = original.get(item.path)
    requireSafe(before?.identity === item.identity && before.hash === item.hash)
  }
  for (const item of current.entries.toReversed()) {
    requireSafe(inspectPath(root, '.').identity === owner)
    let path = item.path
    while (path.includes('/')) {
      path = path.slice(0, path.lastIndexOf('/'))
      requireSafe(inspectPath(root, path).identity === original.get(path)?.identity)
    }
    removeOwned(root, item.path, item.identity, item.hash === null ? undefined : data => digest(data) === item.hash)
  }
}

export class Retention {
  #db: Journal
  #root: string
  #owner: string

  constructor(db: Journal, root: string) {
    this.#db = db
    this.#root = root
    this.#owner = inspectPath(root, '.').identity
  }

  #lookup(sessionId: Id, rootId: Id, id: Id) {
    const db = this.#db
    const workspace = db.get('workspace', Id.parse(sessionId), Id.parse(id))
    const ref = db.copyRef(sessionId, Id.parse(rootId), id)
    if (!workspace || !ref || workspace.rootId !== rootId || workspace.ownerTaskId !== ref.taskId ||
        workspace.baseSnapshotId !== ref.baseSnapshotId || workspace.storageRef !== ref.storageRef ||
        db.get('task', sessionId, ref.taskId)?.rootId !== rootId ||
        db.baseline(sessionId, rootId)?.id !== workspace.rootSnapshotId ||
        !db.snapshotRef(sessionId, rootId, workspace.baseSnapshotId) ||
        db.historyDirectories().has(ref.storageRef)) throw failure(404, 'NOT_FOUND')
    return { workspace, identity: ref.identity }
  }

  hold(sessionId: Id, rootId: Id, id: Id, purpose: Purpose) {
    return this.#db.write(tx => {
      this.#lookup(sessionId, rootId, id)
      return tx.holdCopy(id, purpose)
    })
  }

  drop(sessionId: Id, rootId: Id, id: Id, token: Id) {
    return this.#db.write(tx => {
      this.#lookup(sessionId, rootId, id)
      tx.dropCopy(id, token)
    })
  }

  #referenced(w: Workspace, verification?: Op) {
    const { sessionId, rootId, id } = w
    const db = this.#db
    const task = db.get('task', sessionId, rootId)
    const session = db.get('session', sessionId, sessionId)
    if (verification && (w.kind !== 'verification' || verification.taskId !== rootId || w.ownerTaskId !== rootId ||
        task?.state !== 'running' || task.epoch !== verification.epoch || session?.activeRootId !== rootId))
      throw failure(409, 'TASK_STALE')
    if (!session || !task || w.state === 'preparing' || db.workspaceLock(id) || db.copyHolds(id)) return true
    if (db.records('approval', sessionId).some(a => a.workspaceId === id &&
        (a.state === 'pending' || a.state === 'granted'))) return true
    if (verification) return false
    if (session.activeRootId === rootId && task.state !== 'cancelling') return true
    if (db.records('task', sessionId).some(t => t.rootId === rootId && !terminal.has(t.state) &&
        t.state !== 'cancelling')) return true
    return db.records('change', sessionId).some(c => c.rootId === rootId &&
      ['draft','conflicted','verifying','pending','applying','recovery_required'].includes(c.state))
  }

  #save(tx: Transaction, w: Workspace, state: Workspace['state']) {
    if (w.state !== state) tx.save('workspace', {
      ...w, state, version: w.version + 1, updatedAt: new Date().toISOString(),
    })
  }

  collect(sessionId: Id, rootId: Id, id: Id) {
    return this.#collect(sessionId, rootId, id)
  }

  // 仅供验证服务在持久化证据后调用。普通回收不会提前清理活动轮次。
  releaseVerification(input: Op, id: Id) {
    const op = Op.parse(input)
    return this.#collect(op.sessionId, op.rootId, id, op)
  }

  async #collect(sessionId: Id, rootId: Id, id: Id, verification?: Op): Promise<Outcome> {
    const db = this.#db
    const locate = () => this.#lookup(sessionId, rootId, id)
    const { workspace, identity } = locate()
    const result = (state: Outcome['state']): Outcome => ({ workspaceId: id, state })
    if (workspace.state === 'released') return result('released')
    if (this.#referenced(workspace, verification)) return result('retained')
    const previous = db.removalPlan(id)
    let saved: Plan | undefined
    try {
      const listing = previous ? plan.parse(JSON.parse(previous)) :
        inventory(db, this.#root, this.#owner, workspace.storageRef, identity)
      requireSafe(listing.owner === this.#owner && listing.storageRef === workspace.storageRef &&
        listing.identity === identity)
      saved = listing
    } catch {
      // 没有可信清单时不尝试清理，留给下一次维护复核。
    }

    const reserved = await db.write(tx => {
      const current = locate()
      const w = current.workspace
      if (w.state === 'released') return result('released')
      if (this.#referenced(w, verification) || w.version !== workspace.version ||
          current.identity !== identity || db.removalPlan(id) !== previous) return result('retained')
      if (!saved) {
        this.#save(tx, w, 'cleanup_failed')
        return result('cleanup_failed')
      }
      if (!previous) tx.planRemoval(id, JSON.stringify(saved))
      this.#save(tx, w, 'cleaning')
    })
    if (reserved) return reserved
    let state: 'released' | 'cleanup_failed' = 'released'
    try { removeRemaining(db, this.#root, saved!) }
    catch { state = 'cleanup_failed' }
    return db.write(tx => {
      const w = locate().workspace
      if (w.state === 'released') return result('released')
      if (w.state !== 'cleaning') throw failure(409, 'WORKSPACE_UNAVAILABLE')
      if (state === 'released') tx.forgetRemoval(id)
      this.#save(tx, w, state)
      return result(state)
    })
  }

  async sweep() {
    const results: Outcome[] = []
    const known = this.#db.historyDirectories()
    for (const session of this.#db.listSessions()) {
      for (const w of this.#db.records('workspace', session.id)) {
        try {
          const entry = await this.collect(session.id, w.rootId, w.id)
          results.push(entry)
          if (entry.state !== 'released') known.add(w.storageRef)
        } catch (err) {
          if (!(err instanceof Error && 'code' in err && err.code === 'NOT_FOUND')) throw err
          results.push({ workspaceId: w.id, state: 'cleanup_failed' })
        }
      }
    }
    requireSafe(inspectPath(this.#root, '.').identity === this.#owner)
    // 只报告无登记目录。不能把扫描结果用作删除授权。
    const unknown = withDirectory(this.#root, '.', (pinned, owner) => {
      requireSafe(owner === this.#owner)
      return listDirectory(this.#root, '.').filter(name => {
        if (known.has(name)) return false
        try { return inspectPath(this.#root, name).kind !== 'file' }
        catch {
          // Windows 上打开中的 SQLite 文件不一定允许再次读取，只查目录项类型。
          try { return !lstatSync(join(pinned, name)).isFile() } catch { return true }
        }
      }).sort()
    })
    return { results, unknown }
  }
}
