import type { Id } from '../../shared/base.ts'
import type { Journal } from '../storage/journal.ts'
import type { Driver } from './driver.ts'
import type { Copies } from '../workspace/copies.ts'
import type { CommandRecord } from './runtime-schema.ts'

export class CommandRecovery {
  #db: Journal
  #driver: Driver
  #copies: Copies
  #released: (workspaceId: Id) => void
  #checking = new Map<Id, Promise<boolean>>()

  constructor(db: Journal, copies: Copies, driver: Driver, released: (workspaceId: Id) => void) {
    this.#db = db
    this.#driver = driver
    this.#copies = copies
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
    if (row.state !== 'cleaned') {
      // 缺少 backend 的历史记录可能仍对应运行中的容器，不能按 Windows 作业不存在来解锁。
      if (row.backend !== 'appcontainer') return false
      try {
        if (!await this.#driver.recover(row, this.#copies.recoveryDirectory(row))) return false
      } catch { return false }
    }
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
