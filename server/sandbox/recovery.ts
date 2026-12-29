import type { Id } from '../../shared/base.ts'
import type { Journal } from '../storage/journal.ts'
import type { Docker } from './docker.ts'
import type { CommandRecord } from './runtime-schema.ts'

// 已知 ID 时按完整 ID 查，只有创建响应丢失时才按随机名查。任何归属冲突都保留锁。
async function removeOwned(invoke: Docker, row: CommandRecord) {
  const { containerId, commandId, workspaceId } = row
  const absent = async () => {
    const filter = containerId ? 'id=' + containerId : 'label=io.muagents.command=' + commandId
    const found = await invoke(['ps', '-a', '--no-trunc', '--quiet', '--filter', filter])
    return found.code === 0 && found.text.trim() === ''
  }
  const check = await invoke(['container', 'inspect', '--format',
    '{{.Id}} {{index .Config.Labels "io.muagents.command"}} {{index .Config.Labels "io.muagents.workspace"}} {{.State.Status}}',
    containerId ?? 'muagents-' + commandId])
  if (check.code !== 0) return absent()
  const [id, command, workspace, state, extra] = check.text.trim().split(' ')
  if (!id || !/^[0-9a-f]{64}$/.test(id) || containerId && id !== containerId || command !== commandId ||
      workspace !== workspaceId || !state || extra !== undefined) return false
  if (state !== 'exited' && state !== 'created' && state !== 'dead')
    await invoke(['stop', '--timeout=5', id], { timeoutMs: 8000 })
  await invoke(['rm', '--force', '--volumes', id])
  return absent()
}

export class CommandRecovery {
  #db: Journal
  #driver: Docker
  #released: (workspaceId: Id) => void
  #checking = new Map<Id, Promise<boolean>>()

  constructor(db: Journal, driver: Docker, released: (workspaceId: Id) => void) {
    this.#db = db
    this.#driver = driver
    this.#released = released
  }

  async check(row: CommandRecord) {
    const current = this.#checking.get(row.commandId)
    if (current) return current
    const work = this.#clean(row)
    this.#checking.set(row.commandId, work)
    try { return await work } finally { this.#checking.delete(row.commandId) }
  }

  async #clean(row: CommandRecord) {
    const { workspaceId, lockToken } = row
    const ownsLock = () => {
      const lock = this.#db.workspaceLock(workspaceId)
      return lock?.purpose === 'container' && lock.token === lockToken
    }
    if (!ownsLock()) return row.state === 'cleaned'
    if (row.state !== 'cleaned' && !await removeOwned(this.#driver, row).catch(() => false)) return false
    // 允许崩溃在删除完成和副本解锁之间。旧任务绝不释放新的锁。
    return this.#db.write(tx => {
      if (!ownsLock()) return false
      if (row.state !== 'cleaned') tx.saveCommand({ ...row, state: 'cleaned' })
      tx.unlockCopy(workspaceId, lockToken)
      this.#released(workspaceId)
      return true
    })
  }
}
