import { verificationStatus, type ChangeSet, type Task } from '../../shared/domain.ts'

export function reviewIdentity(change:ChangeSet) {
  return [change.sessionId,change.rootId,change.id,change.version,change.reviewHash].join('/')
}
function pending(change:ChangeSet,root:Task) {
  return root.id===change.rootId && root.sessionId===change.sessionId && root.state==='reviewing' &&
    change.state==='pending' && !!change.reviewHash && !change.decision && !change.operationId
}
export function canApply(change:ChangeSet,root:Task,accepted:boolean) {
  return pending(change,root) && !!change.files.length && !root.result?.outstanding.length &&
    change.files.every(f=>f.contentRef===change.resultSnapshotId && f.sourceTaskIds.length) &&
    !change.conflicts.some(c=>c.state==='open') && change.checks.every(c=>c.snapshotId===change.resultSnapshotId) &&
    (verificationStatus(change.checks)==='passed'||accepted)
}
export function canRevise(change:ChangeSet,root:Task,note:string) {
  return pending(change,root) && !!note.trim() && root.budget?.mode==='open' && !!root.budget.regularRemaining
}
export function recoveryReady(change:ChangeSet,checked:Set<string>) {
  const paths=change.error?.details?.paths
  return change.state==='recovery_required' && !!change.operationId && change.error?.code==='RECOVERY_REQUIRED' &&
    !!paths?.length && paths.length===checked.size && new Set(paths).size===paths.length && paths.every(p=>checked.has(p))
}
