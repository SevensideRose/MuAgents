import { randomUUID } from 'node:crypto'
import type { Id } from '../../shared/base.ts'
import type { ChangeSet, Decision, Op, Result, Task } from '../../shared/domain.ts'
import { ReviewDecision, routes } from '../../shared/http.ts'
import { changeState, discardReview } from '../core/lifecycle.ts'
import { reserveIn } from '../core/reservation.ts'
import { saveSession, saveTask, type Redactor } from '../core/sessions.ts'
import { verificationStatus } from '../sandbox/verification.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { Retention } from '../workspace/retention.ts'
import { reviewHash } from './integrity.ts'
import type { application } from './application.ts'

type Meta = Pick<WriteRequest, 'key' | 'user' | 'ifMatch'>
export interface Revision {
  op: Op
  snapshotId: Id
  callId: Id
  constraints: string[]
  prior: Result
}

function revise(db: Journal, tx: Transaction, task: Task, change: ChangeSet, decision: Decision): Revision {
  const { sessionId, rootId } = task
  const session = tx.get('session',sessionId,sessionId)!
  if (!task.budget?.regularRemaining || task.budget.mode !== 'open') throw failure(422,'BUDGET_LIMIT')
  if (!task.result || !decision.note) throw failure(409,'REVIEW_STALE')
  const now = new Date().toISOString()
  const op: Op = {sessionId, rootId, taskId:rootId, epoch:task.epoch+1, requestId:decision.requestId}
  const callId = randomUUID()
  // 必须与决定、草稿和首个常规占位一起提交。修订期间原版只保留历史与溯源。
  changeState(tx, { ...change, state:'superseded', decision, decidedAt:now,
    version:change.version+1, updatedAt:now },task.agentId)
  changeState(tx, { ...change, id:randomUUID(), state:'draft', version:1, previousId:change.id,
    revision:change.revision+1, createdAt:now, updatedAt:now, checks:[], reviewHash:null },task.agentId)
  saveSession(tx, { ...session, state:'active', version:session.version+1, updatedAt:now, lastMessageAt:now })
  saveTask(tx, { ...task, result:null, state:'running', version:task.version+1, updatedAt:now, epoch:op.epoch })
  // 每轮只有一条原始用户消息。后续意见按版本保存于审阅决定，不能重复创建根消息。
  reserveIn(tx,op,callId)
  const notes = db.records('change',sessionId).filter(c => c.rootId === rootId && c.decision?.action === 'revise')
    .map(c => '第 ' + c.revision + ' 版修改意见 ' + c.decision!.note)
  return { op, snapshotId:change.resultSnapshotId, callId, prior:task.result,
    constraints:[...notes,'从上一版冻结结果继续工作，重新验证后再交付。',JSON.stringify({
      previous:task.result, files:change.files.map(file => file.path), checks:change.checks.map(c => c.summary),
    })] }
}

