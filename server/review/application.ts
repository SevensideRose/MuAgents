import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import { setImmediate as defer } from 'node:timers/promises'
import type { ApiError, Id } from '../../shared/base.ts'
import type { ChangeSet, Decision, Task } from '../../shared/domain.ts'
import type { ApplyAccepted } from '../../shared/http.ts'
import { changeState } from '../core/lifecycle.ts'
import { saveSession, saveTask } from '../core/sessions.ts'
import type { Journal } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { Retention } from '../workspace/retention.ts'
import { loadSnapshot, type Project, type Snapshot } from '../workspace/snapshot.ts'
import { reviewHash } from './integrity.ts'
import { preflight } from './preflight.ts'

export interface Work {
  project: Project
  change: ChangeSet
  base: Snapshot
  head: Snapshot
}
export type Outcome = {state:'applied'} | {state:'rolled_back'} |
  {state:'recovery_required', paths:string[]} | {state:'stale', paths:string[]}
export type Writer = (work: Work) => Promise<Outcome>

function contains(parent:string,child:string) {
  const path = relative(parent,child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..'+sep)
}
function overlap(left:string,right:string) {
  return contains(left,right) || contains(right,left)
}

// 服务按本机用户单实例运行。排队项也参与互斥，避免后到的子目录绕过正在排队的父目录。
export function projectLocks() {
  const queue = new Map<Promise<void>,string>()
  return async (path:string, run:()=>Promise<void>) => {
    const blockers = [...queue].filter(([,other])=>overlap(path,other)).map(([job])=>job)
    const job = Promise.allSettled(blockers).then(run)
    queue.set(job,path)
    try { await job } finally { queue.delete(job) }
  }
}

export function projectBlocked(db:Journal, project:Project) {
  return db.listSessions().some(s => {
    if (s.state !== 'recovery') return false
    const other = db.getProject(s.projectId)
    return !other || overlap(project.canonicalPath,other.canonicalPath)
  })
}

function describe(change:ChangeSet, result:Outcome): ApiError|null {
  const requestId = change.decision!.requestId
  const common = {requestId,retryable:false}
  switch (result.state) {
    case 'applied': return null
    case 'stale': return { ...common,code:'WORKSPACE_CHANGED', details:{paths:result.paths},
      message:'项目或父目录身份、文件类型、内容、模式或路径占用已变化。本批未写入，请重新发起任务。' }
    case 'rolled_back': return { ...common,code:'WRITE_NOT_APPLIED',message:'本批未应用，请检查本机文件和存储状态。' }
    case 'recovery_required': return { ...common,code:'RECOVERY_REQUIRED', details:{paths:result.paths,
      suggestion:'请在本机 MuAgents 数据目录中核对基准副本 '+change.baseSnapshotId+
        '/manifest.json。文件备份位于该目录下，以原始 SHA-256 命名。新增项没有前像。核对后须重新发起任务。'},
      message:'无法安全恢复全部文件。请核对列出的路径和本机备份。' }
  }
}

export async function complete(db:Journal, change:ChangeSet, result:Outcome) {
  const {sessionId:sid,rootId,id} = change
  await db.write(tx=>{
    const row = tx.get('change',sid,id)
    const task = tx.get('task',sid,rootId)!
    const session = tx.get('session',sid,sid)!
    if (row?.state !== 'applying' || row.operationId !== change.operationId || task.state !== 'applying' ||
        session.state !== 'applying' || session.activeRootId !== rootId) throw failure(409,'REVIEW_STALE')
    const now = new Date().toISOString()
    const error = describe(row,result)
    const recovery = result.state === 'recovery_required'
    changeState(tx,{...row,version:row.version+1,updatedAt:now,state:result.state,error},task.agentId)
    saveTask(tx,{...task,state:recovery?'recovery':error?'failed':'succeeded',version:task.version+1,
      reason:error?.code ?? null,error,updatedAt:now,endedAt:recovery?null:now})
    saveSession(tx,{...session,state:recovery?'recovery':'idle',activeRootId:recovery?rootId:null,
      updatedAt:now,version:session.version+1})
  })
}

export function application(db: Journal, storage: string, write:Writer) {
  const lock = projectLocks()
  const retention = new Retention(db,storage)
  // 终态提交若遇到磁盘故障，数据库仍是 applying。下次启动恢复前，同进程不得继续写入重叠项目。
  const interrupted = new Set<string>()
  const blocked = (p:Project) => [...interrupted].some(path=>overlap(path,p.canonicalPath)) || projectBlocked(db,p)

  function accept(tx:Transaction, task:Task, change:ChangeSet, decision:Decision) {
    const session = tx.get('session',task.sessionId,task.sessionId)!
    const project = tx.getProject(session.projectId)!
    if (blocked(project)) throw failure(409,'RECOVERY_REQUIRED')
    const operationId = randomUUID()
    const now = new Date().toISOString()
    const accepted: ApplyAccepted = {operationId,changeId:change.id,state:'applying'}
    changeState(tx,{...change,decision,operationId,version:change.version+1,state:'applying',
      updatedAt:now,decidedAt:now},task.agentId)
    saveTask(tx,{...task,state:'applying',version:task.version+1,updatedAt:now})
    saveSession(tx,{...session,state:'applying',version:session.version+1,updatedAt:now})
    return {accepted,project,sessionId:task.sessionId}
  }

  async function run({accepted,project,sessionId}:ReturnType<typeof accept>) {
    await lock(project.canonicalPath,async()=>{
      // 受理先返回。取得锁后从持久化资料重建工作项，不沿用排队前的文件检查。
      await defer()
      const change = db.get('change',sessionId,accepted.changeId)
      if (change?.state !== 'applying' || change.operationId !== accepted.operationId) return
      const {rootId,files} = change
      let result:Outcome
      let started = false
      try {
        if (blocked(project) || reviewHash(db,storage,change) !== change.reviewHash ||
            db.get('session',sessionId,sessionId)?.projectId !== project.projectId) throw failure(409,'REVIEW_STALE')
        const snapshot = (id:Id) => loadSnapshot(storage,id,db.snapshotRef(sessionId,rootId,id)!.manifestHash)
        const base = snapshot(change.baseSnapshotId), head = snapshot(change.resultSnapshotId)
        const paths = preflight(project,base,head,files)
        if (paths.length) result = {state:'stale',paths}
        else {
          started = true
          result = await write({project,change,base,head})
        }
      } catch {
        result = started ? {state:'recovery_required',paths:files.map(f=>f.path)} : {state:'rolled_back'}
      }
      try { await complete(db,change,result) }
      catch (error) {
        interrupted.add(project.canonicalPath)
        throw error
      }
      if (result.state !== 'recovery_required') {
        for (const w of db.records('workspace',sessionId)) {
          if (w.rootId === rootId && w.state !== 'released') await retention.collect(sessionId,rootId,w.id)
        }
      }
    })
  }
  return {accept,run}
}
