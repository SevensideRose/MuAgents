import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Id } from '../../shared/base.ts'
import { ChangeSet, Check, type Evidence, type Result } from '../../shared/domain.ts'
import { Command } from '../../shared/tools.ts'
import { children, unfinished } from '../core/delegate.ts'
import { mainForVersion } from '../models/team.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import { Integration } from '../workspace/integrate.ts'
import { inspectPath } from '../workspace/platform.ts'
import { loadSnapshot, type Snapshot } from '../workspace/snapshot.ts'

function stale(): never { throw failure(409, 'REVIEW_STALE') }

// 同名、同内容的替代目录也不属于登记的历史资料。
export function verifyHistoryIdentity(db: Journal, storage: string, ref: { id: Id, repoId: Id }) {
  for (const id of [ref.id,ref.repoId]) {
    const item = inspectPath(storage,id)
    if (item.kind !== 'directory' || item.identity !== db.historyIdentity(id)) stale()
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')
}

// 与 Verification 保存的脱敏记录核对。没有启动的步骤不能提供凭空的命令或输出。
const Step = z.strictObject({
  ...Check.shape, command: Command, network: z.boolean(), imageId: z.string().nullable(),
  durationMs: z.number().nonnegative(), output: z.string(), truncated: z.boolean(), paths: z.array(z.string()),
})

function evidence(db: Journal, change: ChangeSet, result: Result) {
  const { sessionId, rootId, checks, resultSnapshotId } = change
  const current = db.get('change', sessionId, change.id)
  if (current && (current.state === 'verifying' || current.state === 'pending') &&
      !isDeepStrictEqual(checks, current.checks)) stale()
  const hashes = new Map<Id, string>()
  function load(id: Id): Evidence {
    const item = db.evidence(sessionId, id)
    if (item?.id !== id || item.taskId !== rootId) stale()
    hashes.set(id, digest(item))
    return item
  }
  for (const id of result.evidenceIds) load(id)
  for (const remedy of result.remedies ?? []) for (const id of remedy.evidenceIds) load(id)
  const commands = new Set<Id>()
  let tests = false, blocked = false
  const workspaceId = checks[0]?.workspaceId
  const runs = new Map(workspaceId ? db.commands(sessionId).filter(c => c.workspaceId === workspaceId)
    .map(c => [c.commandId, c]) : [])
  if (workspaceId) {
    const copy = db.get('workspace', sessionId, workspaceId)
    if (copy?.kind !== 'verification' || copy.ownerTaskId !== rootId || copy.rootId !== rootId ||
        copy.baseSnapshotId !== resultSnapshotId || copy.rootSnapshotId !== change.baseSnapshotId ||
        copy.headSnapshotId !== resultSnapshotId || copy.state !== 'released') stale()
  }
  for (const check of checks) {
    const { commandId, outputRef, status, phase, reason } = check
    if (check.snapshotId !== resultSnapshotId || check.workspaceId !== workspaceId ||
        tests && phase !== 'test' || blocked && (status !== 'blocked' || commandId)) stale()
    tests ||= phase === 'test'
    if (status === 'not_run') {
      if (checks.length !== 1 || workspaceId || commandId || outputRef || check.exitCode !== null || !reason) stale()
      continue
    }
    if (!workspaceId || !commandId) {
      if (!blocked || outputRef || check.exitCode !== null || !reason) stale()
      continue
    }
    if (!outputRef || commands.has(commandId)) stale()
    commands.add(commandId)
    const item = load(outputRef)
    const { command, network, imageId, durationMs, output, truncated, paths, ...saved } = Step.parse(JSON.parse(item.text))
    const run = runs.get(commandId)
    // 在创建作业前受阻时可没有执行登记。实际通过的命令必须有匹配且已经回收的作业。
    if (!isDeepStrictEqual(saved, check) || item.summary !== check.summary || truncated !== item.truncated ||
        run && (run.taskId !== rootId || run.rootId !== rootId || run.imageId !== imageId || run.state !== 'cleaned') ||
        phase === 'test' && network || status === 'passed' && (reason || paths.length || !run?.containerId)) stale()
    blocked = status === 'blocked' || phase === 'prepare' && status !== 'passed' ||
      reason === 'VERIFICATION_INPUT_CHANGED'
  }
  if (!tests) stale()
  return [...hashes]
}

function material(db: Journal, storage: string, change: ChangeSet) {
  const { sessionId, rootId, baseSnapshotId, resultSnapshotId, files, sourceTaskIds, conflicts, resolutions } = change
  const session = db.get('session', sessionId, sessionId)
  const task = db.get('task', sessionId, rootId)
  const applying = change.state === 'applying'
  if (applying && (session?.state !== 'applying' || task?.state !== 'applying' ||
      change.decision?.action !== 'apply' || !change.operationId || !change.reviewHash ||
      !change.decision.acceptRisk && change.checks.some(c=>c.status !== 'passed'))) stale()
  if (session?.activeRootId !== rootId || task?.rootId !== rootId ||
      task.agentId !== mainForVersion(db, session, task.teamVersion) ||
      !task.workspaceId || task.result?.patchId !== resultSnapshotId || task.result.outstanding.length ||
      !applying && (!['running','reviewing'].includes(task.state) || !['active','reviewing'].includes(session.state) ||
      !['verifying','pending'].includes(change.state) || change.decision) || change.error || !files.length) stale()
  const project = db.getProject(session.projectId) ?? stale()
  const baseline = db.baseline(sessionId, rootId)
  const main = db.get('workspace', sessionId, task.workspaceId)
  if (baseline?.id !== baseSnapshotId || main?.kind !== 'integration' || main.state !== 'frozen' ||
      main.rootSnapshotId !== baseSnapshotId || main.headSnapshotId !== resultSnapshotId ||
      main.ownerTaskId !== rootId || main.rootId !== rootId) stale()

  const snapshots = new Map<Id, Snapshot>()
  function snapshot(id: Id) {
    const saved = snapshots.get(id)
    if (saved) return saved
    const ref = db.snapshotRef(sessionId, rootId, id)
    if (!ref) stale()
    verifyHistoryIdentity(db,storage,ref)
    const entry = loadSnapshot(storage, id, ref.manifestHash)
    if (entry.projectId !== project.projectId || entry.identityHash !== project.identityHash) stale()
    snapshots.set(id, entry)
    return entry
  }
  const base = snapshot(baseSnapshotId)
  if (base.manifestHash !== baseline.manifestHash || !isDeepStrictEqual(base.excluded, baseline.excluded) ||
      db.snapshotRef(sessionId, rootId, baseSnapshotId)?.sourceWorkspace !== null) stale()
  snapshot(resultSnapshotId)

  // diff 同时复核私有 Git 对象、逐文件内容、有效模式、文件 ID 和来源。
  const diff = new Integration(db, storage).diff(sessionId, rootId)
  const sources = [...new Set(diff.flatMap(file => file.sourceTaskIds))]
  if (!isDeepStrictEqual(files, diff) || !isDeepStrictEqual(sources, sourceTaskIds)) stale()

  const op = { sessionId, rootId, taskId: rootId, epoch: task.epoch, requestId: change.id }
  if (unfinished(db, op, task.result.remedies).length) stale()
  const members = children(db, op).map(child => {
    const { id, agentId, goal, criteria, replacesId, state, workspaceId, result } = child
    const decision = db.integrationDecision(sessionId, rootId, id)
    if (state === 'succeeded' ? decision?.taskId !== id || !result?.patchId : state !== 'failed' || decision) stale()
    const workspace = workspaceId && db.get('workspace', sessionId, workspaceId)
    if (decision && (!workspace || workspace.kind !== 'member' || workspace.rootId !== rootId ||
        workspace.ownerTaskId !== id || workspace.headSnapshotId !== result?.patchId ||
        workspace.rootSnapshotId !== baseSnapshotId || workspace.state !== 'frozen')) stale()
    return { id, agentId, goal, criteria, replacesId, state, decision, patchId: result?.patchId,
      baseId: workspace ? workspace.baseSnapshotId : null }
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const accepted = new Map(members.filter(m => m.decision?.action === 'accept').map(m => [m.id, m]))
  if (sources.some(id => id !== rootId && !accepted.has(id))) stale()

  const resolved = new Map<Id, string>()
  if (conflicts.length !== resolutions.length || new Set(conflicts.map(c => c.id)).size !== conflicts.length) stale()
  for (const conflict of conflicts) {
    const member = accepted.get(conflict.taskId)
    const record = resolutions.find(r => r.conflictId === conflict.id)
    if (conflict.state !== 'resolved' || !member?.baseId || !member.patchId || !member.decision ||
        !record || resolved.has(record.id) || record.actorTaskId !== rootId) stale()
    const file = (id: Id) => {
      const entry = snapshot(id).files.find(f => f.path === conflict.path)
      return entry && { hash: entry.hash, executable: entry.executable }
    }
    const ours = file(member.decision.from), theirs = file(member.patchId)
    if ((file(member.baseId) ? member.baseId : null) !== conflict.base ||
        (ours ? member.decision.from : null) !== conflict.ours || (theirs ? member.patchId : null) !== conflict.theirs ||
        !isDeepStrictEqual(file(record.previousHead), ours)) stale()
    const next = file(record.newHead)
    if (record.resolution === 'keep_current' && !isDeepStrictEqual(next, ours) ||
        record.resolution === 'take_incoming' && !isDeepStrictEqual(next, theirs) ||
        record.resolution === 'delete' && next || record.resolution === 'write_merged' && !next) stale()
    resolved.set(record.id, conflict.path)
  }
  for (const file of files) {
    if (file.resolutionIds.some(id => resolved.get(id) !== file.path)) stale()
  }
  const manifests = [...snapshots.values()].map(({ id, manifestHash }) => ({ id, manifestHash }))
  return { project, sessionId, rootId, agentId: task.agentId, teamVersion: task.teamVersion, result: task.result,
    changeId: change.id, revision: change.revision, previousId: change.previousId, baseSnapshotId, resultSnapshotId,
    manifests, files, sourceTaskIds, members, conflicts, resolutions, checks: change.checks,
    evidence: evidence(db, change, task.result) }
}

// 仅读取本轮持久记录与私有区。允许交付和重启共用，调用方在同一事务中保存或比对摘要。
export function reviewHash(db: Journal, root: string, change: ChangeSet): string {
  try {
    // 固定字段顺序，排除状态、行版本、更新时间及摘要自身。
    return digest(material(db, root, ChangeSet.parse(change)))
  } catch { stale() }
}
