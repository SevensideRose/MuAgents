import type { Id } from '../../shared/base.ts'
import { budgetAt, Op, type Budget, type Task } from '../../shared/domain.ts'
import type { ModelEvent } from '../models/runtime.ts'
import type { Journal } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { saveTask } from './sessions.ts'

export function saveBudget(tx: Transaction, root: Task, budget: Budget, canFinish = false): void {
  if (!root.budget || root.id !== root.rootId || budget.version !== root.budget.version + 1)
    throw failure(409, 'TASK_STALE')
  saveTask(tx, { ...root, budget, updatedAt: new Date().toISOString(), version: root.version + 1 })
  tx.emit(root.sessionId, { type: 'budget.changed', rootId: root.id, taskId: null, agentId: null,
    payload: { budget, actions: budget.mode === 'closing' ? [] : canFinish ? ['add', 'finish'] : ['add'] } })
}

function active(tx: Transaction, op: Op, waiting: boolean) {
  const { sessionId, rootId, taskId, epoch } = op
  const session = tx.get('session', sessionId, sessionId)
  const root = tx.get('task', sessionId, rootId)
  const task = taskId === rootId ? root : tx.get('task', sessionId, taskId)
  if (session?.activeRootId !== rootId || session.state !== 'active' || !root?.budget ||
      task?.rootId !== rootId || task.epoch !== epoch || task.state !== (waiting ? 'waiting_budget' : 'running') ||
      (taskId !== rootId && root.state !== 'running' && root.state !== 'waiting_children'))
    throw failure(409, 'TASK_STALE')
  return { root, task, prior: root.budget }
}

function change(tx: Transaction, op: Op, callId: Id, action: 'reserve' | 'release' | 'closing',
  db?: Journal, resume = false) {
  const { sessionId, rootId, taskId } = op
  const { root, task, prior } = active(tx, op, resume)

  // 先检查调用 ID，确保最后一次额度的重放也能判为重复。预算不足会连同占位一起回滚。
  const team = tx.getTeam(sessionId, task.teamVersion)
  const agent = team && [team.main, ...team.members].find(a => a.id === task.agentId)
  if (!agent) throw failure(422, 'MODEL_UNAVAILABLE')
  tx.recordReservation(op, callId, action === 'release' ? 'release' : 'reserve', agent)
  if (action === 'reserve' && (prior.mode !== 'open' || !prior.regularRemaining) ||
      action === 'closing' && (taskId !== rootId || agent.kind !== 'main' ||
        prior.mode !== 'closing' || !prior.reserveRemaining))
    throw failure(422, 'BUDGET_LIMIT')

  const delta = action === 'release' ? -1 : 1
  const budget = budgetAt(prior.used + delta, prior.limit, prior.version + 1, prior.mode)
  const updated = { ...task, callCount: task.callCount + delta,
    ...(resume && { state: 'running' as const, reason: null, error: null }) }
  if (taskId !== rootId) saveTask(tx, { ...updated, updatedAt: new Date().toISOString(), version: task.version + 1 })
  // 释放出的最后一个名额可能被已经入队的新请求取得，不能隐藏其他等待者的结束操作。
  const stillWaiting = budget.regularRemaining === 0 && db?.records('task', sessionId)
    .some(t => t.rootId === rootId && t.id !== taskId && t.state === 'waiting_budget')
  saveBudget(tx, taskId === rootId ? updated : root, budget, stillWaiting)
}

// 用于需要与首次预留同事务提交的修订，或主任务明确进入收尾后的调用。
export function reserveIn(tx: Transaction, op: Op, callId: Id, closing = false): void {
  change(tx, Op.parse(op), callId, closing ? 'closing' : 'reserve')
}

export async function reserve(db: Journal, op: Op, callId: Id) {
  await db.write(tx => change(tx, Op.parse(op), callId, 'reserve', db))
}

export async function acquire(db: Journal, input: Op, callId: Id, signal: AbortSignal): Promise<void> {
  const op = Op.parse(input)
  const { sessionId, rootId, taskId } = op
  try {
    await db.write(tx => {
      signal.throwIfAborted()
      change(tx, op, callId, 'reserve', db)
    })
    return
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'BUDGET_LIMIT')) throw error
  }

  // 先订阅，再复查余额，覆盖占位回滚至等待提交之间发生的追加或释放。
  // Journal 按订阅顺序通知。失去竞争的等待者保持原位置，不重复登记或递增预算版本。
  let waiting = false
  let wake = Promise.withResolvers<void>()
  const notify = () => wake.resolve()
  const unsubscribe = db.subscribe(sessionId, events => {
    if (events.some(e => e.rootId === rootId && (
      e.type === 'budget.changed' && (e.payload.budget.regularRemaining > 0 || e.payload.budget.mode === 'closing') ||
      e.type === 'task.changed' && e.taskId === taskId && e.payload.state !== 'waiting_budget'
    ))) notify()
  })
  signal.addEventListener('abort', notify, { once: true })
  try {
    for (;;) {
      const acquired = await db.write(tx => {
        signal.throwIfAborted()
        const { task, root, prior } = active(tx, op, waiting)
        if (prior.mode !== 'open') throw failure(422, 'BUDGET_LIMIT')
        if (prior.regularRemaining) {
          change(tx, op, callId, 'reserve', db, waiting)
          return true
        }
        if (!waiting) {
          const paused = { ...task, state: 'waiting_budget' as const, reason: 'BUDGET_LIMIT' }
          if (taskId !== rootId) saveTask(tx, { ...paused, updatedAt: new Date().toISOString(), version: task.version + 1 })
          saveBudget(tx, taskId === rootId ? paused : root, budgetAt(prior.used, prior.limit, prior.version + 1), true)
        }
        return false
      })
      if (acquired) return
      waiting = true
      await wake.promise
      wake = Promise.withResolvers<void>()
    }
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', notify)
  }
}

// 仅限调用方确认尚未发出请求。失败、取消或发送结果未知均保留扣减。
export async function releaseUnsent(db: Journal, op: Op, callId: Id) {
  await db.write(tx => change(tx, Op.parse(op), callId, 'release'))
}

export async function recordOutcome(db: Journal, op: Op, terminal: Extract<ModelEvent, { type: 'end' | 'error' }>) {
  const { callId, usage } = terminal
  const reason = terminal.type === 'end' ? terminal.reason : 'error'
  const error = terminal.type === 'error'
    ? { code: terminal.error.code, retryable: terminal.error.retryable }
    : null
  await db.write(tx => tx.recordOutcome(op, callId, { reason, error, usage }))
}
