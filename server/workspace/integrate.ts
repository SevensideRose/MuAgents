import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { Id, Positive, UInt } from '../../shared/base.ts'
import { ChangeSet, Op, type Conflict, type FileDelta, type Resolution, type Workspace } from '../../shared/domain.ts'
import { parseTool, type ToolCall } from '../../shared/tools.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import { composeSnapshot, loadSnapshot, openSnapshot, type Snapshot } from './snapshot.ts'
import { persistGit, verifyGit } from './private-git.ts'
import { mergeFile, type FileVersion } from './merge.ts'
import { attributed, changedPaths, credit, type IntegrationDecision, type Sources } from './lineage.ts'
import { rewrite } from './edit-text.ts'
import { decodeText } from './text.ts'
import { inspectPath } from './platform.ts'

type Side = 'base' | 'ours' | 'theirs'
type Command<K extends ToolCall['name']> = Extract<ToolCall, { name: K }>['args']
interface Revision {
  workspace: Workspace
  current: ChangeSet | undefined
  head: Snapshot
  edits: Map<string, FileVersion | null>
  sources: Map<string, Sources[number][1]>
  conflicts: Conflict[]
  resolutions: Resolution[]
  decision?: Omit<IntegrationDecision, 'to'>
}

function stale(): never { throw failure(409, 'BASE_MISMATCH') }
function binary(bytes: Buffer) { return bytes.includes(0) || !isUtf8(bytes) }
function digest(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex') }

// 同一对冻结版本与同一路径在刷新后使用相同 ID。用 SHA-256 派生 UUIDv8。
function fileId(base: Id, head: Id, path: string) {
  const bytes = createHash('sha256').update(JSON.stringify([base, head, path])).digest()
  bytes[6] = 0x80 | (bytes[6]! & 15)
  bytes[8] = 0x80 | (bytes[8]! & 63)
  const hex = bytes.toString('hex', 0, 16)
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-')
}

export function delta(storage: string, base: Snapshot, head: Snapshot, sources: Revision['sources']): FileDelta[] {
  const left = openSnapshot(storage, base), right = openSnapshot(storage, head)
  const before = new Map(base.files.map(f => [f.path, f]))
  const after = new Map(head.files.map(f => [f.path, f]))
  return changedPaths(base, head).map(path => {
    const a = before.get(path), b = after.get(path)
    const recorded = sources.get(path)
    if (!recorded?.sourceTaskIds.length) stale()
    return {
      fileId: fileId(base.id, head.id, path), path, op: !a ? 'add' : !b ? 'delete' : 'modify',
      before: a?.hash ?? null, after: b?.hash ?? null, contentRef: head.id,
      binary: !!a && binary(left.read(path)) || !!b && binary(right.read(path)),
      sourceTaskIds: [...new Set(recorded.sourceTaskIds)], resolutionIds: recorded.resolutionIds,
    }
  })
}

export class Integration {
  #db: Journal
  #root: string

  constructor(journal: Journal, root: string) { this.#db = journal; this.#root = root }

  #load(op: Pick<Op, 'sessionId' | 'rootId'>, id: Id) {
    const ref = this.#db.snapshotRef(op.sessionId, op.rootId, id)
    if (!ref) stale()
    const snapshot = loadSnapshot(this.#root, ref.id, ref.manifestHash)
    verifyGit(this.#root, snapshot, ref.repoId, ref.commit)
    return snapshot
  }

  diff(sessionId: Id, taskId: Id): FileDelta[] {
    const task = this.#db.get('task', sessionId, taskId)
    if (!task) throw failure(404, 'NOT_FOUND')
    if (!task.workspaceId) return []
    const w = this.#db.get('workspace', sessionId, task.workspaceId)
    if (!w || w.ownerTaskId !== taskId || w.rootId !== task.rootId || w.kind === 'verification') stale()
    if (w.headSnapshotId === w.baseSnapshotId && !task.result?.patchId) return []
    const copy = this.#db.copyRef(sessionId, task.rootId, w.id)
    const headRef = this.#db.snapshotRef(sessionId, task.rootId, w.headSnapshotId)
    if (copy?.baseSnapshotId !== w.baseSnapshotId || copy.taskId !== taskId || headRef?.sourceWorkspace !== w.id ||
        headRef.manifestHash !== w.manifestHash || task.result?.patchId && task.result.patchId !== w.headSnapshotId) stale()
    const base = this.#load(task, task.parentId ? w.baseSnapshotId : w.rootSnapshotId)
    const head = this.#load(task, w.headSnapshotId)
    return delta(this.#root, base, head, new Map(this.#db.sources(sessionId, task.rootId, head.id)))
  }

  #fileReader(op: Op, snapshot: Snapshot) {
    const source = openSnapshot(this.#root, snapshot)
    const files = new Map(snapshot.files.map(f => [f.path, f]))
    const credits = new Map(this.#db.sources(op.sessionId, op.rootId, snapshot.id))
    return (path: string) => {
      const file = files.get(path)
      if (!file) return null
      return attributed({ bytes: source.read(path), executable: file.executable, sourceTaskIds: [] }, credits.get(path))
    }
  }

  #check(op: Op, expectedHead?: Id) {
    if (op.taskId !== op.rootId) throw failure(404, 'NOT_FOUND')
    const session = this.#db.get('session', op.sessionId, op.sessionId)
    const task = this.#db.get('task', op.sessionId, op.rootId)
    if (session?.activeRootId !== op.rootId || session.state !== 'active' ||
        task?.epoch !== op.epoch || task.state !== 'running' || !task.workspaceId) stale()
    const workspace = this.#db.get('workspace', op.sessionId, task.workspaceId)
    if (workspace?.kind !== 'integration' || workspace.state !== 'frozen' ||
        workspace.ownerTaskId !== op.rootId || workspace.rootId !== op.rootId ||
        expectedHead && workspace.headSnapshotId !== expectedHead) stale()
    const ref = this.#db.snapshotRef(op.sessionId, op.rootId, workspace.headSnapshotId)
    if (ref?.sourceWorkspace !== workspace.id || ref.manifestHash !== workspace.manifestHash) stale()
    const current = this.#db.records('change', op.sessionId).findLast(c => c.rootId === op.rootId)
    if (current && !['draft','conflicted'].includes(current.state)) stale()
    if (current?.state === 'conflicted' && current.resultSnapshotId !== workspace.headSnapshotId) stale()
    return { workspace, current }
  }

  #begin(op: Op, expectedHead: Id): Revision {
    const { workspace, current } = this.#check(op, Id.parse(expectedHead))
    const head = this.#load(op, expectedHead)
    return { workspace, current, head, edits: new Map(),
      sources: new Map(this.#db.sources(op.sessionId, op.rootId, head.id)),
      conflicts: structuredClone(current?.conflicts ?? []), resolutions: [...current?.resolutions ?? []] }
  }

  #candidate(op: Op, taskId: Id) {
    const task = this.#db.get('task', op.sessionId, taskId)
    if (task?.parentId !== op.rootId || task.rootId !== op.rootId || task.state !== 'succeeded' ||
        !task.workspaceId || !task.result?.patchId) stale()
    const workspace = this.#db.get('workspace', op.sessionId, task.workspaceId)
    const copy = this.#db.copyRef(op.sessionId, op.rootId, task.workspaceId)
    const ref = this.#db.snapshotRef(op.sessionId, op.rootId, task.result.patchId)
    if (workspace?.state !== 'frozen' || workspace.kind !== 'member' || workspace.ownerTaskId !== taskId ||
        workspace.rootId !== op.rootId || copy?.taskId !== taskId || copy.baseSnapshotId !== workspace.baseSnapshotId ||
        workspace.headSnapshotId !== task.result.patchId || ref?.sourceWorkspace !== workspace.id ||
        ref.manifestHash !== workspace.manifestHash ||
        this.#db.integrationDecision(op.sessionId, op.rootId, taskId)) stale()
    return workspace
  }

  async integrate(input: Op, taskId: Id, action: 'accept' | 'return', reason: string, expectedHead: Id) {
    const op = Op.parse(input)
    parseTool('main', ['integrate'], 'integrate', { taskId, action, reason })
    const plan = this.#begin(op, expectedHead)
    if (plan.current?.state === 'conflicted') throw failure(409, 'CONFLICT_PENDING')
    const member = this.#candidate(op, taskId)
    const base = this.#load(op, member.baseSnapshotId)
    const incoming = this.#load(op, member.headSnapshotId)
    if (member.rootSnapshotId !== plan.workspace.rootSnapshotId ||
        [base, incoming].some(s => s.projectId !== plan.head.projectId || s.identityHash !== plan.head.identityHash)) stale()
    plan.decision = { taskId, action, reason, from: expectedHead }
    if (action === 'accept') {
      const original = this.#fileReader(op, base)
      const current = this.#fileReader(op, plan.head)
      const candidate = this.#fileReader(op, incoming)
      for (const path of changedPaths(base, incoming)) {
        const before = original(path), ours = current(path), theirs = candidate(path)
        const merged = mergeFile(before, ours, theirs)
        if (merged.conflict) {
          // 文件版本引用由不可变快照 ID 与本条冲突的路径共同确定。
          plan.conflicts.push({ id: randomUUID(), path, taskId, state: 'open',
            base: before ? base.id : null, ours: ours ? plan.head.id : null, theirs: theirs ? incoming.id : null })
        } else if (merged.value !== null || ours !== null) {
          plan.edits.set(path, merged.value)
          plan.sources.set(path, credit(merged.value, taskId, plan.sources.get(path)?.resolutionIds))
        }
      }
    }
    return this.#publish(op, plan)
  }

  async readSide(input: Op, conflictId: Id, side: Side, offset: number, limit: number) {
    const op = Op.parse(input)
    const { current } = this.#check(op)
    const conflict = current?.conflicts.find(c => c.id === conflictId && c.state === 'open')
    if (!conflict || !['base', 'ours', 'theirs'].includes(side)) throw failure(404, 'NOT_FOUND')
    UInt.parse(offset)
    Positive.parse(limit)
    const id = conflict[side]
    if (!id) return { type: 'missing' as const }
    const file = this.#fileReader(op, this.#load(op, id))(conflict.path)
    if (!file) stale()
    if (binary(file.bytes)) return { type: 'binary' as const, hash: digest(file.bytes), size: file.bytes.length }
    const { hash, lines, bom, eol, finalNewline } = decodeText(file.bytes)
    return { type: 'text' as const, hash, bom, eol, finalNewline, totalLines: lines.length,
      text: lines.slice(offset, offset + limit).join('') }
  }

  async resolve(input: Op, params: unknown) {
    const op = Op.parse(input)
    const args = parseTool('main', ['resolve_conflict'], 'resolve_conflict', params).args as Command<'resolve_conflict'>
    const plan = this.#begin(op, args.expectedHead)
    const conflict = plan.conflicts.find(c => c.id === args.conflictId && c.state === 'open')
    if (!conflict || plan.current?.state !== 'conflicted') stale()
    const { path } = conflict
    const old = plan.sources.get(path)
    const current = this.#fileReader(op, plan.head)(path)
    const previous = conflict.ours ? this.#fileReader(op, this.#load(op, conflict.ours))(path) : null
    if (current?.executable !== previous?.executable || current && !previous?.bytes.equals(current.bytes)) stale()
    const id = randomUUID()
    const refs = [...old?.resolutionIds ?? [], id]
    if (args.resolution === 'keep_current') {
      if (old) plan.sources.set(path, { ...old, resolutionIds: refs })
    } else {
      let value: FileVersion | null = null
      if (args.resolution === 'take_incoming' && conflict.theirs) {
        value = this.#fileReader(op, this.#load(op, conflict.theirs))(path)
        if (!value) stale()
      }
      if (args.resolution === 'write_merged') {
        const incoming = conflict.theirs && this.#fileReader(op, this.#load(op, conflict.theirs))(path)
        const template = current ?? (incoming || null)
        value = { bytes: rewrite(template?.bytes ?? null, args.content!),
          executable: template?.executable ?? (process.platform === 'win32' ? null : false), sourceTaskIds: [op.rootId] }
      }
      plan.edits.set(path, value)
      plan.sources.set(path, credit(value, args.resolution === 'take_incoming' ? conflict.taskId : op.rootId, refs))
    }
    conflict.state = 'resolved'
    return this.#publish(op, plan, { id, conflictId: conflict.id, actorTaskId: op.rootId,
      resolution: args.resolution, reason: args.reason, previousHead: args.expectedHead, at: new Date().toISOString() })
  }

  async #publish(op: Op, plan: Revision, resolution?: Omit<Resolution, 'newHead'>): Promise<ChangeSet> {
    const { sessionId, rootId } = op
    const { workspace, current, head, edits, sources, conflicts, resolutions, decision } = plan
    const ensure = () => {
      const now = this.#check(op, head.id)
      if (now.workspace.id !== workspace.id || now.workspace.version !== workspace.version ||
          now.current?.id !== current?.id || now.current?.version !== current?.version) stale()
      if (decision) this.#candidate(op, decision.taskId)
    }
    const token = await this.#db.write(tx => { ensure(); return tx.lockCopy(workspace.id, 'integrate') })
    let discardSnapshot: (() => void) | undefined
    let discardGit: (() => void) | undefined
    let committed = false
    try {
      const result = composeSnapshot(this.#root, head, edits, discard => { discardSnapshot = discard })
      const git = await persistGit(this.#root, result)
      discardGit = git.discard
      verifyGit(this.#root, result, git.repoId, git.commit)
      const original = this.#load(op, workspace.rootSnapshotId)
      const files = delta(this.#root, original, result, sources)
      const now = new Date().toISOString()
      if (resolution) resolutions.push({ ...resolution, newHead: result.id })
      const change = ChangeSet.parse({
        id: current?.id ?? randomUUID(), sessionId, rootId, createdAt: current?.createdAt ?? now, updatedAt: now,
        version: (current?.version ?? 0) + 1, revision: current?.revision ?? 1, previousId: current?.previousId ?? null,
        baseSnapshotId: original.id, resultSnapshotId: result.id, files,
        sourceTaskIds: [...new Set(files.flatMap(f => f.sourceTaskIds))], conflicts, resolutions,
        state: conflicts.some(c => c.state === 'open') ? 'conflicted' : 'draft',
        checks: [], reviewHash: null, decision: null, decidedAt: null, operationId: null, error: null,
      })
      await this.#db.write(tx => {
        ensure()
        tx.save('workspace', { ...workspace, headSnapshotId: result.id, manifestHash: result.manifestHash,
          version: workspace.version + 1, updatedAt: now })
        tx.saveSnapshotRef(sessionId, rootId, result, workspace.id, git)
        for (const id of [result.id, git.repoId]) tx.protectHistory(id, inspectPath(this.#root, id).identity)
        tx.saveSources(result.id, [...sources])
        if (decision) tx.decideIntegration(sessionId, rootId, { ...decision, to: result.id })
        tx.save('change', change)
        tx.emit(sessionId, { type: 'change.updated', rootId, taskId: rootId,
          agentId: tx.get('task', sessionId, rootId)!.agentId, payload: { changeId: change.id,
            version: change.version, revision: change.revision, operationId: null, state: change.state,
            reviewHash: null, conflicts, error: null } })
        tx.unlockCopy(workspace.id, token)
      })
      committed = true
      return change
    } finally {
      if (!committed) {
        try {
          try { discardGit?.() } finally { discardSnapshot?.() }
        } finally { await this.#db.write(tx => tx.unlockCopy(workspace.id, token)) }
      }
    }
  }
}
