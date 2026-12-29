import { randomUUID } from 'node:crypto'
import type { Id } from '../../shared/base.ts'
import { Task, type ChangeSet, type Op } from '../../shared/domain.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { revoke } from '../sandbox/approval.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { Retention } from '../workspace/retention.ts'
import { recoverLocks } from '../workspace/recover-locks.ts'
import { reviewHash } from '../review/integrity.ts'
import { saveSession, saveTask } from './sessions.ts'
import { seal } from './seal.ts'

type Meta = Pick<WriteRequest, 'key' | 'ifMatch' | 'user'>
type Abort = (rootId: Id) => Promise<void>
const terminal = new Set(['cancelled','interrupted','succeeded','failed'])

export function changeState(tx: Transaction, row: ChangeSet, agentId: Id) {
  tx.save('change', row)
  const { sessionId, rootId, id: changeId, version, revision, operationId, state, reviewHash, conflicts, error } = row
  tx.emit(sessionId, { type: 'change.updated', rootId, taskId: rootId, agentId,
    payload: { changeId, version, revision, operationId, state, reviewHash, conflicts, error } })
}

export function dropDrafts(db: Journal, tx: Transaction, task: Task, at: string) {
  for (const change of db.records('change', task.sessionId)) {
    if (change.rootId === task.rootId && ['conflicted','draft','verifying'].includes(change.state)) {
      changeState(tx, { ...change, state: 'discarded', updatedAt: at, version: change.version + 1 }, task.agentId)
    }
  }
}

export function discardReview(tx: Transaction, task: Task, change: ChangeSet, requestId: Id, note: string | null,
  damaged = false) {
  const session = tx.get('session', task.sessionId, task.sessionId)!
  if (session.activeRootId !== task.id || task.state !== 'reviewing' || change.rootId !== task.id ||
      change.state !== 'pending' || !change.reviewHash) throw failure(409, 'REVIEW_STALE')
  const at = new Date().toISOString()
  const error = damaged ? { code:'REVIEW_STALE', retryable:false, requestId,
    message:'待审资料缺失或摘要不一致，已作废，请重新发起任务' } : null
  changeState(tx, { ...change, version: change.version + 1, updatedAt: at, state: 'discarded', error,
    decidedAt: damaged ? null : at, decision: damaged ? null : {
      requestId, action:'discard', reviewHash:change.reviewHash, acceptRisk:false, note,
    } }, task.agentId)
  const next: Task = { ...task, state: damaged ? 'failed' : 'cancelled', reason: error?.code ?? 'DISCARDED', error,
    endedAt: at, updatedAt: at, version: task.version + 1, epoch: task.epoch + 1 }
  saveTask(tx, next)
  saveSession(tx, { ...session, activeRootId: null, state: 'idle', updatedAt: at, version: session.version + 1 })
  return next
}

function revokeRound(db: Journal, tx: Transaction, sid: Id, rootId: Id, at: string) {
  for (const approval of db.records('approval', sid)) {
    if (tx.get('task', sid, approval.taskId)?.rootId === rootId) revoke(tx, approval, at)
  }
}

function transition(db: Journal, tx: Transaction, sid: Id, rootId: Id,
  state: 'cancelling' | 'cancelled' | 'interrupted', restarting = false) {
  const active = tx.get('session', sid, sid)!
  if (active.state !== 'active' || active.activeRootId !== rootId) throw failure(409,'TASK_STALE')
  seal(db, tx, sid, rootId)
  const session = tx.get('session', sid, sid)!
  const at = new Date().toISOString()
  revokeRound(db, tx, sid, rootId, at)
  const root = tx.get('task', sid, rootId)!
  dropDrafts(db, tx, root, at)
  for (const task of db.records('task', sid)) {
    if (task.rootId !== rootId || terminal.has(task.state) || task.state === state) continue
    saveTask(tx, { ...task, state, reason: restarting ? 'SERVICE_INTERRUPTED' : 'USER_STOP', error: null,
      epoch: task.epoch + Number(task.state !== 'cancelling'), version: task.version + 1, updatedAt: at,
      endedAt: state === 'cancelling' ? null : at })
  }
  if (state !== 'cancelling') saveSession(tx, { ...session, state:'idle', activeRootId:null,
    version:session.version + 1, updatedAt:at })
  return tx.get('task', sid, rootId)!
}

