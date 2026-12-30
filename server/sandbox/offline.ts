import { randomBytes, randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { Id } from '../../shared/base.ts'
import { Op } from '../../shared/domain.ts'
import { Command } from '../../shared/tools.ts'
import { inspectPath, listDirectory } from '../workspace/platform.ts'
import { windowsDriver, type Driver, type Prepared } from './driver.ts'
import { takeAuthorization } from './approval.ts'

// 只接受工作区服务登记并持锁的独立副本。
export interface WorkspaceLease extends Pick<Op, 'sessionId' | 'rootId' | 'taskId' | 'epoch'> {
  workspaceId: Id
  directory: string
  project: string
}

type Lookup = (workspaceId: Id) => WorkspaceLease | undefined

export interface OfflineResult {
  commandId: Id
  containerId: string | null
  imageId: string | null
  temporaryIdentity?: string
  status: 'completed' | 'failed' | 'rejected' | 'blocked' | 'timed_out' | 'cancelling' | 'cancelled'
  error: 'INVALID_COMMAND' | 'UNSAFE_WORKSPACE' | 'SANDBOX_BUSY' | 'SANDBOX_PERMISSIONS'
    | 'SANDBOX_UNAVAILABLE' | 'SANDBOX_CLEANUP' | 'IMAGE_CHANGED' | 'VERIFICATION_INPUT_CHANGED' | null
  durationMs: number
  exitCode: number | null
  cleaned: boolean
  // 仅供内部证据服务脱敏。调用层不得直接转发到事件、模型或日志。
  output: Buffer
  truncated: boolean
}

export interface RunOptions {
  expectedFingerprint?: string | undefined
  observeEnvironment?: (digest: string) => Promise<void>
  validInputs?: ((directory: string) => boolean) | undefined
  record?: (state: 'creating' | 'started' | 'cleaned', result: Readonly<OfflineResult>) => Promise<void>
}

// 按句柄检查祖先、目录和工作区对应的文件身份。审批也绑定该身份。
export function workspaceIdentity(directory: string) {
  try {
    if (dirname(directory) === directory || listDirectory(directory, '.').some(n => n.toLowerCase() === '.git')) return
    return inspectPath(directory, '.').identity
  } catch { return }
}

export async function fingerprint(driver: Driver, signal: AbortSignal) {
  if (signal.aborted) return
  try {
    const digest = await driver.probe()
    if (digest && !signal.aborted && /^sha256:[a-f0-9]{64}$/.test(digest)) return digest
  } catch { return }
}

const maxOutput = 1_048_576

export class OfflineRunner {
  private readonly lookup: Lookup
  private readonly driver: Driver
  private readonly active = new Set<Id>()

  constructor(lookup: Lookup, driver: Driver = windowsDriver) {
    this.lookup = lookup
    this.driver = driver
  }

  recovered(workspaceId: Id) { this.active.delete(workspaceId) }

  async run(op: Op, workspaceId: Id, raw: unknown, signal: AbortSignal, options?: RunOptions): Promise<OfflineResult> {
    return this.#execute(op, workspaceId, raw, signal, options)
  }

  async runApproved(ticket: object, signal: AbortSignal, options?: RunOptions): Promise<OfflineResult> {
    const authorization = takeAuthorization(ticket)
    return this.#execute(authorization.op, authorization.workspaceId, authorization.command, signal, options, authorization)
  }

  async #execute(op: Op, workspaceId: Id, raw: unknown, signal: AbortSignal, options?: RunOptions,
    authorization?: ReturnType<typeof takeAuthorization>): Promise<OfflineResult> {
    const started = performance.now()
    const result: OfflineResult = {
      commandId: authorization?.commandId ?? randomUUID(), containerId: null, imageId: null, status: 'blocked',
      error: 'SANDBOX_UNAVAILABLE', durationMs: 0, exitCode: null, cleaned: true,
      output: Buffer.alloc(0), truncated: false,
    }
    const command = Command.safeParse(raw)
    if (!command.success || !command.data.argv.every(s => s.isWellFormed()))
      return { ...result, status: 'rejected', error: 'INVALID_COMMAND' }
    if (!Op.safeParse(op).success || !Id.safeParse(workspaceId).success) {
      return { ...result, status: 'rejected', error: 'UNSAFE_WORKSPACE' }
    }
    if (this.active.has(workspaceId)) return { ...result, error: 'SANDBOX_BUSY' }
    if (signal.aborted) return { ...result, status: 'cancelled', error: null }

    const initial = this.lookup(workspaceId)
    if (!initial || initial.workspaceId !== workspaceId || initial.sessionId !== op.sessionId ||
        initial.rootId !== op.rootId || initial.taskId !== op.taskId || initial.epoch !== op.epoch) {
      return { ...result, status: 'rejected', error: 'UNSAFE_WORKSPACE' }
    }
    const lease = { ...initial }
    const { directory } = lease
    const identity = workspaceIdentity(directory)
    if (!identity) return { ...result, status: 'rejected', error: 'UNSAFE_WORKSPACE' }
    const stillOwned = () => {
      const current = this.lookup(workspaceId)
      return current?.workspaceId === workspaceId && current.sessionId === lease.sessionId &&
        current.taskId === lease.taskId && current.rootId === lease.rootId && current.epoch === lease.epoch &&
        current.project === lease.project && current.directory === directory && workspaceIdentity(directory) === identity
    }
    const reject = (error: OfflineResult['error']) => {
      result.status = 'rejected'
      result.error = error
      return result
    }
    this.active.add(workspaceId)
    let recorded = false
    let job: Prepared | undefined
    try {
      const imageId = await fingerprint(this.driver, signal)
      if (!imageId) return result
      result.imageId = imageId
      await options?.observeEnvironment?.(imageId)
      if (options?.expectedFingerprint && imageId !== options.expectedFingerprint) return reject('IMAGE_CHANGED')
      const valid = () => stillOwned() && (!authorization || authorization.directoryId === identity &&
        authorization.imageId === imageId && authorization.valid())
      if (!valid()) return reject('UNSAFE_WORKSPACE')
      if (signal.aborted) return result
      result.containerId = randomBytes(32).toString('hex')
      if (options?.record) {
        await options.record('creating', result)
        recorded = true
        if (signal.aborted || !valid()) return reject('UNSAFE_WORKSPACE')
      }
      result.cleaned = false
      try {
        job = await this.driver.prepare({
          commandId: result.commandId, workspaceId, directory, imageId, containerId: result.containerId,
          project: lease.project, command: command.data, connected: !!authorization,
          async registerTemporary(identity) {
            result.temporaryIdentity = identity
            await options?.record?.('creating', result)
          },
        })
      } catch { return result }
      if (job.error) {
        if (job.error === 'INVALID_COMMAND' || job.error === 'UNSAFE_WORKSPACE') return reject(job.error)
        result.error = job.error
        return result
      }
      if (signal.aborted || !valid()) return reject('UNSAFE_WORKSPACE')
      const current = await fingerprint(this.driver, signal)
      if (!current) return result
      if (current !== imageId) {
        await options?.observeEnvironment?.(current)
        return reject('IMAGE_CHANGED')
      }
      await options?.record?.('started', result)
      if (options?.validInputs && !options.validInputs(directory)) return reject('VERIFICATION_INPUT_CHANGED')
      // 此后直到恢复主线程不再让出事件循环。取消或授权内容变化时只回收挂起作业。
      if (signal.aborted || !valid()) return reject('UNSAFE_WORKSPACE')
      await this.start(result, job, command.data.timeoutMs, signal)
      return result
    } finally {
      if (job) {
        try { result.cleaned = await job.cleanup() } catch { result.cleaned = false }
      }
      if (!result.cleaned) {
        result.status = signal.aborted ? 'cancelling' : 'blocked'
        result.error = 'SANDBOX_CLEANUP'
      } else {
        this.active.delete(workspaceId)
        if (recorded) await options!.record!('cleaned', result)
        if (signal.aborted) {
          result.status = 'cancelled'
          result.error = null
        } else if (!stillOwned()) {
          result.status = 'rejected'
          result.error = 'UNSAFE_WORKSPACE'
        }
      }
      if (result.error !== null || signal.aborted) {
        result.output = Buffer.alloc(0)
        result.truncated = false
        result.exitCode = null
      }
      result.durationMs = Math.round(performance.now() - started)
    }
  }

  private async start(result: OfflineResult, job: Prepared, timeoutMs: number, signal: AbortSignal) {
    const bytes = Buffer.alloc(maxOutput)
    let used = 0
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), timeoutMs)
    const stop = AbortSignal.any([signal, timeout.signal])
    try {
      const exit = await job.start(stop, chunk => {
        const copied = chunk.copy(bytes, used)
        used += copied
        if (copied < chunk.length) result.truncated = true
      })
      result.output = Buffer.from(bytes.subarray(0, used))
      if (stop.aborted) {
        result.status = signal.aborted ? 'cancelled' : 'timed_out'
        result.error = null
      } else if (exit !== null && Number.isSafeInteger(exit)) {
        result.exitCode = exit
        result.status = exit === 0 ? 'completed' : 'failed'
        result.error = null
      }
    } catch {
      // 保留受阻状态，不把运行时诊断当作命令输出或成功证据。
    } finally { clearTimeout(timer) }
  }
}
