import { useEffect, useState, type FormEvent } from 'react'
import type { PublicModel } from '../../shared/domain.ts'
import type { CatalogItem, ModelInput } from '../../shared/http.ts'
import { type Client, endpointAllowed, errorText, SetupError } from './setup.ts'
import { Dialog, Icon } from './ui.tsx'

type Actions = { kind: 'add' } | { kind: 'edit' | 'probe' | 'revoke'; target: PublicModel }
type Result = (model: PublicModel) => void
const states = { unverified: '待测试', ready: '可用', invalid: '不可用', disabled: '已停用' }
const credential = (model: PublicModel) => model.auth === 'none' ? '免密钥' : model.hasKey ? '密钥已配置' : '未配置密钥'

function ModelForm({ api, current, close, saved }: {
  api: Client; current?: PublicModel; close: () => void; saved: Result
}) {
  const [kind, setKind] = useState(current?.kind ?? 'builtin')
  const [catalog, setCatalog] = useState<CatalogItem[] | null>(null)
  const [provider, setProvider] = useState(current?.provider ?? '')
  const [modelId, setModelId] = useState(current?.modelId ?? '')
  const [name, setName] = useState(current?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? '')
  const [auth, setAuth] = useState(current?.auth ?? 'key')
  const [windowSize, setWindowSize] = useState(current ? String(current.contextWindow) : '')
  const [outputSize, setOutputSize] = useState(current ? String(current.maxOutput) : '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const builtin = kind === 'builtin'
  useEffect(() => {
    if (!builtin || catalog) return
    let active = true
    api.catalog().then(items => {
      if (active) setCatalog(items)
    }).catch(err => { if (active) setError(errorText(err)) })
    return () => { active = false }
  }, [builtin, api, catalog])
  const providers = [...new Set(catalog?.map(item => item.provider) ?? [])].sort()
  const options = catalog?.filter(item => item.provider === provider) ?? []
  const selected = options.find(item => item.modelId === modelId)
  const address = builtin ? selected?.baseUrl ?? '' : baseUrl.trim()
  const sameTarget = current?.kind === kind && current.provider === provider.trim() && current.baseUrl === address
  const validEndpoint = endpointAllowed(address, auth)
  const validLimits = builtin ? !!selected && auth === 'key' :
    Number.isSafeInteger(+outputSize) && +outputSize > 0 && Number.isSafeInteger(+windowSize) && +windowSize > +outputSize
  const canSave = provider.trim() && modelId.trim() && validEndpoint && validLimits

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !canSave) return
    const key = event.currentTarget.elements.namedItem('credential') as HTMLInputElement | null
    const secret = key?.value
    if (key) key.value = ''
    const fields = { name: name.trim() || selected?.name || modelId.trim(), provider: provider.trim(),
      modelId: modelId.trim(), ...(auth === 'key' && secret ? { apiKey: secret } : {}) }
    const input: ModelInput = builtin ? { ...fields, kind: 'builtin', auth: 'key' } :
      { ...fields, kind: 'openai-compatible', baseUrl: address, auth, contextWindow: +windowSize, maxOutput: +outputSize }
    setBusy(true)
    setError('')
    try {
      const model = current ? await api.updateModel(current, input) : await api.createModel(input)
      saved(model)
      close()
    } catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }

  return <Dialog title={current ? '编辑模型' : '添加模型'} close={close} busy={busy}>
    <form onSubmit={event => void submit(event)} autoComplete="off">
      <fieldset className="form-fields stack" disabled={busy}>
        <div className="switch">
          {(['builtin', 'openai-compatible'] as const).map(value => <button key={value} type="button"
            aria-pressed={value === kind} onClick={() => {
              if (value === kind) return
              setKind(value); setProvider(''); setModelId(''); setAuth('key')
              setBaseUrl(''); setWindowSize(''); setOutputSize(''); setError('')
            }}>{value === 'builtin' ? '内置供应商' : 'OpenAI 兼容服务'}</button>)}
        </div>
        {builtin ? <>
          <label>供应商<select value={provider} onChange={e => { setProvider(e.target.value); setModelId('') }}>
            <option value="">{catalog ? '选择供应商' : '正在读取本机目录…'}</option>
            {providers.map(value => <option key={value} value={value}>{value}</option>)}
          </select></label>
          <label>模型<select value={modelId} disabled={!provider} onChange={e => setModelId(e.target.value)}>
            <option value="">选择模型</option>
            {options.map(item => <option key={item.modelId} value={item.modelId}>{item.name} · {item.modelId}</option>)}
          </select></label>
          {selected && <div className="summary-box"><small>接收地址</small><code>{address}</code>
            <small>上下文 {selected.contextWindow.toLocaleString()} · 最大输出 {selected.maxOutput.toLocaleString()} tokens</small>
          </div>}
        </> : <>
          <div className="pair">
            <label>供应商<input value={provider} required placeholder="供应商标识" onChange={e => setProvider(e.target.value)}/></label>
            <label>模型标识<input value={modelId} required placeholder="服务端模型 ID" onChange={e => setModelId(e.target.value)}/></label>
          </div>
          <label>服务地址<input type="url" value={baseUrl} required spellCheck="false" className="mono"
            placeholder="https://api.example.com/v1" onChange={e => setBaseUrl(e.target.value)}/>
            <small>使用 Chat Completions 接口。仅 127.0.0.1 和 [::1] 支持 HTTP 或免密钥。</small></label>
          <div className="pair">
            <label>上下文窗口<input type="number" min="2" required placeholder="tokens" value={windowSize}
              onChange={e => setWindowSize(e.target.value)}/></label>
            <label>最大输出<input type="number" min="1" required placeholder="tokens" value={outputSize}
              onChange={e => setOutputSize(e.target.value)}/></label>
          </div>
          {windowSize && outputSize && !validLimits && <p className="error">最大输出必须小于上下文窗口。</p>}
          <label className="tick"><input type="checkbox" checked={auth === 'none'}
            onChange={e => setAuth(e.target.checked ? 'none' : 'key')}/>本机服务免密钥</label>
        </>}
        {address && !validEndpoint && <p className="error">请检查服务协议、主机和认证方式。地址中不能含凭据、查询串或片段。</p>}
        <label>显示名称 <em>可选</em>
          <input placeholder={selected?.name || modelId || '默认使用模型名称'} value={name} onChange={e => setName(e.target.value)}/></label>
        {auth === 'key' ? <label>API Key
          <input type="password" key={JSON.stringify([kind, provider, address])} name="credential" autoComplete="new-password"
            placeholder={current?.hasKey && sameTarget ? '已配置，留空保持原密钥' : '连接测试前需要配置'} />
          <small>{current?.hasKey && !sameTarget ? '接收目标已变更，旧密钥不会沿用。' : '密钥由本机系统凭据库保管，保存后不再显示。'}</small>
        </label> : <small>新配置不会携带密钥。已绑定旧版本的任务不受影响。</small>}
      </fieldset>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" className="outline" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy || !canSave}>{busy ? '保存中…' : '保存模型'}</button></div>
    </form>
  </Dialog>
}

