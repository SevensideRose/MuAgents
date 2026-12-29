import type { Id } from '../../shared/base.ts'
import type { Usage } from '../../shared/domain.ts'
import type { Journal } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { totalUsage } from './progress.ts'
import { saveTask } from './sessions.ts'

// 与整轮停止或重启中断同事务执行。只用已公开的文本，流内尚未完成脱敏的尾部不进入事件。
export function seal(db: Journal, tx: Transaction, sessionId: Id, rootId: Id): void {
  function scope(taskId: Id) {
    const task = tx.get('task', sessionId, taskId)
    if (task?.rootId !== rootId) throw failure(404, 'NOT_FOUND')
    return { rootId, taskId, agentId: task.agentId }
  }

  const main = scope(rootId)
  const { messages, outputs, tools } = db.unfinishedOutput(sessionId, rootId)
  for (const { id, callId, text } of messages) {
    tx.emit(sessionId, { ...main, type: 'message.done',
      payload: { messageId: id, callId: callId!, text, state: 'interrupted' } })
  }
  for (const { taskId, callId, text } of outputs) {
    tx.emit(sessionId, { ...scope(taskId), type: 'task.output.done',
      payload: { callId, text, state: 'interrupted' } })
  }
  for (const { taskId, tool } of tools) {
    tx.emit(sessionId, { ...scope(taskId), type: 'tool.finished',
      payload: { ...tool, status: 'interrupted', summary: '工具执行中断，结果未确认', evidenceId: null } })
  }

  // 运行时可能在停止期间写入终态。再次封存时只补尚未投影的调用，保留所有未知占位。
  const missing = new Map<Id, Usage[]>()
  for (const { taskId, ...payload } of db.unrecordedUsage(sessionId, rootId)) {
    tx.emit(sessionId, { ...scope(taskId), type: 'usage.recorded', payload })
    const parts = missing.get(taskId) ?? []
    parts.push(payload.usage)
    missing.set(taskId, parts)
  }
  for (const [id, parts] of missing) {
    const task = tx.get('task', sessionId, id)!
    saveTask(tx, { ...task, usage: totalUsage([task.usage, ...parts]),
      version: task.version + 1, updatedAt: new Date().toISOString() })
  }
}
