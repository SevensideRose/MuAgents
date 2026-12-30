import { randomUUID } from 'node:crypto'
import { Id } from '../../shared/base.ts'
import { Check, Op, verificationStatus } from '../../shared/domain.ts'
import { VerifyPlan, type ToolCall } from '../../shared/tools.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import { Retention } from '../workspace/retention.ts'
import { loadSnapshot } from '../workspace/snapshot.ts'
import { frozenInputs } from './inputs.ts'
import type { CommandResult, SandboxRuntime } from './runtime.ts'

type Call = Extract<ToolCall, { name: 'run' | 'request_network' }>
interface Step { phase: Check['phase']; call: Call }
export interface VerificationReport {
  epoch: number
  endedByUser?: true
  snapshotId: Id
  checks: Check[]
  status: Check['status']
  paths: string[]
}

const changed = 'VERIFICATION_INPUT_CHANGED'

export { verificationStatus }

function steps(plan: VerifyPlan): Step[] {
  const items: Step[] = []
  for (const step of plan.prepare) {
    const { command } = step
    items.push({ phase: 'prepare', call: step.network === 'request'
      ? { name: 'request_network', args: { command, reason: step.reason } }
      : { name: 'run', args: { command } } })
  }
  for (const command of plan.tests) items.push({ phase: 'test', call: { name: 'run', args: { command } } })
  return items
}

function outcome(command: CommandResult, drift: boolean): Pick<Check, 'status' | 'reason'> {
  if (drift) return { status: 'failed', reason: changed }
  if (command.status === 'completed' && !command.error && command.exitCode === 0)
    return { status: 'passed', reason: null }
  if (command.status === 'timed_out') return { status: 'failed', reason: 'COMMAND_TIMED_OUT' }
  if (command.status === 'failed') return { status: 'failed', reason: 'COMMAND_FAILED' }
  return { status: 'blocked', reason: command.error ?? 'SANDBOX_UNAVAILABLE' }
}

export class Verification {
  #db: Journal
  #root: string
  #copies: Copies
  #sandbox: SandboxRuntime
  #retention: Retention
  #running = new Set<Id>()

  constructor(db: Journal, root: string, copies: Copies, sandbox: SandboxRuntime) {
    this.#db = db
    this.#root = root
    this.#copies = copies
    this.#sandbox = sandbox
    this.#retention = new Retention(db, root)
  }

  #current({ sessionId, rootId, taskId, epoch }: Op, frozenId: Id) {
    const task = this.#db.get('task', sessionId, taskId)
    const session = this.#db.get('session', sessionId, sessionId)
    if (session?.state !== 'active' || session.activeRootId !== rootId || taskId !== rootId ||
        task?.state !== 'running' || task.epoch !== epoch || task.rootId !== rootId || !task.workspaceId)
      throw failure(409, 'TASK_STALE')
    const head = this.#db.get('workspace', sessionId, task.workspaceId)
    const ref = this.#db.snapshotRef(sessionId, rootId, frozenId)
    if (head?.kind !== 'integration' || head.state !== 'frozen' || head.ownerTaskId !== rootId ||
        head.rootId !== rootId || head.headSnapshotId !== frozenId || ref?.sourceWorkspace !== head.id ||
        ref.manifestHash !== head.manifestHash) throw failure(409, 'BASE_MISMATCH')
    if (this.#db.records('change', sessionId).some(c => c.rootId === rootId && c.state === 'conflicted'))
      throw failure(409, 'CONFLICT_PENDING')
    return head.manifestHash
  }

