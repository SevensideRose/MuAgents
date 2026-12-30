import { randomUUID } from 'node:crypto'
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai'
import type { ApiError, Id } from '../../shared/base.ts'
import { Op, type ModelProfile, type Result, type Task } from '../../shared/domain.ts'
import { toolDefinitions } from '../../shared/tools.ts'
import { unfinished, nextCandidate, scheduler, type Delegate } from './delegate.ts'
import type { createProfiles } from '../models/profiles.ts'
import { consume } from './consume.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import { Integration } from '../workspace/integrate.ts'
import { assistantMessage, packContext, type ContextGroup, type ContextReference } from './context.ts'
import { Progress } from './progress.ts'
import { changeState, dropDrafts } from './lifecycle.ts'
import { Plans } from '../review/plan.ts'
import type { Revision } from '../review/decision.ts'
import { reviewHash } from '../review/integrity.ts'
import { acquire, releaseUnsent } from './reservation.ts'
import { summarize } from './summary.ts'
import { saveSession, saveTask } from './sessions.ts'
import { taskTools } from './tools.ts'

type Profiles = ReturnType<typeof createProfiles>
interface Services {
  db: Journal
  profiles: Profiles
  copies: Copies
  sandbox: SandboxRuntime
  integration: Integration
  delegate: Delegate
  plans: Plans
}

const errors: Record<string, string> = {
  BUDGET_LIMIT: '本轮常规额度已用尽，尚未完成工作',
  CONTEXT_LIMIT: '必要内容超过上下文窗口，请缩小任务范围或使用更大窗口的模型',
  MODEL_AUTH: '无法使用模型凭据，请重新配置',
  MODEL_UNAVAILABLE: '绑定的模型不可用',
  MODEL_INTERRUPTED: '模型响应不完整，未执行本次请求中的工具',
  MODEL_CANCELLED: '模型调用已停止',
  GOAL_INCOMPLETE: '存在未完成目标，请检查任务结果',
  REVIEW_STALE: '冻结版本或证据已失效，未提交审阅',
  SANDBOX_CLEANUP: '沙箱清理未确认，已停止后续操作',
  STORAGE_UNAVAILABLE: '无法完成工作区或任务记录，请检查本机存储',
  WORKSPACE_UNREADABLE: '无法读取工作区',
  UNSAFE_PATH: '无法核实工作区路径',
  TASK_STALE: '任务已失效',
}

function errorOf(op: Op, cause: unknown): ApiError {
  const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' &&
    Object.hasOwn(errors, cause.code) ? cause.code : 'STORAGE_UNAVAILABLE'
  return { code, requestId: op.requestId, message: errors[code]!, retryable: false }
}

async function batch(execute: ReturnType<typeof taskTools>, model: ModelProfile,
  response: Awaited<ReturnType<typeof consume>>) {
  const { answer, requests, messageId } = response
  const content: AssistantMessage['content'] = answer ? [{ type: 'text', text: answer }] : []
  const results: ToolResultMessage[] = []
  const ids = new Map<string, Id>()
  let skipped = false
  let result: Result | undefined
  for (const [index, item] of requests.entries()) {
    // 同一批出现重复 ID 时给第二个上下文配对分配别名，执行判重仍以原始 ID 为准。
    const id = ids.has(item.toolCallId) ? randomUUID() : item.toolCallId
    const output = await execute(item, id, index === requests.length - 1, skipped)
    content.push({ type: 'toolCall', id, name: item.name, arguments: item.args })
    results.push(output.message)
    ids.set(id, output.evidenceId)
    skipped ||= output.message.isError
    result ??= output.result
  }
  const group: ContextGroup = {
    messages: [assistantMessage(model, content), ...results], evidenceIds: Object.fromEntries(ids),
    messageIds: messageId ? [messageId] : [],
  }
  return { group, result }
}

interface Outcome { result: Result | null, error: ApiError | null }

interface RevisionRun extends Revision { prepaid: boolean }

