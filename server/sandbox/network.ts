import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Id } from '../../shared/base.ts'
import { Op } from '../../shared/domain.ts'
import { parseTool, type Command } from '../../shared/tools.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import { Approvals } from './approval.ts'
import { windowsDriver, type Driver } from './driver.ts'
import { OfflineRunner, fingerprint, workspaceIdentity, type OfflineResult, type RunOptions } from './offline.ts'

type ApprovalError = 'APPROVAL_EXPIRED' | 'APPROVAL_DENIED' | 'APPROVAL_STALE'
export type NetworkResult = Omit<OfflineResult, 'error'> & { error: OfflineResult['error'] | ApprovalError }
interface Options { driver?: Driver; now?: () => number; ttlMs?: number }

export class NetworkService {
  #copies: Copies
  #db: Journal
  #driver: Driver
  #approvals: Approvals
  #runner: OfflineRunner
  #stop = new AbortController()
  #jobs = new Set<Promise<NetworkResult>>()

  constructor(journal: Journal, copies: Copies, { driver = windowsDriver, now, ttlMs }: Options = {}) {
    this.#copies = copies
    this.#db = journal
    this.#driver = driver
    this.#runner = new OfflineRunner(copies.lookup, driver)
    this.#approvals = new Approvals(journal, now, ttlMs)
  }

  decide(...args: Parameters<Approvals['decide']>) { return this.#approvals.decide(...args) }
  recovered(workspaceId: Id) { this.#runner.recovered(workspaceId) }
  observeEnvironment(sessionId: Id, imageId: string) {
    return this.#approvals.observeEnvironment(sessionId, imageId)
  }

  async close() {
    this.#stop.abort()
    await Promise.allSettled(this.#jobs)
  }

  async request(input: Op, id: Id, raw: unknown, signal: AbortSignal, options?: RunOptions) {
    const op = Op.parse(input)
    const wid = Id.parse(id)
    const call = parseTool('member', ['request_network'], 'request_network', raw)
    if (call.name !== 'request_network' || !call.args.command.argv.every(s => s.isWellFormed()))
      throw failure(400, 'INVALID_INPUT')
    const job = this.#execute(op, wid, call.args, AbortSignal.any([signal, this.#stop.signal]), options)
    this.#jobs.add(job)
    try { return await job } finally { this.#jobs.delete(job) }
  }

  async #execute(op: Op, wid: Id, { command, reason }: { command: Command; reason: string },
    signal: AbortSignal, options?: RunOptions): Promise<NetworkResult> {
    const commandId = randomUUID()
    const start = performance.now()
    function stopped(error: NetworkResult['error'], status: NetworkResult['status'] = 'rejected'): NetworkResult {
      return { status: signal.aborted ? 'cancelled' : status, error: signal.aborted ? null : error, commandId,
        durationMs: Math.round(performance.now() - start), cleaned: true, containerId: null, imageId: null,
        exitCode: null, output: Buffer.alloc(0), truncated: false }
    }
    while (!signal.aborted) {
      let entered = false
      try {
        return await this.#copies.withContainer(op, wid, async lease => {
          entered = true
          const directoryId = workspaceIdentity(lease.directory)
          if (directoryId === undefined) return stopped('UNSAFE_WORKSPACE')
          let unavailable = false
          let changed = false
          const resolveFingerprint = async () => {
            const digest = await fingerprint(this.#driver, signal)
            if (!digest) unavailable = true
            else {
              changed = !!options?.expectedFingerprint && options.expectedFingerprint !== digest
              await this.observeEnvironment(op.sessionId, digest)
            }
            return workspaceIdentity(lease.directory) === directoryId ? digest : undefined
          }
          const imageId = await resolveFingerprint()
          if (!imageId) return stopped('SANDBOX_UNAVAILABLE', 'blocked')
          if (options?.expectedFingerprint && imageId !== options.expectedFingerprint) return stopped('IMAGE_CHANGED')
          let approval: Awaited<ReturnType<Approvals['wait']>>
          try {
            approval = await this.#approvals.wait(op, lease, commandId, command, reason, signal, directoryId, imageId, resolveFingerprint)
          } catch (error) {
            if (error instanceof Error && 'code' in error) {
              if (error.code === 'UNSAFE_PATH') return stopped('UNSAFE_WORKSPACE')
              if (error.code === 'APPROVAL_STALE') return stopped('APPROVAL_STALE')
            }
            throw error
          }
          if (approval.state === 'denied') return stopped('APPROVAL_DENIED')
          if (approval.state === 'expired') return stopped('APPROVAL_EXPIRED')
          if (unavailable) return stopped('SANDBOX_UNAVAILABLE', 'blocked')
          if (changed) return stopped('IMAGE_CHANGED')
          if (approval.state !== 'consumed' || !approval.ticket) return stopped('APPROVAL_STALE')
          return this.#runner.runApproved(approval.ticket, signal, options)
        })
      } catch (error) {
        if (entered || !(error instanceof Error && 'code' in error && error.code === 'WORKSPACE_BUSY')) throw error
        // 只等待已有文件写入。未知作业或冻结锁不得绕过。
        if (this.#db.workspaceLock(wid)?.purpose !== 'files') return stopped('SANDBOX_BUSY', 'blocked')
        await delay(20, undefined, { signal }).catch(() => {})
      }
    }
    return stopped(null)
  }
}