export function reviews(db: Journal, storage: string, redact: Redactor, resume: (revision: Revision) => Promise<void>,
  queue?: ReturnType<typeof application>) {
  const running = new Set<Promise<void>>()
  const retention = new Retention(db,storage)
  async function dispose(sessionId: Id, rootId: Id) {
    for (const w of db.records('workspace',sessionId)) {
      if (w.rootId === rootId && w.state !== 'released') await retention.collect(sessionId,rootId,w.id)
    }
  }

  function track(work: Promise<void>) {
    // 清理状态已落库，启动时再次核对。修订不在传输失败时自动重放。
    const job = work.catch(() => {}).finally(() => running.delete(job))
    running.add(job)
  }

  async function resolve(meta: Meta, sessionId: Id, changeId: Id, raw: unknown) {
    const body = routes.resolveRecovery.body.parse(raw)
    let closed: Id | undefined
    const receipt = await db.request({ ...meta, route:'resolveRecovery', params:{sessionId,changeId}, body },{
      authorize(reader) {
        if (!reader.get('change',sessionId,changeId)) throw failure(404,'NOT_FOUND')
      },
      check(reader) {
        const change = reader.get('change',sessionId,changeId)!
        if (change.state !== 'recovery_required') throw failure(409,'REVIEW_STALE')
        return change.version
      },
      apply(tx) {
        const change = tx.get('change',sessionId,changeId)!
        const session = tx.get('session',sessionId,sessionId)
        const task = tx.get('task',sessionId,change.rootId)
        if (session?.state !== 'recovery' || session.activeRootId !== change.rootId ||
            task?.state !== 'recovery' || task.id !== task.rootId || task.id !== change.rootId)
          throw failure(409,'REVIEW_STALE')
        // 逐字核对持久化清单。无需再访问项目，不要求原路径或备份仍存在。
        const paths = change.error?.details?.paths
        const remaining = new Set(paths)
        if (change.error?.code !== 'RECOVERY_REQUIRED' || !paths?.length || remaining.size !== paths.length ||
            body.acknowledgedPaths.length !== paths.length || !body.acknowledgedPaths.every(p => remaining.delete(p)))
          throw failure(409,'RECOVERY_REQUIRED')

        const at = new Date().toISOString()
        const result: ChangeSet = { ...change,state:'resolved',version:change.version+1,updatedAt:at }
        // 保留应用决定、操作号与原故障证据。核对只关闭失败轮次，不触发应用或恢复文件。
        changeState(tx,result,task.agentId)
        const error = { code:'RECOVERY_RESOLVED',message:'已完成人工核对，本轮按失败关闭。请重新发起任务。',
          requestId:meta.key,retryable:false }
        saveTask(tx,{ ...task,state:'failed',version:task.version+1,endedAt:at,updatedAt:at,reason:error.code,error })
        saveSession(tx,{ ...session,state:'idle',activeRootId:null,version:session.version+1,updatedAt:at })
        closed = change.rootId
        return {status:200,body:result}
      },
    })
    if (closed) track(dispose(sessionId,closed))
    return routes.resolveRecovery.responses[200].parse(receipt.body)
  }

  async function decide(meta: Meta, sessionId: Id, changeId: Id, raw: unknown) {
    const body = ReviewDecision.parse(raw)
    let revision: Revision | undefined
    let discarded: Id | undefined
    let job: ReturnType<ReturnType<typeof application>['accept']> | undefined
    const receipt = await db.request({ ...meta, route:'decideChange', params:{sessionId,changeId}, body },{
      authorize(reader) {
        if (!reader.get('change',sessionId,changeId)) throw failure(404,'NOT_FOUND')
      },
      check(reader) {
        const change = reader.get('change',sessionId,changeId)!
        if (change.state !== 'pending' || change.reviewHash !== body.reviewHash) throw failure(409,'REVIEW_STALE')
        return change.version
      },
      apply(tx) {
        const change = tx.get('change',sessionId,changeId)!
        const task = tx.get('task',sessionId,change.rootId)!
        if (task.state !== 'reviewing' || tx.get('session',sessionId,sessionId)?.state !== 'reviewing' ||
            reviewHash(db,storage,change) !== body.reviewHash) throw failure(409,'REVIEW_STALE')
        const team = tx.getTeam(sessionId,task.teamVersion)
        if (!team || team.main.id !== task.agentId) throw failure(409,'REVIEW_STALE')
        const note = body.note ? redact([team.main,...team.members])(body.note) : null
        if (body.action === 'discard') {
          discardReview(tx,task,change,meta.key,note)
          discarded = task.rootId
          return { status:200,body:{changeId,state:'discarded'} }
        }
        const decision = { ...body, note, requestId:meta.key }
        if (body.action === 'revise') {
          revision = revise(db,tx,task,change,decision)
          return { status:202,body:{rootId:task.rootId} }
        }
        if (verificationStatus(change.checks) !== 'passed' && !body.acceptRisk)
          throw failure(422,'RISK_CONFIRMATION_REQUIRED')
        // 只有写回日志和恢复机制就绪后才开放受理。
        if (!queue) throw failure(503,'APPLY_UNAVAILABLE')
        job = queue.accept(tx,task,change,decision)
        return { status:202,body:job.accepted }
      },
    })
    const work = revision ? resume(revision) : discarded ? dispose(sessionId,discarded) : job && queue ? queue.run(job) : null
    if (work) track(work)
    return receipt
  }
  return { decide, resolve, drain: async () => { await Promise.all(running) } }
}
