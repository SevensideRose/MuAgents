import type { ApprovalRequest, ChangeSet, Message, Session, Task, TaskOutput, TaskState, Usage } from '../../shared/domain.ts'
import type { BudgetView, SessionSnapshot } from '../../shared/http.ts'

export type TaskView = SessionSnapshot['tasks'][number]
type Timeline = Pick<SessionSnapshot, 'tasks' | 'messages' | 'outputs' | 'approvals' | 'changes'>
export interface Round {
  root: TaskView
  messages: Message[]
  members: { task: TaskView; outputs: TaskOutput[] }[]
  approvals: ApprovalRequest[]
  changes: ChangeSet[]
}

// 只投影已归并的会话快照。展开与折叠不缓存流片段，也不重放动作。
export function rounds(view: Timeline) {
  const byRoot = new Map<string, Round>()
  const byTask = new Map<string, Round>()
  const streams = new Map<string, TaskOutput[]>()
  for (const root of view.tasks) {
    if (root.parentId !== null) continue
    const round: Round = { root, messages:[], members:[], approvals:[], changes:[] }
    byRoot.set(root.id,round)
    byTask.set(root.id,round)
  }
  for (const task of view.tasks) {
    if (!task.parentId) continue
    const round = byRoot.get(task.rootId)
    if (!round) continue
    const outputs: TaskOutput[] = []
    round.members.push({task, outputs})
    byTask.set(task.id,round)
    streams.set(task.id,outputs)
  }
  for (const row of view.messages) byRoot.get(row.rootId)?.messages.push(row)
  for (const row of view.outputs) streams.get(row.taskId)?.push(row)
  for (const row of view.approvals) byTask.get(row.taskId)?.approvals.push(row)
  for (const row of view.changes) byRoot.get(row.rootId)?.changes.push(row)
  return [...byRoot.values()]
}

const states: Record<TaskState,string> = {
  queued:'排队中', running:'执行中', waiting_children:'等待成员', waiting_approval:'等待联网审批',
  waiting_budget:'等待额度', blocked:'环境受阻', cancelling:'停止中', cancelled:'已取消', interrupted:'已中断',
  reviewing:'待审阅', applying:'写回中', recovery:'待核对', succeeded:'已完成', failed:'失败',
}

export function taskLabel(task: TaskView) {
  if (task.state === 'succeeded' && task.parentId) {
    return !task.integration ? '候选' : task.integration.action === 'accept' ? '已采纳' : '已退回'
  }
  if (task.budget?.mode === 'closing' && ['waiting_children','waiting_budget','running'].includes(task.state))
    return '收尾中'
  return states[task.state]
}

export function usage(tasks: readonly Pick<Task,'callCount'|'usage'>[]) {
  const total: Omit<Usage, 'totalCalls'> & { calls:number } = {
    input:null, output:null, cacheRead:null, cacheWrite:null, knownCalls:0, calls:0,
  }
  for (const task of tasks) {
    total.knownCalls += task.usage.knownCalls
    total.calls += task.callCount
    for (const key of ['input','output','cacheRead','cacheWrite'] as const) {
      const value = task.usage[key]
      if (value !== null) total[key] = (total[key] ?? 0) + value
    }
  }
  return total
}

// JSON 保留每个参数的边界，方向控制符、零宽空格等也必须可见。
export function commandText(argv: string[] | string) {
  return JSON.stringify(argv,null,2).replace(/[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4,'0'))
}

export function mayDecide(session: Session, task: Task, card: ApprovalRequest, now: number) {
  return session.state === 'active' && session.activeRootId === task.rootId && task.sessionId === session.id &&
    task.state === 'waiting_approval' && card.taskId === task.id && card.sessionId === session.id &&
    card.state === 'pending' && Date.parse(card.expiresAt) > now
}

export function budgetActions(session: Session, root: Task, current: BudgetView | null) {
  const { budget } = root
  if (!current || !budget || !['active','reviewing'].includes(session.state) ||
      session.activeRootId !== root.id || root.sessionId !== session.id || root.state === 'cancelling' ||
      budget.version !== current.budget.version || budget.mode !== 'open' || current.budget.mode !== 'open') return []
  return current.actions.filter(action => action === 'add' || session.state === 'active' && !budget.regularRemaining &&
    (root.state === 'waiting_budget' || root.state === 'waiting_children'))
}

function currentRoot(session: Session, task: Task) {
  return session.activeRootId === task.id && session.id === task.sessionId && task.id === task.rootId
}

export function canStop(session: Session, root: Task) {
  return currentRoot(session,root) && (session.state === 'reviewing' && root.state === 'reviewing' ||
    session.state === 'active' && (root.state !== 'cancelling' || root.error?.code === 'SANDBOX_CLEANUP'))
}

export function canEndVerification(session: Session, task: TaskView) {
  return currentRoot(session,task) && session.state === 'active' && task.state === 'blocked' &&
    task.error?.retryable === true && task.tools.some(tool => tool.name === 'verify' && tool.status === 'running')
}

export function showSummary(result: Task['result'], rows: Message[]) {
  const last = rows.at(-1)
  return !!result?.summary && (last?.author !== 'main' || last.state !== 'complete' || last.text !== result.summary)
}

// 无文件差异时没有待审卡片。verify 只有实际测试通过时才会以 completed 结束。
export function answerVerification(tools: TaskView['tools']) {
  const last = tools.findLast(tool => tool.name === 'verify')
  if (!last || last.status === 'VERIFICATION_NOT_RUN') return '未执行'
  if (last.status === 'completed') return '通过'
  return last.status === 'VERIFICATION_FAILED' ? '失败' : '受阻'
}
