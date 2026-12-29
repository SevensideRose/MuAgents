import type { Id } from '../../shared/base.ts'
import type { Journal } from '../storage/journal.ts'
import type { Transaction } from '../storage/transaction.ts'
import { inspectPath } from './platform.ts'

// 仅在服务启动的独占恢复阶段，或指定轮次的执行循环和容器均已退出后调用。
// 启动时先撤销审批，再核对等待态与锁。同一事务最后才将任务标为中断。
export function recoverLocks(db: Journal, tx: Transaction, sid: Id, storage: string, rootId?: Id) {
  const session = tx.get('session', sid, sid)
  if (!session || rootId && (session.activeRootId !== rootId || tx.get('task', sid, rootId)?.state !== 'cancelling'))
    return
  const commands = db.commands(sid)
  const approvals = db.records('approval', sid)
  for (const w of db.records('workspace', sid)) {
    if (rootId && w.rootId !== rootId || !['ready', 'frozen'].includes(w.state) ||
        session.activeRootId === w.rootId && session.state !== 'active') continue
    const lock = db.workspaceLock(w.id)
    if (!lock || db.copyHolds(w.id) || db.removalPlan(w.id)) continue
    const owner = tx.get('task', sid, w.ownerTaskId)
    const ref = db.copyRef(sid, w.rootId, w.id)
    if (owner?.rootId !== w.rootId || ref?.taskId !== owner.id || ref.storageRef !== w.storageRef ||
        ref.baseSnapshotId !== w.baseSnapshotId || db.baseline(sid, w.rootId)?.id !== w.rootSnapshotId ||
        !db.snapshotRef(sid, w.rootId, w.baseSnapshotId) ||
        (w.kind === 'verification' ? owner.id !== w.rootId : owner.workspaceId !== w.id)) continue

    if (approvals.some(a => a.workspaceId === w.id && (a.state === 'pending' || a.state === 'granted')) ||
        commands.some(c => c.workspaceId === w.id && c.state !== 'cleaned')) continue
    if (lock.purpose === 'container') {
      if (w.state !== 'ready') continue
      const recorded = commands.filter(c => c.lockToken === lock.token)
      if (recorded.length) {
        if (recorded.length !== 1 || recorded[0]!.workspaceId !== w.id || recorded[0]!.taskId !== owner.id ||
            recorded[0]!.rootId !== w.rootId || recorded[0]!.state !== 'cleaned') continue
      } else {
        // 缺少命令记录本身不能证明容器已停止。只有仍在等本次审批的任务能证明尚未核销。
        const last = approvals.findLast(a => a.taskId === owner.id)
        if (owner.state !== 'waiting_approval' || last?.workspaceId !== w.id || last.consumedAt ||
            !['revoked', 'denied', 'expired'].includes(last.state) ||
            commands.some(c => c.commandId === last.commandId)) continue
      }
    } else if (lock.purpose !== 'freeze' && !(lock.purpose === 'files' && w.state === 'ready')) continue

    try {
      const directory = inspectPath(storage, w.storageRef)
      if (directory.kind !== 'directory' || directory.identity !== ref.identity) continue
    } catch { continue }
    tx.unlockCopy(w.id, lock.token)
  }
}
