import fs from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { Directory } from '../../shared/base.ts'
import { windowsReader } from './platform-win32.ts'
import { linuxReader } from './platform-linux.ts'
import { transient } from './publish.ts'

export interface FileIdentity {
  identity: string
  kind: 'file' | 'directory' | 'excluded'
  executable: boolean | null
}

// 句柄只在同步回调中有效，上层不能持有或传递原生句柄。
interface Entry extends FileIdentity {
  pinnedPath: string
  read(): Buffer
  list(): string[]
  remove?(): void
}
export type Reader = <T>(root: string, components: string[], use: (entry: Entry) => T, deleting?: boolean) => T
let reader: Reader | undefined

function visit<T>(root: string, relative: string, use: (entry: Entry) => T, deleting = false): T {
  try {
    if (!isAbsolute(root) || !root.isWellFormed() || root.includes('\0') || resolve(root) !== root ||
        !Directory.safeParse(relative).success || !relative.isWellFormed()) throw new Error()
    reader ??= process.platform === 'win32' ? windowsReader() :
      process.platform === 'linux' ? linuxReader() : undefined
    if (!reader) throw new Error()
    if (deleting && relative === '.') throw new Error()
    return reader(root, relative === '.' ? [] : relative.split('/'), use, deleting)
  } catch (error) {
    if (transient(error)) throw error
    // 未知平台、无权限和边界检查失败均不回退为字符串路径读取，也不泄露宿主机路径。
    throw Object.assign(new Error('无法安全核验文件或目录身份'), { code: 'UNSAFE_PATH' })
  }
}

// 只供同步文件操作使用。Windows 持有不共享删除的祖先和目录句柄，Linux 提供目录描述符路径。
export function withDirectory<T>(root: string, relative: string, use: (pinnedPath: string, identity: string) => T): T {
  const result = visit(root, relative, entry => {
    if (entry.kind !== 'directory') throw new Error()
    // 保留业务错误；平台自身的核验失败仍由 visit 统一转为 UNSAFE_PATH。
    try { return { value: use(entry.pinnedPath, entry.identity) } }
    catch (error) { return { error } }
  })
  if ('error' in result) throw result.error
  return result.value
}

// 把刚刚排他创建时记录的文件描述符身份，与重新安全打开的同名条目对应。
export function createdIdentity(root: string, relative: string, created: fs.BigIntStats): string {
  return visit(root, relative, entry => {
    if (entry.kind === 'excluded' || created.isDirectory() !== (entry.kind === 'directory')) throw new Error()
    const actual = fs.statSync(entry.pinnedPath, { bigint: true })
    if (!created.ino || actual.ino !== created.ino || actual.dev !== created.dev || !created.isDirectory() &&
        (!created.isFile() || created.nlink !== 1n)) throw new Error()
    return entry.identity
  })
}

// 仅删除身份、归属已核验的单个条目。文件须核验原始内容，目录只能为空，不递归。
export function removeOwned(root: string, relative: string, identity: string, verify?: (data: Buffer) => boolean) {
  visit(root, relative, entry => {
    if (!entry.remove || entry.identity !== identity || entry.kind === 'excluded') throw new Error()
    if (entry.kind === 'file' ? !verify || !verify(entry.read()) : verify || entry.list().length) throw new Error()
    entry.remove()
  }, true)
}

export function inspectPath(root: string, relative: string): FileIdentity {
  return visit(root, relative, ({ identity, kind, executable }) => ({ identity, kind, executable }))
}

export function listDirectory(root: string, relative: string): string[] {
  return visit(root, relative, entry => {
    if (entry.kind !== 'directory') throw new Error()
    const names = entry.list()
    if (names.some(name => !name.isWellFormed() || /[\/\0]/.test(name) || !name || name === '.' || name === '..'))
      throw new Error()
    return names
  })
}

export function readRegular(root: string, relative: string, expectedIdentity?: string): Buffer {
  return visit(root, relative, entry => {
    if (entry.kind !== 'file' || expectedIdentity !== undefined && entry.identity !== expectedIdentity) throw new Error()
    return entry.read()
  })
}
