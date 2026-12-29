import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ToolResultMessage } from '@earendil-works/pi-ai'
import type { Id } from '../../shared/base.ts'
import type { AgentProfile, Op, Result } from '../../shared/domain.ts'
import { parseTool, type ToolCall, type ToolName } from '../../shared/tools.ts'
import type { ModelEvent } from '../models/runtime.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import { mutateFile } from '../workspace/edit.ts'
import type { Integration } from '../workspace/integrate.ts'
import type { Progress } from './progress.ts'
import type { Plans } from '../review/plan.ts'
import { nextCandidate, unfinished, type Delegate } from './delegate.ts'

export type Request = Extract<ModelEvent, { type: 'tool' }>
export interface ToolScope {
  db: Journal
  copies: Copies
  integration: Integration
  sandbox: SandboxRuntime
  delegate: Delegate
  plans: Plans
  priorRemedies?: Result['remedies']
  op: Op
  agent: AgentProfile
  enabled: ToolName[]
  progress: Progress
  signal: AbortSignal
  redact: (text: string) => string
}

interface Output {
  data?: unknown
  error?: string
  details?: { index: number }
  truncated?: boolean
  result?: Result
}
interface Response {
  message: ToolResultMessage
  evidenceId: Id
  result?: Result
}

async function invoke(scope: ToolScope, call: ToolCall): Promise<Output> {
  const { db, copies, integration, op, signal, sandbox } = scope
  const task = db.get('task', op.sessionId, op.taskId)
  if (!task?.workspaceId || task.epoch !== op.epoch || task.state !== 'running' || task.rootId !== op.rootId ||
      task.agentId !== scope.agent.id) throw failure(409, 'TASK_STALE')
  let id = task.workspaceId
  const workspace = db.get('workspace', op.sessionId, id)
  if (!workspace || workspace.ownerTaskId !== op.taskId) throw failure(409, 'TASK_STALE')
  const mutable = ['write','edit','delete','run','request_network'].includes(call.name)
  if (mutable && workspace.state === 'frozen' && workspace.kind === 'integration')
    id = (await copies.fork(op, workspace.headSnapshotId, 'integration')).id
  switch (call.name) {
    case 'verify': {
      if (nextCandidate(db, op)) return { error: 'CANDIDATE_PENDING' }
      if (call.args.plan.prepare.some(step => step.network === 'request') && !scope.enabled.includes('request_network'))
        return { error: 'TOOL_DENIED' }
      const report = await scope.plans.verify(op, call.args.plan, signal, scope.redact)
      op.epoch = report.epoch
      const data = { ...report, checks: report.checks.map(check => ({
        ...check, output: check.outputRef ? db.evidence(op.sessionId, check.outputRef)?.text : undefined,
      })) }
      if (report.endedByUser) return { data, error: 'VERIFICATION_BLOCKED',
        result: { summary:'用户结束了受阻的验证，请核对风险和证据', patchId:null,
          outstanding:[], evidenceIds:report.checks.flatMap(check=>check.outputRef ? [check.outputRef] : []) } }
      return report.status === 'passed' ? { data } : { data, error: 'VERIFICATION_' + report.status.toUpperCase() }
    }
    case 'delegate': {
      const children = await scope.delegate(op, call.args.jobs, signal)
      const data = children.map(child => {
        const copy = child.workspaceId && db.get('workspace', op.sessionId, child.workspaceId)
        return { id: child.id, agentId: child.agentId, state: child.state, replacesId: child.replacesId,
          goal: child.goal, result: child.result, error: child.error?.code ?? null,
          baseSnapshotId: copy ? copy.baseSnapshotId : null,
          diff: child.result?.patchId ? integration.diff(op.sessionId, child.id) : [] }
      })
      return { data, ...(children.every(c => c.state === 'succeeded') ? {} : { error: 'CHILD_FAILED' }) }
    }
    case 'integrate': {
      const { taskId, action, reason } = call.args
      if (nextCandidate(db, op)?.id !== taskId) return { error: 'CANDIDATE_ORDER' }
      const head = workspace.state === 'frozen' ? workspace : await copies.freeze(op, id)
      const change = await integration.integrate(op, taskId, action, reason, head.headSnapshotId)
      return { data: { headId: change.resultSnapshotId, conflicts: change.conflicts, files: change.files },
        ...(change.state === 'conflicted' ? { error: 'CONFLICT_PENDING' } : {}) }
    }
    case 'resolve_conflict': {
      const change = await integration.resolve(op, call.args)
      return { data: { headId: change.resultSnapshotId, resolutionId: change.resolutions.at(-1)?.id,
        remainingConflictIds: change.conflicts.filter(c => c.state === 'open').map(c => c.id) } }
    }
    case 'list': return { data: await copies.list(op, id, call.args.path) }
    case 'search': return { data: await copies.search(op, id, call.args.path, call.args.query) }
    case 'read': {
      const { path, offset, limit } = call.args
      return { data: typeof path === 'string'
        ? await copies.read(op, id, path, offset, limit)
        : await integration.readSide(op, path.conflictId, path.side, offset, limit) }
    }
    case 'write': case 'edit': case 'delete':
      return { data: await mutateFile(copies, op, id, call) }
    case 'run': case 'request_network': {
      const command = await sandbox.run(op, id, call, signal)
      op.epoch = command.epoch
      const { status, error, output, truncated, exitCode, durationMs, commandId } = command
      if (!command.cleaned) throw failure(503, 'SANDBOX_CLEANUP')
      return { data: { commandId, status, exitCode, durationMs, output: output.toString('utf8'), truncated },
        truncated, ...(status === 'completed' ? {} : { error: error ?? 'COMMAND_' + status.toUpperCase() }) }
    }
    case 'finish': {
      if (op.taskId === op.rootId && nextCandidate(db, op)) return { error: 'CANDIDATE_PENDING' }
      if (op.taskId === op.rootId && db.records('change', op.sessionId).some(c =>
        c.rootId === op.rootId && c.state === 'conflicted')) return { error: 'CONFLICT_PENDING' }
      const { evidenceIds } = call.args
      if (new Set(evidenceIds).size !== evidenceIds.length ||
          evidenceIds.some(key => db.evidence(op.sessionId, key)?.taskId !== op.taskId))
        return { error: 'EVIDENCE_UNAVAILABLE' }
      const missing = op.taskId === op.rootId ? unfinished(db, op, call.args.remedies ?? scope.priorRemedies) : []
      const outstanding = [...new Set([...call.args.outstanding, ...missing])]
      return { data: call.args, result: { ...call.args, outstanding, patchId: null } }
    }
    default: return { error: 'TOOL_DENIED' }
  }
}

