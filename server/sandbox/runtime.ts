import { type ApiError, Id } from '../../shared/base.ts'
import { Op, Session, Task } from '../../shared/domain.ts'
import { routes } from '../../shared/http.ts'
import { parseTool, type ToolCall } from '../../shared/tools.ts'
import { saveSession, saveTask } from '../core/sessions.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import { revoke } from './approval.ts'
import { docker, type Docker } from './docker.ts'
import type { NetworkResult, NetworkService } from './network.ts'
import { OfflineRunner, resolveImage, validImageRef, type RunOptions } from './offline.ts'
import { CommandRecovery } from './recovery.ts'

type Meta = Pick<WriteRequest, 'user' | 'key' | 'ifMatch'>
type Call = Extract<ToolCall, { name: 'run' | 'request_network' }>
export type CommandResult = NetworkResult & { epoch: number, endedByUser?: true }
interface Options { driver?: Docker; now?: () => number }
interface Job {
  sessionId: Id
  rootId: Id
  workspaceId: Id
  controller: AbortController
  result: Promise<CommandResult>
}

const guidance = {
  SANDBOX_PERMISSIONS: '非 root 用户无法写入副本或临时目录。请检查 Docker 挂载和用户映射后重试。',
  SANDBOX_CLEANUP: '无法确认容器已回收。请恢复本地 Docker 引擎后重试，期间副本保持锁定。',
  SANDBOX_UNAVAILABLE: '请检查本地 Linux Docker 引擎、已准备的镜像及挂载权限后重试。',
  SANDBOX_BUSY: '工作副本被占用。请确认原容器已停止并清理后重试。',
}

function environmentBlocked(task: Task) {
  return task.state === 'blocked' && task.error?.retryable && Object.hasOwn(guidance, task.error.code)
}

export class SandboxRuntime {
  #db: Journal
  #copies: Copies
  #network: NetworkService
  #runner: OfflineRunner
  #driver: Docker
  #now: () => number
  #recovery: CommandRecovery
  #jobs = new Map<Id, Job>()
  #waiting = new Map<Id, (epoch?: number) => void>()
  #stopped = new Set<Id>()
  #closed = false

