import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { backup, constants, DatabaseSync } from 'node:sqlite'

class StorageUnavailable extends Error {
  readonly status = 503
  readonly code = 'STORAGE_UNAVAILABLE'
}

function checkIntegrity(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) {
    throw new StorageUnavailable('数据库完整性检查失败，请核对备份')
  }
}

function version(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()!.user_version)
}

async function prepareBackup(db: DatabaseSync, path: string, previous: number) {
  const pages = BigInt(Number(db.prepare('PRAGMA page_count').get()!.page_count))
  const pageSize = BigInt(Number(db.prepare('PRAGMA page_size').get()!.page_size))
  const { bavail, bsize } = await fs.statfs(dirname(path), { bigint: true })
  // 为完整备份、回滚日志和新增页留空间。实际增长仍可能超出预估，此时靠事务回滚。
  if (bavail * bsize < (2n * pages + 4n) * pageSize) {
    throw new StorageUnavailable('磁盘可用空间不足，请清理空间后再迁移')
  }
  // SQLite 在 BEGIN IMMEDIATE 后可能为新库预留第一页，此时磁盘仍为空。
  if ((await fs.stat(path)).size === 0) return

  const target = path + '.v' + previous + '.' + randomUUID() + '.bak'
  const partial = target + '.partial'
  const handle = await fs.open(partial, 'wx', 0o600)
  await handle.close()
  try {
    // 主连接已取得写锁。用第二个只读连接备份所有已提交页，包括未做检查点的 WAL。
    const reader = new DatabaseSync(path, { readOnly: true })
    try {
      await backup(reader, partial)
    } finally {
      reader.close()
    }
    const copy = new DatabaseSync(partial)
    try {
      copy.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE')
      checkIntegrity(copy)
      if (version(copy) !== previous) throw new StorageUnavailable('备份版本不一致，已中止迁移')
    } finally {
      copy.close()
    }
    await fs.rename(partial, target)
  } catch {
    await fs.unlink(partial)
    throw new StorageUnavailable('无法创建完整的数据库备份，请检查磁盘空间和目录权限')
  }
}

/** path 仅来自应用私有数据区，migrations 只接受随应用发布的 SQL，每项对应一个新版本。 */
export async function openDatabase(path: string, migrations: readonly string[]): Promise<DatabaseSync> {
  let db: DatabaseSync | undefined
  try {
    const memory = path === ':memory:'
    const file = memory ? path : resolve(path)
    if (!memory) await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(file, { enableForeignKeyConstraints: true, allowExtension: false, defensive: true })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    const current = version(db)
    if (!Number.isSafeInteger(current) || current < 0 || current > migrations.length) {
      throw new StorageUnavailable('数据库版本不受支持，请使用匹配的应用版本')
    }
    checkIntegrity(db)
    if (current < migrations.length) {
      if (!memory) await prepareBackup(db, file, current)
      // Node 24.10 起可在 SQLite 层阻止迁移脚本意外提前提交。
      db.setAuthorizer?.(action => action === constants.SQLITE_TRANSACTION
        ? constants.SQLITE_DENY : constants.SQLITE_OK)
      try {
        for (const sql of migrations.slice(current)) db.exec(sql)
      } finally {
        db.setAuthorizer?.(null)
      }
      db.exec('PRAGMA user_version=' + migrations.length)
      checkIntegrity(db)
    }
    db.exec('COMMIT')
    return db
  } catch (error) {
    if (db?.isOpen) {
      try {
        if (db.isTransaction) db.exec('ROLLBACK')
      } finally {
        db.close()
      }
    }
    if (error instanceof StorageUnavailable) throw error
    throw new StorageUnavailable('数据库打开或迁移失败，请检查文件完整性、磁盘空间和写权限')
  }
}
