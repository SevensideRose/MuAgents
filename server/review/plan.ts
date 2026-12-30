import { randomUUID } from 'node:crypto'
import type { Id } from '../../shared/base.ts'
import { ChangeSet, Op, type Check, type FileDelta, type Workspace } from '../../shared/domain.ts'
import { VerifyPlan } from '../../shared/tools.ts'
import { children, nextCandidate } from '../core/delegate.ts'
import { changeState } from '../core/lifecycle.ts'
import { mainForVersion } from '../models/team.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { Verification, verificationStatus, type VerificationReport } from '../sandbox/verification.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from '../workspace/copies.ts'
import { Integration } from '../workspace/integrate.ts'

interface Source {
  workspace: Workspace
  current: ChangeSet | undefined
}

function stale(): never { throw failure(409, 'BASE_MISMATCH') }

function notRun(snapshotId: Id, reason: string, summary: string): Check[] {
  return [{ phase: 'test', status: 'not_run', snapshotId, commandId: null, workspaceId: null,
    exitCode: null, outputRef: null, reason, summary }]
}

export class Plans {
  #db: Journal
  #copies: Copies
  #sandbox: SandboxRuntime
  #verification: Verification
  #integration: Integration
  #busy = new Set<Id>()

  constructor(db: Journal, root: string, copies: Copies, sandbox: SandboxRuntime) {
    this.#db = db
    this.#copies = copies
    this.#sandbox = sandbox
    this.#verification = new Verification(db, root, copies, sandbox)
    this.#integration = new Integration(db, root)
  }

  #source(op: Op): Source {
    const { rootId, sessionId } = op
    const session = this.#db.get('session', sessionId, sessionId)
    const task = this.#db.get('task', sessionId, rootId)
    if (op.taskId !== rootId || task?.rootId !== rootId || task.state !== 'running' ||
        task.epoch !== op.epoch || !task.workspaceId || session?.state !== 'active' ||
        session.activeRootId !== rootId || task.agentId !== mainForVersion(this.#db, session, task.teamVersion))
      throw failure(409, 'TASK_STALE')
    const current = this.#db.records('change', sessionId).findLast(c => c.rootId === rootId)
    if (current?.state === 'conflicted' || current?.conflicts.some(c => c.state === 'open'))
      throw failure(409, 'CONFLICT_PENDING')
    if (current && current.state !== 'draft') stale()
    if (nextCandidate(this.#db, op) || children(this.#db, op).some(t =>
      !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(t.state))) throw failure(409, 'CANDIDATE_PENDING')
    const workspace = this.#db.get('workspace', sessionId, task.workspaceId)
    if (workspace?.kind !== 'integration' || workspace.rootId !== rootId || workspace.ownerTaskId !== rootId ||
        !['ready', 'frozen'].includes(workspace.state) ||
        current && current.baseSnapshotId !== workspace.rootSnapshotId) stale()
    return { workspace, current }
  }

  async #save(op: Op, source: Source, files: FileDelta[], checks: Check[], state: 'draft' | 'verifying',
    signal?: AbortSignal) {
    const { sessionId, rootId } = op
    const { current, workspace } = source
    const now = new Date().toISOString()
    const change = ChangeSet.parse({
      id: current?.id ?? randomUUID(), sessionId, rootId, createdAt: current?.createdAt ?? now, updatedAt: now,
      version: (current?.version ?? 0) + 1, revision: current?.revision ?? 1, previousId: current?.previousId ?? null,
      baseSnapshotId: workspace.rootSnapshotId, resultSnapshotId: workspace.headSnapshotId, files,
      sourceTaskIds: [...new Set(files.flatMap(f => f.sourceTaskIds))], conflicts: current?.conflicts ?? [],
      resolutions: current?.resolutions ?? [], state, checks, reviewHash: null, decision: null,
      decidedAt: null, operationId: null, error: null,
    })
    return this.#db.write(tx => {
      signal?.throwIfAborted()
      const latest = this.#source(op)
      if (latest.workspace.state !== 'frozen' || latest.workspace.id !== workspace.id ||
          latest.workspace.version !== workspace.version || latest.workspace.headSnapshotId !== workspace.headSnapshotId ||
          latest.current?.id !== current?.id || latest.current?.version !== current?.version) stale()
      changeState(tx, change, tx.get('task', sessionId, rootId)!.agentId)
      return change
    })
  }

  async verify(input: Op, raw: VerifyPlan, signal: AbortSignal,
    redact: (text: string) => string): Promise<VerificationReport> {
    const op = Op.parse(input)
    const plan = VerifyPlan.parse(raw)
    signal.throwIfAborted()
    if (this.#busy.has(op.rootId)) throw failure(409, 'SANDBOX_BUSY')
    this.#busy.add(op.rootId)
    try {
      const source = this.#source(op)
      if (source.workspace.state === 'ready')
        source.workspace = await this.#copies.freeze(op, source.workspace.id)
      const files = this.#integration.diff(op.sessionId, op.rootId)
      // 同一冻结版更换计划时先使旧结论失效，验证中断也不能把先前通过的结果送审。
      if (files.length || source.current)
        source.current = await this.#save(op, source, files, [], 'draft', signal)
      // 重试由沙箱事务递增代次。若随后写证据或清理失败，调用方仍要能按新代次收尾。
      const report = await this.#verification.verify(op, source.workspace.headSnapshotId, plan, signal, redact)
      if (source.current) await this.#save(op, source, files, report.checks, 'draft', signal)
      return report
    } finally {
      this.#busy.delete(op.rootId)
      input.epoch = op.epoch
    }
  }

  async #checks(op: Op, { current, workspace }: Source, signal?: AbortSignal) {
    const id = workspace.headSnapshotId
    if (current?.resultSnapshotId !== id || !current.checks.some(c => c.phase === 'test') ||
        current.checks.some(c => c.snapshotId !== id))
      return notRun(id, 'NOT_VERIFIED', '当前冻结版本未执行完整的验证计划')
    if (verificationStatus(current.checks) === 'passed') {
      const timeout = AbortSignal.timeout(10_000)
      const digest = await this.#sandbox.resolve(op.sessionId, signal ? AbortSignal.any([timeout, signal]) : timeout)
      signal?.throwIfAborted()
      const commands = new Map(this.#db.commands(op.sessionId).map(c => [c.commandId, c]))
      for (const check of current.checks) {
        const command = check.commandId && commands.get(check.commandId)
        if (!command || command.taskId !== op.rootId || command.workspaceId !== check.workspaceId ||
            command.state !== 'cleaned') stale()
        if (!digest) return notRun(id, 'SANDBOX_UNAVAILABLE', '无法复核运行环境，请重新验证')
        if (command.imageId !== digest)
          return notRun(id, 'IMAGE_CHANGED', '沙箱环境已变更，当前环境尚未重新验证')
      }
    }
    return current.checks
  }

  async prepare(input: Op, signal?: AbortSignal): Promise<ChangeSet | null> {
    const op = Op.parse(input)
    signal?.throwIfAborted()
    if (this.#busy.has(op.rootId)) throw failure(409, 'SANDBOX_BUSY')
    this.#busy.add(op.rootId)
    try {
      const source = this.#source(op)
      if (source.workspace.state !== 'frozen') stale()
      const files = this.#integration.diff(op.sessionId, op.rootId)
      if (!files.length) return null
      const checks = await this.#checks(op, source, signal)
      return await this.#save(op, source, files, checks, 'verifying', signal)
    } finally { this.#busy.delete(op.rootId) }
  }
}
