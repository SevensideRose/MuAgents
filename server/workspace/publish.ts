import { join, resolve, toNamespacedPath } from 'node:path'
import koffi from 'koffi'
import { Path } from '../../shared/base.ts'

// 仅原生调用明确返回共享冲突或文件锁冲突时产生。不要按泛化的 IO 错误重试。
export class WindowsBusy extends Error {
  readonly code = 'UNSAFE_PATH'
  constructor() { super('文件正在被其他进程占用') }
}

export function transient(error: unknown): boolean {
  return error instanceof WindowsBusy
}

export function win32Failure(code: number): never {
  if (code === 32 || code === 33) throw new WindowsBusy()
  throw new Error('Windows 文件操作失败')
}

function windows() {
  const kernel = koffi.load('kernel32.dll')
  const move = kernel.func('int MoveFileExW(str16, str16, uint32_t)')
  const swap = kernel.func('int ReplaceFileW(str16, str16, str16, uint32_t, void *, void *)')
  const lastError = kernel.func('uint32_t GetLastError()')
  return (source: string, target: string, replace: boolean, displaced:string|null) => {
    // 不忽略属性或 ACL 合并失败。1175–1177 可能已发生部分变化，必须交给上层核对。
    // https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew
    if (!(replace ? swap(target, source, displaced, 0, null, null) : move(source, target, 0))) win32Failure(lastError())
  }
}
let publishWindows: ReturnType<typeof windows> | undefined

// 调用方在 withDirectory 的同步回调内复核临时文件和目标后调用，禁止复制或先删除再移动。
export function publish(parent: string, tempName: string, targetName: string, replace: boolean, displaced?:string): void {
  const leaf = (s: string) => Path.safeParse(s).success && s.isWellFormed() && !s.includes('/')
  if (!leaf(tempName) || !leaf(targetName) || tempName === targetName ||
      displaced!==undefined && (!replace || !leaf(displaced) || displaced===targetName))
    throw new Error('发布文件名无效')
  if (process.platform === 'win32') {
    if (!/^[A-Za-z]:\\/.test(parent) || /[:/\0]/.test(parent.slice(3)) || resolve(parent) !== parent ||
        !parent.isWellFormed() || tempName.toUpperCase() === targetName.toUpperCase())
      throw new Error('发布路径无效')
    publishWindows ??= windows()
    if (displaced && [tempName,targetName].some(n=>n.toUpperCase()===displaced.toUpperCase()))
      throw new Error('备份路径冲突')
    publishWindows(toNamespacedPath(join(parent, tempName)), toNamespacedPath(join(parent, targetName)), replace,
      displaced?toNamespacedPath(join(parent,displaced)):null)
    return
  }
  if (process.platform === 'linux') {
    const match = /^\/proc\/self\/fd\/(\d+)$/.exec(parent)
    if (!match) throw new Error('缺少目录句柄')
    const fd = Number(match[1])
    // https://man7.org/linux/man-pages/man2/rename.2.html
    const rename = koffi.load(null).func('int renameat2(int, const char *, int, const char *, unsigned int)')
    if (displaced && displaced!==tempName) throw new Error('交换路径错误')
    // 交换后旧目标仍在临时名称上，交给调用方核验。新增一律 RENAME_NOREPLACE。
    if (rename(fd, tempName, fd, targetName, displaced ? 2 : replace ? 0 : 1) !== 0) throw new Error('文件发布失败')
    return
  }
  throw new Error('当前平台不支持安全发布')
}
