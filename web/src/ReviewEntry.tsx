import { useEffect, useState } from 'react'
import { verificationStatus, type ChangeSet, type ChangeState } from '../../shared/domain.ts'
import { commandText, type Round } from './conversation-model.ts'
import type { Client } from './setup.ts'
import type { Action } from './RoundActions.tsx'
import { Dialog, Icon } from './ui.tsx'
import { EvidenceRecord } from './TaskRecord.tsx'
import { ReviewFile } from './ReviewFile.tsx'
import { canApply, canRevise, recoveryReady } from './review-controls.ts'
import { watchOperation } from './review-operation.ts'
import './review.css'

const states:Record<ChangeState,string> = {
  draft:'草稿', conflicted:'存在冲突', verifying:'验证中', pending:'待审阅', discarded:'已放弃',
  superseded:'已由新版取代', applying:'已受理，等待写回结果', applied:'已写回', stale:'基准已失效',
  rolled_back:'未应用', recovery_required:'写回待核对', resolved:'已核对，未应用',
}
const actions = {add:'新增',modify:'修改',delete:'删除'}
const checks = {passed:'通过',failed:'失败',blocked:'受阻',not_run:'未执行'}
const resolutions = {keep_current:'保留当前版本',take_incoming:'采纳成员版本',write_merged:'合并重写',delete:'删除文件'}
type Props = {
  api:Client,change:ChangeSet,round:Round,path:string,busy:boolean,act:Action,refresh:()=>Promise<void>
}

function ReviewDetails({api,change,round}:Pick<Props,'api'|'change'|'round'>) {
  const tasks = [round.root,...round.members.map(m=>m.task)]
  function source(id:string) {
    const task = tasks.find(t=>t.id===id)
    return <details className="review-source" key={id}>
      <summary>{task?.binding?.name ?? (id===round.root.id?'主 Agent':'成员')} · {id.slice(0,8)}</summary>
      <div>{task?.goal}</div>
      <small>任务 <code>{id}</code></small>
      {task?.integration && <div>集成决定 · {task.integration.action==='accept'?'采纳':'退回'} · {task.integration.reason}</div>}
    </details>
  }
  return <>
    <div className="review-section">
      <h4>文件变更 · {change.files.length}</h4>
      {change.files.map(file=><div key={file.fileId} className="review-item">
        <div className="row wrap">
          <strong className={'file-op '+file.op}>{actions[file.op]}</strong>
          <code dir="ltr">{commandText(file.path).slice(1,-1)}</code>
          {file.binary && <small>二进制</small>}
        </div>
        <div className="row wrap review-sources"><small>来源</small>{file.sourceTaskIds.map(source)}</div>
        {file.resolutionIds.length>0 && <small>关联冲突决定 {file.resolutionIds.map(id=>id.slice(0,8)).join('、')}</small>}
        <ReviewFile api={api} change={change} file={file}/>
      </div>)}
    </div>
    {change.conflicts.length>0 && <div className="review-section">
      <h4>冲突记录 · {change.conflicts.length}</h4>
      {change.conflicts.map(c=>{
        const record=change.resolutions.find(r=>r.conflictId===c.id)
        return <div className="review-item" key={c.id}>
          <code>{commandText(c.path).slice(1,-1)}</code>
          <div>候选来源 {source(c.taskId)}</div>
          {record ? <>
            <strong>{resolutions[record.resolution]} · {record.id.slice(0,8)}</strong>
            <div className="public-text">{record.reason}</div>
            <div>处理任务 {source(record.actorTaskId)}</div>
          </> : <strong className="danger">未解决</strong>}
          <details><summary>查看版本依据</summary>
            <div>分派基准 · {c.base??'不存在'}</div>
            <div>当前内容 · {c.ours??'不存在'}</div>
            <div>成员候选 · {c.theirs??'不存在'}</div>
            {record && <div>集成头 · {record.previousHead} → {record.newHead}</div>}
          </details>
        </div>
      })}
    </div>}
    <div className="review-section">
      <h4>集成验证 · {checks[verificationStatus(change.checks)]}</h4>
      {change.checks.map((item,i)=><div className="review-item" key={i}>
        <div className="row wrap">
          <strong>{item.phase==='prepare'?'准备':'测试'} · {checks[item.status]}</strong>
          <span>{item.summary}</span>
          {item.exitCode!==null && <small>退出码 {item.exitCode}</small>}
        </div>
        {item.reason && <div><small>原因 <code>{item.reason}</code></small></div>}
        <small>冻结版本 <code>{item.snapshotId}</code></small>
        {item.commandId && <div><small>命令 <code>{item.commandId}</code></small></div>}
        {item.outputRef && <EvidenceRecord api={api} task={round.root} id={item.outputRef} label="查看命令与输出"/>}
      </div>)}
    </div>
    <details className="review-id">
      <summary>版本与审阅摘要</summary>
      <p>初始基准 <code>{change.baseSnapshotId}</code></p>
      <p>冻结结果 <code>{change.resultSnapshotId}</code></p>
      <p>审阅摘要 <code>{change.reviewHash}</code></p>
      {change.decision && <p>用户决定 · {{apply:'应用',revise:'要求修改',discard:'放弃'}[change.decision.action]}
        {change.decision.acceptRisk && ' · 已单独接受验证风险'}</p>}
      {change.decision?.note && <div className="public-text">{change.decision.note}</div>}
    </details>
  </>
}

