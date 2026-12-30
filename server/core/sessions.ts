import { randomUUID } from 'node:crypto'
import { ApiError, type Id } from '../../shared/base.ts'
import { budgetAt, Session, type AgentProfile, type Op, type Task } from '../../shared/domain.ts'
import { routes, SessionSnapshot } from '../../shared/http.ts'
import { createSessionWithTeam, teamForTurn } from '../models/team.ts'
import type { TextRedactor } from './progress.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { confirmProject } from '../workspace/snapshot.ts'
import { scan } from '../workspace/scan.ts'
import { inspectPath } from '../workspace/platform.ts'

type Meta = Pick<WriteRequest, 'user' | 'key' | 'ifMatch'>
export type Dispatch = (op: Op, baselineId: Id) => Promise<void>
export type Redactor = (agents: readonly AgentProfile[]) => TextRedactor

export function sessionSnapshot(db: Journal, sessionId: Id): SessionSnapshot {
  return db.read(() => {
    const session = db.get('session', sessionId, sessionId)
    if (!session) throw failure(404, 'NOT_FOUND')
    const project = db.getProject(session.projectId)
    const team = db.getTeam(sessionId, session.teamVersion)
    if (!project || !team) throw failure(503, 'STORAGE_UNAVAILABLE')
    const teams = new Map([[session.teamVersion, team]])
    const tasks = db.records('task', sessionId).map(task => {
      const bound = teams.get(task.teamVersion) ?? db.getTeam(sessionId, task.teamVersion)
      if (bound) teams.set(task.teamVersion, bound)
      const agent = bound && [bound.main, ...bound.members].find(a => a.id === task.agentId)
      const model = agent && db.getModel(agent.modelProfileId, agent.modelProfileVersion)
      const decision = task.parentId && db.integrationDecision(sessionId, task.rootId, task.id)
      const activity = task.state === 'running' && db.callActivity(sessionId, task.id, task.epoch)
      return {
        ...task, tools: db.toolSummaries(sessionId, task.id),
        ...(activity && { activity }),
        ...(agent && model ? { binding: { name: agent.name, modelProfileId: model.id, modelProfileVersion: model.version,
          provider: model.provider, modelId: model.modelId, baseUrl: model.baseUrl } } : {}),
        ...(decision ? { integration: { action:decision.action, reason:decision.reason } } : {}),
        ...(task.parentId === null ? { excluded: db.baseline(sessionId, task.id)?.excluded ?? [] } : {}),
      }
    })
    return SessionSnapshot.parse({
      session, project, team, messages: db.messages(sessionId), tasks, outputs: db.outputs(sessionId),
      approvals: db.records('approval', sessionId), changes: db.records('change', sessionId), lastSeq: session.lastSeq,
    })
  })
}

export async function createSession(db: Journal, meta: Meta, input: unknown): Promise<Session> {
  const body = routes.createSession.body.parse(input)
  const result = await db.request({ ...meta, route: 'createSession', params: {}, body }, {
    authorize() {}, check: () => undefined,
    apply(tx) {
      const project = tx.getProject(body.projectId)
      if (!project) throw failure(404, 'NOT_FOUND')
      try { confirmProject(project, body.identityHash) }
      catch { throw failure(409, 'PROJECT_CHANGED') }
      const session = createSessionWithTeam(tx, {
        id: randomUUID(), projectId: project.projectId, title: body.title, team: body.team,
      })
      return { status: 201, body: session }
    },
  })
  return Session.parse(result.body)
}

export function saveSession(tx: Transaction, session: Session) {
  tx.save('session', session)
  const { state, version, activeRootId } = session
  tx.emit(session.id, { rootId: activeRootId, taskId: null, agentId: null, type: 'session.changed',
    payload: { state, version, activeRootId } })
}

export function saveTask(tx: Transaction, task: Task) {
  tx.save('task', task)
  const { rootId, agentId, state, version, parentId, epoch, reason, error } = task
  tx.emit(task.sessionId, { rootId, taskId: task.id, agentId, type: 'task.changed',
    payload: { state, version, parentId, epoch, reason, error } })
}

function enqueue(tx: Transaction, sessionId: Id, input: string, redactor: Redactor) {
  const session = tx.get('session', sessionId, sessionId)!
  if (session.state !== 'idle') throw failure(409, 'TURN_ACTIVE')
  const team = teamForTurn(tx, sessionId)
  const text = redactor([team.main, ...team.members])(input)
  const now = new Date().toISOString()
  const rootId = randomUUID()
  const task: Task = {
    sessionId, id: rootId, rootId, parentId: null, agentId: team.main.id, teamVersion: session.teamVersion,
    workspaceId: null, goal: text, criteria: [], contextRefs: [], replacesId: null, version: 1, state: 'queued',
    createdAt: now, updatedAt: now, reason: null, epoch: 0, startedAt: null, endedAt: null, result: null, error: null,
    usage: { input: null, output: null, cacheRead: null, cacheWrite: null, knownCalls: 0, totalCalls: 0 },
    callCount: 0, budget: budgetAt(0), reductions: [],
  }
  saveTask(tx, task)
  saveSession(tx, { ...session, state: 'active', activeRootId: rootId, lastMessageAt: now,
    updatedAt: now, version: session.version + 1 })
  tx.appendUserMessage({ id: randomUUID(), sessionId, rootId, author: 'user', callId: null,
    text, at: now, state: 'complete' })
  return task
}

