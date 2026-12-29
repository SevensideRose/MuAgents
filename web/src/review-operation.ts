import type { ChangeSet } from '../../shared/domain.ts'
import { waitForRetry } from './events.ts'
import { SetupError, type Client } from './setup.ts'

function sameOperation(previous:ChangeSet, current:ChangeSet) {
  const decision = current.decision
  // 刚拿到 202 时只有操作号，决定记录要到第一次 GET 或会话快照才可见。
  return current.id===previous.id && current.sessionId===previous.sessionId && current.rootId===previous.rootId &&
    current.operationId===previous.operationId && current.reviewHash===previous.reviewHash &&
    current.revision===previous.revision && current.previousId===previous.previousId &&
    current.baseSnapshotId===previous.baseSnapshotId && current.resultSnapshotId===previous.resultSnapshotId &&
    decision?.action==='apply' && decision.reviewHash===previous.reviewHash &&
    (!previous.decision || decision.requestId===previous.decision.requestId &&
      decision.acceptRisk===previous.decision.acceptRisk)
}

function terminal({state,error,decision}:ChangeSet) {
  if (state==='applied') return error===null
  if (!error || error.requestId!==decision?.requestId) return false
  if (state==='rolled_back') return error.code==='WRITE_NOT_APPLIED'
  if (!error.details?.paths?.length) return false
  if (state==='stale') return error.code==='WORKSPACE_CHANGED'
  return (state==='recovery_required' || state==='resolved') && error.code==='RECOVERY_REQUIRED'
}

export function watchOperation(api:Pick<Client,'getChange'>, change:ChangeSet,
  update:(result:ChangeSet)=>void, failed:(message:string)=>void) {
  const controller = new AbortController()
  const {signal} = controller
  const unconfirmed = '暂时无法确认写回结果。请手动刷新查看本次操作。'

  async function poll() {
    if (change.state!=='applying') return
    if (!change.operationId || !change.reviewHash) return failed(unconfirmed)
    let previous = change
    let failures = 0
    let delay = 500
    while (!signal.aborted) {
      let result:ChangeSet
      try {
        result = await api.getChange(change.sessionId,change.id,signal)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof SetupError && (error.code==='UNAUTHORIZED' || error.code==='NOT_FOUND'))
          return failed(error.message)
        if (++failures>=3) return failed(unconfirmed)
        await waitForRetry(failures*1000,signal)
        continue
      }
      if (signal.aborted) return
      if (!sameOperation(previous,result)) return failed(unconfirmed)
      if (result.version>previous.version && terminal(result)) return update(result)
      if (result.state!=='applying' || result.error || result.version<previous.version) return failed(unconfirmed)
      previous = result
      failures = 0
      // 排队时持续低频读取。等待上一次读取结束，防止请求交叠或旧结果覆盖终态。
      await waitForRetry(delay,signal)
      delay = Math.min(5000,delay*2)
    }
  }
  void poll()
  return () => controller.abort()
}
