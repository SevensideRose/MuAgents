import { useLayoutEffect, useRef, useState } from 'react'
import type { PublicModel } from '../../shared/domain.ts'
import type { SessionSnapshot } from '../../shared/http.ts'
import { errorText, type Client } from './setup.ts'
import { Dialog, Diagram, Icon } from './ui.tsx'
import { useLiveSession } from './live.ts'
import { answerVerification, canStop, rounds, showSummary, type Round } from './conversation-model.ts'
import { EvidenceRecord, OutputText, TaskBadge, TaskRecord, UsageInfo } from './TaskRecord.tsx'
import { BudgetPanel, RoundActions, type Action } from './RoundActions.tsx'
import { ReviewEntry } from './ReviewEntry.tsx'
import { reviewIdentity } from './review-controls.ts'
import './conversation.css'

type Props = {
  api:Client, initial:SessionSnapshot, models:PublicModel[], configure:(value:SessionSnapshot)=>void,
  busy:boolean, text:string, edit:(value:string)=>void
}

const connection = { connecting:'连接中', online:'实时同步', reconnecting:'重连中', offline:'已离线' }

function Transcript({ api, round, number, active, repeat, act, busy, refresh, path }: {
  api:Client, round:Round, number:number, active:boolean, repeat:(()=>void)|undefined, act:Action, busy:boolean
  refresh:()=>Promise<void>, path:string
}) {
  const { root, members, messages, approvals, changes } = round
  const { result, budget } = root
  const unfinished = root.state === 'interrupted'
  return <article className="chat-turn">
    <div className="row turn-heading">
      <strong>第 {number} 轮</strong>
      <small>{new Date(root.createdAt).toLocaleString('zh-CN')}</small>
      <span className="spacer"/><TaskBadge task={root}/>
    </div>
    {messages.map(message => message.author === 'user'
      ? <div key={message.id} className="user-message" aria-label="我的消息">
          <OutputText value={message}/>
        </div>
      : <div key={message.id} className="model-message">
          <h3><Icon name="bot" size={18}/>{root.binding?.name ?? '主 Agent'}
            {message.callId && <small title={message.callId}>调用 {message.callId.slice(0,8)}</small>}</h3>
          <OutputText value={message}/>
        </div>)}
    <section className="task-list">
      <TaskRecord api={api} task={root} outputs={[]} approvals={approvals}/>
      {members.map(({task,outputs}) => <TaskRecord key={task.id} api={api} task={task}
        outputs={outputs} approvals={approvals}/>)}
    </section>
    {result && showSummary(result,messages) &&
      <div className="model-message"><h3><Icon name="bot"/>结果摘要</h3>
        <div className="public-text">{result.summary}</div>
      </div>}
    {result?.remedies?.map(item => <div key={item.failedTaskId} className="remedy">
      <h3>主 Agent 补做</h3>
      <small>原任务 <code>{item.failedTaskId}</code></small>
      <div className="public-text">{item.explanation}</div>
      {item.evidenceIds.map(id=><EvidenceRecord key={id} api={api} task={root} id={id} label={'补做证据 ' + id.slice(0,8)}/>)}
    </div>)}
    {result && !!result.outstanding.length && <div className="warning">
      <strong>未完成的工作</strong>
      {result.outstanding.map((goal,i)=><div className="public-text" key={i}>{goal}</div>)}
    </div>}
    {root.error && root.state !== 'blocked' && !changes.some(c=>c.reviewHash && c.error &&
      c.error.code===root.error?.code && c.error.requestId===root.error.requestId) && <div className="error" role="alert">
      {root.error.message} · <code>{root.error.code}</code>
      {root.error.details?.paths?.map(path=><code key={path}>{path}</code>)}
    </div>}
    {unfinished && <div className="row wrap warning">
      <span>服务曾中断。重新发送会按磁盘现状启动新一轮。</span>
      {repeat && <button type="button" className="outline" disabled={busy} onClick={repeat}>填回原需求</button>}
    </div>}
    {changes.filter(c=>c.reviewHash).map(change =>
      <ReviewEntry api={api} key={reviewIdentity(change)} change={change} round={round} path={path}
        busy={busy || !active} act={act} refresh={refresh}/>)}
    <div className="turn-usage">
      {root.state === 'succeeded' && !changes.some(c=>c.state==='applied') &&
        <small>最近一次验证 · {answerVerification(root.tools)}</small>}
      {!active && budget && <small>本轮调用 {budget.used} / {budget.limit} 次</small>}
      <UsageInfo tasks={[root,...members.map(m=>m.task)]}/>
    </div>
  </article>
}

