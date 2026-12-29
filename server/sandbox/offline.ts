import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { Id, validImageRef } from '../../shared/base.ts'
import { Op } from '../../shared/domain.ts'
import { Command } from '../../shared/tools.ts'
import { docker, type Docker } from './docker.ts'
import { environment, takeAuthorization } from './approval.ts'

// 仅接受工作区服务登记并持锁的独立副本。模型和 HTTP 输入不能构造挂载或选择镜像。
export interface WorkspaceLease extends Pick<Op, 'sessionId' | 'rootId' | 'taskId' | 'epoch'> {
  workspaceId: Id
  directory: string
  imageRef: string | null
}

type Lookup = (workspaceId: Id) => WorkspaceLease | undefined

export interface OfflineResult {
  commandId: Id
  containerId: string | null
  imageId: string | null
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
  expectedImageId?: string | undefined
  observeImage?: (ref: string, digest: string) => Promise<void>
  validInputs?: ((directory: string) => boolean) | undefined
  record?: (state: 'creating' | 'started' | 'cleaned', result: Readonly<OfflineResult>) => Promise<void>
}

// 固定脚本仅在容器内运行，模型命令始终以独立 argv 传递。实际创建目录检测挂载写权限。
const preflight = `
fail() { printf 'MUAGENTS_PERMISSIONS_%s\\n' "$1" >&2; exit 125; }
[ "$(id -u)" -gt 0 ] && [ "$(id -g)" -gt 0 ] || fail "$1"
for root in /workspace /tmp; do
  probe="$root/.muagents-$1"
  mkdir "$probe" && rmdir "$probe" || fail "$1"
done
cd -P "/workspace/$2" || exit 126
case "$(pwd -P)" in /workspace|/workspace/*) ;; *) exit 126 ;; esac
shift 2
exec "$@"
`

