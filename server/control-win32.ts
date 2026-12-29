import koffi from 'koffi'
import { setTimeout as wait } from 'node:timers/promises'

function native() {
  if (process.platform !== 'win32' || !['x64','arm64'].includes(process.arch)) throw new Error()
  const kernel = koffi.load('kernel32.dll')
  const crypt = koffi.load('crypt32.dll')
  const blob = koffi.struct({ size: 'uint32_t', data: 'void *' })
  const api = (name: string) => crypt.func(name, 'int', [
    koffi.pointer(blob), 'void *', koffi.pointer(blob), 'void *', 'void *', 'uint32_t', koffi.out(koffi.pointer(blob)),
  ])
  return {
    protect: api('CryptProtectData'), unprotect: api('CryptUnprotectData'),
    free: kernel.func('void *LocalFree(void *)'),
    open: kernel.func('void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)'),
    close: kernel.func('int CloseHandle(void *)'),
    mode: kernel.func('int SetNamedPipeHandleState(void *, void *, void *, void *)'),
    read: kernel.func('int ReadFile(void *, void *, uint32_t, void *, void *)'),
    write: kernel.func('int WriteFile(void *, void *, uint32_t, void *, void *)'),
    error: kernel.func('uint32_t GetLastError()'),
  }
}

let api: ReturnType<typeof native> | undefined

// 仅当前用户可解密。禁止弹窗，不设置 CRYPTPROTECT_LOCAL_MACHINE。
export function userProtection(binding: Buffer) {
  const win = api ??= native()
  function transform(operation: 'protect' | 'unprotect', input: Buffer) {
    const result: { size: number; data: bigint | null } = { size: 0, data: null }
    if (!win[operation]({ size: input.length, data: input }, null, { size: binding.length, data: binding },
      null, null, 1, result) || !result.data) throw new Error()
    let bytes: Buffer | undefined
    try {
      bytes = Buffer.from(koffi.view(result.data, result.size))
      return Buffer.from(bytes)
    } finally {
      bytes?.fill(0)
      win.free(result.data)
    }
  }
  return {
    seal: (value: Buffer) => transform('protect', value),
    open: (value: Buffer) => transform('unprotect', value),
    clear() {},
  }
}

// 使用受限的 SECURITY_IDENTIFICATION，管道被冒名占用时也不能模拟启动用户。
// 小型定长 I/O 使用 PIPE_NOWAIT 轮询，避免占用者令启动器无限等待。
export async function pipeClient(path: string, signal: AbortSignal) {
  const win = api ??= native()
  const sqos = 0x100000 | 0x10000 // SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
  let handle: bigint
  for (;;) {
    signal.throwIfAborted()
    handle = win.open(path, 0xc0000000, 0, null, 3, sqos, null)
    if (handle && handle !== 0xffffffffffffffffn) break
    if (win.error() !== 231) throw new Error() // ERROR_PIPE_BUSY
    await wait(10, undefined, { signal })
  }
  if (!win.mode(handle, new Uint32Array([1]), null, null)) {
    win.close(handle)
    throw new Error()
  }
  async function transfer(op: 'read' | 'write', buffer: Buffer) {
    const done = Buffer.alloc(4)
    let offset = 0
    while (offset < buffer.length) {
      signal.throwIfAborted()
      const part = buffer.subarray(offset)
      if (!win[op](handle, part, part.length, done, null)) {
        if (win.error() !== 232 || op !== 'read') throw new Error() // ERROR_NO_DATA
      } else {
        const count = done.readUInt32LE()
        if (count > 0) { offset += count; continue }
      }
      await wait(10, undefined, { signal })
    }
    return buffer
  }
  return {
    read: (length: number) => transfer('read', Buffer.alloc(length)),
    write: (data: Buffer) => transfer('write', data),
    close: () => win.close(handle),
  }
}