export function Conversation({api, initial, models, configure, text, edit, busy}:Props) {
  const {snapshot,budget,refresh,status,error} = useLiveSession(api,initial)
  const {session,project,team} = snapshot
  const [issue,setIssue] = useState('')
  const [sending,setSending] = useState(false)
  const [discard,setDiscard] = useState<string>()
  const lock = useRef(false)
  const log = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const follow = useRef(true)
  const history = rounds(snapshot)
  const current = history.find(r=>r.root.id === session.activeRootId)
  const agents = [team.main,...team.members].map(agent => ({
    agent, model:models.find(m=>m.id===agent.modelProfileId && m.version===agent.modelProfileVersion && m.state==='ready')
  }))
  const idle = session.state === 'idle'
  const missingModel = idle && agents.some(row=>!row.model)
  const pending = busy || sending
  const blocked = pending || status !== 'online'
  const maySend = idle && !!text.trim() && !blocked && !missingModel
  const latest = () => {
    follow.current = true
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }
  useLayoutEffect(() => {
    if (follow.current) latest()
  },[snapshot,issue])
  const act:Action = async request => {
    if (lock.current || busy) return false
    lock.current = true
    setIssue('')
    setSending(true)
    try {
      await request()
      return true
    } catch (err) {
      setIssue(errorText(err))
      return false
    } finally {
      // 即使没有收到回执，也只读回服务端状态，不能因此重发命令或决定。
      try { await refresh() }
      finally { setSending(false); lock.current=false }
    }
  }
  async function send() {
    if (!maySend) return
    latest()
    if (await act(()=>api.sendMessage(session.id,text))) edit('')
  }
  const stop = (id:string) => {
    setDiscard(undefined)
    void act(()=>api.cancelTask(session.id,id))
  }
  const currentTask = current?.root
  const activeLabel = session.state==='reviewing' ? '待审阅，请先处理本轮变更' :
    session.state==='recovery' ? '等待核对写回记录' : session.state==='applying' ? '正在写回' :
    currentTask?.state==='cancelling' ? '停止中，正在确认资源已清理' : '本轮尚未结束'
  return <>
    <div className="row chat-heading">
      <div className="fill">
        <h1>{session.title}</h1>
        <div className="project-line"><Icon name="folder" size={15}/><code>{project.canonicalPath}</code></div>
      </div>
      <button className="outline" type="button" disabled={pending} onClick={()=>configure(snapshot)}>
        <Icon name="sliders"/>团队与镜像
      </button>
    </div>
    <details className="receivers">
      <summary>
        <Icon name="shield" size={16}/>数据接收方 · {agents.length} 个 Agent
        <span>团队 v{session.teamVersion}</span><Icon name="chevron" size={14}/>
      </summary>
      <p>发送任务时，所选服务可能收到你的指令、相关源码和工具输出。项目命令默认离线。</p>
      {agents.map(({agent,model})=><div className="recipient" key={agent.id}>
        <strong>{agent.kind==='main'?'主 Agent':'成员'} · {agent.name}</strong>
        {model ? <><span>{model.provider} / {model.modelId}</span><code>{model.baseUrl}</code></>
          : <small>绑定不可用，请打开团队设置重新选择。</small>}
      </div>)}
      {currentTask && currentTask.teamVersion!==session.teamVersion &&
        <p>本轮仍使用团队 v{currentTask.teamVersion}，实际接收方见各任务记录。</p>}
    </details>
    <section className="chat-surface card" aria-label="主对话">
      <div className="transcript" ref={log} onScroll={event => {
        const el = event.currentTarget
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      }} tabIndex={0} aria-label="对话记录">
        {!history.length && <div className="welcome">
          <Diagram/>
          <h2>想对这个项目做些什么？</h2>
          <p>向主 Agent 描述目标和验收条件。文件修改在独立副本内进行，交付前由你审阅。</p>
        </div>}
        {history.map((round,index)=><Transcript key={round.root.id} api={api} act={act} busy={blocked}
          round={round} number={index+1} active={round===current} refresh={refresh} path={project.canonicalPath}
          repeat={idle && !text ? () => { edit(round.root.goal); composer.current?.focus() } : undefined}/>)}
        {current && <RoundActions api={api} snapshot={snapshot} act={act} busy={blocked}
          round={current} refresh={refresh}/>}
      </div>
      <div className="chat-dock">
        {currentTask && <BudgetPanel key={currentTask.id} api={api} act={act} busy={blocked} session={session}
          root={currentTask} current={budget}/>}
        {(issue || error) && <div className="row error" role="alert">{issue || error}
          <button type="button" className="quiet" disabled={pending} onClick={() => { setIssue(''); void refresh() }}>
            <Icon name="refresh"/>刷新
          </button></div>}
        {missingModel && <p className="warning">部分模型已变化或不可用，请在团队设置中重新选择。</p>}
        <form onSubmit={e => { e.preventDefault(); void send() }} className="composer">
          {idle && <textarea aria-label="发送给主 Agent" ref={composer} placeholder="描述你的任务，或继续追问…"
            rows={3} value={text} disabled={pending} onChange={e => edit(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send()
              }
            }}/>}
          <div className="row">
            <div className="fill">
              <small className={'connection ' + status} role="status">{connection[status]}</small>
              {idle ? <small className="key-hint">Ctrl / ⌘ + Enter 发送</small>
                : <button type="button" className="quiet to-bottom" onClick={latest}>{activeLabel}<Icon name="chevron" size={14}/></button>}
            </div>
            {idle && <button type="submit" className="primary" disabled={!maySend}>
              发送<Icon name="send" size={17}/></button>}
            {currentTask && canStop(session,currentTask) &&
              <button type="button" className="outline danger" disabled={pending}
                onClick={() => session.state==='reviewing' ? setDiscard(currentTask.id) : stop(currentTask.id)}>
                <Icon name="stop" size={16}/>{currentTask.state==='cancelling'?'重试清理':'停止本轮'}</button>}
          </div>
        </form>
      </div>
    </section>
    {discard && <Dialog title="放弃待审版本" close={()=>setDiscard(undefined)}>
      <p>停止会放弃本轮待审变更，保留历史记录，不会写入原项目。</p>
      <div className="actions">
        <button className="outline" onClick={()=>setDiscard(undefined)}>返回</button>
        <button className="outline danger" disabled={pending || currentTask?.id!==discard ||
          session.state!=='reviewing'} onClick={()=>stop(discard)}>确认放弃</button>
      </div>
    </Dialog>}
  </>
}