function Recovery({api,change,busy,act}:Pick<Props,'api'|'change'|'busy'|'act'>) {
  const [checked,setChecked]=useState(new Set<string>())
  const paths=change.error?.details?.paths??[]
  const current=change.state==='recovery_required'
  return <div className="warning recovery">
    <strong>{current?'本项目已暂停写回，请先核对以下路径':'本次核对已结束，原操作未成功'}</strong>
    <p>{change.error?.details?.suggestion}</p>
    <p>请保留现场和临时文件。临时文件可能是其他程序在写回期间保存的版本。</p>
    {paths.map(path=>{
      const file=change.files.find(f=>f.path===path)
      return <label key={path} className="review-ack">
        {current && <input type="checkbox" disabled={busy} checked={checked.has(path)} onChange={event=>{
          const next=new Set(checked)
          if (event.target.checked) next.add(path)
          else next.delete(path)
          setChecked(next)
        }}/>}
        <span><code>{commandText(path).slice(1,-1)}</code>
          <small>{file?.before ? '备份 '+change.baseSnapshotId+'/'+file.before :
            file ? '新增文件，无前像' : '目录或临时文件，需核对现场'}</small>
        </span>
      </label>
    })}
    {current && <>
      <p>请在本机处理后逐项勾选。结束核对只解除锁定，本轮按失败关闭，不再改动文件。</p>
      <button className="outline" disabled={busy || !recoveryReady(change,checked)}
        onClick={()=>void act(()=>api.resolveRecovery(change.sessionId,change,[...checked]))}>
        已核对 {checked.size}/{paths.length}，结束恢复
      </button>
    </>}
  </div>
}