export function Models({ api, models, update, back, busy, setBusy, add }: {
  add: boolean
  api: Client; models: PublicModel[]; update: Result; back: () => void; busy: boolean; setBusy: (v: boolean) => void
}) {
  const [action, setAction] = useState<Actions | null>(add ? { kind: 'add' } : null)
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null)
  const [query, setQuery] = useState('')
  const filtered = models.filter(m => [m.name, m.provider, m.baseUrl, m.modelId, m.id]
    .some(s => s.toLowerCase().includes(query.trim().toLowerCase())))
  function saved(model: PublicModel) {
    update(model)
    setQuery('')
    setNotice({ ok: true, text: model.state === 'unverified' ? '配置已保存。请手动测试连接，通过后才能加入团队。' : '配置已更新。' })
  }
  async function act(kind: 'probe' | 'revoke' | 'toggle', model: PublicModel) {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      if (kind === 'probe') {
        const result = await api.probe(model)
        update({ ...model, state: result.state, version: result.version, lastCheckAt: result.lastCheckAt })
        setNotice(result.error ? { ok: false, text: errorText(new SetupError(result.error.code)) }
          : { ok: true, text: '连接测试通过，可在协作团队中选择该模型。' })
      } else {
        const updated = await api.updateModel(model, kind === 'toggle' ? { disabled: model.state !== 'disabled' } : { revokeKey: true })
        saved(updated)
      }
    } catch (err) { setNotice({ ok: false, text: errorText(err) }) }
    finally { setAction(null); setBusy(false) }
  }
  return <>
    <div className="title row wrap"><div><h1>模型配置</h1><p>添加模型后，手动测试连接与工具调用能力。</p></div>
      <button className="primary" disabled={busy} onClick={() => setAction({ kind: 'add' })}><Icon name="plus"/>添加模型</button>
    </div>
    <section className="card block">
      <div className="row wrap"><h2><Icon name="model" size={20}/>已配置模型 <span className="count">{models.length}</span></h2>
        {!!models.length && <input type="search" className="search" aria-label="搜索模型" value={query}
          placeholder="搜索名称、供应商或地址" onChange={e => setQuery(e.target.value)}/>}</div>
      {notice && <p role="status" className={notice.ok ? 'notice' : 'error'}>{notice.text}</p>}
      {!models.length && <div className="empty"><Icon name="model" size={34}/><h3>还没有模型</h3>
        <p>从内置目录选择模型，或接入自己的兼容服务。</p></div>}
      {models.length > 0 && !filtered.length && <p className="empty">没有匹配的模型</p>}
      {filtered.map(m => <article className="model" key={m.id}>
        <div className="row wrap"><h3>{m.name} <span className="count">v{m.version}</span></h3>
          <span className={'badge ' + (m.state === 'ready' ? 'positive' : '')}>{states[m.state]}</span></div>
        <code>{m.provider} / {m.modelId}</code><code>{m.baseUrl}</code>
        <small>{credential(m)} · {m.kind === 'builtin' ? '内置' : 'OpenAI 兼容'} · 配置 {m.id.slice(0, 8)} · 上次测试 {m.lastCheckAt
          ? new Date(m.lastCheckAt).toLocaleString('zh-CN') : '尚未测试'}</small>
        <fieldset className="actions wrap" disabled={busy}>
          <button className="soft" disabled={m.state === 'disabled' || (m.auth === 'key' && !m.hasKey)}
            onClick={() => setAction({ kind: 'probe', target: m })}><Icon name="play" size={14}/>测试连接</button>
          <button className="outline" onClick={() => setAction({ kind: 'edit', target: m })}>编辑</button>
          <button className="quiet" onClick={() => void act('toggle', m)}>{m.state === 'disabled' ? '启用' : '停用'}</button>
          {m.hasKey && <button className="quiet danger" onClick={() => setAction({ kind: 'revoke', target: m })}>撤销密钥</button>}
        </fieldset>
      </article>)}
    </section>
    <button className="quiet return" disabled={busy} onClick={back}><Icon name="back"/>返回会话</button>
    {action && (action.kind === 'add' || action.kind === 'edit'
      ? <ModelForm api={api} close={() => setAction(null)} saved={saved}
          {...(action.kind === 'edit' && { current: action.target })}/>
      : <Dialog title={action.kind === 'probe' ? '测试模型连接' : '撤销密钥'} busy={busy} close={() => setAction(null)}>
          <div className="summary-box"><strong>{action.target.name} · {action.target.provider} / {action.target.modelId}</strong>
            <code>{action.target.baseUrl}</code></div>
          {action.kind === 'probe'
            ? <p>将向上方地址发送一次工具调用测试，可能产生服务商费用。测试不发送项目文件，也不会执行工具。
              {action.target.state === 'ready' && '测试会更新模型版本，使用旧版的团队需在下一轮前重新选择。'}</p>
            : <p>所有使用这条密钥的配置版本都将失去访问权限，进行中的任务后续请求也会受影响。</p>}
          <div className="actions">
            <button disabled={busy} className="outline" onClick={() => setAction(null)}>取消</button>
            <button disabled={busy} className="primary" onClick={() => void act(action.kind === 'probe' ? 'probe' : 'revoke', action.target)}>
              {busy ? '处理中…' : action.kind === 'probe' ? '开始测试' : '确认撤销'}</button>
          </div>
        </Dialog>)}
  </>
}