function isClosing(task: Task) {
  return task.budget?.mode === 'closing' && ['waiting_budget','waiting_children'].includes(task.state)
}

export function lifecycle(db: Journal, storage: string, sandbox: Pick<SandboxRuntime,'stop'|'recover'>, abort: Abort,
  conclude?: (op: Op) => Promise<void>) {
  const retention = new Retention(db, storage)
  const pending = new Map<Id, Promise<void>>()
  const summaries = new Set<Promise<void>>()
  const timers = new Map<Id, NodeJS.Timeout>()
  let closing = false

  async function collect(sid: Id, rootId: Id) {
    for (const w of db.records('workspace', sid)) {
      if (w.rootId === rootId && w.state !== 'released')
        await retention.collect(sid, rootId, w.id).catch(() => undefined)
    }
  }

  // 用户结束预算时撤销全部开发权限。根保留等待态，只有确认清理完毕后才可另起只读汇总。
  function begin(tx: Transaction, task: Task) {
    if (!conclude || closing) throw failure(503, 'STORAGE_UNAVAILABLE')
    const { sessionId: sid, rootId } = task
    seal(db, tx, sid, rootId)
    const at = new Date().toISOString()
    revokeRound(db, tx, sid, rootId, at)
    dropDrafts(db, tx, task, at)
    for (const child of db.records('task', sid)) {
      if (child.parentId !== rootId || terminal.has(child.state)) continue
      saveTask(tx, { ...child, state: 'cancelling', epoch: child.epoch + 1, updatedAt: at,
        reason: 'BUDGET_LIMIT', error: null, version: child.version + 1 })
    }
    const root = tx.get('task', sid, rootId)!
    return { ...root, reason: 'BUDGET_LIMIT', epoch: root.epoch + 1 }
  }

  function resume(tx: Transaction, task: Task): Op {
    const { sessionId, rootId, epoch } = task
    seal(db, tx, sessionId, rootId)
    const at = new Date().toISOString()
    for (const child of db.records('task', sessionId)) {
      if (child.parentId !== rootId || terminal.has(child.state)) continue
      if (child.state !== 'cancelling') throw failure(409, 'TASK_STALE')
      saveTask(tx, { ...child, state:'cancelled', updatedAt:at, endedAt:at, version:child.version+1 })
    }
    const root = tx.get('task', sessionId, rootId)!
    saveTask(tx, { ...root, state:'running', updatedAt:at, error:null, version:root.version+1 })
    return { rootId, sessionId, epoch, taskId: rootId, requestId: randomUUID() }
  }

  // 引擎失联时保留等待状态和锁。重复停止可立即重新检查，后台只回收登记过的容器。
  function schedule(sid: Id, rootId: Id) {
    const prior = pending.get(rootId)
    if (prior) return prior
    clearTimeout(timers.get(rootId))
    timers.delete(rootId)
    async function clean() {
      const current = db.get('task', sid, rootId)
      if (current?.state === 'cancelled') return collect(sid,rootId)
      if (!current || current.state !== 'cancelling' && !isClosing(current)) return
      const [cleaned, drained] = await Promise.allSettled([sandbox.stop(sid,rootId), abort(rootId)])
      if (cleaned.status === 'rejected' || !cleaned.value || drained.status === 'rejected') {
        await db.write(tx => {
          const task = tx.get('task', sid, rootId)
          if (!task || task.state !== 'cancelling' && !isClosing(task) || task.error?.code === 'SANDBOX_CLEANUP') return
          saveTask(tx, { ...task, updatedAt: new Date().toISOString(), version: task.version+1,
            error: { requestId: randomUUID(), code: 'SANDBOX_CLEANUP', retryable: true,
              message: '尚未确认执行已停止。请检查本机 Docker 引擎，系统将自动重试清理。' } })
        })
        throw failure(503, 'SANDBOX_CLEANUP')
      }
      const summary = await db.write(tx => {
        const root = tx.get('task', sid, rootId)
        if (root && isClosing(root)) return resume(tx, root)
        if (root?.state !== 'cancelling') return
        recoverLocks(db, tx, sid, storage, rootId)
        const interrupted = root.reason === 'SERVICE_INTERRUPTED'
        transition(db, tx, sid, rootId, interrupted ? 'interrupted' : 'cancelled', interrupted)
      })
      if (summary) return summary
      await collect(sid, rootId)
    }
    const job = clean().catch(() => {
      if (!closing) timers.set(rootId, setTimeout(() => { void schedule(sid,rootId) }, 5000).unref())
    }).finally(() => pending.delete(rootId)).then(op => {
      if (!op || closing || !conclude) return
      const task = db.get('task', sid, rootId)
      if (task?.state === 'cancelling') { void schedule(sid, rootId); return }
      if (task?.state !== 'running' || task.epoch !== op.epoch) return
      const job = conclude(op).catch(() => {
        // 写入失败时保留活动轮次供停止或重启恢复，不能重发可能已收费的汇总请求。
      }).finally(() => summaries.delete(job))
      summaries.add(job)
    })
    pending.set(rootId, job)
    return job
  }

  async function cancel(meta: Meta, sessionId: Id, id: Id, body: unknown) {
    const result = await db.request({ ...meta, route:'cancelTask', params:{sessionId,id}, body }, {
      authorize(reader) {
        if (reader.get('task',sessionId,id)?.rootId !== id) throw failure(404,'NOT_FOUND')
      },
      check: () => undefined,
      apply(tx) {
        const root = tx.get('task',sessionId,id)!
        if (root.state === 'cancelled' || root.state === 'cancelling') return { status:200, body:root }
        if (root.state === 'reviewing') {
          const change = db.records('change', sessionId).find(c => c.rootId === id && c.state === 'pending')
          if (!change) throw failure(409,'REVIEW_STALE')
          return { status:200, body:discardReview(tx,root,change,meta.key,null) }
        }
        if (terminal.has(root.state) || root.state === 'applying' || root.state === 'recovery')
          throw failure(409, 'TASK_STALE')
        return { status:200, body:transition(db,tx,sessionId,id,'cancelling') }
      },
    })
    const task = Task.parse(result.body)
    void schedule(sessionId,id)
    return task
  }

  async function recover(recoverWrites?:()=>Promise<void>) {
    await sandbox.recover()
    const blocked: [Id, Id][] = []
    for (const session of db.listSessions()) {
      const sid = session.id
      const id = session.activeRootId
      const waiting = await db.write(tx => {
        const at = new Date().toISOString()
        for (const row of db.records('approval', sid)) revoke(tx, row, at)
        recoverLocks(db, tx, sid, storage)
        if (!id) return false
        const root = tx.get('task',sid,id)!
        if (session.state === 'reviewing') {
          const change = db.records('change',sid).find(c=>c.rootId === id && c.state === 'pending')
          if (!change) throw failure(503, 'STORAGE_UNAVAILABLE')
          let intact = false
          try { intact = reviewHash(db,storage,change) === change.reviewHash } catch { /* 作废损坏的待审版本 */ }
          if (!intact) discardReview(tx,root,change,randomUUID(),null,true)
          return false
        }
        if (session.state !== 'active') return false
        const stopped = root.state === 'cancelling' && root.reason !== 'SERVICE_INTERRUPTED'
        const busy = db.commands(sid).some(cmd => cmd.rootId === id &&
          (cmd.state !== 'cleaned' || db.workspaceLock(cmd.workspaceId)?.token === cmd.lockToken))
        transition(db,tx,sid,id,busy ? 'cancelling' : stopped ? 'cancelled' : 'interrupted',!stopped)
        return busy
      })
      if (id && waiting) blocked.push([sid, id])
    }
    await recoverWrites?.()
    const { results, unknown } = await retention.sweep()
    for (const [sid, id] of blocked) void schedule(sid,id)
    return {
      unknownDirectories: unknown.length,
      failedCopies: results.filter(entry => entry.state === 'cleanup_failed').length,
    }
  }

  async function close() {
    closing = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    await Promise.all(pending.values())
    await Promise.all(summaries)
  }
  return { cancel, recover, close, closingBudget: { begin, drain: schedule } }
}
