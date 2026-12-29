import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ChangeSet, FileDelta } from '../../shared/domain.ts'
import { hexPage, hexPageSize, readPreview, textPages, visible, type Preview, type Side } from './review-file.ts'
import { errorText, type Client } from './setup.ts'
import { Icon } from './ui.tsx'
import './review-file.css'

type Props = {api:Client,change:ChangeSet,file:FileDelta}

function Pager({page,count,select}:{page:number,count:number,select:(page:number)=>void}) {
  if (count<2) return null
  return <div className="file-pager">
    <button className="quiet" type="button" disabled={!page} onClick={()=>select(page-1)}>上一页</button>
    <small aria-live="polite">{page+1} / {count}</small>
    <button className="quiet" type="button" disabled={page+1===count} onClick={()=>select(page+1)}>下一页</button>
  </div>
}

function Metadata({label,side}:{label:string,side:Side}) {
  return <div className="file-meta">
    <strong>{label}</strong>
    {!side ? <small>文件不存在</small> : <div>
      <small>{side.type==='binary'?visible(side.mediaType):'UTF-8 文本'} · {side.size} 字节 · {
        side.executable===undefined?'执行位未知':side.executable===null?'无执行位语义':side.executable?'可执行':'不可执行'
      }</small>
      <code>SHA-256 {side.hash}</code>
    </div>}
  </div>
}

function Original({side}:{side:NonNullable<Side>}) {
  const [page,setPage]=useState(0)
  const [raw,setRaw]=useState(false)
  const pages=useMemo(()=>side.type==='text'?textPages(side.text):[],[side])
  const binary=side.type==='binary'
  const value=pages[page]??''
  if (!side.size) return <small>空文件 · 0 字节</small>
  return <>
    <div className="row wrap">
      {binary ? <small>十六进制 · 左列为字节偏移量</small> :
        <button type="button" className="quiet" aria-pressed={raw} onClick={()=>setRaw(!raw)}>
          {raw?'标出控制字符和行尾':'查看原文'}
        </button>}
      <Pager page={page} count={binary?Math.ceil(side.size/hexPageSize):pages.length} select={setPage}/>
    </div>
    <pre key={page} className={binary?'file-hex':'file-text'} tabIndex={0}>
      {binary ? hexPage(side.bytes,page) : raw ? value : visible(value).replace(/\r\n|\n|\r/g,
        eol=>eol==='\r\n'?'⟨CRLF⟩\n':eol==='\r'?'⟨CR⟩\n':'⟨LF⟩\n')}
    </pre>
  </>
}

function Diff({rows}:{rows:NonNullable<Preview['diff']>}) {
  const [page,setPage]=useState(0)
  const size=120
  if (!rows.length) return <small>空文件 · 0 字节</small>
  return <>
    <div className="row wrap">
      <small>行号从左到右为变更前、变更后。末列标出行尾。</small>
      <Pager page={page} count={Math.ceil(rows.length/size)} select={setPage}/>
    </div>
    <div className="file-lines" key={page} tabIndex={0} aria-label="逐行差异">
      {rows.slice(page*size,(page+1)*size).map(({before,after,text,eol},i)=>{
        const op=before===null?'add':after===null?'remove':'same'
        return <div key={i} className={'file-line '+op}>
          <span>{before}</span><span>{after}</span><b>{op==='add'?'+':op==='remove'?'−':''}</b>
          <code>{visible(text)}</code><span>{eol||'无换行'}</span>
        </div>
      })}
    </div>
  </>
}

function Content({preview}:{preview:Preview}) {
  const {before,after,diff}=preview
  const [view,setView]=useState<'diff'|'before'|'after'>(diff?'diff':after?'after':'before')
  const source=view==='diff'?null:preview[view]
  return <div className="file-content">
    <Metadata label="变更前" side={before}/>
    <Metadata label="变更后" side={after}/>
    {before && after && before.hash===after.hash && <small>文件内容相同，请核对执行位变化。</small>}
    {!diff && <small>{before?.type==='binary'||after?.type==='binary'?
      '二进制内容以十六进制展示。':'改动范围较大，请分别查看两侧完整内容。'}</small>}
    <div className="file-switch" role="group" aria-label="差异视图">
      {diff && <button type="button" aria-pressed={view==='diff'} onClick={()=>setView('diff')}>逐行差异</button>}
      {before && <button type="button" aria-pressed={view==='before'} onClick={()=>setView('before')}>变更前</button>}
      {after && <button type="button" aria-pressed={view==='after'} onClick={()=>setView('after')}>变更后</button>}
    </div>
    {source ? <Original key={view} side={source}/> : diff && <Diff rows={diff}/>}
  </div>
}

function Disclosure({api,change,file}:Props) {
  const [open,setOpen]=useState(false)
  const [result,setResult]=useState<Preview>()
  const [error,setError]=useState('')
  const active=useRef<AbortController|null>(null)
  const id=useId()
  useEffect(()=>()=>active.current?.abort(),[])
  async function load() {
    active.current?.abort()
    const request=new AbortController()
    active.current=request
    setError('')
    try {
      const data=await readPreview(api,change,file,request.signal)
      if (!request.signal.aborted) setResult(data)
    } catch (err) {
      if (!request.signal.aborted) setError(errorText(err))
    }
  }
  return <div className="review-file">
    <button className="quiet" type="button" aria-expanded={open} aria-controls={id}
      onClick={()=>{
        setOpen(!open)
        if (open) { active.current?.abort(); setResult(undefined) }
        else void load()
      }}>
      <Icon name="chevron" size={14}/>{open?'收起差异':'查看差异'}
    </button>
    <div id={id} hidden={!open}>
      {open && (error ? <div className="row wrap error" role="alert">
        {error}<button type="button" className="quiet" onClick={()=>void load()}>重新读取</button>
      </div> : result ? <Content preview={result}/> : <small role="status">正在核对文件内容和摘要…</small>)}
    </div>
  </div>
}

export function ReviewFile(props:Props) {
  const {change,file}=props
  return <Disclosure key={[change.sessionId,change.id,change.reviewHash,change.version,file.fileId].join('/')} {...props}/>
}
