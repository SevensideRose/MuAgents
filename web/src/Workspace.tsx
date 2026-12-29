import { useState, type ReactNode } from 'react'
import type { PublicModel, Session } from '../../shared/domain.ts'
import { ToolName, memberTools } from '../../shared/tools.ts'
import { agentDraft, buildSession, canChangeImage, errorText, modelFor, roundHistory, SetupError, teamInput,
  validImageRef, type AgentDraft, type Client, type Inspection, type SessionDraft, type SetupSession } from './setup.ts'
import { Diagram, Dialog, Icon, type IconName } from './ui.tsx'

export const statuses = {
  idle: '空闲', active: '执行中', reviewing: '待审阅', applying: '写回中', recovery: '待核对',
}

export function newSession(snapshot?: SetupSession): SessionDraft {
  return {
    title: snapshot?.session.title ?? '',
    path: snapshot?.project.canonicalPath ?? '',
    project: undefined,
    imageRef: snapshot?.session.imageRef ?? '',
    agents: [agentDraft('main', snapshot?.team.main),
      ...snapshot?.team.members.map(m => agentDraft('member', m)) ?? []],
  }
}

function Section({ title, icon, right, children }: {
  title: string; icon: IconName; right?: ReactNode; children: ReactNode
}) {
  return <section className="card block">
    <div className="row section-title"><h2><Icon name={icon} size={20}/>{title}</h2>{right}</div>
    {children}
  </section>
}

function Excluded({ list }: { list: Inspection['excluded'] }) {
  if (!list.length) return <small>本次检查未发现排除项</small>
  return <details className="disclosure"><summary>已排除 {list.length} 项<Icon name="chevron" size={14}/></summary>
    <ul className="exclusions">{list.map(e => <li key={e.path}><code>{e.path}</code><span>{e.reason}</span></li>)}</ul>
  </details>
}

function ProjectIssue({ issue }: { issue: SetupError }) {
  return <div className="error" role="alert">{issue.message}
    {issue.paths.map(path => <div key={path}><code>{path}</code></div>)}
  </div>
}

function ImageField({ value, change, optional = false }: {
  value: string; change: (v: string) => void; optional?: boolean
}) {
  return <label>容器镜像 {optional && <em>可选</em>}
    <input className="mono" spellCheck="false" value={value} required={!optional}
      placeholder="例如 node:24" onChange={e => change(e.target.value)}/>
    {value.trim() && !validImageRef(value.trim()) && <small className="warning">{new SetupError('INVALID_IMAGE').message}</small>}
  </label>
}

export function ImageEditor({ api, snapshot, saved }: {
  api: Client; snapshot: SetupSession; saved: (value: Session) => void
}) {
  const { session, tasks } = snapshot
  const allowed = canChangeImage(session, tasks)
  const [editing, setEditing] = useState(false)
  const [imageRef, setImageRef] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const valid = allowed && validImageRef(imageRef.trim()) && imageRef.trim() !== session.imageRef
  async function save() {
    if (saving || !valid) return
    setSaving(true)
    setError('')
    try {
      saved(await api.setRuntime(session, imageRef))
      setEditing(false)
    } catch (err) { setError(errorText(err)) }
    finally { setSaving(false) }
  }
  return <>
    <div className="row wrap">
      <p>容器镜像　<code>{session.imageRef || '未选择'}</code></p>
      <button type="button" className="outline" disabled={!allowed} onClick={() => {
        setImageRef(session.imageRef ?? ''); setError(''); setEditing(true)
      }}><Icon name="edit" size={15}/>{session.imageRef ? '更换镜像' : '选择镜像'}</button>
    </div>
    {!allowed && <small>仅当会话空闲或环境受阻且没有活动命令时才能更改。</small>}
    {editing && <Dialog title="设置会话镜像" busy={saving} close={() => setEditing(false)}>
      <form onSubmit={e => { e.preventDefault(); void save() }}>
        <fieldset className="stack" disabled={saving}>
          <div className="summary-box"><strong>{session.title}</strong><small>当前镜像</small>
            <code>{session.imageRef || '未选择'}</code></div>
          <ImageField value={imageRef} change={setImageRef}/>
          <p>使用本机已准备的 Linux 镜像。仅更改本会话，尚未执行的联网授权将失效。更换镜像后需要重新准备验证环境。</p>
        </fieldset>
        {error && <p role="alert" className="error">{error}</p>}
        <div className="actions">
          <button type="button" className="outline" disabled={saving} onClick={() => setEditing(false)}>取消</button>
          <button className="primary" disabled={saving || !valid}>{saving ? '保存中…' : '确认设置'}</button>
        </div>
      </form>
    </Dialog>}
  </>
}

