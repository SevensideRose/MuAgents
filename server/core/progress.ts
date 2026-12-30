import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Id } from '../../shared/base.ts'
import { Op, Reduction, Usage, type Evidence } from '../../shared/domain.ts'
import { CallActivity, ToolSummary } from '../../shared/events.ts'
import type { Journal } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { saveTask } from './sessions.ts'

export function totalUsage(parts: readonly Usage[]): Usage {
  const result: Usage = { input: null, output: null, cacheRead: null, cacheWrite: null, knownCalls: 0, totalCalls: 0 }
  for (const part of parts) {
    result.totalCalls += part.totalCalls
    result.knownCalls += part.knownCalls
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      if (part[key] !== null) result[key] = (result[key] ?? 0) + part[key]
    }
  }
  return Usage.parse(result)
}

function active(tx: Transaction, op: Op) {
  const { sessionId, rootId, taskId, epoch } = op
  const task = tx.get('task', sessionId, taskId)
  if (!task || task.rootId !== rootId || tx.get('session', sessionId, sessionId)?.activeRootId !== rootId ||
      task.epoch !== epoch || task.state !== 'running') throw failure(409, 'TASK_STALE')
  return { task, scope: { rootId, taskId, agentId: task.agentId } }
}

export type TextRedactor = ((text: string) => string) & { retain?: (safe: string) => number }

// 每次模型调用单独缓冲。仅允许公开文本进入此接口，原始响应和推理字段都不持久化。
export class Progress {
  #db: Journal
  #keys: string[]
  #redactor: TextRedactor | undefined

  constructor(db: Journal, secrets: readonly string[] | TextRedactor) {
    this.#db = db
    if (typeof secrets === 'function') {
      this.#keys = []
      this.#redactor = secrets
    } else {
      this.#keys = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)
    }
  }

