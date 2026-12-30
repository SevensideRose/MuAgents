import { z } from 'zod'
import { ApiError, Hash, Id, NonBlank, Positive, Time, UInt } from './base.ts'
import {
  ApprovalState, Budget, ChangeState, Check, Conflict, Reduction, SessionState, TaskState, Usage, isAcceptedState,
} from './domain.ts'
import { ToolName } from './tools.ts'

export const CallPhase = z.enum(['waiting', 'thinking', 'responding', 'calling_tool'])
export type CallPhase = z.infer<typeof CallPhase>
export const CallActivity = z.strictObject({
  callId: Id, phase: CallPhase, toolName: ToolName.nullable(),
}).refine(a => a.phase === 'calling_tool' || a.toolName === null)
export type CallActivity = z.infer<typeof CallActivity>

const output = z.strictObject({ callId: Id, text: z.string().min(1) })
const message = output.extend({ messageId: Id })
const terminal = { state: z.enum(['complete', 'interrupted']) }
const tool = z.strictObject({
  toolCallId: Id, name: NonBlank, status: NonBlank, summary: z.string(), evidenceId: Id.nullable(),
})
const budget = z.strictObject({
  budget: Budget,
  actions: z.array(z.enum(['add', 'finish'])).refine(actions => new Set(actions).size === actions.length),
}).refine(({ actions, budget }) => {
  if (budget.mode === 'closing') return actions.length === 0
  return !actions.includes('finish') || budget.regularRemaining === 0
})
export { tool as ToolSummary, budget as BudgetView }
export type ToolSummary = z.infer<typeof tool>
export type BudgetView = z.infer<typeof budget>

const task = z.strictObject({
  state: TaskState, version: Positive, parentId: Id.nullable(), epoch: UInt,
  reason: z.string().nullable(), error: ApiError.nullable(),
}).refine(({ state, error }) => error?.code !== 'WORKSPACE_CHANGED' || state === 'failed')
const approval = z.strictObject({
  approvalId: Id, version: Positive, state: ApprovalState, bindingHash: Hash, expiresAt: Time,
})
const usage = z.strictObject({
  callId: Id, modelProfileId: Id, modelProfileVersion: Positive, usage: Usage,
})
const change = z.strictObject({
  changeId: Id, version: Positive, revision: Positive, operationId: Id.nullable(),
  state: ChangeState, reviewHash: Hash.nullable(), conflicts: z.array(Conflict), error: ApiError.nullable(),
}).refine(({ state, operationId, reviewHash, conflicts, error }) => {
  const accepted = isAcceptedState(state)
  if (accepted !== (operationId !== null)) return false
  if (state === 'pending' || state === 'superseded' || accepted) {
    if (reviewHash === null || conflicts.some(c => c.state === 'open')) return false
  }
  return (state === 'stale') === (error?.code === 'WORKSPACE_CHANGED')
})
const session = z.strictObject({
  state: SessionState, version: Positive, activeRootId: Id.nullable(),
}).refine(({ state, activeRootId }) => (state === 'idle') === (activeRootId === null))

// 事务分配序号前后复用同一个类型判别表，禁止调用方在输入中自带序号或会话身份。
function events<M extends z.ZodRawShape>(metadata: M) {
  const scope = { ...metadata, rootId: Id.nullable(), taskId: Id.nullable(), agentId: Id.nullable() }
  const member = { ...scope, taskId: Id, agentId: Id }
  return z.discriminatedUnion('type', [
    z.strictObject({ ...member, rootId: Id, type: z.literal('call.progressed'), payload: CallActivity }),
    z.strictObject({ ...scope, type: z.literal('message.delta'), payload: message }),
    z.strictObject({ ...scope, type: z.literal('message.done'), payload: message.extend(terminal) }),
    z.strictObject({ ...member, type: z.literal('task.output.delta'), payload: output }),
    z.strictObject({ ...member, type: z.literal('task.output.done'), payload: output.extend(terminal) }),
    z.strictObject({ ...scope, rootId: Id, type: z.literal('budget.changed'), payload: budget }),
    z.strictObject({ ...scope, type: z.literal('context.reduced'), payload: Reduction }),
    z.strictObject({ ...scope, type: z.literal('task.changed'), payload: task }),
    z.strictObject({ ...scope, type: z.literal('tool.started'), payload: tool }),
    z.strictObject({ ...scope, type: z.literal('tool.finished'), payload: tool }),
    z.strictObject({ ...scope, type: z.literal('approval.changed'), payload: approval }),
    z.strictObject({ ...scope, type: z.literal('usage.recorded'), payload: usage }),
    z.strictObject({ ...scope, type: z.literal('change.updated'), payload: change }),
    z.strictObject({ ...scope, type: z.literal('check.finished'), payload: z.strictObject({ check: Check }) }),
    z.strictObject({ ...scope, type: z.literal('session.changed'), payload: session }),
  ])
}

function validScope({ type, taskId, rootId }: { type: string, taskId: Id | null, rootId: Id | null }) {
  if (type.startsWith('task.output.')) return taskId !== rootId
  if (type.startsWith('message.') && taskId && rootId) return taskId === rootId
  return true
}

export const EventInput = events({}).refine(validScope)
export type EventInput = z.infer<typeof EventInput>
export const AgentEvent = events({ id: Id, sessionId: Id, seq: Positive, at: Time }).refine(validScope)
export type AgentEvent = z.infer<typeof AgentEvent>

export class CursorError extends Error {
  readonly code = 'CURSOR_INVALID'
  constructor() {
    super('事件游标无效，请重新获取会话快照')
  }
}

export function eventCursor(sessionId: Id, seq: number) {
  return `${Id.parse(sessionId)}:${UInt.parse(seq)}`
}

export function readCursor(
  sessionId: Id, lastSeq: number, source: { lastEventId?: string, after?: string },
): number {
  const cursor = source.lastEventId ?? source.after
  if (cursor === undefined) return 0
  const seq = Number(cursor.slice(sessionId.length + 1))
  if (!UInt.safeParse(seq).success || seq > lastSeq || eventCursor(sessionId, seq) !== cursor) {
    throw new CursorError()
  }
  return seq
}

export function encodeEvent(value: AgentEvent) {
  const event = AgentEvent.parse(value)
  return `id: ${eventCursor(event.sessionId, event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

// 使用浏览器已经解帧的 MessageEvent。外层信息不得与事件正文相矛盾。
export function decodeEvent(sessionId: Id, frame: { lastEventId: string, type: string, data: string }): AgentEvent {
  let event: AgentEvent
  try {
    event = AgentEvent.parse(JSON.parse(frame.data))
  } catch {
    // JSON 异常可能嵌入未验证的原文，只向客户端报告需要重取快照。
    throw new CursorError()
  }
  if (event.sessionId !== sessionId || frame.type !== event.type ||
      frame.lastEventId !== eventCursor(sessionId, event.seq)) throw new CursorError()
  return event
}
