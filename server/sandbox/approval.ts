import { createHash, randomUUID } from 'node:crypto'
import { Id } from '../../shared/base.ts'
import { ApprovalRequest, type ApprovalState, type Op, type Task } from '../../shared/domain.ts'
import { ApprovalDecision } from '../../shared/http.ts'
import type { Command } from '../../shared/tools.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { inspectPath, listDirectory, readRegular } from '../workspace/platform.ts'
import type { WorkspaceLease } from './offline.ts'

type Meta = Pick<WriteRequest, 'user' | 'key' | 'ifMatch'>
interface Authorization {
  op: Op
  workspaceId: Id
  commandId: Id
  command: Command
  imageId: string
  user: string
  valid: () => boolean
}

// 只有当前进程内完成核销的原调用拥有此对象，UUID、模型输入和历史记录均不能替代。
const permissions = new WeakMap<object, Authorization>()
export function takeAuthorization(ticket: object) {
  const value = permissions.get(ticket)
  if (!value || !permissions.delete(ticket)) throw failure(409, 'APPROVAL_STALE')
  return value
}

export const environment = Object.freeze([
  '--env=HOME=/tmp', '--env=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
])

// 不使用交付清单或 .gitignore。安装后的依赖、缓存和空目录同样是命令输入。
function content(directory: string, cwd: string) {
  const hash = createHash('sha256')
  function visit(path: string) {
    const item = inspectPath(directory, path)
    const { identity, kind, executable } = item
    if (kind === 'excluded') throw failure(422, 'UNSAFE_PATH')
    hash.update(JSON.stringify([path, identity, kind, executable]))
    if (kind === 'file') {
      const file = readRegular(directory, path, identity)
      hash.update(createHash('sha256').update(file).digest())
    } else {
      for (const name of listDirectory(directory, path).sort()) visit(path === '.' ? name : path + '/' + name)
    }
    if (inspectPath(directory, path).identity !== identity) throw failure(422, 'UNSAFE_PATH')
  }
  if (inspectPath(directory, cwd).kind !== 'directory') throw failure(422, 'UNSAFE_PATH')
  visit('.')
  return hash.digest('hex')
}

interface Context {
  op: Op
  lease: WorkspaceLease
  signal: AbortSignal
  lock: Id
  imageId: string
  user: string
  version: number
  expires: number
  wake: () => void
}

function binding(context: Context, request: ApprovalRequest,
  files = content(context.lease.directory, request.command.cwd)) {
  const { op, lease, imageId, user, version } = context
  return createHash('sha256').update(JSON.stringify([
    op.sessionId, op.rootId, op.taskId, op.epoch, request.commandId, request.command.argv, request.command.cwd,
    request.command.timeoutMs, request.reason, imageId, lease.imageRef, user, environment, lease.workspaceId, version,
    files, request.expiresAt,
  ])).digest('hex')
}

function publish(tx: Transaction, approval: ApprovalRequest, task: Task) {
  tx.save('approval', approval)
  const { sessionId, rootId, id: taskId, agentId } = task
  const { id: approvalId, version, state, bindingHash, expiresAt } = approval
  tx.emit(sessionId, { rootId, taskId, agentId, type: 'approval.changed',
    payload: { approvalId, version, state, bindingHash, expiresAt } })
  return approval
}

function change(tx: Transaction, request: ApprovalRequest, state: ApprovalState, task: Task, at: string) {
  return publish(tx, { ...request, state, version: request.version + 1, updatedAt: at,
    decidedAt: state === 'denied' || state === 'granted' ? at : request.decidedAt,
    consumedAt: state === 'consumed' ? at : null }, task)
}

export function revoke(tx: Transaction, request: ApprovalRequest, at: string) {
  if (request.state === 'pending' || request.state === 'granted')
    change(tx, request, 'revoked', tx.get('task', request.sessionId, request.taskId)!, at)
}

