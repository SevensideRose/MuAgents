import { StrictMode, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { PublicModel, Session } from '../../shared/domain.ts'
import type { SessionSnapshot } from '../../shared/http.ts'
import { createConnection, type Connection } from './connection.ts'
import { client, errorText, type Client } from './setup.ts'
import { Conversation } from './Conversation.tsx'
import { Models } from './Models.tsx'
import { Workspace, newSession } from './Workspace.tsx'
import { AccessHelp, Brand, Dialog, Icon } from './ui.tsx'
import './style.css'

const connect = createConnection(window.location, window.history)
const messages = {
  checking: '正在检查本机连接',
  offline: '无法连接本机服务',
  unauthorized: '需要本机授权',
  unavailable: '暂时无法确认授权',
}

function Workbench({ api }: { api: Client }) {
  const [models, setModels] = useState<PublicModel[]>([])
  const [sessions, setSessions] = useState<Session[]>([])
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null)
  const [settings, setSettings] = useState(false)
  const [inputs, setInputs] = useState<Record<string,string>>({})
  const [draft, setDraft] = useState(() => newSession())
  const [page, setPage] = useState<'session' | 'models' | 'add'>('session')
  const [help, setHelp] = useState(false)
  const [nav, setNav] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const sessionPage = page === 'session'
  const chatting = sessionPage && !!snapshot && !settings

  useEffect(() => {
    let active = true
    Promise.all([api.models(), api.sessions()]).then(async ([profiles, sessions]) => {
      if (!active) return
      setModels(profiles)
      setSessions(sessions)
      // 仅在当前标签页保存会话 ID，刷新时重新向已授权的服务读取内容。
      const selected = sessions.find(s => s.id === window.history.state?.sessionId)
      if (!selected) return
      const value = await api.session(selected.id)
      if (active) {
        setSnapshot(value)
        setDraft(newSession(value))
      }
    }).catch(err => { if (active) setError(errorText(err)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api])

  function navigate(to: typeof page) {
    setPage(to)
    setNotice('')
    setError('')
    if (window.matchMedia('(max-width: 780px)').matches) setNav(false)
    window.scrollTo(0, 0)
  }

  async function open(id: string, saved = false) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const [value, profiles] = await Promise.all([api.session(id), api.models()])
      navigate('session')
      window.history.replaceState({sessionId:id}, '')
      setSettings(false)
      setSnapshot(value)
      setDraft(newSession(value))
      setModels(profiles)
      setSessions(history => [value.session, ...history.filter(s => s.id !== value.session.id)])
      if (saved) setNotice(snapshot ? '团队已保存，下一轮使用新配置。' : '会话已创建，项目目录已确认。')
    } catch (err) {
      if (saved) {
        navigate('session')
        setSettings(false)
        setSnapshot(null)
        setDraft(newSession())
        setError('已保存。读取最新会话失败，请重新载入。')
      } else setError(errorText(err))
      window.scrollTo(0, 0)
    } finally { setBusy(false) }
  }

  function start() {
    navigate('session')
    window.history.replaceState(null, '')
    setSettings(false)
    if (snapshot) {
      setSnapshot(null)
      setDraft(newSession())
    }
  }

  function configure(value: SessionSnapshot) {
    setSnapshot(value)
    setDraft(newSession(value))
    setSettings(true)
    navigate('session')
  }

  function update(profile: PublicModel) {
    setModels(all => [profile, ...all.filter(m => m.id !== profile.id)])
  }

  function imageSaved(value: Session) {
    // 镜像单独提交，不覆盖用户尚未保存的团队选择。
    setSnapshot(current => current && { ...current, session: value })
    setDraft(previous => ({ ...previous, imageRef: value.imageRef ?? '' }))
    setSessions(history => history.map(item => item.id === value.id ? value : item))
    setNotice('已更新本会话的镜像，容器启动前会检查本机环境。')
    window.scrollTo(0, 0)
  }

  return <div className={'shell' + (nav ? ' toggled' : '')}>
    <button className="scrim" aria-label="关闭导航" onClick={() => setNav(false)}/>
    <nav id="sidebar" aria-label="本机工作台">
      <Brand/>
      <button className="nav-item" aria-current={sessionPage && !snapshot ? 'page' : undefined}
        disabled={busy || loading} onClick={start}><Icon name="plus" size={18}/>新建会话</button>
      <button className="nav-item" aria-current={!sessionPage ? 'page' : undefined}
        disabled={busy || loading} onClick={() => navigate('models')}><Icon name="model" size={18}/>模型配置
        {!!models.length && <span className="counter">{models.length}</span>}</button>
      <div className="recent-title"><Icon name="history" size={15}/>最近会话</div>
      <div className="recent">
        {!sessions.length && !loading && <span>{error ? '暂时无法读取' : '暂无会话记录'}</span>}
        {sessions.map(s => <button key={s.id} className="nav-item" disabled={busy || loading}
          aria-current={sessionPage && snapshot?.session.id === s.id ? 'page' : undefined}
          onClick={() => void open(s.id)} title={s.title}>
          <Icon name="chat" size={16}/><span>{s.title}</span></button>)}
      </div>
      <div className="nav-end">
        <Icon name="monitor" size={19}/>
        <div><strong>本机服务</strong><small>{window.location.host}</small></div>
        <i aria-label="已连接"/>
      </div>
    </nav>
    <div className="content">
      <header className="row">
        <button className="icon" aria-label="切换侧栏" aria-controls="sidebar" onClick={() => setNav(!nav)}>
          <Icon name="panel" size={19}/></button>
        <span className="crumb">工作台</span><span className="slash">/</span>
        <span>{sessionPage ? (snapshot ? settings ? '团队与镜像' : '编程对话' : '新建会话') : '模型配置'}</span>
        <div className="spacer"/>
        <button type="button" className="quiet" onClick={() => setHelp(true)}><Icon name="help"/>使用说明</button>
      </header>
      <main className={chatting ? 'chat-page' : undefined}>
        {loading && <p role="status">正在读取本机配置…</p>}
        {error && <div className="error row" role="alert">{error}
          <button className="outline" onClick={() => window.location.reload()}>重新载入</button></div>}
        {notice && <div className="notice row" role="status"><Icon name="check"/>{notice}
          <button className="icon" aria-label="关闭提示" onClick={() => setNotice('')}><Icon name="close"/></button>
        </div>}
        {!loading && settings && sessionPage && snapshot &&
          <button type="button" className="quiet settings-back" disabled={busy} onClick={() => void open(snapshot.session.id)}>
            <Icon name="back"/>返回对话
          </button>}
        {!loading && (chatting
          ? <Conversation key={snapshot.session.id} api={api} initial={snapshot} models={models} configure={configure}
              busy={busy} text={inputs[snapshot.session.id] ?? ''}
              edit={text => setInputs(prev=>({...prev,[snapshot.session.id]:text}))}/>
          : sessionPage ? <Workspace key={snapshot?.session.id ?? 'new'} api={api} models={models} draft={draft}
              change={v => { setDraft(v); setNotice('') }} snapshot={snapshot} busy={busy} setBusy={setBusy}
              save={id => open(id, true)} imageSaved={imageSaved} manage={() => navigate(models.length ? 'models' : 'add')}/>
          : <Models api={api} models={models} add={page === 'add'} busy={busy} setBusy={setBusy} update={update}
              back={() => navigate('session')}/>)}
      </main>
    </div>
    {help && <Dialog title="使用说明" close={() => setHelp(false)}>
      <div className="help">
        <h3>准备会话</h3>
        <p>输入项目绝对路径，检查目录。添加模型后，手动测试连接。选择一个通过测试的主模型，按需添加协作成员。</p>
        <p>核对服务地址和项目范围后创建会话。在对话框输入目标，发送后主 Agent 可调用模型并委派工作。展开任务查看工具、证据和成员输出。</p>
        <h3>管理执行</h3>
        <p>项目命令默认离线。联网前请核对命令与用途。追加额度会允许更多模型调用，可能产生费用。停止整轮会撤销未执行的授权，待审时停止会放弃当前版本。</p>
      </div>
      <AccessHelp/>
    </Dialog>}
  </div>
}

function App() {
  const [state, setState] = useState<Connection | { status: 'checking' }>({ status: 'checking' })
  const api = useMemo(() => state.status === 'ready' ?
    client(state.csrfToken, () => setState({ status: 'unauthorized' })) : null, [state])
  function check() {
    setState({ status: 'checking' })
    void connect().then(setState)
  }
  useEffect(check, [])
  if (state.status === 'ready') return <Workbench api={api!}/>
  return <div className="gate">
    <section className="card block" aria-live="polite">
      <Brand/>
      <h1>{messages[state.status]}</h1>
      {state.status !== 'checking' && <>
        <p>当前地址 <code>{window.location.origin}</code></p>
        <AccessHelp/>
        <button className="primary" onClick={check}><Icon name="refresh"/>重新检查</button>
      </>}
    </section>
  </div>
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode> )