export function ReviewEntry({api,change,round,path,busy,act,refresh}:Props) {
  const [note,setNote]=useState('')
  const [revise,setRevise]=useState(false)
  const [dialog,setDialog]=useState<'apply'|'discard'>()
  const [risk,setRisk]=useState(false)
  const [latest,setLatest]=useState<ChangeSet>()
  const [issue,setIssue]=useState('')
  const [retry,setRetry]=useState(0)
  const view=latest??change
  const needsRisk=verificationStatus(view.checks)!=='passed'
  const {root}=round
  const pending=view.state==='pending' && root.state==='reviewing'
  const applying=view.state==='applying'
  const recovery=view.state==='recovery_required' || view.state==='resolved'
  const allowed=canApply(view,root,risk)
  useEffect(()=>{
    if (view.state!=='applying') return
    return watchOperation(api,view,result=>{
      setLatest(result)
      setIssue('')
      void refresh()
    },setIssue)
  },[api,view,refresh,retry])

  function decide() {
    if (!dialog || busy || !pending || dialog==='apply' && !allowed) return
    const action=dialog
    setDialog(undefined)
    setRisk(false)
    void act(async()=>{
      const result=await api.decideChange(view.sessionId,view,{action,acceptRisk:action==='apply' && needsRisk && risk})
      if ('operationId' in result) setLatest({...view,state:'applying',operationId:result.operationId})
    })
  }
  const details=<ReviewDetails api={api} change={view} round={round}/>
  return <section className="change-summary review" aria-label={'变更 v'+view.revision}>
    <div className="row wrap review-title">
      <h3>变更 v{view.revision}</h3>
      <small>{view.files.length} 个文件</small>
      <span className="spacer"/>
      <strong role="status" className={'review-state '+view.state}>{states[view.state]}</strong>
    </div>
    {view.operationId && <div><small>操作号 <code>{view.operationId}</code></small></div>}
    {applying && <p>正在核对磁盘状态或等待项目锁。可刷新查看进展，请勿重复提交。</p>}
    {issue && <div className="error" role="alert">{issue}
      <button className="quiet" onClick={()=>{setIssue('');setRetry(retry+1);void refresh()}}>重新查询</button>
    </div>}
    {view.error && !recovery && <div className="warning" role="alert">
      <div>{view.error.message} · <code>{view.error.code}</code></div>
      {view.error.details?.paths?.map(p=><div key={p}><code>{commandText(p).slice(1,-1)}</code></div>)}
    </div>}
    {recovery && <Recovery api={api} change={view} act={act} busy={busy || root.state!=='recovery'}/>}
    {pending || recovery ? details :
      <details><summary>查看变更与验证记录</summary>{details}</details>}
    {pending && <>
      {needsRisk && <div className="warning">
        <strong>本版未通过全部验证</strong>
        <p>应用可能引入未发现的问题。请先查看验证记录，也可以要求主 Agent 修改后重新验证。</p>
        <label className="review-ack">
          <input type="checkbox" disabled={busy} checked={risk} onChange={event=>setRisk(event.target.checked)}/>
          我已了解并接受第 {view.revision} 版的验证风险
        </label>
      </div>}
      <div className="actions wrap">
        <button className="outline danger" disabled={busy} onClick={()=>setDialog('discard')}>放弃变更</button>
        <button className="outline" disabled={busy} aria-expanded={revise} onClick={()=>setRevise(!revise)}>
          {revise?'收起意见':'要求修改'}
        </button>
        <button className="primary" disabled={busy || !allowed} onClick={()=>setDialog('apply')}>应用到原项目</button>
      </div>
      {revise && <form onSubmit={event=>{
        event.preventDefault()
        if(!busy && canRevise(view,root,note))
          void act(()=>api.decideChange(view.sessionId,view,{action:'revise',note:note.trim(),acceptRisk:false}))
      }}>
        <label>修改意见<textarea value={note} onChange={event=>setNote(event.target.value)}
          rows={3} disabled={busy} placeholder="主 Agent 将从本版本继续修改，使用本轮剩余调用额度。"/></label>
        {!root.budget?.regularRemaining && <p>请先在下方追加额度，然后单独提交修改意见。</p>}
        <div className="actions">
          <button className="primary" disabled={busy || !canRevise(view,root,note)}>提交修改意见</button>
        </div>
      </form>}
      {dialog && <Dialog title={dialog==='apply'?'确认写回原项目':'放弃本次变更'} close={()=>setDialog(undefined)}>
        <p>第 {view.revision} 版 · {view.files.length} 个文件</p>
        <div className="review-target"><Icon name="folder" size={16}/><code>{path}</code></div>
        <small>审阅摘要 <code>{view.reviewHash}</code></small>
        {dialog==='apply'?<>
          <p>确认后将按照本版差异写入原项目。受理后无法停止，请等待最终结果。</p>
          {needsRisk && <p className="warning">本版未通过全部验证，你已勾选接受本版风险。</p>}
        </>:<p>本轮将关闭。审阅记录保留，原项目保持不变。</p>}
        <div className="actions">
          <button className="outline" onClick={()=>setDialog(undefined)}>返回</button>
          <button className={dialog==='apply'?'primary':'outline danger'} disabled={busy || dialog==='apply' && !allowed}
            onClick={decide}>{dialog==='apply'?'确认写回':'确认放弃'}</button>
        </div>
      </Dialog>}
    </>}
  </section>
}