function move(tx: Transaction, task: Task, state: 'running' | 'waiting_approval', at: string) {
  const version = task.version + 1
  const { sessionId, rootId, id: taskId, agentId, parentId, epoch } = task
  tx.save('task', { ...task, state, updatedAt: at, reason: null, error: null, version })
  tx.emit(sessionId, { rootId, taskId, agentId, type: 'task.changed',
    payload: { state, version, parentId, epoch, reason: null, error: null } })
}

export class Approvals {
  #db: Journal
  #now: () => number
  #ttl: number
  #waiting = new Map<Id, Context>()

  constructor(db: Journal, now: () => number = Date.now, ttl = 300_000) {
    this.#db = db
    this.#now = now
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 300_000) throw new RangeError('无效审批时限')
    this.#ttl = ttl
  }

  async observeImage(sessionId: Id, ref: string | null, imageId: string) {
    const outdated = [...this.#waiting].filter(([, ctx]) => ctx.op.sessionId === sessionId &&
      ctx.lease.imageRef === ref && ctx.imageId !== imageId)
    if (!outdated.length) return
    await this.#db.write(tx => {
      for (const [id] of outdated) {
        const request = tx.get('approval', sessionId, id)
        if (request) revoke(tx, request, new Date(this.#now()).toISOString())
      }
    })
  }

  #owned(ctx: Context, state: Task['state']) {
    const { op, lease, signal, lock, version } = ctx
    const { sessionId, taskId, rootId, epoch } = op
    const session = this.#db.get('session', sessionId, sessionId)
    const task = this.#db.get('task', sessionId, taskId)
    const workspace = this.#db.get('workspace', sessionId, lease.workspaceId)
    const ref = this.#db.copyRef(sessionId, rootId, lease.workspaceId)
    const held = this.#db.workspaceLock(lease.workspaceId)
    if (signal.aborted || session?.activeRootId !== rootId ||
        session.state !== 'active' || session.imageRef !== lease.imageRef || task?.rootId !== rootId ||
        task.state !== state || task.epoch !== epoch || workspace?.rootId !== rootId ||
        workspace.version !== version || workspace.ownerTaskId !== taskId || workspace.state !== 'ready' ||
        workspace.kind !== 'verification' && task.workspaceId !== workspace.id || ref?.taskId !== taskId ||
        ref.storageRef !== workspace.storageRef || held?.token !== lock || held.purpose !== 'container') return
    try {
      if (inspectPath(lease.directory, '.').identity !== ref.identity) return
    } catch { return }
    return task
  }

  #current(ctx: Context, state: Task['state']) {
    return this.#now() >= ctx.expires ? undefined : this.#owned(ctx, state)
  }

  #matches(ctx: Context, approval: ApprovalRequest, state: Task['state']) {
    try {
      return !!this.#current(ctx, state) && binding(ctx, approval) === approval.bindingHash &&
        this.#now() < ctx.expires
    } catch { return false }
  }

  async decide(meta: Meta, sessionId: Id, approvalId: Id, raw: unknown) {
    const body = ApprovalDecision.parse(raw)
    const input = { ...meta, route: 'decideApproval' as const, params: { sessionId, approvalId }, body }
    let changed = false
    try {
      const response = await this.#db.request(input, {
        authorize(reader) {
          if (!reader.get('approval', sessionId, approvalId)) throw failure(404, 'NOT_FOUND')
        },
        check: reader => {
          const current = reader.get('approval', sessionId, approvalId)!
          const ctx = this.#waiting.get(approvalId)
          if (!ctx || current.state !== 'pending' || current.bindingHash !== body.bindingHash)
            throw failure(409, 'APPROVAL_STALE')
          if (!this.#current(ctx, 'waiting_approval')) {
            changed = true
            throw failure(409, 'APPROVAL_STALE')
          }
          return current.version
        },
        apply: tx => {
          const pending = tx.get('approval', sessionId, approvalId)!
          const task = tx.get('task', sessionId, pending.taskId)!
          const state = body.action === 'grant' ? 'granted' : 'denied'
          return { status: 200, body: change(tx, pending, state, task, new Date(this.#now()).toISOString()) }
        },
      })
      changed = true
      return ApprovalRequest.parse(response.body)
    } finally {
      if (changed) this.#waiting.get(approvalId)?.wake()
    }
  }

  async wait(op: Op, lease: WorkspaceLease, commandId: Id, command: Command, reason: string,
    signal: AbortSignal, user: string, imageId: string, resolveImage: () => Promise<string | undefined>) {
    const { sessionId, taskId } = op
    const lock = this.#db.workspaceLock(lease.workspaceId)
    const workspace = this.#db.get('workspace', sessionId, lease.workspaceId)
    if (!lock || !workspace) throw failure(409, 'APPROVAL_STALE')
    const wake = Promise.withResolvers<void>()
    const wakeUp = () => wake.resolve()
    const ctx: Context = { op, lease, signal, lock: lock.token, imageId, user, version: workspace.version,
      expires: Number.MAX_SAFE_INTEGER, wake: wake.resolve }
    if (!this.#owned(ctx, 'running')) throw failure(409, 'APPROVAL_STALE')
    const files = content(lease.directory, command.cwd)
    const request: ApprovalRequest = {
      id: randomUUID(), sessionId, taskId, workspaceId: lease.workspaceId, commandId, command, reason,
      version: 1, state: 'pending', bindingHash: '', createdAt: '', updatedAt: '',
      decidedAt: null, consumedAt: null, expiresAt: '',
    }
    const { id } = request
    // 取消、额度收尾和镜像切换也可能从别的服务撤销授权。提交后立即唤醒原等待者。
    const unsubscribe = this.#db.subscribe(sessionId, events => {
      if (events.some(e => e.type === 'approval.changed' && e.payload.approvalId === id &&
          e.payload.state !== 'pending' || e.type === 'task.changed' && e.taskId === taskId &&
          (e.payload.state !== 'waiting_approval' || e.payload.epoch !== op.epoch))) wakeUp()
    })
    this.#waiting.set(id, ctx)
    let timer: NodeJS.Timeout | undefined
    signal.addEventListener('abort', wakeUp, { once: true })
    try {
      await this.#db.write(tx => {
        const task = this.#owned(ctx, 'running')
        if (!task) throw failure(409, 'APPROVAL_STALE')
        const created = this.#now()
        ctx.expires = created + this.#ttl
        const at = new Date(created).toISOString()
        request.createdAt = request.updatedAt = at
        request.expiresAt = new Date(ctx.expires).toISOString()
        request.bindingHash = binding(ctx, request, files)
        move(tx, task, 'waiting_approval', at)
        publish(tx, request, task)
      })
      timer = setTimeout(wake.resolve, Math.max(0, ctx.expires - this.#now()))
      await wake.promise
      const current = this.#db.get('approval', sessionId, id)!
      const valid = current.state === 'granted' && this.#current(ctx, 'waiting_approval') &&
        await resolveImage() === imageId && this.#matches(ctx, current, 'waiting_approval')
      const result = await this.#db.write(tx => {
        const saved = tx.get('approval', sessionId, id)!
        const task = tx.get('task', sessionId, taskId)!
        const now = this.#now()
        const stamp = new Date(now).toISOString()
        let status = saved.state
        if (status === 'consumed') return 'revoked'
        if (status === 'pending' || status === 'granted') {
          status = now >= ctx.expires ? 'expired' : valid && status === 'granted' &&
            saved.bindingHash === request.bindingHash && this.#current(ctx, 'waiting_approval') ? 'consumed' : 'revoked'
          change(tx, saved, status, task, stamp)
        }
        if (task.state === 'waiting_approval' && task.epoch === op.epoch) move(tx, task, 'running', stamp)
        return status
      })
      if (result !== 'consumed') return { state: result }
      const ticket = Object.freeze({})
      permissions.set(ticket, { op, workspaceId: lease.workspaceId, commandId, command, imageId, user,
        valid: () => this.#db.get('approval', sessionId, id)?.state === 'consumed' &&
          this.#matches(ctx, request, 'running') })
      return { state: 'consumed' as const, ticket }
    } finally {
      unsubscribe()
      clearTimeout(timer)
      signal.removeEventListener('abort', wakeUp)
      this.#waiting.delete(id)
    }
  }
}
