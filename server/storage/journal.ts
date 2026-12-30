import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import { Hash, Id, NonBlank, Positive, Time, UInt } from '../../shared/base.ts'
import { AgentEvent, CallActivity, CursorError, ToolSummary } from '../../shared/events.ts'
import { AgentProfile, Evidence, Exclusion, Message, ModelProfile, Session, TaskOutput } from '../../shared/domain.ts'
import { checkVersion, routes } from '../../shared/http.ts'
import { openDatabase } from './migrate.ts'
import { migrations } from './schema.ts'
import { CommandRecord } from '../sandbox/runtime-schema.ts'
import { IntegrationDecision, Sources } from '../workspace/lineage.ts'
import { CallResult, Transaction, failure, getRecord, getModel, getProject, getTeam, isRevoked } from './transaction.ts'

type Routes = typeof routes
type Subscriber = (events: readonly AgentEvent[]) => void
type WriteName = { [K in keyof Routes]: Routes[K]['idempotent'] extends false ? never :
  K extends 'exchange' ? never : Routes[K]['body'] extends z.ZodUndefined ? never : K }[keyof Routes]

export interface WriteRequest {
  user: string
  route: WriteName
  params: Record<string, string>
  key: Id
  ifMatch?: string | undefined
  body?: unknown
}

interface Reply { status: number; body: unknown }
type Reader = Pick<Transaction, 'get' | 'getModel' | 'isRevoked'>
interface Handler {
  authorize: (reader: Reader) => void
  check: (reader: Reader) => number | undefined
  apply: (tx: Transaction) => Reply
}

// 输入先经过封闭请求 Schema，保留数组次序并消除 JSON 对象字段次序的差异。
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
  }
  return JSON.stringify(value)
}

function syncOnly<T>(value: T): T {
  if (value && typeof value === 'object' && 'then' in value) {
    void Promise.resolve(value).catch(() => {})
    throw new TypeError('事务内只允许同步操作')
  }
  return value
}

export class Journal {
  #db: DatabaseSync
  #key: Buffer
  #tail: Promise<void> = Promise.resolve()
  #closing = false
  #listeners = new Map<Id, Set<Subscriber>>()

  private constructor(db: DatabaseSync, key: Uint8Array) {
    this.#db = db
    this.#key = Buffer.from(key)
  }

  // 由本机调用方提供稳定的服务端 HMAC 密钥，不能用用户的模型密钥代替。
  static async open(path: string, key: Uint8Array) {
    if (key.byteLength < 32) throw new RangeError('摘要密钥过短')
    return new Journal(await openDatabase(path, migrations), key)
  }

