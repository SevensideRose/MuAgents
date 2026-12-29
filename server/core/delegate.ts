import { randomUUID } from 'node:crypto'
import type { Id } from '../../shared/base.ts'
import { Op, type Task } from '../../shared/domain.ts'
import { parseTool, Remedies, type Remedy, type ToolCall } from '../../shared/tools.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import type { ContextReference } from './context.ts'
import { runQueue } from './queue.ts'
import { saveTask } from './sessions.ts'

type Jobs = Extract<ToolCall, { name: 'delegate' }>['args']['jobs']
type Child = (op: Op, baselineId: Id, refs: readonly ContextReference[]) => Promise<void>
export type Delegate = (op: Op, jobs: Jobs, signal: AbortSignal) => Promise<Task[]>

export function children(db: Journal, op: Op) {
  return db.records('task', op.sessionId).filter(c => c.rootId === op.rootId && c.parentId === op.rootId)
}

export function nextCandidate(db: Journal, op: Op) {
  return children(db, op).find(task => task.state === 'succeeded' &&
    !db.integrationDecision(op.sessionId, op.rootId, task.id))
}

// 终结时沿替代链回溯。自行补做由主 Agent 在 finish 引用失败后取得的工作证据。
export function unfinished(db: Journal, op: Op, remedies: readonly Remedy[] = []) {
  const team = children(db, op)
  const covered = new Set<Id>()
  if (op.taskId !== op.rootId || !Remedies.safeParse(remedies).success) throw failure(422, 'INVALID_REMEDY')
  for (const { failedTaskId, evidenceIds } of remedies) {
    if (!team.some(task => task.id === failedTaskId && task.state === 'failed') ||
        evidenceIds.some(id => !db.remedyEvidence(op.sessionId, op.rootId, failedTaskId, id)))
      throw failure(422, 'INVALID_REMEDY')
  }
  for (const task of team) {
    if (task.state !== 'succeeded' ||
        db.integrationDecision(op.sessionId, op.rootId, task.id)?.action !== 'accept') continue
    let previous = task.replacesId
    while (previous && !covered.has(previous)) {
      covered.add(previous)
      previous = team.find(c => c.id === previous)?.replacesId ?? null
    }
  }
  for (const remedy of remedies) covered.add(remedy.failedTaskId)
  return team.filter(task => task.state !== 'succeeded' && !covered.has(task.id)).map(t => t.goal)
}

// 主任务已收到的工具证据可再引用。成员只公开 finish 中选择的证据，不从原始日志猜测权限。
function resolve(db: Journal, op: Op, tasks: Task[], jobs: Jobs) {
  const { sessionId, rootId } = op
  const shareable = new Map<Id, Id>()
  for (const item of db.toolSummaries(sessionId, rootId)) {
    if (item.evidenceId && item.status === 'completed') shareable.set(item.evidenceId, rootId)
  }
  for (const child of tasks) {
    if (child.state === 'succeeded') for (const id of child.result?.evidenceIds ?? []) shareable.set(id, child.id)
  }
  return jobs.map(job => {
    const ids = new Set<string>()
    const refs: ContextReference[] = []
    for (const { kind, id } of job.contextRefs) {
      if (ids.has(kind + id)) continue
      ids.add(kind + id)
      let text: string | undefined
      if (kind === 'task') {
        const task = tasks.find(task => task.id === id && task.state === 'succeeded')
        text = task?.result?.summary
      } else if (shareable.has(id)) {
        const evidence = db.evidence(sessionId, id)
        if (evidence && evidence.taskId === shareable.get(id)) text = evidence.text
      }
      if (text === undefined) throw failure(403, 'CONTEXT_DENIED')
      refs.push({ sessionId, rootId, kind, id, text })
    }
    return refs
  })
}

