import { join } from 'node:path'
import { Directory, Id, Path, Positive, UInt } from '../../shared/base.ts'
import { Op, Workspace } from '../../shared/domain.ts'
import { randomUUID } from 'node:crypto'
import type { WorkspaceLease } from '../sandbox/offline.ts'
import type { CommandRecord } from '../sandbox/runtime-schema.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import { inspectPath, readRegular } from './platform.ts'
import { loadSnapshot, openSnapshot } from './snapshot.ts'
import { persistGit, verifyGit } from './private-git.ts'
import { freezeCopy, materialize, removeMaterialized, visibleCopy } from './materialize.ts'
import { decodeText } from './text.ts'
import { lineage } from './lineage.ts'

type Kind = Workspace['kind']
type Reservation = { op: Op; token: Id }
type Location = { directory: string; workspace: Workspace; identity: string }

function deny(code = 'BASE_MISMATCH'): never { throw failure(409, code) }

// 只接受调度器按当前任务构造的操作。私有根和租约不会传给模型或浏览器。
export class Copies {
  #db: Journal
  #root: string
  #owner: string
  #containers = new Map<Id, Reservation>()

  constructor(journal: Journal, root: string) {
    this.#db = journal
    this.#root = root
    this.#owner = inspectPath(root, '.').identity
  }

  #task(op: Op) {
    if (inspectPath(this.#root, '.').identity !== this.#owner) deny('UNSAFE_PATH')
    const session = this.#db.get('session', op.sessionId, op.sessionId)
    const task = this.#db.get('task', op.sessionId, op.taskId)
    if (!session || !task || task.rootId !== op.rootId) throw failure(404, 'NOT_FOUND')
    if (session.state !== 'active' || session.activeRootId !== op.rootId || task.epoch !== op.epoch ||
        task.state !== 'running') deny('TASK_STALE')
    return { task, session }
  }

  #base(op: Op) {
    const baseline = this.#db.baseline(op.sessionId, op.rootId)
    if (!baseline) deny()
    return baseline
  }

