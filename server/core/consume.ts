import type { Id } from '../../shared/base.ts'
import type { Op } from '../../shared/domain.ts'
import type { ModelEvent } from '../models/runtime.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Progress } from './progress.ts'
import { recordOutcome, releaseUnsent } from './reservation.ts'
import type { Request } from './tools.ts'

export async function consume(db: Journal, progress: Progress, op: Op, callId: Id, stream: AsyncIterable<ModelEvent>,
  textOnly = false) {
  const text = progress.text(op, callId)
  const requests: Request[] = []
  const interrupted = { code: 'MODEL_INTERRUPTED', message: '模型响应中断，未执行工具',
    retryable: !textOnly, requestId: callId }
  let answer = ''
  let terminal: Extract<ModelEvent, { type: 'end' | 'error' }> | undefined
  try {
    await progress.phase(op, { callId, phase: 'waiting', toolName: null })
    for await (const item of stream) {
      if (item.callId !== callId) throw failure(409, 'MODEL_INTERRUPTED')
      if (item.type === 'phase') {
        await progress.phase(op, { callId, phase: item.phase, toolName: item.toolName })
      } else if (item.type === 'text') {
        answer += item.text
        text.push(item.text)
      } else if (item.type === 'tool') requests.push(item)
      else {
        terminal = item
        break
      }
    }
    // 无终态时不能确认请求未发出，保留占位扣费并标记用量未知。
    terminal ??= { type: 'error', callId, error: interrupted,
      usage: { input: null, output: null, cacheRead: null, cacheWrite: null, knownCalls: 0, totalCalls: 1 } }
  } finally {
    const complete = terminal?.type === 'end' && terminal.reason !== 'length' && (!textOnly || !requests.length)
    try {
      if (terminal) await recordOutcome(db, op, terminal)
    } finally { await text.finish(complete ? 'complete' : 'interrupted') }
    if (terminal?.usage.totalCalls) await progress.usage(op, callId, terminal.usage)
    else if (terminal) await releaseUnsent(db, op, callId)
  }
  const error = terminal.type === 'error' ? terminal.error : terminal.reason === 'length' ? interrupted : null
  if (textOnly && error === interrupted) throw failure(422, 'MODEL_INTERRUPTED')
  return { answer, requests: error ? [] : requests, messageId: answer ? text.messageId : undefined, error }
}