function validate(db: Journal, op: Op, jobs: Jobs) {
  const { sessionId, rootId, taskId, epoch } = op
  const root = db.get('task', sessionId, rootId)
  const session = db.get('session', sessionId, sessionId)
  if (rootId !== taskId || session?.activeRootId !== rootId || root?.state !== 'running' ||
      !root.workspaceId || root.epoch !== epoch || root.budget?.mode !== 'open') throw failure(409, 'TASK_STALE')
  const team = db.getTeam(sessionId, root.teamVersion)
  if (team?.main.id !== root.agentId || !team.main.tools.includes('delegate')) throw failure(403, 'TOOL_DENIED')
  const tasks = children(db, op)
  if (tasks.length + jobs.length > 12) throw failure(422, 'TASK_LIMIT')
  for (const job of jobs) {
    if (!team.members.some(member => member.id === job.memberId && member.kind === 'member'))
      throw failure(403, 'MEMBER_DENIED')
    if (job.replacesId && !tasks.some(task => task.id === job.replacesId && task.state === 'failed'))
      throw failure(422, 'INVALID_REPLACEMENT')
  }
  if (db.records('change', sessionId).some(c => c.rootId === rootId && c.state === 'conflicted'))
    throw failure(409, 'CONFLICT_PENDING')
  const workspace = db.get('workspace', sessionId, root.workspaceId)
  if (workspace?.kind !== 'integration' || workspace.ownerTaskId !== rootId || workspace.rootId !== rootId)
    throw failure(409, 'BASE_MISMATCH')
  return { root, workspace, refs: resolve(db, op, tasks, jobs) }
}

export function scheduler(db: Journal, copies: Copies, dispatch: Child): Delegate {
  return async (input, raw, signal) => {
    const op = Op.parse(input)
    const parsed = parseTool('main', ['delegate'], 'delegate', { jobs: raw })
    if (parsed.name !== 'delegate') throw failure(400, 'INVALID_INPUT')
    const { jobs } = parsed.args
    const { sessionId, rootId } = op
    signal.throwIfAborted()
    const { workspace } = validate(db, op, jobs)
    const version = workspace.state === 'frozen' ? workspace : await copies.freeze(op, workspace.id)
    // 冻结时释放事务。发布之前再次检查权限、任务总量和头版本，整批没有部分可见状态。
    const batch = await db.write(tx => {
      signal.throwIfAborted()
      const { root, workspace: current, refs } = validate(db, op, jobs)
      if (current.id !== version.id || current.state !== 'frozen' || current.headSnapshotId !== version.headSnapshotId)
        throw failure(409, 'BASE_MISMATCH')
      const now = new Date().toISOString()
      saveTask(tx, { ...root, state: 'waiting_children', version: root.version + 1, updatedAt: now })
      return jobs.map(({ memberId, goal, criteria, contextRefs, replacesId }, index) => {
        const id = randomUUID()
        saveTask(tx, { id, agentId: memberId, sessionId, rootId, parentId: rootId, replacesId: replacesId ?? null,
          workspaceId: null, teamVersion: root.teamVersion, goal, criteria, contextRefs, state: 'queued',
          version: 1, epoch: 0, createdAt: now, updatedAt: now, startedAt: null, endedAt: null,
          result: null, error: null, reason: null, budget: null, callCount: 0, reductions: [],
          usage: { input: null, output: null, cacheRead: null, cacheWrite: null, knownCalls: 0, totalCalls: 0 } })
        return { id, agentId: memberId, refs: refs[index]! }
      })
    })
    let failed = false
    try {
      await runQueue(batch, child => dispatch({ sessionId, rootId, taskId: child.id, epoch: 0, requestId: randomUUID() },
        version.headSnapshotId, child.refs), signal)
    } catch { failed = true }
    signal.throwIfAborted()
    const result = await db.write(tx => {
      const root = tx.get('task', sessionId, rootId)!
      if (root.state !== 'waiting_children' || root.epoch !== op.epoch) throw failure(409, 'TASK_STALE')
      const now = new Date().toISOString()
      const rows = batch.map(({ id }) => {
        const child = tx.get('task', sessionId, id)!
        if (['succeeded','failed','cancelled','interrupted'].includes(child.state)) return child
        failed = true
        const interrupted: Task = { ...child, version: child.version + 1, epoch: child.epoch + 1,
          state: 'interrupted', reason: 'BATCH_INTERRUPTED', updatedAt: now, endedAt: now }
        saveTask(tx, interrupted)
        return interrupted
      })
      saveTask(tx, { ...root, state: 'running', version: root.version + 1, updatedAt: now })
      return rows
    })
    if (failed) throw failure(503, 'STORAGE_UNAVAILABLE')
    return result
  }
}