  async close() {
    this.#closing = true
    await this.#tail
    this.#listeners.clear()
    if (this.#db.isOpen) this.#db.close()
    this.#key.fill(0)
  }

  get: Transaction['get'] = (kind, sessionId, id) => getRecord(this.#db, kind, sessionId, id)

  getModel(id: Id, version?: number) { return getModel(this.#db, id, version) }
  getProject(id: Id) { return getProject(this.#db, id) }
  sources(sessionId: Id, rootId: Id, id: Id): Sources {
    const row = this.#db.prepare(`SELECT body FROM lineage JOIN snapshot_refs USING(snapshot_id)
      WHERE session_id=? AND root_id=? AND snapshot_id=?`).get(sessionId, rootId, id)
    if (row) return Sources.parse(JSON.parse(String(row.body)))
    if (this.baseline(sessionId, rootId)?.id === id) return []
    throw failure(409, 'BASE_MISMATCH')
  }
  rewrites(workspaceId: Id) {
    return new Set(this.#db.prepare('SELECT path FROM rewrites WHERE workspace_id=?').all(workspaceId).map(r => String(r.path)))
  }
  integrationDecision(sessionId: Id, rootId: Id, taskId: Id) {
    const row = this.#db.prepare('SELECT body FROM integrations WHERE session_id=? AND root_id=? AND task_id=?')
      .get(sessionId, rootId, taskId)
    if (row) return IntegrationDecision.parse(JSON.parse(String(row.body)))
  }
  snapshotRef(sessionId: Id, rootId: Id, snapshotId: Id) {
    const row = this.#db.prepare(`SELECT * FROM snapshot_refs WHERE session_id=? AND root_id=? AND snapshot_id=?`)
      .get(sessionId, rootId, snapshotId)
    if (row) return {
      id: Id.parse(row.snapshot_id), manifestHash: Hash.parse(row.manifest_hash),
      repoId: Id.parse(row.repo_id), commit: Hash.parse(row.git_commit), sourceWorkspace: Id.nullable().parse(row.source_workspace),
    }
  }
  copyRef(sessionId: Id, rootId: Id, workspaceId: Id) {
    const row = this.#db.prepare(`SELECT * FROM copy_refs WHERE session_id=? AND root_id=? AND workspace_id=?`)
      .get(sessionId, rootId, workspaceId)
    if (row) return {
      taskId: Id.parse(row.task_id), storageRef: Id.parse(row.storage_ref),
      baseSnapshotId: Id.parse(row.base_snapshot), identity: NonBlank.parse(row.directory_identity),
    }
  }
  workspaceLock(workspaceId: Id) {
    const row = this.#db.prepare('SELECT token,purpose FROM workspace_locks WHERE workspace_id=?').get(workspaceId)
    if (row) return { token: Id.parse(row.token), purpose: NonBlank.parse(row.purpose) }
  }
  copyHolds(workspaceId: Id) {
    return UInt.parse(this.#db.prepare('SELECT count(*) AS n FROM copy_holds WHERE workspace_id=?').get(workspaceId)?.n)
  }
  removalPlan(workspaceId: Id) {
    const row = this.#db.prepare('SELECT manifest FROM copy_removals WHERE workspace_id=?').get(workspaceId)
    if (row) return NonBlank.parse(row.manifest)
  }
  historyDirectories() {
    const rows = this.#db.prepare(`SELECT snapshot_id AS id FROM baselines UNION SELECT snapshot_id FROM snapshot_refs
      UNION SELECT repo_id FROM snapshot_refs`).all()
    return new Set(rows.map(row => Id.parse(row.id)))
  }
  historyIdentity(id: Id) {
    const row = this.#db.prepare('SELECT directory_identity FROM history_roots WHERE resource_id=?').get(id)
    if (row) return NonBlank.parse(row.directory_identity)
  }
  protectedDirectories() {
    const copies = this.#db.prepare(`SELECT directory_identity FROM copy_refs JOIN records ON records.id=workspace_id
      WHERE records.state!='released'`).all()
    const projects = this.#db.prepare('SELECT DISTINCT canonical_path,identity_hash FROM projects').all()
    const roots = this.#db.prepare('SELECT resource_id,directory_identity FROM history_roots').all()
    const snapshots = this.#db.prepare(`SELECT snapshot_id, manifest_hash FROM baselines
      UNION SELECT snapshot_id, manifest_hash FROM snapshot_refs`).all()
    const repos = this.#db.prepare('SELECT repo_id,git_commit FROM snapshot_refs').all()
    return {
      identities: new Map(roots.map(row => [Id.parse(row.resource_id), NonBlank.parse(row.directory_identity)])),
      snapshots: snapshots.map(row => ({ id: Id.parse(row.snapshot_id), hash: Hash.parse(row.manifest_hash) })),
      repos: repos.map(row => ({ id: Id.parse(row.repo_id), commit: Hash.parse(row.git_commit) })),
      copies: new Set(copies.map(row => NonBlank.parse(row.directory_identity))),
      projects: projects.map(row => ({ path: NonBlank.parse(row.canonical_path), hash: Hash.parse(row.identity_hash) })),
      history: this.historyDirectories(),
    }
  }
  listSessions() {
    const rows = this.#db.prepare(`SELECT body FROM records WHERE kind='session'
      ORDER BY body ->> 'updatedAt' DESC, rowid DESC`).all()
    return rows.map(row => Session.parse(JSON.parse(String(row.body))))
  }
  messages(sessionId: Id) {
    const rows = this.#db.prepare('SELECT body FROM messages WHERE session_id=? ORDER BY rowid').all(sessionId)
    return rows.map(row => Message.parse(JSON.parse(String(row.body))))
  }
  outputs(sessionId: Id) {
    const rows = this.#db.prepare('SELECT body FROM member_outputs WHERE session_id=? ORDER BY rowid').all(sessionId)
    return rows.map(row => TaskOutput.parse(JSON.parse(String(row.body))))
  }
  unfinishedOutput(sessionId: Id, rootId: Id) {
    const messages = this.#db.prepare(`SELECT body FROM messages WHERE session_id=? AND root_id=?
      AND body ->> 'author'='main' AND body ->> 'state'='streaming' ORDER BY rowid`).all(sessionId, rootId)
    const outputs = this.#db.prepare(`SELECT o.body FROM member_outputs o JOIN records t
      ON t.session_id=o.session_id AND t.id=o.task_id AND t.kind='task'
      WHERE o.session_id=? AND t.root_id=? AND o.body ->> 'state'='streaming' ORDER BY o.rowid`).all(sessionId, rootId)
    const tools = this.#db.prepare(`SELECT s.body ->> 'taskId' AS task_id, s.body -> 'payload' AS tool FROM events s
      WHERE s.session_id=? AND s.body ->> 'rootId'=? AND s.body ->> 'type'='tool.started'
        AND NOT EXISTS (SELECT 1 FROM events f WHERE f.session_id=s.session_id AND f.body ->> 'type'='tool.finished'
          AND f.body ->> 'taskId'=s.body ->> 'taskId'
          AND f.body ->> '$.payload.toolCallId'=s.body ->> '$.payload.toolCallId')
      ORDER BY s.seq`).all(sessionId, rootId)
    return {
      messages: messages.map(row => Message.parse(JSON.parse(String(row.body)))),
      outputs: outputs.map(row => TaskOutput.parse(JSON.parse(String(row.body)))),
      tools: tools.map(row => ({ taskId: Id.parse(row.task_id), tool: ToolSummary.parse(JSON.parse(String(row.tool))) })),
    }
  }
  unrecordedUsage(sessionId: Id, rootId: Id) {
    const rows = this.#db.prepare(`SELECT task_id,call_id,model_id,model_version,outcome FROM call_reservations c
      WHERE session_id=? AND root_id=? AND released=0 AND outcome ->> '$.usage.totalCalls'=1
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.body ->> 'type'='usage.recorded'
          AND e.body ->> '$.payload.callId'=c.call_id)
      ORDER BY c.rowid`).all(sessionId, rootId)
    return rows.map(row => ({
      taskId: Id.parse(row.task_id), callId: Id.parse(row.call_id),
      modelProfileId: Id.parse(row.model_id), modelProfileVersion: Positive.parse(row.model_version),
      usage: CallResult.parse(JSON.parse(String(row.outcome))).usage,
    }))
  }
  evidence(sessionId: Id, id: Id) {
    const row = this.#db.prepare('SELECT body FROM evidence WHERE session_id=? AND id=?').get(sessionId, id)
    if (row) return Evidence.parse(JSON.parse(String(row.body)))
  }
  evidenceIds(sessionId: Id, taskId: Id) {
    return this.#db.prepare('SELECT id FROM evidence WHERE session_id=? AND task_id=? ORDER BY rowid')
      .all(sessionId, taskId).map(row => Id.parse(row.id))
  }
  toolSummaries(sessionId: Id, taskId: Id) {
    const rows = this.#db.prepare(`SELECT body -> 'payload' AS tool FROM events WHERE session_id=? AND
      body ->> 'taskId'=? AND body ->> 'type' IN ('tool.started','tool.finished') ORDER BY seq`).all(sessionId, taskId)
    const latest = new Map<Id, ToolSummary>()
    for (const row of rows) {
      const tool = ToolSummary.parse(JSON.parse(String(row.tool)))
      latest.set(tool.toolCallId, tool)
    }
    return [...latest.values()]
  }
  callActivity(sessionId: Id, taskId: Id, epoch: number): CallActivity | undefined {
    const current = this.#db.prepare(`SELECT call_id FROM call_reservations
      WHERE session_id=? AND task_id=? AND epoch=? AND ended_at IS NULL AND released=0
      ORDER BY rowid DESC LIMIT 1`).get(sessionId, taskId, epoch)
    if (!current) return
    const callId = Id.parse(current.call_id)
    const row = this.#db.prepare(`SELECT body -> 'payload' AS activity FROM events
      WHERE session_id=? AND body ->> 'taskId'=? AND body ->> 'type'='call.progressed'
        AND body ->> '$.payload.callId'=? ORDER BY seq DESC LIMIT 1`).get(sessionId, taskId, callId)
    return row ? CallActivity.parse(JSON.parse(String(row.activity))) : { callId, phase: 'waiting', toolName: null }
  }
  callOutcome(sessionId: Id, callId: Id) {
    const row = this.#db.prepare(`SELECT root_id,task_id,model_id,model_version,started_at,ended_at,outcome
      FROM call_reservations WHERE session_id=? AND call_id=? AND outcome IS NOT NULL`).get(sessionId, callId)
    if (row) return {
      sessionId, callId, rootId: Id.parse(row.root_id), taskId: Id.parse(row.task_id),
      modelProfileId: Id.parse(row.model_id), modelProfileVersion: Positive.parse(row.model_version),
      startedAt: Time.parse(row.started_at), endedAt: Time.parse(row.ended_at),
      ...CallResult.parse(JSON.parse(String(row.outcome))),
    }
  }
  // 使用已提交事件的序号比较先后，毫秒时间戳可能相同或因时钟校准倒退。
  remedyEvidence(sessionId: Id, rootId: Id, failedId: Id, evidenceId: Id) {
    return !!this.#db.prepare(`SELECT 1 FROM events f JOIN events e
      ON e.session_id=f.session_id AND e.seq>f.seq
      JOIN evidence v ON v.id=e.body ->> '$.payload.evidenceId' AND v.session_id=e.session_id
      WHERE f.session_id=? AND f.body ->> 'rootId'=? AND f.body ->> 'taskId'=?
        AND f.body ->> 'type'='task.changed' AND f.body ->> '$.payload.state'='failed'
        AND e.body ->> 'rootId'=? AND e.body ->> 'taskId'=? AND v.task_id=? AND v.id=?
        AND e.body ->> 'type'='tool.finished' AND e.body ->> '$.payload.status'='completed'
        AND e.body ->> '$.payload.name' IN ('read','list','search','write','edit','delete','run','request_network','verify')
      LIMIT 1`).get(sessionId, rootId, failedId, rootId, rootId, rootId, evidenceId)
  }
  recordedUsage(callId: Id) {
    const row = this.#db.prepare(`SELECT body FROM events WHERE body ->> 'type'='usage.recorded'
      AND body ->> '$.payload.callId'=?`).get(callId)
    if (row) return AgentEvent.parse(JSON.parse(String(row.body)))
  }
  commands(sessionId?: Id): CommandRecord[] {
    const rows = sessionId === undefined
      ? this.#db.prepare('SELECT body FROM command_runs ORDER BY rowid').all()
      : this.#db.prepare('SELECT body FROM command_runs WHERE session_id=? ORDER BY rowid').all(Id.parse(sessionId))
    return rows.map(row => CommandRecord.parse(JSON.parse(String(row.body))))
  }
  records<K extends 'task' | 'approval' | 'change' | 'workspace'>(kind: K, sessionId: Id) {
    const rows = this.#db.prepare('SELECT id FROM records WHERE kind=? AND session_id=? ORDER BY rowid')
      .all(kind, sessionId)
    return rows.map(row => this.get(kind, sessionId, Id.parse(row.id))!)
  }

  // 同步读取同一个 SQLite 快照，不允许 await 跨越事务。
  read<T>(query: () => T): T {
    this.#db.exec('BEGIN')
    try {
      const result = syncOnly(query())
      this.#db.exec('COMMIT')
      return result
    } finally {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
    }
  }
  baseline(sessionId: Id, rootId: Id) {
    const row = this.#db.prepare(`SELECT snapshot_id,manifest_hash,excluded FROM baselines
      WHERE session_id=? AND root_id=?`).get(sessionId, rootId)
    if (row) return { id: Id.parse(row.snapshot_id), manifestHash: Hash.parse(row.manifest_hash),
      excluded: Exclusion.array().parse(JSON.parse(String(row.excluded))) }
  }
  isRevoked(ref: Id) { return isRevoked(this.#db, ref) }
  getTeam(sessionId: Id, version: number) { return getTeam(this.#db, sessionId, version) }
  getAgent(sessionId: Id, agentId: Id): AgentProfile | undefined {
    const row = this.#db.prepare(`SELECT body FROM team_members WHERE session_id=? AND agent_id=?
      ORDER BY team_version DESC LIMIT 1`).get(sessionId, agentId)
    if (row) return AgentProfile.parse(JSON.parse(String(row.body)))
  }
  listModels(provider?: string): ModelProfile[] {
    const rows = this.#db.prepare(`SELECT body FROM models m WHERE version=(
      SELECT max(version) FROM models WHERE id=m.id) ORDER BY id`).all()
    return rows.map(row => ModelProfile.parse(JSON.parse(String(row.body))))
      .filter(model => provider === undefined || model.provider === provider)
  }

  subscribe(sessionId: Id, notify: Subscriber) {
    if (this.#closing) throw failure(503, 'STORAGE_UNAVAILABLE')
    const group = this.#listeners.get(sessionId) ?? new Set<Subscriber>()
    group.add(notify)
    this.#listeners.set(sessionId, group)
    return () => {
      if (group.delete(notify) && group.size === 0) this.#listeners.delete(sessionId)
    }
  }

  replay(sessionId: Id, afterSeq: number, limit = Number.MAX_SAFE_INTEGER): AgentEvent[] {
    const session = this.get('session', sessionId, sessionId)
    if (!session) throw failure(404, 'NOT_FOUND')
    if (!UInt.safeParse(afterSeq).success || afterSeq > session.lastSeq) throw new CursorError()
    const count = Math.min(session.lastSeq - afterSeq, UInt.parse(limit))
    const rows = this.#db.prepare('SELECT body FROM events WHERE session_id=? AND seq>? AND seq<=? ORDER BY seq')
      .all(sessionId, afterSeq, afterSeq + count)
    if (rows.length !== count) throw failure(503, 'STORAGE_UNAVAILABLE')
    return rows.map((row, i) => {
      const value = AgentEvent.parse(JSON.parse(String(row.body)))
      if (value.sessionId !== sessionId || value.seq !== afterSeq + i + 1) throw failure(503, 'STORAGE_UNAVAILABLE')
      return value
    })
  }

  #writeMac(id:Id, body:string) {
    return createHmac('sha256',this.#key).update('write-log-v1/'+id+'/').update(body).digest('hex')
  }

  writeLog(id:Id):unknown {
    const row=this.#db.prepare(`SELECT started,body,mac FROM write_jobs LEFT JOIN write_logs USING(operation_id)
      WHERE operation_id=?`).get(Id.parse(id))
    if (!row) throw failure(409,'REVIEW_STALE')
    if (!row.started && row.body===null) return undefined
    if (typeof row.body!=='string' || row.mac!==this.#writeMac(id,row.body)) throw failure(503,'STORAGE_UNAVAILABLE')
    return JSON.parse(row.body)
  }

  checkpoint(id:Id, log:{operationId:Id}) {
    const body=JSON.stringify(log)
    const mac=this.#writeMac(Id.parse(id),body)
    return this.write(()=>{
      this.#db.prepare('UPDATE write_jobs SET started=1 WHERE operation_id=?').run(id)
      const result=this.#db.prepare(`INSERT INTO write_logs(operation_id,body,mac)
        SELECT operation_id,?,? FROM write_jobs JOIN records ON records.id=change_id
        WHERE operation_id=? AND records.state='applying'
        ON CONFLICT(operation_id) DO UPDATE SET body=excluded.body,mac=excluded.mac`).run(body,mac,id)
      if (result.changes!==1) throw failure(409,'REVIEW_STALE')
    })
  }

  pendingWrites() {
    // 以变更本身为准。任务行缺失也必须进入恢复，不能跳过仍处于 applying 的会话。
    const rows = this.#db.prepare(`SELECT r.body ->> 'operationId' AS operation_id,
      r.session_id, r.id AS change_id FROM records r LEFT JOIN write_jobs j
      ON j.change_id=r.id AND j.session_id=r.session_id
      WHERE r.kind='change' AND r.state='applying' ORDER BY j.rowid`).all()
    return rows.map(row => ({ operationId: Id.parse(row.operation_id), sessionId: Id.parse(row.session_id),
      changeId: Id.parse(row.change_id) }))
  }

  write<T>(commit: (tx: Transaction) => T): Promise<T> {
    if (this.#closing) return Promise.reject(failure(503, 'STORAGE_UNAVAILABLE'))
    const operation = this.#tail.then(() => {
      const pending = new Map<Id, AgentEvent[]>()
      const tx = new Transaction(this.#db, pending)
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        const result = syncOnly(commit(tx))
        tx.verify()
        this.#db.exec('COMMIT')
        for (const [id, events] of pending) {
          for (const notify of [...this.#listeners.get(id) ?? []]) {
            try { syncOnly(notify(structuredClone(events))) }
            catch { this.#listeners.get(id)?.delete(notify) }
          }
        }
        return result
      } catch (error) {
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
        throw error
      } finally {
        tx.end()
      }
    })
    this.#tail = operation.then(() => {}, () => {})
    return operation
  }

  #inspect(request: WriteRequest) {
    const route = routes[request.route]
    if (!route.idempotent) throw failure(400, 'INVALID_INPUT')
    const user = NonBlank.parse(request.user)
    const key = Id.parse(request.key)
    const params = route.params.parse(request.params)
    const path = route.path.replace(/:(\w+)/g, (_, name: string) => Id.parse(params[name]))
    const scope = [user, route.method, path, key] as const
    const body = route.body.parse(request.body) ?? null
    const digest = createHmac('sha256', this.#key)
      .update(canonical({ body, ifMatch: request.ifMatch ?? null })).digest('hex')
    const existing = this.#db.prepare('SELECT * FROM requests WHERE principal=? AND method=? AND path=? AND key=?')
      .get(...scope)
    if (existing && existing.digest !== digest) throw failure(409, 'IDEMPOTENCY_CONFLICT')
    return { route, scope, digest, existing }
  }

  // 昂贵的只读目录检查在事务外执行，重试不必重新访问已移动或失效的目录。
  inspected(request: WriteRequest) {
    if (request.route !== 'inspectProject') throw failure(400, 'INVALID_INPUT')
    const { existing } = this.#inspect(request)
    if (existing) return routes.inspectProject.responses[200].parse(JSON.parse(String(existing.response)))
  }

  // 可能收费的探测在网络发送前先持久化占位。中途崩溃后同键结果不明，不能自动重试。
  async reserveProbe(input: WriteRequest): Promise<{ profile: ModelProfile } | { response: unknown }> {
    const request = structuredClone(input)
    if (request.route !== 'probeModel') throw failure(400, 'INVALID_INPUT')
    return this.write(tx => {
      const { scope, digest, existing } = this.#inspect(request)
      if (existing) {
        if (existing.status === 0) throw failure(409, 'PROBE_PENDING')
        return { response: routes.probeModel.responses[200].parse(JSON.parse(String(existing.response))) }
      }
      const profile = tx.getModel(Id.parse(request.params.id))
      if (!profile) throw failure(404, 'NOT_FOUND')
      if (profile.state === 'disabled') throw failure(422, 'MODEL_UNAVAILABLE')
      const mismatch = checkVersion(request.ifMatch, profile.version)
      if (mismatch) throw failure(mismatch.status, mismatch.code)
      this.#db.prepare("INSERT INTO requests VALUES(?,?,?,?,?,0,'null')").run(...scope, digest)
      return { profile }
    })
  }

  async request(input: WriteRequest, handler: Handler): Promise<Reply> {
    const request = structuredClone(input)
    const route = routes[request.route]
    const schemas: Record<number, z.ZodType> = route.responses
    const reply = (status: number, body: unknown) => {
      const schema = schemas[status]
      if (!schema) throw failure(500, 'INVALID_RESPONSE')
      return { status, body: schema.parse(body) }
    }

    return this.write(tx => {
      const reader = { get: tx.get.bind(tx), getModel: tx.getModel.bind(tx), isRevoked: tx.isRevoked.bind(tx) }
      syncOnly(handler.authorize(reader))
      const { scope, digest, existing } = this.#inspect(request)
      if (existing && existing.status !== 0) {
        return reply(Number(existing.status), JSON.parse(String(existing.response)))
      }
      if (request.route === 'probeModel' && !existing) throw failure(409, 'PROBE_NOT_RESERVED')
      const version = syncOnly(handler.check(reader))
      if (route.version) {
        if (version === undefined) throw failure(404, 'NOT_FOUND')
        const mismatch = checkVersion(request.ifMatch, version)
        if (mismatch) throw failure(mismatch.status, mismatch.code)
      }
      const result = syncOnly(handler.apply(tx))
      const safe = reply(result.status, result.body)
      this.#db.prepare(`INSERT INTO requests VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(principal,method,path,key) DO UPDATE SET status=excluded.status, response=excluded.response
        WHERE requests.status=0`)
        .run(...scope, digest, safe.status, JSON.stringify(safe.body))
      return safe
    })
  }
}
