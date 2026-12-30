import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Hash, Id } from '../../shared/base.ts'
import { AgentProfile, ApprovalRequest, ChangeSet, Evidence, Exclusion, Message, ModelProfile, Op, Session, Task, TaskOutput, Usage, Workspace } from '../../shared/domain.ts'
import type { Snapshot } from '../workspace/snapshot.ts'
import { AgentEvent, EventInput } from '../../shared/events.ts'
import { Project } from '../../shared/http.ts'
import { IntegrationDecision, Sources } from '../workspace/lineage.ts'
import { CommandRecord } from '../sandbox/runtime-schema.ts'

const schemas = { session: Session, task: Task, change: ChangeSet, approval: ApprovalRequest, workspace: Workspace }
type Kind = keyof typeof schemas
type RecordFor<K extends Kind> = ReturnType<(typeof schemas)[K]['parse']>

// 错误只能持久化运行时的固定错误码和重试标志，不接受供应商原文。
const modelCode = z.string().pipe(z.enum(['MODEL_AUTH', 'MODEL_TOOLS_UNAVAILABLE', 'MODEL_UNAVAILABLE',
  'MODEL_CANCELLED', 'MODEL_TIMEOUT', 'MODEL_INTERRUPTED', 'MODEL_REDIRECT', 'CONTEXT_LIMIT'])).catch('MODEL_INTERRUPTED')
export const CallResult = z.strictObject({
  reason: z.enum(['stop', 'toolUse', 'length', 'error']),
  error: z.strictObject({ code: modelCode, retryable: z.boolean() }).nullable(),
  usage: Usage,
}).refine(r => (r.reason === 'error') === (r.error !== null) &&
  (r.usage.totalCalls === 1 || (r.usage.totalCalls === 0 && r.reason === 'error')))

export function failure(status: number, code: string) {
  return Object.assign(new Error(code), { status, code })
}

export function getRecord<K extends Kind>(db: DatabaseSync, kind: K, sessionId: Id, id: Id): RecordFor<K> | undefined {
  const row = db.prepare('SELECT body FROM records WHERE kind=? AND session_id=? AND id=?').get(kind, sessionId, id)
  if (row) return schemas[kind].parse(JSON.parse(String(row.body))) as RecordFor<K>
}

export function getModel(db: DatabaseSync, id: Id, version?: number): ModelProfile | undefined {
  const row = version === undefined
    ? db.prepare('SELECT body FROM models WHERE id=? ORDER BY version DESC LIMIT 1').get(id)
    : db.prepare('SELECT body FROM models WHERE id=? AND version=?').get(id, version)
  if (row) return ModelProfile.parse(JSON.parse(String(row.body)))
}

export function isRevoked(db: DatabaseSync, ref: Id) {
  return !!db.prepare('SELECT 1 FROM revoked_keys WHERE ref=?').get(ref)
}

export function getTeam(db: DatabaseSync, sessionId: Id, version: number) {
  const rows = db.prepare(`SELECT body FROM team_members WHERE session_id=? AND team_version=?
    AND (body ->> 'state')='active' ORDER BY position`).all(sessionId, version)
  const [main, ...members] = rows.map(row => AgentProfile.parse(JSON.parse(String(row.body))))
  if (!main) return
  if (main.kind !== 'main' || members.some(m => m.kind !== 'member')) throw failure(503, 'STORAGE_UNAVAILABLE')
  return { main, members }
}

export function getProject(db: DatabaseSync, id: Id) {
  const row = db.prepare(`SELECT project_id AS projectId,canonical_path AS canonicalPath,identity_hash AS identityHash
    FROM projects WHERE project_id=?`).get(id)
  if (row) return Project.parse(row)
}

export class Transaction {
  #db: DatabaseSync
  #open = true
  #touched = new Set<Id>()

