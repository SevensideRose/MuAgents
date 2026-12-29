import { useEffect, useState } from 'react'
import type { ApprovalRequest, Session } from '../../shared/domain.ts'
import type { BudgetView, SessionSnapshot } from '../../shared/http.ts'
import { budgetActions, canEndVerification, mayDecide, type TaskView, type Round } from './conversation-model.ts'
import type { Client } from './setup.ts'
import { CommandInfo } from './TaskRecord.tsx'
import { Dialog, Icon } from './ui.tsx'
import { ImageEditor } from './Workspace.tsx'

export type Action = (request: () => Promise<unknown>) => Promise<boolean>
type Controls = { api: Client, act: Action, busy: boolean }
type Bound = Controls & { session: Session }

// 每个按钮只操作当前卡片的确切版本。服务端仍会检查时钟和命令绑定。
function Approval({ api, act, busy, session, task, card }: Bound & { task:TaskView, card:ApprovalRequest }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0,Date.parse(card.expiresAt) - Date.now()) + 1)
    return () => clearTimeout(timer)
  }, [card.expiresAt])
  const valid = mayDecide(session, task, card, now)
  function decide(action:'grant'|'deny') {
    if (mayDecide(session, task, card, Date.now()))
      void act(() => api.decideApproval(session.id, card, action))
    else setNow(Date.now())
  }
  return <section className="prompt-card" aria-label="联网申请">
    <h3><Icon name="shield"/>申请单次联网</h3>
    <div><bdi>{task.binding?.name ?? (task.parentId ? '协作成员' : '主 Agent')}</bdi> · {task.goal}</div>
    <small>任务 <code>{task.id}</code> · 工作区 <code>{card.workspaceId}</code></small>
    <small>容器镜像 <code>{session.imageRef}</code></small>
    <CommandInfo card={card}/>
    <p>批准后，这条命令及其子进程可访问外部网络，可能向外发送项目数据。权限仅限本次，后续命令仍默认离线。</p>
    {valid ? <div className="actions">
      <button type="button" className="outline" disabled={busy} onClick={() => decide('deny')}>拒绝</button>
      <button type="button" className="primary" disabled={busy} onClick={() => decide('grant')}>
        <Icon name="check" size={16}/>仅批准本次
      </button>
    </div> : <small>申请已到期或状态已变化，请等待最新记录。</small>}
  </section>
}

export function RoundActions({ api, act, busy, snapshot, round, refresh }: Controls & {
  snapshot: SessionSnapshot, round:Round, refresh:()=>Promise<void>
}) {
  const { session } = snapshot
  const tasks = [round.root,...round.members.map(m=>m.task)]
  const blocked = tasks.filter(task => task.state === 'blocked')
  const [end, setEnd] = useState<TaskView>()
  if (session.state !== 'active' || session.activeRootId !== round.root.id ||
      round.root.state === 'cancelling' || round.root.budget?.mode === 'closing') return null
  return <>
    {round.approvals.filter(card => card.state === 'pending').map(card => {
      const owner = tasks.find(t=>t.id === card.taskId)
      return owner && <Approval api={api} key={card.id} busy={busy} act={act} session={session} task={owner} card={card}/>
    })}
    {!!blocked.length && <section className="prompt-card">
      <h3><Icon name="terminal"/>命令环境受阻</h3>
      <p>请检查本机 Docker Linux 引擎、镜像与写入权限。恢复后手动重试，联网需重新批准。</p>
      <fieldset disabled={busy}>
        <ImageEditor api={api} snapshot={snapshot} saved={() => void refresh()}/>
      </fieldset>
      {blocked.map(task => <div key={task.id} className="blocked-entry">
        <strong>{task.binding?.name ?? '任务'} · {task.goal}</strong>
        <p>{task.error?.message}</p>
        <div className="actions wrap">
          {canEndVerification(session,task) &&
            <button type="button" className="outline" disabled={busy} onClick={() => setEnd(task)}>结束验证</button>}
          {task.error?.retryable &&
            <button type="button" className="primary" disabled={busy}
              onClick={() => void act(() => api.retryTask(session.id,task))}><Icon name="refresh"/>重试</button>}
        </div>
      </div>)}
    </section>}
    {end && <Dialog title="结束受阻的验证" close={() => setEnd(undefined)}>
      <p>将保留受阻记录。若任务可提交审阅，本版本会标明未通过全部验证，后续仍需单独确认风险。</p>
      <div className="actions">
        <button className="outline" onClick={() => setEnd(undefined)}>继续等待</button>
        <button className="primary" disabled={busy || end.version !== round.root.version ||
          !canEndVerification(session,round.root)} onClick={() => {
          setEnd(undefined)
          void act(() => api.endVerification(session.id,end))
        }}>确认结束验证</button>
      </div>
    </Dialog>}
  </>
}

export function BudgetPanel({ api, act, busy, session, root, current }: Bound & {
  root: TaskView, current: BudgetView | null
}) {
  const { budget } = root
  const actions = budgetActions(session,root,current)
  const [decision, setDecision] = useState<{ action:'add'|'finish', version:number }>()
  if (!budget) return null
  const available = decision && decision.version === budget.version && actions.includes(decision.action)
  return <section className="budget-panel" aria-label="本轮模型调用额度">
    <div className="row wrap">
      <span>已用 <strong>{budget.used}</strong> / {budget.limit} 次</span>
      <span>常规剩余 {budget.regularRemaining} · 收尾 {budget.reserveRemaining}</span>
      {!!actions.length && <div className="actions">
        {actions.includes('finish') && <button type="button" className="outline" disabled={busy}
          onClick={() => setDecision({ action:'finish', version:budget.version })}>结束本轮</button>}
        {actions.includes('add') && <button type="button" className="soft" disabled={busy}
          onClick={() => setDecision({ action:'add', version:budget.version })}><Icon name="plus" size={14}/>追加 16 次</button>}
      </div>}
    </div>
    {actions.includes('finish') && <small className="uncertain">有任务正在等待额度。追加后可继续，结束本轮会停止开发并尝试汇总。</small>}
    {decision && <Dialog title={decision.action === 'add' ? '追加 16 次模型调用' : '结束本轮工作'} close={() => setDecision(undefined)}>
      {!available ? <p>额度或任务状态已变化，请返回后重新核对。</p> : decision.action === 'add'
        ? <><p>本轮上限将从 {budget.limit} 次提高到 {budget.limit + 16} 次。主 Agent 和成员共享额度，等待中的任务可继续。更多模型调用可能产生费用，具体费用以服务商记录为准。</p>
          {session.state === 'reviewing' && <p className="notice">追加不会修改当前版本。需要修订时，请另行提交意见。</p>}</>
        : <p>未完成的成员任务将终止，待决授权将撤销。主 Agent 可能使用收尾额度汇总进展。本轮会标为未完成，不会写回原项目。若不希望再调用模型，请返回并选择停止。</p>}
      <div className="actions">
        <button className="outline" onClick={() => setDecision(undefined)}>返回</button>
        <button className="primary" disabled={busy || !available} onClick={() => {
          setDecision(undefined)
          void act(() => api.changeBudget(session.id,root.id,decision.version,decision.action))
        }}>{decision.action === 'add' ? '确认追加' : '确认结束'}</button>
      </div>
    </Dialog>}
  </section>
}