const tools: Record<ToolName, string> = {
  list: '列目录', read: '读取', search: '搜索', write: '写入', edit: '编辑', delete: '删除',
  run: '离线命令', request_network: '申请联网', delegate: '委派', integrate: '集成',
  resolve_conflict: '处理冲突', verify: '验证', finish: '交付结果',
}

function Agent({ agent, index, models, update, remove, manage }: {
  agent: AgentDraft; index: number; models: PublicModel[]; update: (value: AgentDraft) => void
  remove: () => void; manage: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const selected = modelFor(agent, models)
  const available = models.filter(m => m.state === 'ready')
  const title = index ? '协作成员 ' + index : '主 Agent'
  const stale = !!agent.modelProfileId && !selected
  const allowed = index ? memberTools : ToolName.options

  return <div className="agent">
    <div className="row">
      <span className={'avatar ' + (index ? 'secondary' : '')}><Icon name="bot" size={21}/></span>
      <div className="fill"><strong>{agent.name || title}</strong>
        <small>{index ? agent.role || '接受主 Agent 分派' : '负责任务分派、集成与验证'}</small></div>
      <button type="button" className="quiet" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="sliders" size={15}/>{expanded ? '收起' : '设置'}
      </button>
      {!!index && <button type="button" className="icon" aria-label={'移除' + title} onClick={remove}><Icon name="close"/></button>}
    </div>
    <div className="model-choice">
      <select aria-label={title + '模型'} value={selected?.id ?? ''} disabled={!available.length}
        onChange={event => {
          const model = available.find(m => m.id === event.target.value)
          update({ ...agent, modelProfileId: model?.id ?? '', modelProfileVersion: model?.version ?? 0 })
        }}>
        <option value="">{available.length ? '选择已通过测试的模型' : '暂无可用模型'}</option>
        {available.map(m => <option key={m.id} value={m.id}>
          {m.name} · {m.provider} / {m.modelId} · {m.baseUrl} · {m.id.slice(0, 8)} v{m.version}
        </option>)}
      </select>
      {!available.length && <button type="button" className="soft" onClick={manage}>
        <Icon name={models.length ? 'model' : 'plus'} size={16}/>{models.length ? '管理模型' : '添加模型'}
      </button>}
    </div>
    {stale && <p className="warning">原绑定 <code>{agent.modelProfileId.slice(0, 8)}</code> v{agent.modelProfileVersion}
      {' '}已变化或不可用，请重新选择模型。</p>}
    {expanded && <div className="settings stack">
      <div className="pair">
        <label>名称<input required value={agent.name} onChange={e => update({ ...agent, name: e.target.value })}/></label>
        <label>职责<input placeholder="可留空" value={agent.role} onChange={e => update({ ...agent, role: e.target.value })}/></label>
      </div>
      <label>附加指令<textarea rows={3} placeholder="可留空，不要填写密钥" value={agent.instructions}
        onChange={e => update({ ...agent, instructions: e.target.value })}/></label>
      <div><strong>可用工具</strong><div className="tools">
        {allowed.map(tool => <label className="tick" key={tool} title={tool}>
          <input type="checkbox" checked={agent.tools.includes(tool)}
            onChange={e => update({ ...agent, tools: e.target.checked ? [...agent.tools, tool] :
              agent.tools.filter(name => name !== tool) })}/>{tools[tool]}
        </label>)}
      </div></div>
      <small>文件操作仅限独立副本。联网命令均需你另行批准。</small>
    </div>}
  </div>
}

export function Workspace({ api, models, manage, snapshot, save, imageSaved, draft, change, busy, setBusy }: {
  api: Client; models: PublicModel[]; manage: () => void; snapshot: SetupSession | null
  imageSaved: (value: Session) => void
  save: (id: string) => Promise<void>; draft: SessionDraft; change: (v: SessionDraft) => void
  busy: boolean; setBusy: (v: boolean) => void
}) {
  const [issue, setIssue] = useState<SetupError>()
  const [error, setError] = useState('')
  const { project, agents, path, title, imageRef } = draft
  const ready = !!(snapshot || project) && !!title.trim() && (!!snapshot || !imageRef.trim() || validImageRef(imageRef.trim())) &&
    agents.every(a => a.name.trim() && modelFor(a, models))
  const roots = roundHistory(snapshot?.tasks ?? [])
  const linked = agents.flatMap(a => {
    const model = modelFor(a, models)
    return model ? [{ model, agent: a }] : []
  })
  async function inspect() {
    if (busy || !path.trim()) return
    setBusy(true)
    setIssue(undefined)
    setError('')
    try {
      const checked = await api.inspect(path)
      change({ ...draft, project: checked, path: checked.canonicalPath,
        title: title.trim() ? title : checked.canonicalPath.split(/[\\/]/).filter(Boolean).at(-1) ?? '' })
    } catch (err) {
      setIssue(err instanceof SetupError ? err : new SetupError('INVALID_INPUT'))
      change({ ...draft, project: undefined })
    } finally { setBusy(false) }
  }

  async function submit() {
    if (busy || !ready) return
    setError('')
    setBusy(true)
    try {
      const session = snapshot
        ? await api.setTeam(snapshot.session, teamInput(agents, models))
        : await api.create(buildSession(draft, models))
      await save(session.id)
    } catch (err) {
      if (!snapshot && err instanceof SetupError && err.code === 'PROJECT_CHANGED') {
        change({ ...draft, project: undefined })
        setIssue(err)
        window.scrollTo(0, 0)
      } else setError(errorText(err))
    } finally { setBusy(false) }
  }

  return <>
    <div className="title">
      <h1>{snapshot ? snapshot.session.title : '新建会话'}</h1>
      <p>{snapshot ? '团队版本 v' + snapshot.session.teamVersion + ' · ' + statuses[snapshot.session.state] +
        ' · 修改团队仅对下一轮生效。' : '选择本机项目，配置参与协作的模型。'}</p>
    </div>
    <fieldset className="workspace" disabled={busy}>
      <div className="stack">
        <Section title="项目目录" icon="folder"
          right={snapshot || project ? <span className="badge positive"><Icon name="check" size={14}/>
            {snapshot ? '已确认' : '已检查'}</span> : undefined}>
          {snapshot ? <>
            <code className="confirmed-path">{snapshot.project.canonicalPath}</code>
            {roots.length ? <details className="disclosure">
              <summary>各轮排除清单 · {roots.length} 轮<Icon name="chevron" size={14}/></summary>
              {roots.map((task, index) => <div key={task.id} className="round">
                <strong>第 {index + 1} 轮 · 团队 v{task.teamVersion}</strong>
                <small>{new Date(task.createdAt).toLocaleString('zh-CN')}</small>
                {task.issue && <ProjectIssue issue={task.issue}/>}
                {task.excluded.length ? <Excluded list={task.excluded}/> : !task.issue && <small>无已记录的排除项</small>}
              </div>)}
            </details> : <small>尚无轮次。每轮从磁盘重新建立基准并记录实际排除项。</small>}
          </> : <>
            <form className="path-form" onSubmit={e => { e.preventDefault(); void inspect() }}>
              <input aria-label="项目绝对路径" autoComplete="off" spellCheck="false" className="mono"
                placeholder={navigator.platform?.startsWith('Win') ? 'D:\\Projects\\my-app' : '/home/user/projects/my-app'}
                value={path} onChange={e => {
                  setIssue(undefined); setError('')
                  change({ ...draft, path: e.target.value, project: undefined })
                }}/>
              <button className="outline" disabled={!path.trim()} type="submit"><Icon name="search" size={16}/>检查目录</button>
            </form>
            {issue && <ProjectIssue issue={issue}/>}
            {project && <div className="project-view">
              <small>实际根目录</small><code>{project.canonicalPath}</code>
              <Excluded list={project.excluded}/>
            </div>}
          </>}
          <details className="disclosure rules">
            <summary>只读检查，自动排除敏感文件和依赖<Icon name="chevron" size={14}/></summary>
            <p>每轮从磁盘读取未提交和未跟踪的源码。跳过 .git、.hg、.svn、node_modules、.venv、链接和特殊文件。按 .gitignore 排除未跟踪文件。</p>
            <p>排除 .env、.env.*、.ssh、.npmrc、.netrc、*.key 和 *.pem。请自行检查源码中的内嵌密钥。</p>
          </details>
        </Section>

        <Section title="协作团队" icon="team" right={<span className="count">{agents.length} 个 Agent</span>}>
          {agents.map((agent, index) => <Agent key={agent.key} index={index} agent={agent} models={models}
            manage={manage} update={value => change({ ...draft, agents: agents.map(a => a === agent ? value : a) })}
            remove={() => change({ ...draft, agents: agents.filter(a => a !== agent) })} />)}
          <button type="button" className="dashed" onClick={() => change({ ...draft, agents: [...agents,
            { ...agentDraft('member'), name: '协作成员 ' + agents.length }] })}>
            <Icon name="plus"/>添加协作成员</button>
        </Section>

        <Section title="会话设置" icon="sliders">
          {snapshot ? <ImageEditor api={api} snapshot={snapshot} saved={imageSaved}/> : <div className="pair">
            <label>会话名称<input placeholder="检查后默认使用目录名" value={title}
              onChange={e => change({ ...draft, title: e.target.value })}/></label>
            <ImageField optional value={imageRef} change={v => change({ ...draft, imageRef: v })}/>
          </div>}
          <small>仅使用本机已有的 Linux 镜像。未选择时无法执行容器命令。</small>
        </Section>
      </div>
      <aside className="card summary">
        <Diagram/>
        <div className="block">
          <h2>会话概览</h2>
          <dl className="overview">
            <div><dt>项目</dt><dd>{path && (snapshot || project) ? path.split(/[\\/]/).filter(Boolean).at(-1) || path : '待检查'}</dd></div>
            <div><dt>主模型</dt><dd>{modelFor(agents[0]!, models)?.name ?? '未选择'}</dd></div>
            <div><dt>协作成员</dt><dd>{agents.length - 1} 个</dd></div>
          </dl>
          <div className="privacy">
            <h3><Icon name="shield"/>数据接收方</h3>
            {linked.map(({ model: m, agent: a }) => <div className="recipient" key={a.key}>
              <strong>{a.name} · {m.provider} / {m.modelId} · v{m.version}</strong><code>{m.baseUrl}</code></div>)}
            <p>{!linked.length && '选择模型后，这里会列出服务地址。'}执行任务时，所选服务可能收到你的指令、相关源码和工具输出。</p>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          <button type="button" className="primary full" disabled={!ready} onClick={() => void submit()}>
            {snapshot ? '保存团队' : '确认并创建会话'}<Icon name="arrow" size={18}/></button>
          <small className="hint">{snapshot ? '保存后返回对话，下轮使用新团队。' : '创建会话不会发起模型调用。'}</small>
        </div>
      </aside>
    </fieldset>
  </>
}