  #clean(text: string) {
    if (this.#redactor) return this.#redactor(text)
    for (const key of this.#keys) text = text.replaceAll(key, '[已脱敏]')
    return text
  }

  #retain(safe: string) {
    if (this.#redactor) return this.#redactor.retain?.(safe) ?? 0
    let keep = 0
    for (const key of this.#keys) {
      for (let n = Math.min(safe.length, key.length - 1); n > keep; n--) {
        if (safe.endsWith(key.slice(0, n))) { keep = n; break }
      }
    }
    return keep
  }

  text(input: Op, id: Id) {
    const op = Op.parse(input)
    const callId = Id.parse(id)
    const messageId = randomUUID()
    let pending = '', full = ''
    let timer: NodeJS.Timeout | undefined
    let closed = false
    let queue = Promise.resolve()
    const flush = (state?: 'complete' | 'interrupted') => {
      if (closed) return Promise.reject(failure(409, 'CALL_CLOSED'))
      clearTimeout(timer)
      timer = undefined
      if (state) closed = true
      const safe = this.#clean(pending)
      let keep = 0
      if (!state) {
        // 两个片段拼接时也不能泄露已知凭据。保留可能成为凭据的最长尾部。
        keep = this.#retain(safe)
        if (/[\uD800-\uDBFF]$/u.test(safe)) keep = Math.max(keep, 1)
      }
      pending = safe.slice(safe.length - keep)
      const text = safe.slice(0, safe.length - keep)
      full += text
      const final = full
      if (!text && (!state || !final)) return queue
      queue = queue.then(() => this.#db.write(tx => {
        const { scope } = active(tx, op)
        if (op.taskId === op.rootId) {
          if (text) tx.emit(op.sessionId, { ...scope, type: 'message.delta', payload: { callId, messageId, text } })
          if (state) tx.emit(op.sessionId, { ...scope, type: 'message.done',
            payload: { callId, messageId, state, text: final } })
        } else {
          if (text) tx.emit(op.sessionId, { ...scope, type: 'task.output.delta', payload: { callId, text } })
          if (state) tx.emit(op.sessionId, { ...scope, type: 'task.output.done', payload: { callId, state, text: final } })
        }
      }))
      return queue
    }
    return {
      messageId,
      push(text: string) {
        if (closed || typeof text !== 'string') throw failure(409, 'CALL_CLOSED')
        pending += text
        // 后台写入错误由下一次 flush 或 finish 传播，不能产生未处理的 Promise 拒绝。
        timer ??= setTimeout(() => { void flush().catch(() => {}) }, 50)
      },
      flush: () => flush(),
      finish: (state: 'complete' | 'interrupted') => flush(state),
    }
  }

  async phase(input: Op, activity: CallActivity) {
    const op = Op.parse(input)
    const payload = CallActivity.parse(activity)
    await this.#db.write(tx => {
      const { scope } = active(tx, op)
      tx.emit(op.sessionId, { ...scope, type: 'call.progressed', payload })
    })
  }

  async usage(input: Op, id: Id, item: Usage) {
    const op = Op.parse(input)
    const callId = Id.parse(id)
    const usage = Usage.parse(item)
    if (usage.totalCalls !== 1) throw failure(400, 'INVALID_INPUT')
    await this.#db.write(tx => {
      const prior = this.#db.recordedUsage(callId)
      if (prior) {
        if (prior.type !== 'usage.recorded' || prior.sessionId !== op.sessionId || prior.taskId !== op.taskId ||
            prior.rootId !== op.rootId || !isDeepStrictEqual(prior.payload.usage, usage)) throw failure(409, 'CALL_MISMATCH')
        return
      }
      const { task, scope } = active(tx, op)
      const team = tx.getTeam(op.sessionId, task.teamVersion)
      const agent = team && [team.main, ...team.members].find(a => a.id === task.agentId)
      if (!agent) throw failure(404, 'NOT_FOUND')
      const { modelProfileId, modelProfileVersion } = agent
      tx.emit(op.sessionId, { ...scope, type: 'usage.recorded',
        payload: { callId, modelProfileId, modelProfileVersion, usage } })
      saveTask(tx, { ...task, updatedAt: new Date().toISOString(), version: task.version + 1,
        usage: totalUsage([task.usage, usage]) })
    })
  }

  async tool(input: Op, type: 'tool.started' | 'tool.finished', fields: ToolSummary,
    output?: Pick<Evidence, 'text' | 'truncated'>) {
    const op = Op.parse(input)
    const tool = ToolSummary.parse(fields)
    if (tool.evidenceId || type === 'tool.started' && output) throw failure(400, 'INVALID_INPUT')
    const summary = this.#clean(tool.summary)
    const evidence = output ? { id: randomUUID(), taskId: op.taskId, summary, text: this.#clean(output.text),
      truncated: output.truncated } : undefined
    return this.#db.write(tx => {
      const { scope } = active(tx, op)
      if (evidence) tx.saveEvidence(op.sessionId, evidence)
      tx.emit(op.sessionId, { ...scope, type, payload: { toolCallId: tool.toolCallId, name: this.#clean(tool.name),
        summary, status: this.#clean(tool.status), evidenceId: evidence?.id ?? null } })
      return evidence?.id
    })
  }

  async reduced(input: Op, data: Reduction) {
    const op = Op.parse(input)
    const reduction = Reduction.parse(data)
    reduction.reason = this.#clean(reduction.reason)
    await this.#db.write(tx => {
      const { task, scope } = active(tx, op)
      for (const id of reduction.truncatedEvidenceIds) {
        const evidence = this.#db.evidence(op.sessionId, id)
        if (!evidence || tx.get('task', op.sessionId, evidence.taskId)?.rootId !== op.rootId)
          throw failure(404, 'NOT_FOUND')
      }
      if (reduction.removedMessageIds.length) {
        const ids = new Set(this.#db.messages(op.sessionId).map(m => m.id))
        if (reduction.removedMessageIds.some(id => !ids.has(id))) throw failure(404, 'NOT_FOUND')
      }
      tx.emit(op.sessionId, { ...scope, type: 'context.reduced', payload: reduction })
      saveTask(tx, { ...task, updatedAt: new Date().toISOString(), version: task.version + 1,
        reductions: [...task.reductions, reduction] })
    })
  }
}
