import { randomUUID } from 'node:crypto'
import { Op, type Result } from '../../shared/domain.ts'
import type { createProfiles } from '../models/profiles.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import { consume } from './consume.ts'
import { packContext } from './context.ts'
import { children, unfinished } from './delegate.ts'
import { Progress } from './progress.ts'
import { reserveIn } from './reservation.ts'

type Profiles = ReturnType<typeof createProfiles>

function records(db: Journal, op: Op) {
  const { sessionId, rootId } = op
  const session = db.get('session', sessionId, sessionId)
  const task = db.get('task', sessionId, rootId)
  const tasks = children(db, op)
  if (op.taskId !== rootId || session?.activeRootId !== rootId || session.state !== 'active' ||
      task?.rootId !== rootId || task.state !== 'running' || task.epoch !== op.epoch ||
      task.budget?.mode !== 'closing' || tasks.some(t => !['succeeded','failed','cancelled','interrupted'].includes(t.state)))
    throw failure(409, 'TASK_STALE')

  const outstanding = [task.goal, ...unfinished(db, op)]
  const members = tasks.map(child => {
    const { id, goal, state, reason, error, result } = child
    const decision = db.integrationDecision(sessionId, rootId, id)?.action
    const status = state === 'succeeded'
      ? decision === 'accept' ? '已采纳' : decision ? '已退回' : '候选未处理'
      : state === 'failed' ? '失败' : state === 'cancelled' ? '已取消' : '已中断'
    if (state === 'succeeded' && !decision) outstanding.push(goal)
    return { id, goal, status, reason: error?.code ?? reason, summary: result?.summary }
  })
  // 只复用主任务已公开的工具摘要和证据标识，不把文件、命令日志或成员私有历史重新发送。
  const evidenceIds = db.evidenceIds(sessionId, rootId)
  const known = new Set(evidenceIds)
  const tools = db.toolSummaries(sessionId, rootId).map(({ name, status, summary, evidenceId }) => ({
    name, status, summary, evidenceId: evidenceId && known.has(evidenceId) ? evidenceId : null,
  }))
  const completed = tools.filter(t => t.status === 'completed').length
  const summary = [
    '系统摘要 · 常规调用额度已用尽，用户选择结束本轮。工作未完成，未写回原项目。',
    '主任务已完成 ' + completed + ' 次工具操作，共记录 ' + tools.length + ' 次。',
    ...members.map(m => m.goal + '（' + m.status + (m.reason ? '，' + m.reason : '') + '）'),
  ].join('\n')
  const result: Result = { summary, outstanding, evidenceIds, patchId: null }
  return { task, members, tools, result }
}

// 用户明确结束的轮次始终失败。收尾仅补充说明，不能借模型请求执行工具或决定交付状态。
export async function summarize(db: Journal, profiles: Profiles, input: Op, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted()
  const op = Op.parse(input)
  const { task, members, tools, result } = records(db, op)
  const fallback = (reason: string) => ({ ...result, summary: result.summary + '\n' + reason })
  if (!task.budget?.reserveRemaining) return fallback('收尾额度已用尽。')
  // 允许用户在执行中编辑下一轮团队。收尾绑定的是本轮快照。
  const team = db.getTeam(op.sessionId, task.teamVersion)
  const agent = team?.main
  const model = agent && db.getModel(agent.modelProfileId, agent.modelProfileVersion)
  if (!agent || agent.id !== task.agentId || model?.state !== 'ready') return fallback('主模型不可用，未请求补充说明。')
  const redact = profiles.redactor(team ? [team.main, ...team.members] : [agent], false)
  const promptAgent = { ...agent, name: redact(agent.name), role: agent.role ? redact(agent.role) : null,
    instructions: agent.instructions ? redact(agent.instructions) : null }
  const promptTask = { ...task, goal: redact(task.goal), criteria: task.criteria.map(item => redact(item)) }
  const callId = randomUUID()
  const progress = new Progress(db, redact)
  try {
    const { context, reduction } = packContext({
      agent: promptAgent, task: promptTask, model, callId, tools: [],
      constraints: [
        '用户已结束本轮。仅用纯文本总结已完成和未完成的工作及失败原因，禁止调用任何工具。',
        '候选不等于已采纳，工具执行完毕不代表验证通过。本轮未交付，未写回原项目。',
        JSON.stringify({ outstanding: result.outstanding, tools }),
      ],
      refs: members.map(({ id, ...item }) => ({
        kind: 'task', id, sessionId: op.sessionId, rootId: op.rootId, text: JSON.stringify(item),
      })),
    })
    if (reduction) await progress.reduced(op, reduction)
    await db.write(tx => {
      signal.throwIfAborted()
      reserveIn(tx, op, callId, true)
    })
    const stream = profiles.stream(model.id, model.version, context, [], signal, callId)
    const response = await consume(db, progress, op, callId, stream, true)
    signal.throwIfAborted()
    if (response.error) return fallback('主模型收尾失败（' + response.error.code + '）。')
    if (response.requests.length) return fallback('收尾时收到工具请求，已拒绝执行。')
    if (!response.answer.trim()) return fallback('主模型未返回收尾说明。')
    return { ...result, summary: result.summary + '\n主模型补充说明\n' + response.answer }
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof Error && 'code' in cause) {
      if (cause.code === 'CONTEXT_LIMIT') return fallback('收尾内容超出模型上下文窗口。')
      if (cause.code === 'BUDGET_LIMIT') return fallback('收尾额度已用尽。')
      if (cause.code === 'MODEL_INTERRUPTED') return fallback('主模型收尾响应中断。')
      if (cause.code === 'MODEL_UNAVAILABLE') return fallback('主模型不可用。')
    }
    throw cause
  }
}