  #writable(op: Op) {
    if (this.#db.records('change', op.sessionId).some(change =>
      change.rootId === op.rootId && change.state === 'conflicted')) deny('CONFLICT_PENDING')
  }

  #source(op: Op, id: Id, kind: Kind) {
    const { sessionId, rootId, taskId } = op
    const { task } = this.#task(op)
    this.#writable(op)
    if ((kind === 'member') !== (taskId !== rootId)) deny()
    const base = this.#base(op)
    const ref = this.#db.snapshotRef(sessionId, rootId, id)
    if (id === base.id) {
      if (kind !== 'integration' || task.workspaceId !== null ||
          ref && (ref.sourceWorkspace !== null || ref.manifestHash !== base.manifestHash)) deny()
    } else {
      if (!ref?.sourceWorkspace) deny()
      const origin = this.#db.get('workspace', sessionId, ref.sourceWorkspace)
      if (origin?.kind !== 'integration' || origin.ownerTaskId !== rootId || origin.rootId !== rootId ||
          origin.state !== 'frozen' || origin.headSnapshotId !== id || origin.manifestHash !== ref.manifestHash) deny()
      if (kind === 'member' ? task.workspaceId !== null : task.workspaceId !== origin.id) deny()
    }
    return { task, base, ref }
  }

  async fork(input: Op, snapshotId: Id, type: Kind): Promise<Workspace> {
    const op = Op.parse(input)
    const kind = Workspace.shape.kind.parse(type)
    const { sessionId, rootId, taskId } = op
    const { base, ref, task: initial } = this.#source(op, Id.parse(snapshotId), kind)
    const source = loadSnapshot(this.#root, snapshotId, ref?.manifestHash ?? base.manifestHash)
    const git = ref ?? await persistGit(this.#root, source)
    let discard: (() => void) | undefined
    try {
      verifyGit(this.#root, source, git.repoId, git.commit)
      this.#source(op, snapshotId, kind)
      const copy = materialize(this.#root, source)
      discard = () => {
        try { removeMaterialized(this.#root, copy) }
        catch { throw Object.assign(failure(503, 'STORAGE_UNAVAILABLE'), { cleanupBlocked: true, storageRef: copy.storageRef }) }
      }
      return await this.#db.write(tx => {
        const current = this.#source(op, snapshotId, kind)
        // #source 已再次核对代次、基准和当前冻结头。并发追加额度不应使副本或旧预算覆盖新值。
        const task = current.task
        if (task.workspaceId !== initial.workspaceId || task.agentId !== initial.agentId ||
            task.teamVersion !== initial.teamVersion) deny('TASK_STALE')
        if (inspectPath(this.#root, copy.storageRef).identity !== copy.identity) deny('UNSAFE_PATH')
        if (!current.ref) tx.saveSnapshotRef(sessionId, rootId, source, null, git)
        for (const id of [source.id, git.repoId]) tx.protectHistory(id, inspectPath(this.#root, id).identity)
        const now = new Date().toISOString()
        const workspace = Workspace.parse({
          id: randomUUID(), sessionId, rootId, ownerTaskId: taskId, kind, rootSnapshotId: base.id,
          baseSnapshotId: snapshotId, headSnapshotId: snapshotId, storageRef: copy.storageRef,
          manifestHash: source.manifestHash, state: 'ready', excluded: base.excluded,
          version: 1, createdAt: now, updatedAt: now,
        })
        tx.save('workspace', workspace)
        tx.saveCopyRef(workspace, copy.identity)
        // 验证租约不得换掉主 Agent 的集成副本。
        if (kind !== 'verification') {
          const version = task.version + 1
          tx.save('task', { ...task, version, workspaceId: workspace.id, updatedAt: now })
          const { parentId, epoch, state, reason, error } = task
          tx.emit(sessionId, { rootId, taskId, agentId: task.agentId, type: 'task.changed',
            payload: { version, parentId, epoch, state, reason, error } })
        }
        return workspace
      })
    } catch (error) {
      try { discard?.() }
      finally { if ('discard' in git) git.discard() }
      throw error
    }
  }

  #locate(op: Op, id: Id, container: boolean): Location {
    const { task } = this.#task(op)
    const workspace = this.#db.get('workspace', op.sessionId, id)
    const ref = this.#db.copyRef(op.sessionId, op.rootId, id)
    if (!workspace || !ref || ref.taskId !== op.taskId || workspace.ownerTaskId !== op.taskId ||
        workspace.rootId !== op.rootId || workspace.storageRef !== ref.storageRef ||
        workspace.baseSnapshotId !== ref.baseSnapshotId || workspace.rootSnapshotId !== this.#base(op).id)
      throw failure(404, 'NOT_FOUND')
    if (workspace.state !== 'ready' || (workspace.kind === 'verification' ? !container : task.workspaceId !== id))
      deny('WORKSPACE_UNAVAILABLE')
    const current = inspectPath(this.#root, ref.storageRef)
    if (current.kind !== 'directory' || current.identity !== ref.identity) deny('UNSAFE_PATH')
    return { workspace, directory: join(this.#root, ref.storageRef), identity: ref.identity }
  }

  async #acquire(input: Op, id: Id, purpose: 'files' | 'container' | 'freeze') {
    const op = Op.parse(input)
    return this.#db.write(tx => {
      if (purpose !== 'files') this.#writable(op)
      const location = this.#locate(op, Id.parse(id), purpose === 'container')
      const token = tx.lockCopy(id, purpose)
      return { op, token, ...location }
    })
  }

  #verify(op: Op, id: Id, token: Id, container = false) {
    const location = this.#locate(op, id, container)
    if (this.#db.workspaceLock(id)?.token !== token) deny('WORKSPACE_BUSY')
    return location
  }

  #release(id: Id, token: Id) {
    return this.#db.write(tx => tx.unlockCopy(id, token))
  }

  #snapshots(location: Location) {
    const w = location.workspace
    const baseline = this.#db.baseline(w.sessionId, w.rootId)
    const source = this.#db.snapshotRef(w.sessionId, w.rootId, w.baseSnapshotId)
    if (!baseline || !source || source.manifestHash !== w.manifestHash) deny()
    const from = loadSnapshot(this.#root, source.id, source.manifestHash)
    const original = source.id === baseline.id ? from : loadSnapshot(this.#root, baseline.id, baseline.manifestHash)
    return [this.#root, w.storageRef, location.identity, from, original] as const
  }

  async freeze(input: Op, id: Id): Promise<Workspace> {
    const lock = await this.#acquire(input, id, 'freeze')
    const { op, token, workspace } = lock
    let committed = false
    let discardSnapshot: (() => void) | undefined
    let discardGit: (() => void) | undefined
    try {
      const inputs = this.#snapshots(lock)
      const snapshot = freezeCopy(...inputs, discard => { discardSnapshot = discard })
      const sources = lineage(this.#root, inputs[3], snapshot, op.taskId,
        this.#db.sources(op.sessionId, op.rootId, inputs[3].id), this.#db.rewrites(id))
      const git = await persistGit(this.#root, snapshot)
      discardGit = git.discard
      verifyGit(this.#root, snapshot, git.repoId, git.commit)
      const result = await this.#db.write(tx => {
        const current = this.#verify(op, id, token)
        if (current.workspace.version !== workspace.version) deny()
        const frozen: Workspace = { ...workspace, version: workspace.version + 1, updatedAt: new Date().toISOString(),
          state: 'frozen', headSnapshotId: snapshot.id, manifestHash: snapshot.manifestHash }
        tx.save('workspace', frozen)
        tx.saveSnapshotRef(op.sessionId, op.rootId, snapshot, id, git)
        for (const ref of [snapshot.id, git.repoId]) tx.protectHistory(ref, inspectPath(this.#root, ref).identity)
        tx.saveSources(snapshot.id, sources)
        tx.unlockCopy(id, token)
        return frozen
      })
      committed = true
      return result
    } finally {
      if (!committed) {
        try {
          try { discardGit?.() } finally { discardSnapshot?.() }
        } finally { await this.#release(id, token) }
      }
    }
  }

  // 回调仅用于可信文件服务。模型工具不会接触宿主路径。
  async withFiles<T>(input: Op, id: Id, use: (directory: string, location: Location) => T | Promise<T>): Promise<T> {
    const lock = await this.#acquire(input, id, 'files')
    try {
      this.#verify(lock.op, id, lock.token)
      const result = await use(lock.directory, { directory: lock.directory, workspace: lock.workspace, identity: lock.identity })
      this.#verify(lock.op, id, lock.token)
      return result
    } finally { await this.#release(id, lock.token) }
  }

  async withEditable<T>(op: Op, id: Id, use: (directory: string, location: Location,
    view: ReturnType<typeof visibleCopy>) => T, mutation?: { path: string; kind: 'write' | 'edit' | 'delete' }): Promise<T> {
    const scope = Op.parse(op)
    const lock = await this.#acquire(scope, id, 'files')
    let release = true
    try {
      this.#writable(scope)
      const path = mutation && mutation.kind !== 'edit' ? Path.parse(mutation.path) : undefined
      const added = path && await this.#db.write(tx => tx.markRewrite(id, path))
      try {
        const location = this.#verify(scope, id, lock.token)
        const result = use(location.directory, location, visibleCopy(...this.#snapshots(location)))
        this.#verify(scope, id, lock.token)
        return result
      } catch (err) {
        if (err instanceof Error && 'cleanupBlocked' in err && err.cleanupBlocked) release = false
        if (release && path && added) {
          release = false
          await this.#db.write(tx => tx.undoRewrite(id, path))
          release = true
        }
        throw err
      }
    } finally {
      if (release) await this.#release(id, lock.token)
    }
  }

  // 重启后任务可能已中断。只向匹配原命令登记与锁的回收方返回路径，禁止据此重新执行。
  recoveryDirectory(row: CommandRecord) {
    const { sessionId, workspaceId, rootId, taskId, lockToken } = row
    const workspace = this.#db.get('workspace', sessionId, workspaceId)
    const ref = this.#db.copyRef(sessionId, rootId, workspaceId)
    if (this.#db.workspaceLock(workspaceId)?.token !== lockToken || !workspace || workspace.rootId !== rootId ||
        workspace.ownerTaskId !== taskId || ref?.taskId !== taskId || ref.storageRef !== workspace.storageRef ||
        inspectPath(this.#root, '.').identity !== this.#owner ||
        inspectPath(this.#root, ref.storageRef).identity !== ref.identity) throw failure(409, 'UNSAFE_PATH')
    return join(this.#root, ref.storageRef)
  }

  lookup = (id: Id): WorkspaceLease | undefined => {
    const reservation = this.#containers.get(id)
    if (!reservation) return
    const { op, token } = reservation
    try {
      const { directory } = this.#verify(op, id, token, true)
      const { session } = this.#task(op)
      const project = this.#db.getProject(session.projectId)
      if (!project) return
      return { workspaceId: id, sessionId: op.sessionId, rootId: op.rootId, taskId: op.taskId,
        epoch: op.epoch, directory, project: project.canonicalPath }
    } catch { return }
  }

  async withContainer<T extends { cleaned: boolean }>(input: Op, id: Id, use: (lease: WorkspaceLease) => Promise<T>) {
    const { op, token } = await this.#acquire(input, id, 'container')
    this.#containers.set(id, { op, token })
    let release = true
    try {
      const lease = this.lookup(id)
      if (!lease) deny('UNSAFE_PATH')
      // 未明确收到作业已回收的结果时，保留持久锁，等待核对。
      release = false
      const result = await use(lease)
      release = result.cleaned === true
      this.#verify(op, id, token, true)
      return result
    } finally {
      this.#containers.delete(id)
      if (release) await this.#release(id, token)
    }
  }

  // 查看冻结的集成结果时从当前不可变头读取，不重新派生会使验证证据失效的工作区。
  async #inspect<T>(input: Op, id: Id, visit: (view: Pick<ReturnType<typeof visibleCopy>, 'files' | 'directories'>,
      read: (path: string) => Buffer) => T) {
    const op = Op.parse(input)
    const { task } = this.#task(op)
    const workspace = this.#db.get('workspace', op.sessionId, Id.parse(id))
    if (task.workspaceId === id && task.id === op.rootId && workspace?.state === 'frozen' &&
        workspace.kind === 'integration' && workspace.rootId === op.rootId && workspace.ownerTaskId === op.taskId) {
      const ref = this.#db.snapshotRef(op.sessionId, op.rootId, workspace.headSnapshotId)
      if (!ref || ref.sourceWorkspace !== id || ref.manifestHash !== workspace.manifestHash) deny()
      const snapshot = loadSnapshot(this.#root, ref.id, ref.manifestHash)
      const source = openSnapshot(this.#root, snapshot)
      return visit(snapshot, source.read)
    }
    return this.withFiles(op, id, (directory, location) => {
      const view = visibleCopy(...this.#snapshots(location))
      const identities = new Map(view.files.map(file => [file.path, file.identity]))
      return visit(view, path => {
        const identity = identities.get(path)
        if (!identity) throw failure(404,'NOT_FOUND')
        return readRegular(directory, path, identity)
      })
    })
  }

  async list(op: Op, id: Id, path: string) {
    Directory.parse(path)
    return this.#inspect(op, id, view => {
      if (!view.directories.some(d => d.path === path)) throw failure(404, 'NOT_FOUND')
      const prefix = path === '.' ? '' : path + '/'
      return [...view.directories, ...view.files].map(item => item.path)
        .filter(p => p !== '.' && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(p => p.slice(prefix.length)).sort()
    })
  }

  async read(op: Op, id: Id, path: string, offset: number, limit: number) {
    Path.parse(path)
    UInt.parse(offset)
    Positive.parse(limit)
    return this.#inspect(op, id, (view, read) => {
      const file = view.files.find(f => f.path === path)
      if (!file) throw failure(404, 'NOT_FOUND')
      const { lines, hash, bom, eol, finalNewline } = decodeText(read(path))
      return { hash, bom, eol, finalNewline, totalLines: lines.length, text: lines.slice(offset, offset + limit).join('') }
    })
  }

  async search(op: Op, id: Id, path: string, query: string) {
    Directory.parse(path)
    if (!query) throw failure(400, 'INVALID_INPUT')
    return this.#inspect(op, id, (view, read) => {
      if (!view.directories.some(d => d.path === path)) throw failure(404, 'NOT_FOUND')
      const results: { path: string; line: number; text: string }[] = []
      for (const file of view.files) {
        if (path !== '.' && !file.path.startsWith(path + '/')) continue
        const bytes = read(file.path)
        let contents
        try { contents = decodeText(bytes) } catch { continue }
        for (const [index, raw] of contents.lines.entries()) {
          const text = raw.replace(/\r?\n$/, '')
          if (text.includes(query)) results.push({ path: file.path, line: index + 1, text })
        }
      }
      return results
    })
  }
}