  #buffer: Map<Id, AgentEvent[]>
  constructor(db: DatabaseSync, buffer = new Map<Id, AgentEvent[]>()) {
    this.#db = db
    this.#buffer = buffer
  }
  #check() {
    if (!this.#open || !this.#db.isTransaction) throw new Error('事务已结束')
  }
  end() { this.#open = false }

  // 已释放的占位保留唯一 ID，防止迟到重放再次发送。已有输出或用量也证明调用已发出。
  recordReservation(input: Op, id: Id, action: 'reserve' | 'release', agent: AgentProfile) {
    this.#check()
    const { sessionId, rootId, taskId, epoch, requestId } = Op.parse(input)
    const callId = Id.parse(id)
    const known = this.#db.prepare(`SELECT 1 FROM events WHERE body ->> 'type'='usage.recorded'
        AND body ->> '$.payload.callId'=?
      UNION ALL SELECT 1 FROM messages WHERE body ->> 'author'='main' AND body ->> 'callId'=?
      UNION ALL SELECT 1 FROM member_outputs WHERE call_id=? LIMIT 1`).get(callId, callId, callId)
    if (known) throw failure(409, 'CALL_MISMATCH')
    const scope = [callId, sessionId, rootId, taskId, epoch, requestId]
    const result = action === 'reserve'
      ? this.#db.prepare(`INSERT INTO call_reservations(call_id,session_id,root_id,task_id,epoch,request_id,
           model_id,model_version,started_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id) DO NOTHING`)
        .run(...scope, agent.modelProfileId, agent.modelProfileVersion, new Date().toISOString())
      : this.#db.prepare(`UPDATE call_reservations SET released=1 WHERE call_id=? AND session_id=? AND root_id=?
           AND task_id=? AND epoch=? AND request_id=? AND released=0
           AND (outcome IS NULL OR outcome ->> '$.usage.totalCalls'=0)`).run(...scope)
    if (result.changes !== 1) throw failure(409, 'CALL_MISMATCH')
  }

  // 以请求发出时的身份匹配。即使任务已经取消，也允许原请求保存终态，不能覆盖首次结果。
  recordOutcome(input: Op, id: Id, data: z.input<typeof CallResult>) {
    this.#check()
    const { sessionId, rootId, taskId, epoch, requestId } = Op.parse(input)
    const body = JSON.stringify(CallResult.parse(data))
    const result = this.#db.prepare(`UPDATE call_reservations SET ended_at=coalesce(ended_at,?),outcome=?
      WHERE call_id=? AND session_id=? AND root_id=? AND task_id=? AND epoch=? AND request_id=?
      AND started_at IS NOT NULL AND ((outcome IS NULL AND released=0) OR outcome=?)`)
      .run(new Date().toISOString(), body, Id.parse(id), sessionId, rootId, taskId, epoch, requestId, body)
    if (result.changes !== 1) throw failure(409, 'CALL_MISMATCH')
  }

  saveCommand(input: CommandRecord) {
    this.#check()
    const record = CommandRecord.parse(input)
    const { commandId, sessionId, taskId, workspaceId } = record
    const workspace = this.get('workspace', sessionId, workspaceId)
    if (workspace?.ownerTaskId !== taskId || workspace.rootId !== record.rootId)
      throw failure(409, 'TASK_STALE')
    const row = this.#db.prepare('SELECT body FROM command_runs WHERE command_id=?').get(commandId)
    if (row) {
      const prev = CommandRecord.parse(JSON.parse(String(row.body)))
      if (prev.sessionId !== sessionId || prev.taskId !== taskId || prev.workspaceId !== workspaceId ||
          prev.rootId !== record.rootId || prev.epoch !== record.epoch || prev.lockToken !== record.lockToken ||
          prev.backend !== record.backend || prev.temporaryIdentity && prev.temporaryIdentity !== record.temporaryIdentity ||
          prev.imageId !== record.imageId || prev.containerId && prev.containerId !== record.containerId ||
          prev.state === 'cleaned' && record.state !== 'cleaned' ||
          prev.state === 'started' && record.state === 'creating') throw failure(409, 'TASK_STALE')
    }
    this.#db.prepare(`INSERT INTO command_runs VALUES(?,?,?,?,?)
      ON CONFLICT(command_id) DO UPDATE SET body=excluded.body`)
      .run(commandId, sessionId, taskId, workspaceId, JSON.stringify(record))
  }

  saveEvidence(sessionId: Id, input: Evidence) {
    const value = Evidence.parse(input)
    if (!this.get('task', sessionId, value.taskId)) throw failure(404, 'NOT_FOUND')
    this.#db.prepare('INSERT INTO evidence VALUES(?,?,?,?)')
      .run(value.id, sessionId, value.taskId, JSON.stringify(value))
  }

  #projectText(event: AgentEvent) {
    const { sessionId, taskId, rootId, at } = event
    if (event.type === 'message.delta' || event.type === 'message.done') {
      const { callId, text, messageId } = event.payload
      const row = this.#db.prepare('SELECT body FROM messages WHERE id=?').get(messageId)
      const first = row && Message.parse(JSON.parse(String(row.body)))
      if (!rootId || taskId !== rootId || first && (first.sessionId !== sessionId || first.rootId !== rootId ||
          first.callId !== callId || first.state !== 'streaming') ||
          this.#db.prepare('SELECT 1 FROM member_outputs WHERE call_id=?').get(callId))
        throw failure(409, 'CALL_MISMATCH')
      const value = Message.parse({ id: messageId, sessionId, rootId, author: 'main', callId, at: first?.at ?? at,
        ...(event.type === 'message.delta' ? { text: (first?.text ?? '') + text, state: 'streaming' }
          : { text, state: event.payload.state }) })
      this.#db.prepare(`INSERT INTO messages VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`)
        .run(messageId, sessionId, rootId, JSON.stringify(value))
      this.#db.prepare("UPDATE records SET body=json_set(body,'$.lastMessageAt',?,'$.updatedAt',?) WHERE id=?")
        .run(at, at, sessionId)
    } else if (event.type === 'task.output.delta' || event.type === 'task.output.done') {
      const { callId, text } = event.payload
      const row = this.#db.prepare('SELECT body FROM member_outputs WHERE call_id=?').get(callId)
      const first = row && TaskOutput.parse(JSON.parse(String(row.body)))
      if (!rootId || taskId === rootId || first && (first.taskId !== taskId || first.state !== 'streaming') ||
          this.#db.prepare("SELECT 1 FROM messages WHERE body ->> 'callId'=?").get(callId))
        throw failure(409, 'CALL_MISMATCH')
      const value = TaskOutput.parse({ callId, taskId,
        ...(event.type === 'task.output.delta' ? { text: (first?.text ?? '') + text, state: 'streaming' }
          : { text, state: event.payload.state }) })
      this.#db.prepare(`INSERT INTO member_outputs VALUES(?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET body=excluded.body`)
        .run(callId, sessionId, taskId, JSON.stringify(value))
    }
  }

  markRewrite(id: Id, path: string) {
    this.#check()
    return this.#db.prepare('INSERT OR IGNORE INTO rewrites VALUES(?,?)').run(id, path).changes === 1
  }

  undoRewrite(id: Id, path: string) {
    this.#check()
    this.#db.prepare('DELETE FROM rewrites WHERE workspace_id=? AND path=?').run(id, path)
  }

  protectHistory(id: Id, identity: string) {
    this.#check()
    const old = this.#db.prepare('SELECT directory_identity FROM history_roots WHERE resource_id=?').get(Id.parse(id))
    if (!identity || old && old.directory_identity !== identity) throw failure(409, 'UNSAFE_PATH')
    if (!old) this.#db.prepare('INSERT INTO history_roots VALUES(?,?)').run(id, identity)
  }

  saveSources(snapshotId: Id, sources: Sources) {
    this.#check()
    this.#db.prepare('INSERT INTO lineage VALUES(?,?)').run(snapshotId, JSON.stringify(Sources.parse(sources)))
  }

  decideIntegration(sessionId: Id, rootId: Id, decision: IntegrationDecision) {
    const value = IntegrationDecision.parse(decision)
    if (this.get('task', sessionId, value.taskId)?.parentId !== rootId) throw failure(404, 'NOT_FOUND')
    this.#db.prepare('INSERT INTO integrations VALUES(?,?,?,?)')
      .run(sessionId, rootId, value.taskId, JSON.stringify(value))
  }

  appendUserMessage(message: Message) {
    this.#check()
    const value = Message.parse(message)
    if (value.author !== 'user' || value.state !== 'complete' ||
        this.get('session', value.sessionId, value.sessionId)?.activeRootId !== value.rootId ||
        this.get('task', value.sessionId, value.rootId)?.rootId !== value.rootId)
      throw failure(409, 'SESSION_STATE_MISMATCH')
    this.#db.prepare('INSERT INTO messages VALUES(?,?,?,?)')
      .run(value.id, value.sessionId, value.rootId, JSON.stringify(value))
  }

  getProject(id: Id) {
    this.#check()
    return getProject(this.#db, id)
  }

  saveProject(project: Project) {
    this.#check()
    const value = Project.parse(project)
    this.#db.prepare('INSERT INTO projects VALUES(?,?,?)').run(value.projectId, value.canonicalPath, value.identityHash)
  }

  saveBaseline(sessionId: Id, rootId: Id, snapshot: Snapshot) {
    const session = this.get('session', sessionId, sessionId)
    const task = this.get('task', sessionId, rootId)
    if (session?.activeRootId !== rootId || task?.rootId !== rootId || session.projectId !== snapshot.projectId ||
        this.getProject(session.projectId)?.identityHash !== snapshot.identityHash)
      throw failure(409, 'PROJECT_CHANGED')
    this.#db.prepare('INSERT INTO baselines VALUES(?,?,?,?,?)').run(sessionId, rootId, Id.parse(snapshot.id),
      Hash.parse(snapshot.manifestHash), JSON.stringify(Exclusion.array().parse(snapshot.excluded)))
  }

  saveSnapshotRef(sessionId: Id, rootId: Id, snapshot: Snapshot, source: Id | null, git: { repoId: Id; commit: Hash }) {
    const session = this.get('session', sessionId, sessionId)
    if (session?.activeRootId !== rootId || session.projectId !== snapshot.projectId ||
        this.getProject(session.projectId)?.identityHash !== snapshot.identityHash) throw failure(409, 'PROJECT_CHANGED')
    if (source === null) {
      if (!this.#db.prepare(`SELECT 1 FROM baselines WHERE session_id=? AND root_id=? AND snapshot_id=? AND manifest_hash=?`)
        .get(sessionId, rootId, snapshot.id, snapshot.manifestHash)) throw failure(409, 'BASE_MISMATCH')
    } else {
      const value = this.get('workspace', sessionId, source)
      if (!value || value.rootId !== rootId || value.kind === 'verification' || value.state !== 'frozen' ||
          value.headSnapshotId !== snapshot.id || value.manifestHash !== snapshot.manifestHash)
        throw failure(409, 'BASE_MISMATCH')
    }
    this.#db.prepare('INSERT INTO snapshot_refs VALUES(?,?,?,?,?,?,?)').run(Id.parse(snapshot.id),
      sessionId, rootId, Hash.parse(snapshot.manifestHash), source, Id.parse(git.repoId), Hash.parse(git.commit))
  }

  saveCopyRef(workspace: Workspace, identity: string) {
    this.#check()
    const { id, sessionId, rootId, ownerTaskId, baseSnapshotId, storageRef } = workspace
    const saved = this.get('workspace', sessionId, id)
    if (!identity || saved?.storageRef !== storageRef || saved.ownerTaskId !== ownerTaskId || saved.rootId !== rootId ||
        saved.baseSnapshotId !== baseSnapshotId || !this.#db.prepare(`SELECT 1 FROM snapshot_refs
          WHERE session_id=? AND root_id=? AND snapshot_id=? AND manifest_hash=?`)
          .get(sessionId, rootId, baseSnapshotId, saved.manifestHash)) throw failure(409, 'BASE_MISMATCH')
    this.#db.prepare('INSERT INTO copy_refs VALUES(?,?,?,?,?,?,?)')
      .run(id, sessionId, rootId, ownerTaskId, baseSnapshotId, storageRef, identity)
  }

  lockCopy(workspaceId: Id, purpose: 'container' | 'files' | 'freeze' | 'integrate') {
    this.#check()
    const integrating = purpose === 'integrate'
    if (!this.#db.prepare(`SELECT id FROM records WHERE id=? AND kind='workspace' AND state=?
        AND (?=0 OR (body ->> 'kind')='integration')`)
      .get(workspaceId, integrating ? 'frozen' : 'ready', Number(integrating)))
      throw failure(409, 'WORKSPACE_UNAVAILABLE')
    const token = randomUUID()
    const result = this.#db.prepare('INSERT INTO workspace_locks VALUES(?,?,?) ON CONFLICT(workspace_id) DO NOTHING')
      .run(workspaceId, token, integrating ? 'freeze' : purpose)
    if (result.changes !== 1) throw failure(409, 'WORKSPACE_BUSY')
    return token
  }

  unlockCopy(workspaceId: Id, token: Id) {
    this.#check()
    const result = this.#db.prepare('DELETE FROM workspace_locks WHERE workspace_id=? AND token=?').run(workspaceId, token)
    if (result.changes !== 1) throw failure(409, 'WORKSPACE_BUSY')
  }

  holdCopy(workspaceId: Id, purpose: 'review' | 'recovery' | 'verification' | 'dispatch') {
    this.#check()
    const token = randomUUID()
    const result = this.#db.prepare(`INSERT INTO copy_holds SELECT ?,id,? FROM records WHERE
      id=? AND kind='workspace' AND state IN ('ready','frozen','retained')`).run(token, purpose, workspaceId)
    if (result.changes !== 1) throw failure(409, 'WORKSPACE_UNAVAILABLE')
    return token
  }

  dropCopy(workspaceId: Id, token: Id) {
    this.#check()
    this.#db.prepare('DELETE FROM copy_holds WHERE workspace_id=? AND token=?').run(workspaceId, Id.parse(token))
  }

  planRemoval(workspaceId: Id, manifest: string) {
    this.#check()
    this.#db.prepare('INSERT INTO copy_removals VALUES(?,?)').run(workspaceId, manifest)
  }

  forgetRemoval(workspaceId: Id) {
    this.#check()
    this.#db.prepare('DELETE FROM copy_removals WHERE workspace_id=?').run(workspaceId)
  }

  getTeam(sessionId: Id, version: number) {
    this.#check()
    return getTeam(this.#db, sessionId, version)
  }

  // 每个版本保存完整成员快照，移除的身份在该版本单独记为 retired，历史行不变。
  saveTeam(session: Session, agents: AgentProfile[]) {
    this.#check()
    const current = this.get('session', session.id, session.id)
    const active = agents.filter(a => a.state === 'active')
    if (!current || current.teamVersion !== session.teamVersion || active[0]?.id !== current.mainId ||
        active.length !== current.memberIds.length + 1 || current.memberIds.some((id, i) => active[i + 1]?.id !== id))
      throw failure(409, 'TEAM_MISMATCH')
    const add = this.#db.prepare('INSERT INTO team_members(session_id,team_version,position,body) VALUES(?,?,?,?)')
    for (const [i, agent] of agents.entries())
      add.run(session.id, session.teamVersion, i, JSON.stringify(AgentProfile.parse(agent)))
  }

  getModel(id: Id, version?: number) {
    this.#check()
    return getModel(this.#db, id, version)
  }
  isRevoked(ref: Id) {
    this.#check()
    return isRevoked(this.#db, ref)
  }
  revoke(ref: Id) {
    this.#check()
    this.#db.prepare('INSERT OR IGNORE INTO revoked_keys VALUES(?)').run(Id.parse(ref))
  }
  saveModel(profile: ModelProfile) {
    const value = ModelProfile.parse(profile)
    const previous = this.getModel(value.id)
    if ((previous?.version ?? 0) + 1 !== value.version) throw failure(412, 'VERSION_MISMATCH')
    if (value.secretRef && this.isRevoked(value.secretRef)) throw failure(422, 'MODEL_AUTH')
    if (value.secretRef && previous?.secretRef === value.secretRef &&
        (previous.provider !== value.provider || previous.baseUrl !== value.baseUrl))
      throw failure(422, 'MODEL_AUTH')
    this.#db.prepare('INSERT INTO models VALUES(?,?,?)').run(value.id, value.version, JSON.stringify(value))
  }

  get<K extends Kind>(kind: K, sessionId: Id, id: Id) {
    this.#check()
    return getRecord(this.#db, kind, sessionId, id)
  }

  save<K extends Kind>(kind: K, value: RecordFor<K>) {
    this.#check()
    const record = schemas[kind].parse(value)
    const { id, version } = record
    const sessionId = 'sessionId' in record ? record.sessionId : id
    this.#touched.add(sessionId)
    const previous = this.get(kind, sessionId, id)
    if (version !== (previous?.version ?? 0) + 1) throw failure(412, 'VERSION_MISMATCH')
    if (previous && 'rootId' in previous && 'rootId' in record && previous.rootId !== record.rootId)
      throw failure(409, 'ROOT_MISMATCH')
    if (kind === 'task' && previous && ['cancelled','succeeded','failed','interrupted'].includes(previous.state)
        && previous.state !== record.state) throw failure(409, 'TASK_TERMINAL')
    if ('bindingHash' in record) {
      if (!previous) {
        if (record.state !== 'pending') throw failure(409, 'APPROVAL_STALE')
      } else {
        // 摘要还覆盖环境和副本等外部输入，不能只比较调用方传入的摘要。
        if (!('bindingHash' in previous) || previous.bindingHash !== record.bindingHash ||
            previous.createdAt !== record.createdAt || previous.expiresAt !== record.expiresAt ||
            previous.taskId !== record.taskId || previous.workspaceId !== record.workspaceId ||
            previous.commandId !== record.commandId || previous.reason !== record.reason ||
            JSON.stringify(previous.command) !== JSON.stringify(record.command))
          throw failure(409, 'APPROVAL_STALE')
        const decision = record.state === 'granted' || record.state === 'denied'
        const invalidation = record.state === 'expired' || record.state === 'revoked'
        const allowed = previous.state === 'pending' && (decision || invalidation) ||
          previous.state === 'granted' && (record.state === 'consumed' || invalidation)
        if (!allowed || (!decision && previous.decidedAt !== record.decidedAt))
          throw failure(409, 'APPROVAL_STALE')
        if (decision) {
          this.#db.prepare('INSERT INTO decisions VALUES(?,?,?)').run(id, previous.version, JSON.stringify({
            state: record.state, bindingHash: record.bindingHash, decidedAt: record.decidedAt,
          }))
        }
      }
    }
    if ('lastSeq' in record) {
      // 只有 emit 可以推进高水位，实体更新不能覆盖已落库序号。
      record.lastSeq = previous && 'lastSeq' in previous ? previous.lastSeq : 0
    }
    if (!previous) {
      this.#db.prepare('INSERT INTO records(id,session_id,kind,body) VALUES(?,?,?,?)')
        .run(id, sessionId, kind, JSON.stringify(record))
    } else {
      const result = this.#db.prepare('UPDATE records SET body=? WHERE id=? AND version=?')
        .run(JSON.stringify(record), id, version - 1)
      if (result.changes !== 1) throw failure(412, 'VERSION_MISMATCH')
    }

    if ('decision' in record) {
      const old = previous ? ChangeSet.parse(previous) : null
      if (old?.decision && JSON.stringify(record.decision) !== JSON.stringify(old.decision))
        throw failure(409, 'REVIEW_STALE')
      if (record.decision && !old?.decision) {
        if (old?.state !== 'pending' || record.decision.reviewHash !== old.reviewHash) throw failure(409, 'REVIEW_STALE')
        this.#db.prepare('INSERT INTO decisions VALUES(?,?,?)').run(id, old.version, JSON.stringify(record.decision))
      }
      if (old?.operationId && record.operationId !== old.operationId) throw failure(409, 'REVIEW_STALE')
      if (record.operationId && !old?.operationId) {
        if (record.state !== 'applying') throw failure(409, 'REVIEW_STALE')
        this.#db.prepare('INSERT INTO write_jobs(operation_id,session_id,change_id) VALUES(?,?,?)')
          .run(record.operationId, sessionId, id)
      }
    }
  }

  emit(sessionId: Id, input: EventInput) {
    this.#check()
    const event = EventInput.parse(input)
    const session = this.get('session', sessionId, sessionId)
    if (!session) throw failure(404, 'NOT_FOUND')
    if (event.rootId && this.get('task', sessionId, event.rootId)?.rootId !== event.rootId)
      throw failure(404, 'NOT_FOUND')
    if (event.taskId) {
      const task = this.get('task', sessionId, event.taskId)
      if (!task || event.rootId && task.rootId !== event.rootId || event.agentId && task.agentId !== event.agentId)
        throw failure(404, 'NOT_FOUND')
    }
    const seq = session.lastSeq + 1
    const entry = AgentEvent.parse({ ...event, id: randomUUID(), seq, sessionId, at: new Date().toISOString() })
    this.#projectText(entry)
    this.#db.prepare('INSERT INTO events VALUES(?,?,?)').run(sessionId, seq, JSON.stringify(entry))
    this.#db.prepare("UPDATE records SET body=json_set(body,'$.lastSeq',?) WHERE id=?").run(seq, sessionId)
    const pending = this.#buffer.get(sessionId) ?? []
    pending.push(structuredClone(entry))
    this.#buffer.set(sessionId, pending)
    return entry
  }

  verify() {
    this.#check()
    for (const sessionId of this.#touched) {
      const session = this.get('session', sessionId, sessionId)
      const active = this.#db.prepare(`SELECT id,state FROM records WHERE kind='task' AND session_id=? AND root_id=id
        AND state NOT IN ('cancelled','succeeded','failed','interrupted')`).get(sessionId)
      if (!session || session.activeRootId !== (active?.id ?? null)) throw failure(409, 'TURN_ACTIVE')
      if (active) {
        const state = String(active.state)
        const expected = ['reviewing','applying','recovery'].includes(state) ? state : 'active'
        if (session.state !== expected) throw failure(409, 'SESSION_STATE_MISMATCH')
      }
      const changes = this.#db.prepare(`SELECT root_id,state FROM records WHERE kind='change' AND session_id=?
        AND state IN ('pending','applying','recovery_required')`).all(sessionId)
      const expectedChange = { reviewing: 'pending', applying: 'applying', recovery: 'recovery_required',
        idle: null, active: null }[session.state]
      if (changes.length !== (expectedChange ? 1 : 0) ||
          changes.some(c => c.root_id !== session.activeRootId || c.state !== expectedChange))
        throw failure(409, 'SESSION_STATE_MISMATCH')
      const invalidRef = this.#db.prepare(`SELECT 1 FROM records r
        LEFT JOIN records root ON root.id=r.root_id AND root.session_id=r.session_id
        LEFT JOIN records owner ON owner.id=coalesce(r.body ->> 'ownerTaskId', r.body ->> 'taskId')
          AND owner.session_id=r.session_id AND owner.kind='task'
        LEFT JOIN records workspace ON r.kind='approval' AND workspace.id=(r.body ->> 'workspaceId')
          AND workspace.kind='workspace' AND workspace.session_id=r.session_id
          AND (workspace.body ->> 'ownerTaskId')=owner.id
        WHERE r.session_id=? AND (
          (r.root_id IS NOT NULL AND (root.id IS NULL OR root.kind!='task' OR root.root_id!=root.id))
          OR (r.kind IN ('workspace','approval') AND owner.id IS NULL)
          OR (r.kind='approval' AND workspace.id IS NULL)
          OR (r.kind='workspace' AND r.root_id!=owner.root_id)) LIMIT 1`).get(sessionId)
      if (invalidRef) throw failure(404, 'NOT_FOUND')
    }
  }
}
