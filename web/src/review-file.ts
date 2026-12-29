import type { ChangeSet, FileDelta } from '../../shared/domain.ts'
import type { FileDetail } from '../../shared/http.ts'
import { SetupError, type Client } from './setup.ts'

type Version = Pick<ChangeSet,'sessionId'|'id'|'resultSnapshotId'|'files'>
export type Side = null | {
  hash:string
  size:number
  executable:boolean|null|undefined
} & ({type:'binary',mediaType:string,bytes:Uint8Array} | {type:'text',text:string})
export type Preview = { before:Side,after:Side,diff:Line[]|null }
interface Line {
  before:number|null
  after:number|null
  text:string
  eol:'CRLF'|'LF'|'CR'|''
}

function stale():never { throw new SetupError('REVIEW_STALE') }
function sameDelta(a:FileDelta,b:FileDelta) {
  return a.fileId===b.fileId && a.contentRef===b.contentRef && a.path===b.path && a.op===b.op &&
    a.before===b.before && a.after===b.after && a.binary===b.binary &&
    (['sourceTaskIds','resolutionIds'] as const).every(key=>
      a[key].length===b[key].length && a[key].every((id,i)=>id===b[key][i]))
}

async function side(content:FileDetail['before'],hash:string|null):Promise<Side> {
  if (!content) return hash===null ? null : stale()
  if (!hash) stale()
  if (content.type==='text' && (!content.text.isWellFormed() || content.text.includes('\0'))) stale()
  const bytes = content.type==='text' ? new TextEncoder().encode(content.text)
    : Uint8Array.from(atob(content.base64),c=>c.charCodeAt(0))
  if (content.type==='binary' && bytes.length!==content.size) stale()
  const digest = await crypto.subtle.digest('SHA-256',bytes)
  if (Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('')!==hash) stale()
  const meta = {hash,size:bytes.length,executable:content.executable}
  return content.type==='text' ? {...meta,type:'text',text:content.text}
    : {...meta,type:'binary',mediaType:content.mediaType,bytes}
}

// 只有属于当前冻结清单且两侧字节与摘要都匹配的记录才允许渲染。
export async function readPreview(api:Pick<Client,'getFile'>,change:Version,file:FileDelta,
  signal?:AbortSignal):Promise<Preview> {
  signal?.throwIfAborted()
  if (file.contentRef!==change.resultSnapshotId || !change.files.some(f=>sameDelta(f,file))) stale()
  const detail = await api.getFile(change.sessionId,change.id,file.fileId,signal)
  signal?.throwIfAborted()
  if (!sameDelta(detail.delta,file)) stale()
  const before = await side(detail.before,file.before)
  signal?.throwIfAborted()
  const after = await side(detail.after,file.after)
  signal?.throwIfAborted()
  const binary=before?.type==='binary' || after?.type==='binary'
  if (binary!==file.binary) stale()
  const diff = binary ? null : lineDiff(before?.text??'',after?.text??'')
  return {before,after,diff}
}

// 以原始行尾为匹配的一部分。先剥离相同首尾，再在有限空间内按最长公共子序列对齐中段。
// 超出上限直接查看两份分页原文，避免大文件阻塞对话和停止操作。
export function lineDiff(left:string,right:string):Line[]|null {
  if (left.length+right.length>256*1024) return null
  const lines = (value:string)=>value ? value.split(/(?<=\n)|(?<=\r)(?!\n)/u,5001) : []
  const a = lines(left), b = lines(right)
  if (a.length>5000 || b.length>5000) return null
  let start=0, end=a.length, stop=b.length
  while (start<end && start<stop && a[start]===b[start]) start++
  while (end>start && stop>start && a[end-1]===b[stop-1]) {end--;stop--}
  const width=stop-start+1, cells=width*(end-start+1)
  if (cells>1_000_000) return null
  const scores = new Uint16Array(cells)
  const index = (i:number,j:number)=>(i-start)*width+j-start
  for (let i=end-1;i>=start;i--) {
    for (let j=stop-1;j>=start;j--) {
      const k = index(i,j)
      scores[k] = a[i]===b[j] ? 1+scores[k+width+1]! : Math.max(scores[k+width]!,scores[k+1]!)
    }
  }
  const rows:Line[] = []
  let i=0,j=0
  while (i<a.length || j<b.length) {
    // 一侧先抵达公共后缀时，另一侧剩余的重复行仍属于中间的变化。
    const same = (i<end)===(j<stop) && a[i]===b[j]
    const remove = !same && (j===stop || i<end && scores[index(i+1,j)]!>=scores[index(i,j+1)]!)
    const raw = (same || remove ? a[i] : b[j])!
    const eol = raw.endsWith('\r\n')?'CRLF':raw.endsWith('\r')?'CR':raw.endsWith('\n')?'LF':''
    rows.push({ before:same||remove?++i:null, after:remove?null:++j,
      text:eol ? raw.slice(0,eol==='CRLF'?-2:-1) : raw,eol })
  }
  return rows
}

// 显示会改变阅读方向或隐藏源码的字符。原文保留在独立的纯文本视图中。
export function visible(value:string) {
  return value.replace(/[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu,
    c=>'⟨U+'+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')+'⟩')
}

export function textPages(value:string) {
  const pages:string[] = []
  for (let start=0;start<value.length;) {
    let end=Math.min(start+16384,value.length)
    if (end<value.length) {
      if (value[end-1]==='\r' && value[end]==='\n' || /[\uD800-\uDBFF]/.test(value[end-1]!)) end--
      const offset=value.slice(start+8192,end).lastIndexOf('\n')
      if (offset!==-1) end=start+8192+offset+1
    }
    pages.push(value.slice(start,end))
    start=end
  }
  return pages
}

export const hexPageSize = 512
export function hexPage(bytes:Uint8Array,page:number) {
  const start = page*hexPageSize, end=Math.min(start+hexPageSize,bytes.length)
  const rows:string[]=[]
  for (let i=start;i<end;i+=16) {
    const row = Array.from(bytes.subarray(i,i+16),b=>b.toString(16).padStart(2,'0')).join(' ')
    rows.push(i.toString(16).padStart(8,'0')+'  '+row)
  }
  return rows.join('\n')
}
