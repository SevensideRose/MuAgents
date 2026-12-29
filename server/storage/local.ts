import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { inspectPath, readRegular } from '../workspace/platform.ts'
import { Journal } from './journal.ts'

export function defaultDataDir() {
  return process.platform === 'win32' ? join(homedir(), 'AppData', 'Local', 'MuAgents') : join(homedir(), '.muagents')
}

// 数据根由本机启动器确定，不从 Web 或工具参数取得。模型密钥只进系统凭据库。
export async function openStorage(directory: string) {
  if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || (process.platform !== 'win32' &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) throw new Error('需要本机用户专用的数据目录')
  const root = realpathSync.native(directory)
  inspectPath(root, '.')
  const dbPath = join(root, 'muagents.sqlite')
  for (const name of ['muagents.sqlite','muagents.sqlite-journal','muagents.sqlite-wal','muagents.sqlite-shm']) {
    if (lstatSync(join(root, name), { throwIfNoEntry: false }) && inspectPath(root, name).kind !== 'file')
      throw new Error('数据文件身份异常')
  }
  const keyFile = join(root, 'journal.hmac')
  if (!existsSync(keyFile)) {
    if (existsSync(dbPath)) throw new Error('缺少幂等摘要密钥，请从对应备份恢复')
    writeFileSync(keyFile, randomBytes(32), { flag: 'wx', flush: true, mode: 0o600 })
  }
  const key = readRegular(root, 'journal.hmac')
  try {
    return { root, journal: await Journal.open(dbPath, key) }
  } finally { key.fill(0) }
}