  constructor(journal: Journal, copies: Copies, network: NetworkService, { driver = docker, now = Date.now }: Options = {}) {
    this.#db = journal
    this.#copies = copies
    this.#network = network
    this.#runner = new OfflineRunner(copies.lookup, driver)
    this.#driver = driver
    this.#now = now
    this.#recovery = new CommandRecovery(journal, driver, id => {
      this.#runner.recovered(id)
      this.#network.recovered(id)
    })
  }

  #stamp() { return new Date(this.#now()).toISOString() }

  async resolve(sessionId: Id, signal: AbortSignal) {
    const selected = this.#db.get('session', sessionId, sessionId)?.imageRef
    if (!selected) return
    const digest = await resolveImage(this.#driver, selected, signal)
    if (digest) await this.#network.observeImage(sessionId, selected, digest)
    return digest
  }

  #canChange(session: Session) {
    const sid = session.id
    if (session.state !== 'idle') {
      const tasks = this.#db.records('task', sid).filter(t => t.rootId === session.activeRootId)
      if (session.state !== 'active' || tasks.some(t => t.state === 'cancelling') || !tasks.some(environmentBlocked))
        throw failure(409, 'TASK_STALE')
    }
    if (this.#db.commands(sid).some(row => row.state !== 'cleaned')) throw failure(409, 'SANDBOX_BUSY')
    const waiting = new Set(this.#db.records('approval', sid).filter(a => a.state === 'pending' ||
      a.state === 'granted').map(a => a.workspaceId))
    if (this.#db.records('workspace', sid).some(w => !waiting.has(w.id) &&
        this.#db.workspaceLock(w.id)?.purpose === 'container')) throw failure(409, 'SANDBOX_BUSY')
  }

  async setRuntime(meta: Meta, sessionId: Id, raw: unknown) {
    const body = routes.setRuntime.body.parse(raw)
    if (!validImageRef(body.imageRef)) throw failure(400, 'INVALID_INPUT')
    const response = await this.#db.request({ ...meta, route: 'setRuntime', params: { sessionId }, body }, {
      authorize(reader) {
        if (!reader.get('session', sessionId, sessionId)) throw failure(404, 'NOT_FOUND')
      },
      check: reader => {
        const current = reader.get('session', sessionId, sessionId)!
        this.#canChange(current)
        return current.version
      },
      apply: tx => {
        const current = tx.get('session', sessionId, sessionId)!
        const updatedAt = this.#stamp()
        saveSession(tx, { ...current, ...body, updatedAt, version: current.version + 1 })
        for (const approval of this.#db.records('approval', sessionId)) revoke(tx, approval, updatedAt)
        return { status: 200, body: tx.get('session', sessionId, sessionId)! }
      },
    })
    return Session.parse(response.body)
  }

  // 首轮只检查幂等与版本，不在 SQLite 事务内等待 Docker。返回已成功的重放无需探测。
  async retry(meta: Meta, sessionId: Id, id: Id, raw?: unknown) {
    const request = { ...meta, route: 'retryTask' as const, params: { sessionId, id },
      body: routes.retryTask.body.parse(raw) }
    const inspect = new Error('待检查环境')
    let checkedVersion: number | undefined
    let resumed = false
    const commit = () => this.#db.request(request, {
      authorize(reader) {
        if (!reader.get('task', sessionId, id)) throw failure(404, 'NOT_FOUND')
      },
      check: reader => {
        const task = reader.get('task', sessionId, id)!
        const session = reader.get('session', sessionId, sessionId)!
        if (session.state !== 'active' || task.rootId !== session.activeRootId || !environmentBlocked(task) ||
            !this.#waiting.has(id) || this.#jobs.get(id)?.controller.signal.aborted ||
            this.#closed || this.#stopped.has(task.rootId)) throw failure(409, 'TASK_STALE')
        return task.version
      },
      apply: tx => {
        if (checkedVersion === undefined) throw inspect
        if (tx.get('session', sessionId, sessionId)!.version !== checkedVersion) throw failure(409, 'TASK_STALE')
        const task = tx.get('task', sessionId, id)!
        const next: Task = { ...task, state: 'running', reason: null, error: null, updatedAt: this.#stamp(),
          version: task.version + 1, epoch: task.epoch + 1 }
        saveTask(tx, next)
        resumed = true
        return { status: 200, body: next }
      },
    })
    try { return Task.parse((await commit()).body) }
    catch (error) { if (error !== inspect) throw error }
    const session = this.#db.get('session', sessionId, sessionId)!
    const job = this.#jobs.get(id)
    if (!job) throw failure(409, 'TASK_STALE')
    for (const row of this.#db.commands(sessionId)) {
      if (row.taskId === id && row.state !== 'cleaned' && !await this.#recovery.check(row))
        throw failure(503, 'SANDBOX_UNAVAILABLE')
    }
    if (!await this.resolve(sessionId, job.controller.signal)) throw failure(503, 'SANDBOX_UNAVAILABLE')
    checkedVersion = session.version
    const task = Task.parse((await commit()).body)
    if (resumed) this.#waiting.get(id)?.(task.epoch)
    return task
  }

  async endVerification(meta: Meta, sessionId: Id, id: Id, raw?: unknown) {
    const body = routes.endVerification.body.parse(raw)
    let wake: ((epoch?: number) => void) | undefined
    const response = await this.#db.request({ ...meta, route: 'endVerification', params: { sessionId, id }, body }, {
      authorize(reader) {
        if (!reader.get('task', sessionId, id)) throw failure(404, 'NOT_FOUND')
      },
      check: reader => {
        const task = reader.get('task', sessionId, id)!
        const session = reader.get('session', sessionId, sessionId)!
        const job = this.#jobs.get(id)
        const workspace = job && reader.get('workspace', sessionId, job.workspaceId)
        const head = task.workspaceId && reader.get('workspace', sessionId, task.workspaceId)
        if (task.rootId !== id || session.activeRootId !== id || !environmentBlocked(task) || !job ||
            job.controller.signal.aborted || !this.#waiting.has(id) || workspace?.kind !== 'verification' ||
            !head || head.state !== 'frozen' || workspace.baseSnapshotId !== head.headSnapshotId ||
            this.#db.records('task', sessionId).some(t => t.parentId === id &&
              !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(t.state)) ||
            this.#db.records('change', sessionId).some(c => c.rootId === id && c.state === 'conflicted'))
          throw failure(409, 'TASK_STALE')
        this.#canChange(session)
        return task.version
      },
      apply: tx => {
        const task = tx.get('task', sessionId, id)!
        const next: Task = { ...task, state: 'running', reason: null, error: null, version: task.version + 1,
          updatedAt: this.#stamp() }
        saveTask(tx, next)
        wake = this.#waiting.get(id)
        return { status: 200, body: next }
      },
    })
    const task = Task.parse(response.body)
    // 结束验证不重试，保留代次。由原调用保存受阻证据，再由主任务决定能否提交审阅。
    wake?.(task.epoch)
    return task
  }

  async run(input: Op, wid: Id, raw: Call, signal: AbortSignal, expectedImageId?: string,
    validInputs?: RunOptions['validInputs']): Promise<CommandResult> {
    const op = Op.parse(input)
    const call = parseTool('member', ['run', 'request_network'], raw.name, raw.args)
    if (call.name !== 'run' && call.name !== 'request_network') throw failure(400, 'INVALID_INPUT')
    if (this.#closed || this.#stopped.has(op.rootId)) throw failure(409, 'TASK_STALE')
    if (this.#jobs.has(op.taskId)) throw failure(409, 'SANDBOX_BUSY')
    const controller = new AbortController()
    const result = this.#execute(op, Id.parse(wid), call, AbortSignal.any([signal, controller.signal]),
      expectedImageId, validInputs)
    this.#jobs.set(op.taskId, { sessionId: op.sessionId, rootId: op.rootId, workspaceId: wid, controller, result })
    try { return await result } finally {
      this.#jobs.delete(op.taskId)
      // 只传回当前调用亲自获得的重试代次，绝不能读取并采用停止后的新代次。
      input.epoch = op.epoch
    }
  }

  async #execute(op: Op, wid: Id, call: Call, signal: AbortSignal, expectedImageId?: string,
    validInputs?: RunOptions['validInputs']): Promise<CommandResult> {
    const { sessionId, taskId, rootId } = op
    for (;;) {
      let started = false
      const options: RunOptions = {
        expectedImageId, validInputs,
        observeImage: (ref, digest) => this.#network.observeImage(sessionId, ref, digest),
        record: async (state, result) => {
          await this.#db.write(tx => {
            const held = this.#db.workspaceLock(wid)
            if (held?.purpose !== 'container' || !result.imageId) throw failure(409, 'TASK_STALE')
            if (state !== 'cleaned' && !this.#copies.lookup(wid)) throw failure(409, 'TASK_STALE')
            tx.saveCommand({ commandId: result.commandId, sessionId, taskId, rootId, epoch: op.epoch,
              workspaceId: wid, lockToken: held.token, imageId: result.imageId, containerId: result.containerId, state })
          })
          if (state === 'started') started = true
        },
      }
      const result = call.name === 'run'
        ? await this.#copies.withContainer(op, wid, () => this.#runner.run(op, wid, call.args.command, signal, options))
        : await this.#network.request(op, wid, call.args, signal, options)
      // 首次探测可能失败，用户恢复环境后以实际启动命令的镜像为验证基准。
      const pinned = expectedImageId ?? (validInputs ? result.imageId : undefined)
      if (pinned && !signal.aborted && (result.status === 'completed' || result.status === 'failed')) {
        const digest = await this.resolve(sessionId, signal)
        if (!digest) { result.status = 'blocked'; result.error = 'SANDBOX_UNAVAILABLE' }
        else if (digest !== pinned) { result.status = 'rejected'; result.error = 'IMAGE_CHANGED' }
      }
      if (result.status !== 'blocked' || signal.aborted) return { ...result, epoch: op.epoch }
      const nextEpoch = await this.#pause(op, result, signal)
      if (nextEpoch === undefined)
        return { ...result, epoch: op.epoch, status: result.cleaned ? 'cancelled' : 'cancelling' }
      if (nextEpoch === op.epoch) return { ...result, epoch: nextEpoch, endedByUser: true }
      op.epoch = nextEpoch
      // 只有未送出启动请求或容器明确报告权限预检失败时，才可就地恢复。
      // 已启动命令即使没有拿到退出码，也可能已产生副作用。
      if (started && result.error !== 'SANDBOX_PERMISSIONS')
        return { ...result, epoch: nextEpoch, cleaned: true, error: 'SANDBOX_UNAVAILABLE' }
    }
  }

  async #pause(op: Op, result: NetworkResult, signal: AbortSignal) {
    const { sessionId, rootId, taskId, epoch, requestId } = op
    const code = result.error === 'SANDBOX_PERMISSIONS' || result.error === 'SANDBOX_CLEANUP' ||
      result.error === 'SANDBOX_BUSY' ? result.error : 'SANDBOX_UNAVAILABLE'
    const error: ApiError = { code, requestId, retryable: true, message: guidance[code] }
    const latch = Promise.withResolvers<number | undefined>()
    const abort = () => latch.resolve(undefined)
    this.#waiting.set(taskId, latch.resolve)
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.#db.write(tx => {
        const task = tx.get('task', sessionId, taskId)!
        if (signal.aborted) return abort()
        if (task.epoch !== epoch || task.rootId !== rootId || task.state !== 'running') throw failure(409, 'TASK_STALE')
        saveTask(tx, { ...task, state: 'blocked', error, reason: code, version: task.version + 1, updatedAt: this.#stamp() })
      })
      return await latch.promise
    } finally {
      this.#waiting.delete(taskId)
      signal.removeEventListener('abort', abort)
    }
  }

  async #cleanup(sessionId?: Id, rootId?: Id) {
    let ok = true
    for (const row of this.#db.commands(sessionId)) {
      if (rootId !== undefined && row.rootId !== rootId) continue
      if (row.state === 'cleaned' && this.#db.workspaceLock(row.workspaceId)?.token !== row.lockToken) continue
      if (!await this.#recovery.check(row)) ok = false
    }
    return ok
  }

  async stop(sessionId: Id, rootId: Id) {
    if (this.#db.get('task', sessionId, rootId)?.rootId !== rootId) throw failure(404, 'NOT_FOUND')
    this.#stopped.add(rootId)
    const jobs = [...this.#jobs.values()].filter(job => job.sessionId === sessionId && job.rootId === rootId)
    for (const job of jobs) job.controller.abort()
    await Promise.allSettled(jobs.map(job => job.result))
    return this.#cleanup(sessionId, rootId)
  }

  async recover() {
    if (this.#jobs.size) throw failure(409, 'SANDBOX_BUSY')
    return this.#cleanup()
  }

  async close() {
    this.#closed = true
    const jobs = [...this.#jobs.values()]
    for (const job of jobs) job.controller.abort()
    await Promise.allSettled(jobs.map(job => job.result))
    return this.#cleanup()
  }
}
