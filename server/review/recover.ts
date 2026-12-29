import type { ChangeSet } from '../../shared/domain.ts'
import type { Journal } from '../storage/journal.ts'
import { loadSnapshot } from '../workspace/snapshot.ts'
import { complete, type Work, type Outcome, type Writer } from './application.ts'
import { reviewHash } from './integrity.ts'
import { undoBatch, writeBatch, WriteLog, type BatchInput } from './write-batch.ts'

function input(storage:string,work:Work):BatchInput {
  return {storage,project:work.project,base:work.base,head:work.head,
    operationId:work.change.operationId!,paths:work.change.files.map(f=>f.path)}
}

async function recover(db:Journal,change:ChangeSet,getInput:()=>BatchInput):Promise<Outcome> {
  const id=change.operationId!
  try {
    const data=db.writeLog(id)
    if (data===undefined) return {state:'rolled_back'}
    const log=WriteLog.parse(data)
    if (log.files.every(f=>f.state==='planned') && log.dirs.every(d=>d.state==='planned'))
      return {state:'rolled_back'}
    const paths=await undoBatch(getInput(),log,row=>db.checkpoint(id,row))
    return paths.length?{state:'recovery_required',paths}:{state:'rolled_back'}
  } catch {
    // 日志、项目身份或私有备份不可信。即使只有一个目标，也不得猜测应覆盖的文件。
    return {state:'recovery_required',paths:change.files.map(f=>f.path)}
  }
}

export function fileWriter(db:Journal,storage:string):Writer {
  return async work=>{
    const batch=input(storage,work)
    try {
      await writeBatch(batch,log=>db.checkpoint(batch.operationId,log))
      return {state:'applied'}
    } catch {
      // 使用最后一次已持久化的步骤，与进程中断走相同恢复路径。
      return recover(db,work.change,()=>batch)
    }
  }
}

// 仅在单实例启动、尚未监听时运行。已提交终态的 write_jobs 不在 pendingWrites 中。
export async function recoverWrites(db:Journal,storage:string) {
  for (const {operationId,sessionId,changeId} of db.pendingWrites()) {
    const change=db.get('change',sessionId,changeId)
    if (change?.operationId!==operationId || change.state!=='applying') throw new Error('写回记录不一致')
    const outcome=await recover(db,change,()=>{
      if (reviewHash(db,storage,change)!==change.reviewHash) throw new Error('审阅依据已变化')
      const project=db.getProject(db.get('session',sessionId,sessionId)!.projectId)!
      const load=(id:string)=>loadSnapshot(storage,id,db.snapshotRef(sessionId,change.rootId,id)!.manifestHash)
      return input(storage,{project,change,base:load(change.baseSnapshotId),head:load(change.resultSnapshotId)})
    })
    await complete(db,change,outcome)
  }
}