  async verify(input: Op, frozenId: Id, raw: VerifyPlan, signal: AbortSignal,
    redact: (text: string) => string): Promise<VerificationReport> {
    const op = Op.parse(input)
    const snapshotId = Id.parse(frozenId)
    const plan = VerifyPlan.parse(raw)
    signal.throwIfAborted()
    const hash = this.#current(op, snapshotId)
    if (this.#running.has(op.taskId)) throw failure(409, 'SANDBOX_BUSY')
    // 结果和脱敏证据在同一事务中落库，事件只包含检查摘要和证据引用。
    const record = (check: Check, evidence?: { text: string; truncated: boolean }) => this.#db.write(tx => {
      signal.throwIfAborted()
      this.#current(op, snapshotId)
      const task = tx.get('task', op.sessionId, op.taskId)!
      if (evidence && check.outputRef) {
        tx.saveEvidence(op.sessionId, { ...evidence, id: check.outputRef, taskId: task.id, summary: check.summary })
      }
      tx.emit(op.sessionId, { rootId: op.rootId, taskId: task.id, agentId: task.agentId,
        type: 'check.finished', payload: { check } })
    })
    this.#running.add(op.taskId)
    try {
      if (!plan.tests.length) {
        const check = Check.parse({ phase: 'test', status: 'not_run', snapshotId, commandId: null,
          workspaceId: null, exitCode: null, summary: '未配置适用测试，未执行准备', outputRef: null, reason: 'NO_TESTS' })
        await record(check)
        return { epoch: op.epoch, snapshotId, checks: [check], status: 'not_run', paths: [] }
      }
      const compare = frozenInputs(this.#root, loadSnapshot(this.#root, snapshotId, hash))
      for (;;) {
        signal.throwIfAborted()
        this.#current(op, snapshotId)
        const image = await this.#sandbox.resolve(op.sessionId, signal)
        signal.throwIfAborted()
        const workspace = await this.#copies.fork(op, snapshotId, 'verification')
        const checks: Check[] = []
        const paths = new Set<string>()
        let drift = false
        const verifyInputs = (directory: string) => {
          const diff = compare(directory)
          for (const path of diff.paths) paths.add(redact(path))
          drift ||= !diff.valid
          return !drift
        }
        let pin = image
        let blocked: string | null = null
        let restart = false
        let endedByUser = false
        for (const { phase, call } of steps(plan)) {
          signal.throwIfAborted()
          this.#current(op, snapshotId)
          const label = phase === 'prepare' ? '依赖准备' : '离线测试'
          if (blocked) {
            const check = Check.parse({ phase, snapshotId, workspaceId: workspace.id, commandId: null, exitCode: null,
              outputRef: null, status: 'blocked', reason: blocked, summary: label + '未执行，前置条件不满足' })
            await record(check)
            checks.push(check)
            continue
          }
          // 仅服务端生成的验证工作区可用。输入检查在持有作业锁时、实际启动前执行。
          const result = await this.#sandbox.run(op, workspace.id, call, signal, pin, verifyInputs)
          op.epoch = result.epoch
          if (result.endedByUser) endedByUser = true
          signal.throwIfAborted()
          if (!result.cleaned) throw failure(503, 'SANDBOX_CLEANUP')
          if (result.status === 'cancelled' || result.status === 'cancelling') throw failure(409, 'TASK_STALE')
          pin ??= result.imageId ?? undefined
          // 每步结束重新获取受限租约，防止复核时使用已被替换的路径或过期身份。
          await this.#copies.withContainer(op, workspace.id, async lease => {
            verifyInputs(lease.directory)
            return { cleaned: true }
          })
          const { status, reason } = outcome(result, drift)
          const outputRef = randomUUID()
          const summary = label + ' · ' + (reason ?? '通过')
          const check = Check.parse({ phase, snapshotId, workspaceId: workspace.id, commandId: result.commandId,
            status, reason, exitCode: result.exitCode, summary, outputRef })
          const text = JSON.stringify({ ...check, command: call.args.command, network: call.name === 'request_network',
            imageId: result.imageId, durationMs: result.durationMs, output: result.output.toString('utf8'),
            truncated: result.truncated, paths: [...paths].sort() },
          (_, value: unknown) => typeof value === 'string' ? redact(value) : value)
          await record(check, { text, truncated: result.truncated })
          checks.push(check)
          if (drift) blocked = changed
          else if (reason === 'IMAGE_CHANGED') {
            restart = true
            break
          } else if (status === 'blocked' || phase === 'prepare' && status !== 'passed') blocked = reason
        }
        // 证据落库后才释放副本。环境变化必须从原快照重新准备，旧步骤不能计入最终结论。
        const released = await this.#retention.releaseVerification(op, workspace.id)
        if (released.state !== 'released') throw failure(503, 'SANDBOX_CLEANUP')
        if (restart) continue
        signal.throwIfAborted()
        this.#current(op, snapshotId)
        return { epoch: op.epoch, snapshotId, checks, status: verificationStatus(checks), paths: [...paths].sort(),
          ...(endedByUser && { endedByUser: true }) }
      }
    } finally {
      this.#running.delete(op.taskId)
      input.epoch = op.epoch
    }
  }
}
