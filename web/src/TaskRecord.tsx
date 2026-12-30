import { useRef, useState, type ReactNode } from 'react'
import type { ApprovalRequest, ApprovalState, TaskOutput } from '../../shared/domain.ts'
import type { CallPhase } from '../../shared/events.ts'
import { commandText, taskLabel, usage, type TaskView } from './conversation-model.ts'
import { errorText, SetupError, type Client } from './setup.ts'
import { Icon } from './ui.tsx'

export function UsageInfo({ tasks }: { tasks: TaskView[] }) {
  const u = usage(tasks)
  const count = (n:number|null) => n === null ? '—' : n.toLocaleString('zh-CN')
  return <div className="usage">
    <small>Token · 输入 {count(u.input)}　输出 {count(u.output)}</small>
    <small>缓存读取 {count(u.cacheRead)}　写入 {count(u.cacheWrite)}</small>
    {u.calls > u.knownCalls && <small className="uncertain">
      {u.calls - u.knownCalls} 次调用尚无用量，仅统计已知值
    </small>}
  </div>
}

const approvalLabels: Record<ApprovalState,string> = {
  pending:'待批准', granted:'已批准，待核销', consumed:'已核销', denied:'已拒绝', expired:'已过期', revoked:'已撤销',
}

export function CommandInfo({ card }: { card:ApprovalRequest }) {
  return <div className="command-info">
    <small>申请用途</small>
    <div className="public-text">{card.reason}</div>
    <small>命令参数 argv</small>
    <pre dir="ltr">{commandText(card.command.argv)}</pre>
    <small>工作目录 <code>{commandText(card.command.cwd)}</code>　超时 {card.command.timeoutMs} ms</small>
    <small>有效期至 {new Date(card.expiresAt).toLocaleString('zh-CN')}</small>
  </div>
}

export function TaskBadge({ task }: { task:TaskView }) {
  const tone = ['failed','interrupted','blocked','waiting_approval','waiting_budget','recovery'].includes(task.state)
    ? 'attention' : task.state === 'succeeded' && (!task.parentId || task.integration?.action === 'accept')
      ? 'positive' : ''
  return <span className={'badge ' + tone}>{taskLabel(task)}</span>
}

// 只在用户展开后读取单项记录，刷新、切换任务和折叠不触发请求。
function LoadRecord<T>({ label, read, children }: {
  label:string, read:()=>Promise<T>, children:(value:T)=>ReactNode
}) {
  const [value, setValue] = useState<T>()
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const lock = useRef(false)
  async function toggle() {
    if (lock.current) return
    setOpen(!open)
    if (open || value) return
    lock.current = true
    setError('')
    try { setValue(await read()) }
    catch (err) { setError(errorText(err)) }
    finally { lock.current = false }
  }
  const loading = open && !value && !error
  return <div className="read-record">
    <button className="quiet" type="button" aria-expanded={open} disabled={loading} onClick={() => void toggle()}>
      <Icon name="chevron" size={14}/>{loading ? '正在读取…' : label}
    </button>
    {open && (error ? <p className="error" role="alert">{error}</p> : value && children(value))}
  </div>
}

function evidenceText(value: string) {
  try { return JSON.stringify(JSON.parse(value),null,2) }
  catch { return value }
}

export function EvidenceRecord({ api, task, id, label = '查看证据' }: {
  api: Client, task: TaskView, id:string, label?:string
}) {
  return <LoadRecord label={label} read={async () => {
    const item = await api.getEvidence(task.sessionId,id)
    if (item.id !== id || item.taskId !== task.id) throw new SetupError('NOT_FOUND')
    return item
  }}>
    {item => <div>
      <small>{item.summary} · {item.truncated ? '输出已截断' : '输出未截断'}</small>
      <code>{item.id}</code>
      <pre>{evidenceText(item.text)}</pre>
    </div>}
  </LoadRecord>
}

function Patch({ api, task }: { api:Client, task:TaskView }) {
  const action = { add:'新增', modify:'修改', delete:'删除' }
  return <LoadRecord label="查看文件差异" read={async () => {
    const detail = await api.getTask(task.sessionId,task.id)
    if (detail.task.id !== task.id || detail.task.sessionId !== task.sessionId ||
        detail.task.result?.patchId !== task.result?.patchId) throw new SetupError('TASK_STALE')
    return detail.diff
  }}>
    {diff => diff.length ? diff.map(file => <div className="patch" key={file.fileId}>
      <div>{action[file.op]}　<code>{file.path}</code>{file.binary && ' · 二进制'}</div>
      {file.before && <small>变更前 <code>{file.before}</code></small>}
      {file.after && <small>变更后 <code>{file.after}</code></small>}
    </div>) : <small>没有文件差异</small>}
  </LoadRecord>
}

export function OutputText({ value }: { value: Pick<TaskOutput,'text'|'state'> }) {
  return <div className="public-text" dir="auto">{value.text}
    {value.state === 'streaming' && <span className="typing" aria-label="正在输出"/>}
    {value.state === 'interrupted' && <small className="uncertain">输出中断，已保留收到的片段</small>}
  </div>
}