const messages: Record<string, string> = {
  PROJECT_CHANGED: '项目身份或文件已变化，请检查目录后重试',
  WORKSPACE_UNREADABLE: '无法完整读取项目文件',
  UNSAFE_PATH: '无法安全核验项目路径',
  INDEX_UNREADABLE: '无法安全读取 Git 索引',
  STORAGE_UNAVAILABLE: '无法保存工作区，请检查私有数据目录',
  HASH_MISMATCH: '工作区文件摘要不一致',
}

function safeError(error: unknown, requestId: Id): ApiError {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' &&
    Object.hasOwn(messages, error.code) ? error.code : 'STORAGE_UNAVAILABLE'
  const details = error instanceof Error && 'details' in error ? ApiError.shape.details.safeParse(error.details) : null
  return { code, requestId, message: messages[code]!, retryable: true,
    ...(details?.success && details.data?.paths ? { details: { paths: details.data.paths } } : {}) }
}

// 同键重放不会再次安排准备工作。只有当前根任务及执行代次才能发布新基准或终结本轮。
export function turns(db: Journal, root: string, dispatch: Dispatch, redactor: Redactor) {
  const pending = new Set<Promise<void>>()
  const deferred = new Map<Id, { epoch: number; error: ApiError }>()

  function failQueued(tx: Transaction, sessionId: Id, rootId: Id, epoch: number, error: ApiError) {
    const session = tx.get('session', sessionId, sessionId)
    const current = tx.get('task', sessionId, rootId)
    if (session?.activeRootId !== rootId || current?.epoch !== epoch || current.state !== 'queued') return
    const now = new Date().toISOString()
    saveTask(tx, { ...current, version: current.version + 1, updatedAt: now, endedAt: now,
      state: 'failed', error, reason: error.code })
    saveSession(tx, { ...session, version: session.version + 1, updatedAt: now, state: 'idle', activeRootId: null })
  }

  async function prepare(task: Task, requestId: Id) {
    const { sessionId, rootId, epoch } = task
    try {
      const session = db.get('session', sessionId, sessionId)!
      const project = db.getProject(session.projectId)
      if (!project) throw failure(503, 'STORAGE_UNAVAILABLE')
      const snapshot = await scan({ kind: 'capture', root, project })
      const ready = await db.write(tx => {
        const current = tx.get('task', sessionId, rootId)
        if (current?.state !== 'queued' || current.epoch !== epoch) return false
        tx.saveBaseline(sessionId, rootId, snapshot)
        tx.protectHistory(snapshot.id, inspectPath(root, snapshot.id).identity)
        return true
      })
      if (!ready) return
      await dispatch({ sessionId, rootId, taskId: rootId, epoch, requestId }, snapshot.id)
    } catch (cause) {
      const error = safeError(cause, requestId)
      try {
        await db.write(tx => failQueued(tx, sessionId, rootId, epoch, error))
      } catch {
        deferred.set(rootId, { epoch, error })
      }
    }
  }

  async function send(meta: Meta, sessionId: Id, input: unknown) {
    const body = routes.sendMessage.body.parse(input)
    let added: Task | undefined
    let settled: Id | undefined
    const result = await db.request({ ...meta, route: 'sendMessage', params: { sessionId }, body }, {
      authorize(reader) {
        if (!reader.get('session', sessionId, sessionId)) throw failure(404, 'NOT_FOUND')
      },
      check: () => undefined,
      apply(tx) {
        const activeId = tx.get('session', sessionId, sessionId)?.activeRootId
        const orphan = activeId ? deferred.get(activeId) : undefined
        if (activeId && orphan) {
          failQueued(tx, sessionId, activeId, orphan.epoch, orphan.error)
          settled = activeId
        }
        added = enqueue(tx, sessionId, body.text, redactor)
        return { status: 202, body: { rootId: added.rootId, state: added.state } }
      },
    })
    if (settled) deferred.delete(settled)
    if (added) {
      const job = prepare(added, randomUUID())
      pending.add(job)
      void job.finally(() => pending.delete(job))
    }
    return routes.sendMessage.responses[202].parse(result.body)
  }
  return { send, drain: async () => { await Promise.all(pending) } }
}