async function develop(services: Services, op: Op, signal: AbortSignal, refs: readonly ContextReference[],
  revision?: RevisionRun): Promise<Outcome> {
  const { db, profiles } = services
  const task = db.get('task', op.sessionId, op.taskId)!
  const team = db.getTeam(op.sessionId, task.teamVersion)
  const agent = team && [team.main, ...team.members].find(a => a.id === task.agentId)
  if (!agent) throw failure(422, 'MODEL_UNAVAILABLE')
  const model = db.getModel(agent.modelProfileId, agent.modelProfileVersion)
  if (!model) throw failure(422, 'MODEL_UNAVAILABLE')
  // 两名成员可能读取同一文件。工具证据、角色指令、后续提示与流输出均须过滤本轮团队的全部已绑定凭据。
  const redact = profiles.redactor([team.main, ...team.members])
  const progress = new Progress(db, redact)
  const cleanAgent = <T extends typeof agent>(item: T): T => ({
    ...item, name: redact(item.name),
    role: item.role ? redact(item.role) : null,
    instructions: item.instructions ? redact(item.instructions) : null,
  })
  const promptAgent = cleanAgent(agent)
  const promptMembers = team.members.map(cleanAgent)
  const promptTask = { ...task, goal: redact(task.goal), criteria: task.criteria.map(item => redact(item)) }
  const enabled = agent.tools.filter(name => name !== 'delegate' || team.members.length > 0)
  const tools = toolDefinitions(agent.kind, enabled)
  const execute = taskTools({ ...services, agent, enabled, op, signal, progress, redact,
    ...(revision?.prior.remedies && { priorRemedies: revision.prior.remedies }) })
  const history = task.parentId ? [] : db.messages(op.sessionId)
  const summaries = new Map<Id, string>()
  for (const row of history) {
    if (row.author !== 'user' || row.rootId === op.rootId) continue
    const prior = db.get('task', op.sessionId, row.rootId)
    if (prior?.parentId === null && prior.state === 'succeeded' && prior.result)
      summaries.set(row.rootId, redact(prior.result.summary))
  }
  const groups: ContextGroup[] = []
  let retries = 0
  let resend = false
  for (;;) {
    signal.throwIfAborted()
    const callId = revision?.prepaid ? revision.callId : randomUUID()
    const { context, reduction } = packContext({ agent: promptAgent, task: promptTask, model, tools, callId, groups,
      history, summaries, refs, resend,
      ...(revision && { constraints: revision.constraints }),
      ...(enabled.includes('delegate') && { members: promptMembers }) })
    if (reduction) await progress.reduced(op, reduction)
    if (!revision?.prepaid) await acquire(db, op, callId, signal)
    signal.throwIfAborted()
    const stream = profiles.stream(model.id, model.version, context, tools, signal, callId)
    if (revision) revision.prepaid = false
    const response = await consume(db, progress, op, callId, stream)
    signal.throwIfAborted()
    if (response.error) {
      const { code, retryable } = response.error
      if (!retryable || retries >= 2 || !['MODEL_INTERRUPTED', 'MODEL_TIMEOUT', 'MODEL_UNAVAILABLE'].includes(code))
        return { error: { ...response.error, retryable: false }, result: null }
      // 不把中断批次加入上下文。下次循环重新打包并申请独立的常规调用额度。
      retries++
      resend = code === 'MODEL_INTERRUPTED'
      continue
    }
    retries = 0
    resend = false
    if (!response.requests.length) {
      if (!response.answer.trim()) throw failure(422, 'GOAL_INCOMPLETE')
      return { result: { summary: response.answer, outstanding: [], evidenceIds: [], patchId: null }, error: null }
    }
    const { group, result } = await batch(execute, model, response)
    if (result) return { result, error: result.outstanding.length ? errorOf(op, failure(422, 'GOAL_INCOMPLETE')) : null }
    groups.push(group)
  }
}

async function start(db: Journal, op: Op) {
  await db.write(tx => {
    const task = tx.get('task', op.sessionId, op.taskId)
    if (task?.state !== 'queued' || task.epoch !== op.epoch || task.rootId !== op.rootId ||
        tx.get('session', op.sessionId, op.sessionId)?.activeRootId !== op.rootId)
      throw failure(409, 'TASK_STALE')
    const now = new Date().toISOString()
    saveTask(tx, { ...task, state: 'running', startedAt: now, updatedAt: now, version: task.version + 1 })
  })
}

async function finish(db: Journal, op: Op, outcome: Outcome) {
  const { taskId, rootId, sessionId, epoch } = op
  await db.write(tx => {
    const session = tx.get('session', sessionId, sessionId)
    const task = tx.get('task', sessionId, taskId)
    if (session?.activeRootId !== rootId || task?.rootId !== rootId || task.epoch !== epoch ||
        task.state !== 'running') return
    const now = new Date().toISOString()
    const state: Task['state'] = outcome.error ? 'failed' : 'succeeded'
    if (taskId === rootId) dropDrafts(db, tx, task, now)
    saveTask(tx, { ...task, ...outcome, reason: outcome.error?.code ?? null, updatedAt: now,
      endedAt: now, state, version: task.version + 1 })
    if (taskId === rootId) saveSession(tx, { ...session, state: 'idle', activeRootId: null,
      version: session.version + 1, updatedAt: now, lastMessageAt: now })
  })
}