const phaseLabels: Record<CallPhase, string> = {
  waiting: '等待模型响应', thinking: '正在思考', responding: '正在输出回复', calling_tool: '正在生成工具参数',
}

export function TaskRecord({ api, task, outputs, approvals }: {
  api:Client, task:TaskView, outputs:TaskOutput[], approvals:ApprovalRequest[]
}) {
  const { binding, integration, result, tools, excluded } = task
  const activity = task.state === 'running' ? task.activity : undefined
  const phase = activity && phaseLabels[activity.phase] + (activity.toolName ? ' · ' + activity.toolName : '')
  const member = task.parentId !== null
  const evidence = new Set(tools.map(t=>t.evidenceId))
  return <details className={'task-record' + (member ? ' member' : '')}>
    <summary>
      <span className="record-icon"><Icon name={member ? 'bot' : 'terminal'} size={17}/></span>
      <span className="fill">
        <strong>{member ? binding?.name ?? '成员' : '主任务记录'}</strong>
        {member && <small>{task.goal}</small>}
        <small>{binding ? binding.modelId + ' · ' : ''}{tools.length} 个工具请求 · {task.callCount} 次调用</small>
        {phase && <small className="call-phase" role="status">{phase}</small>}
      </span>
      <TaskBadge task={task}/><Icon name="chevron" size={15}/>
    </summary>
    <div className="record-body">
      <div>
        {binding && <>
          <strong>{binding.name} · {binding.provider} / {binding.modelId}</strong>
          <small>模型 <code>{binding.modelProfileId}</code> v{binding.modelProfileVersion}</small>
          <code>{binding.baseUrl}</code>
        </>}
        <small>Agent <code>{task.agentId}</code> · 团队 v{task.teamVersion}</small>
        <small>任务 <code>{task.id}</code></small>
        {activity && <small className="call-phase">{phase} · 调用 <code>{activity.callId}</code></small>}
        {task.replacesId && <small>接替任务 <code>{task.replacesId}</code></small>}
      </div>
      <UsageInfo tasks={[task]}/>
      {!!task.criteria.length && <div><h3>验收条件</h3>
        {task.criteria.map((text,i) => <p key={i}>{text}</p>)}
      </div>}
      {outputs.map(({callId,...output}) => <div key={callId}>
        <small>成员输出 · <code>{callId}</code></small>
        <OutputText value={output}/>
      </div>)}
      {member && result?.summary && outputs.at(-1)?.text !== result.summary &&
        <div><small>结果摘要</small><div className="public-text">{result.summary}</div></div>}
      {integration && <p>{taskLabel(task)} · {integration.reason}</p>}
      {member && task.error && <p className="error">{task.error.message} · {task.error.code}</p>}
      {member && result?.outstanding.map((goal,i)=><p key={i}>未完成 · {goal}</p>)}
      {result?.patchId && <Patch api={api} task={task} key={result.patchId}/>}
      {!!tools.length && <div>
        <h3>工具记录</h3>
        {tools.map(tool => <div className="tool-event" key={tool.toolCallId}>
          <div><code>{tool.name}</code>{' '}<span className={tool.status === 'completed' ? '' : 'uncertain'}>
            {tool.status === 'running' ? '执行中' : tool.summary}
          </span></div>
          {tool.evidenceId && <EvidenceRecord api={api} task={task} id={tool.evidenceId}/>}
        </div>)}
      </div>}
      {result?.evidenceIds.filter(id=>!evidence.has(id)).map(id =>
        <EvidenceRecord key={id} api={api} task={task} id={id} label={'交付证据 ' + id.slice(0,8)}/>)}
      {approvals.filter(card => card.taskId === task.id).map(card =>
        <LoadRecord key={card.id + card.version} label={'联网申请 · ' + approvalLabels[card.state]} read={async () => {
          const detail = await api.getApproval(task.sessionId,card.id)
          if (detail.taskId !== task.id || detail.id !== card.id || detail.sessionId !== task.sessionId ||
              detail.bindingHash !== card.bindingHash) throw new SetupError('APPROVAL_STALE')
          return detail
        }}>
          {detail => <div>
            <strong>{approvalLabels[detail.state]}</strong>
            <CommandInfo card={detail}/>
          </div>}
        </LoadRecord>)}
      {task.reductions.map(item => <details key={item.callId}>
        <summary>上下文缩减 · {item.callId.slice(0,8)}<Icon name="chevron" size={14}/></summary>
        <p>{item.reason}</p>
        <small>调用 <code>{item.callId}</code></small>
        {item.removedMessageIds.map(id => <small key={id}>移除消息 <code>{id}</code></small>)}
        {item.truncatedEvidenceIds.map(id => <small key={id}>截断证据 <code>{id}</code></small>)}
      </details>)}
      {excluded && <details>
        <summary>本轮排除清单 · {excluded.length} 项<Icon name="chevron" size={14}/></summary>
        <ul className="exclusions">
          {excluded.map(item => <li key={item.path}><code>{item.path}</code><span>{item.reason}</span></li>)}
        </ul>
      </details>}
    </div>
  </details>
}