// 上层持有独立副本租约。跨越 Docker 异步调用时重新核验，防止使用已更换的目录和代次。
function mountIdentity(directory: string) {
  if (!isAbsolute(directory) || dirname(directory) === directory || /[,"\r\n]/.test(directory)) return
  try {
    const stat = fs.lstatSync(directory, { bigint: true })
    if (!stat.isDirectory() || !stat.ino || fs.realpathSync(directory) !== directory ||
        fs.lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) return
    const user = process.platform === 'win32' || process.platform === 'darwin'
      ? '1000:1000' : stat.uid > 0n && stat.gid > 0n ? stat.uid + ':' + stat.gid : null
    return { identity: stat.dev + ':' + stat.ino, user }
  } catch {
    return
  }
}

export function runtimeUser(directory: string) {
  return mountIdentity(directory)?.user
}

export { validImageRef }

export async function resolveImage(invoke: Docker, imageRef: string | null, signal: AbortSignal) {
  if (!validImageRef(imageRef) || signal.aborted) return
  try {
    const info = await invoke(['info', '--format', '{{.OSType}}'], { signal })
    if (info.code !== 0 || info.text.trim() !== 'linux' || signal.aborted) return
    // Docker 会省略空的 Volumes 字段。index 兼容缺省值，存在额外卷时仍明确拒绝。
    const metadata = await invoke(['image', 'inspect', '--format',
      '{{.Id}} {{.Os}} {{if index .Config "Volumes"}}volumes{{else}}ok{{end}}', '--', imageRef], { signal })
    if (metadata.code === 0 && !signal.aborted)
      return /^(sha256:[a-f0-9]{64}) linux ok$/.exec(metadata.text.trim())?.[1]
  } catch { return }
}

function createArgs(lease: WorkspaceLease, image: string, user: string, commandId: Id, command: Command,
  connected: boolean) {
  return [
    'create', '--name=muagents-' + commandId, '--label=io.muagents.command=' + commandId,
    '--label=io.muagents.workspace=' + lease.workspaceId, '--pull=never', connected ? '--network=bridge' : '--network=none',
    '--user=' + user, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--init', '--no-healthcheck', '--stop-signal=SIGTERM', '--log-driver=none',
    '--memory=2g', '--memory-swap=2g', '--cpus=2', '--pids-limit=256',
    ...environment,
    '--tmpfs=/tmp:rw,nosuid,nodev,mode=1777', '--workdir=/workspace',
    '--mount=type=bind,source=' + lease.directory + ',target=/workspace,bind-recursive=disabled',
    '--entrypoint=/bin/sh', image, '-c', preflight, 'muagents', commandId, command.cwd, ...command.argv,
  ]
}

const maxOutput = 1_048_576

export class OfflineRunner {
  private readonly lookup: Lookup
  private readonly invoke: Docker
  private readonly active = new Set<Id>()

  constructor(lookup: Lookup, driver: Docker = docker) {
    this.lookup = lookup
    this.invoke = async (args, options) => {
      try { return await driver(args, options) }
      catch { return { code: null, text: '' } }
    }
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
    if (!command.success) return { ...result, status: 'rejected', error: 'INVALID_COMMAND' }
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
    const { directory, imageRef } = lease
    if (!validImageRef(imageRef)) return result
    const source = mountIdentity(directory)
    if (!source) return { ...result, status: 'rejected', error: 'UNSAFE_WORKSPACE' }
    if (!source.user) return { ...result, error: 'SANDBOX_PERMISSIONS' }
    const stillOwned = () => {
      const current = this.lookup(workspaceId)
      if (!current || current.workspaceId !== workspaceId || current.sessionId !== lease.sessionId ||
          current.taskId !== lease.taskId || current.rootId !== lease.rootId || current.epoch !== lease.epoch ||
          current.imageRef !== imageRef || current.directory !== directory) return false
      const refreshed = mountIdentity(directory)
      return refreshed?.identity === source.identity && refreshed.user === source.user
    }

    this.active.add(workspaceId)
    let recorded = false
    try {
      const imageId = await resolveImage(this.invoke, imageRef, signal)
      if (!imageId || signal.aborted) return result
      result.imageId = imageId
      if (options?.observeImage) await options.observeImage(imageRef, imageId)
      if (options?.expectedImageId && imageId !== options.expectedImageId)
        return { ...result, status: 'rejected', error: 'IMAGE_CHANGED' }
      if (!stillOwned()) return result
      if (authorization && (authorization.user !== source.user || authorization.imageId !== imageId || !authorization.valid()))
        return { ...result, status: 'rejected', error: 'UNSAFE_WORKSPACE' }
      if (options?.record) {
        await options.record('creating', result)
        recorded = true
        if (signal.aborted || !stillOwned() || authorization && !authorization.valid()) return result
      }
      // create 不随调用方中止，先取得确切容器 ID，取消后只清理，绝不启动。
      const created = await this.invoke(createArgs(lease, imageId, source.user, result.commandId, command.data, !!authorization))
      result.cleaned = false
      if (created.code !== 0 || !/^[a-f0-9]{64}$/.test(created.text.trim())) {
        // 响应丢失时容器可能已创建。按随机名查询，用两项标签复核，只按完整 ID 回收。
        const inspected = await this.invoke(['container', 'inspect', '--format',
          '{{.Id}} {{index .Config.Labels "io.muagents.command"}} {{index .Config.Labels "io.muagents.workspace"}}',
          'muagents-' + result.commandId])
        const [id, commandId, workspace, extra] = inspected.text.trim().split(' ')
        if (inspected.code === 0 && id && /^[a-f0-9]{64}$/.test(id) && commandId === result.commandId &&
            workspace === workspaceId && extra === undefined) result.containerId = id
        return result
      }
      result.containerId = created.text.trim()
      if (authorization || options?.expectedImageId || options?.validInputs) {
        const current = await resolveImage(this.invoke, imageRef, signal)
        if (!current) return result
        if (current !== imageId) {
          if (options?.observeImage) await options.observeImage(imageRef, current)
          result.status = 'rejected'
          result.error = options?.expectedImageId || options?.validInputs ? 'IMAGE_CHANGED' : 'UNSAFE_WORKSPACE'
          return result
        }
      }
      if (!signal.aborted && stillOwned()) {
        if (options?.record) await options.record('started', result)
        if (options?.validInputs && !options.validInputs(directory)) {
          result.status = 'rejected'
          result.error = 'VERIFICATION_INPUT_CHANGED'
        } else if (authorization && !authorization.valid()) {
          result.status = 'rejected'
          result.error = 'UNSAFE_WORKSPACE'
        } else if (!signal.aborted && stillOwned()) {
          await this.start(result, result.containerId, command.data.timeoutMs, signal)
        }
      }
      return result
    } finally {
      if (result.containerId) {
        const removal = await this.invoke(['rm', '--force', '--volumes', result.containerId])
        result.cleaned = removal.code === 0 && removal.text.trim() === result.containerId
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

  private async start(result: OfflineResult, id: string, timeoutMs: number, signal: AbortSignal) {
    const bytes = Buffer.alloc(maxOutput)
    let used = 0
    const output = (chunk: Buffer) => {
      const copied = chunk.copy(bytes, used)
      used += copied
      if (copied < chunk.length) result.truncated = true
    }
    const attach = new AbortController()
    let stopping: Promise<void> | undefined
    const stop = () => {
      stopping ??= this.invoke(['stop', '--timeout=5', id], { timeoutMs: 8000 })
        .then(() => attach.abort())
    }
    const timer = setTimeout(stop, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    const run = await this.invoke(['start', '--attach', id], {
      signal: attach.signal, timeoutMs: timeoutMs + 10_000, output,
    })
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    result.output = Buffer.from(bytes.subarray(0, used))
    if (stopping) {
      await stopping
      result.status = signal.aborted ? 'cancelled' : 'timed_out'
      result.error = null
      return
    }
    const inspected = await this.invoke(['container', 'inspect', '--format',
      '{{.State.Status}} {{.State.ExitCode}} {{if or .State.Error .State.OOMKilled}}error{{else}}ok{{end}}', id])
    const exit = /^exited (\d{1,3}) ok$/.exec(inspected.text.trim())?.[1]
    if (inspected.code !== 0 || !exit || run.code === null) {
      await this.invoke(['stop', '--timeout=5', id])
      return
    }
    if (exit === '125' && result.output.includes('MUAGENTS_PERMISSIONS_' + result.commandId)) {
      result.error = 'SANDBOX_PERMISSIONS'
      return
    }
    if (exit === '0' && run.code !== 0) return
    result.exitCode = Number(exit)
    result.status = result.exitCode === 0 ? 'completed' : 'failed'
    result.error = null
  }
}