export function execution(db: Journal, root: string, profiles: Profiles, copies: Copies, sandbox: SandboxRuntime) {
  const services: Services = { db, profiles, copies, sandbox, integration: new Integration(db, root),
    delegate: scheduler(db, copies, dispatch), plans: new Plans(db, root, copies, sandbox) }
  const stop = new AbortController()
  const active = new Map<Id, { controller: AbortController, work: Promise<void> }>()

  async function review(op: Op, result: Result, signal: AbortSignal) {
    const draft = await services.plans.prepare(op, signal)
    if (!draft) throw failure(409, 'REVIEW_STALE')
    const { sessionId: sid, rootId } = op
    await db.write(tx => {
      signal.throwIfAborted()
      const session = tx.get('session', sid, sid)!
      const task = tx.get('task', sid, rootId)!
      const current = tx.get('change', sid, draft.id)
      if (session.activeRootId !== rootId || task.state !== 'running' || task.epoch !== op.epoch ||
          current?.state !== 'verifying' || current.version !== draft.version || result.patchId !== current.resultSnapshotId)
        throw failure(409, 'TASK_STALE')
      const now = new Date().toISOString()
      saveTask(tx, { ...task, result, state:'reviewing', reason:null, error:null, updatedAt:now, version:task.version+1 })
      const hash = reviewHash(db, root, current)
      changeState(tx, { ...current, reviewHash:hash, state:'pending', updatedAt:now,
        version:current.version+1 }, task.agentId)
      saveSession(tx, { ...session, state:'reviewing', updatedAt:now, version:session.version+1 })
    })
  }

  async function run(input: Op, baselineId: Id, refs: readonly ContextReference[], signal: AbortSignal,
    revision?: RevisionRun) {
    const op = Op.parse(input)
    const main = op.taskId === op.rootId
    if (!revision) await start(db, op)
    let outcome: Outcome = { result: null, error: null }
    try {
      signal.throwIfAborted()
      await copies.fork(op, baselineId, main ? 'integration' : 'member')
      try { outcome = await develop(services, op, signal, refs, revision) }
      catch (error) { outcome.error = errorOf(op, error) }
      // 失败也保留可核验的局部差异。取消或代次失效后禁止发布快照。
      signal.throwIfAborted()
      const current = db.get('task', op.sessionId, op.taskId)!
      const workspace = db.get('workspace', op.sessionId, current.workspaceId!)!
      const frozen = workspace.state === 'frozen' ? workspace : await copies.freeze(op, workspace.id)
      const changed = services.integration.diff(op.sessionId, op.taskId).length > 0
      if (main && !outcome.error) {
        if (outcome.result && !outcome.result.remedies && revision?.prior.remedies)
          outcome.result.remedies = revision.prior.remedies
        const missing = unfinished(db, op, outcome.result?.remedies)
        const conflict = db.records('change', op.sessionId).some(c => c.rootId === op.rootId && c.state === 'conflicted')
        if (nextCandidate(db, op) || conflict || missing.length) {
          outcome.error = errorOf(op, failure(422, 'GOAL_INCOMPLETE'))
          outcome.result?.outstanding.push(...missing)
        }
      }
      if (changed || !main && !outcome.error) {
        outcome.result ??= { summary: '未完成任务，保留局部差异', evidenceIds: [], outstanding: [], patchId: null }
        outcome.result.patchId = frozen.headSnapshotId
        if (main && !outcome.error) {
          await review(op, outcome.result, signal)
          return
        }
      }
    } catch (cause) {
      outcome.error = errorOf(op, cause)
    }
    if (signal.aborted) return
    if (revision?.prepaid) await releaseUnsent(db, op, revision.callId)
    await finish(db, op, outcome)
  }
  async function runRoot(rootId: Id, execute: (signal: AbortSignal) => Promise<void>) {
    if (active.has(rootId) || stop.signal.aborted) throw failure(409,'TASK_STALE')
    const controller = new AbortController()
    const work = execute(AbortSignal.any([stop.signal, controller.signal]))
    active.set(rootId, { controller, work })
    try { await work } finally { active.delete(rootId) }
  }

  function conclude(op: Op) {
    return runRoot(op.rootId, async signal => {
      const error = errorOf(op, failure(422, 'BUDGET_LIMIT'))
      let result: Result
      try { result = await summarize(db, profiles, op, signal) }
      catch {
        result = { summary: '本轮额度已用尽，汇总失败，请查看已保存的任务和工具记录。', patchId: null,
          outstanding: [error.message], evidenceIds: [] }
      }
      if (!signal.aborted) await finish(db, op, { result, error })
    })
  }

  async function dispatch(op: Op, baselineId: Id, refs: readonly ContextReference[] = []): Promise<void> {
    const { rootId, taskId } = op
    const prior = active.get(rootId)
    if (taskId !== rootId) {
      if (!prior) throw failure(409,'TASK_STALE')
      return run(op,baselineId,refs,AbortSignal.any([stop.signal,prior.controller.signal]))
    }
    await runRoot(rootId, signal => run(op,baselineId,refs,signal))
  }
  async function abort(rootId: Id) {
    const job = active.get(rootId)
    if (!job) return
    job.controller.abort()
    await Promise.allSettled([job.work])
  }
  async function resume(revision: Revision) {
    const { op, snapshotId } = revision
    // 决定可能在上一版刚发布、原执行栈尚未退出时提交。
    await active.get(op.rootId)?.work
    if (db.get('task', op.sessionId, op.rootId)?.epoch !== op.epoch) return
    await runRoot(op.rootId, signal => run(op, snapshotId, [], signal, { ...revision, prepaid:true }))
  }
  return { dispatch, abort, conclude, resume, close: () => stop.abort() }
}