function parse(scope: ToolScope, item: Request): ToolCall {
  if (!scope.enabled.some(name => name === item.name)) throw failure(403, 'TOOL_DENIED')
  try { return parseTool(scope.agent.kind, scope.enabled, item.name, item.args) }
  catch { throw failure(400, 'INVALID_INPUT') }
}

// 只回传稳定错误码，绝不把宿主路径、驱动异常或原始模型请求写入工具结果。
function codeOf(cause: unknown) {
  const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' &&
    'status' in cause && /^[A-Z_]+$/.test(cause.code) ? cause.code : 'TOOL_FAILED'
  if (['TASK_STALE','STORAGE_UNAVAILABLE','SANDBOX_CLEANUP'].includes(code)) throw cause
  return code
}

// provider 的调用 ID 仅在本任务内部作去重键。持久化事件统一使用系统生成的 UUID。
export function taskTools(scope: ToolScope) {
  const seen = new Map<string, { request: Request, response: Response }>()
  return async (item: Request, id: string, last: boolean, skipped: boolean): Promise<Response> => {
    const { signal, op, progress, redact } = scope
    signal.throwIfAborted()
    const previous = seen.get(item.toolCallId)
    const same = previous && previous.request.name === item.name && isDeepStrictEqual(previous.request.args, item.args)
    if (!skipped && same && (item.name !== 'finish' || last)) {
      return { ...previous.response, message: { ...previous.response.message, toolCallId: id } }
    }
    const name = item.name.trim() ? item.name : 'unknown'
    const fields = { name, toolCallId: randomUUID(), evidenceId: null }
    await progress.tool(op, 'tool.started', { ...fields, status: 'running', summary: name })
    signal.throwIfAborted()
    let output: Output
    try {
      if (skipped) output = { error: 'SKIPPED_DEPENDENCY' }
      else if (previous) output = { error: 'CALL_MISMATCH' }
      else if (name === 'finish' && !last) output = { error: 'FINISH_ORDER' }
      else output = await invoke(scope, parse(scope, item))
    } catch (cause) {
      const error = codeOf(cause)
      output = { error }
      // 仅透传局部替换的片段索引，不把底层异常、输入内容或宿主路径交给模型。
      if (name === 'edit' && ['NO_MATCH','AMBIGUOUS_MATCH','OVERLAPPING_EDITS'].includes(error) &&
          cause instanceof Error && 'details' in cause && cause.details && typeof cause.details === 'object' &&
          'index' in cause.details) {
        const index = cause.details.index
        if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) output.details = { index }
      }
    }
    signal.throwIfAborted()
    const code = output.error
    const safe = JSON.stringify({ ok: !code, code, details: output.details, data: output.data },
      (_, value: unknown) => typeof value === 'string' ? redact(value) : value)
    const summary = code ? name + ' · ' + code : name + ' 已完成'
    const evidenceId = await progress.tool(op, 'tool.finished',
      { ...fields, status: code ?? 'completed', summary }, { text: safe, truncated: !!output.truncated })
    if (!evidenceId) throw failure(503, 'STORAGE_UNAVAILABLE')
    const message: ToolResultMessage = {
      role: 'toolResult', toolCallId: id, toolName: item.name, isError: !!code, timestamp: Date.now(),
      content: [{ type: 'text', text: JSON.stringify({ evidenceId, ...JSON.parse(safe) }) }],
    }
    const response = { message, evidenceId, ...(output.result && { result: output.result }) }
    if (!previous) seen.set(item.toolCallId, { request: item, response })
    return response
  }
}
