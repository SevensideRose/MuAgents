import koffi from 'koffi'
import { Id } from '../../shared/base.ts'

export interface Vault {
  put(ref: string, value: string): void
  get(ref: string): string
  remove(ref: string): void
}

// wincred.h 的通用凭据由应用定义字节格式。本机持久化，不使用可漫游的企业凭据。
const GENERIC = 1
const LOCAL_MACHINE = 2
const MAX_BLOB_SIZE = 5 * 512
const ERROR_NOT_FOUND = 1168

function windows() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) throw new Error()
  const library = koffi.load('advapi32.dll')
  const credential = koffi.struct({
    Flags: 'uint32_t', Type: 'uint32_t', TargetName: 'str16', Comment: 'void *',
    LastWrittenLow: 'uint32_t', LastWrittenHigh: 'uint32_t',
    CredentialBlobSize: 'uint32_t', CredentialBlob: 'void *',
    Persist: 'uint32_t', AttributeCount: 'uint32_t', Attributes: 'void *',
    TargetAlias: 'void *', UserName: 'str16',
  })
  return {
    credential,
    write: library.func('CredWriteW', 'int', [koffi.pointer(credential), 'uint32_t']),
    read: library.func('CredReadW', 'int', ['str16', 'uint32_t', 'uint32_t', koffi.out('void **')]),
    free: library.func('CredFree', 'void', ['void *']),
    remove: library.func('CredDeleteW', 'int', ['str16', 'uint32_t', 'uint32_t']),
    lastError: koffi.load('kernel32.dll').func('GetLastError', 'uint32_t', []),
  }
}

function targetName(ref: string) {
  if (!Id.safeParse(ref).success) throw Object.assign(new Error('凭据引用无效'), { code: 'INVALID_INPUT' })
  return 'MuAgents/model/' + ref.toLowerCase()
}

function valid(value: string) {
  return typeof value === 'string' && value.isWellFormed() && !!value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value) <= MAX_BLOB_SIZE
}

function unavailable() {
  return Object.assign(new Error('无法更新本机凭据，请检查系统凭据库'), { code: 'VAULT_UNAVAILABLE' })
}

// 惰性加载。凭据库不可用时仍可使用经验证的无密钥本机服务。
export function systemVault(): Vault {
  let native: ReturnType<typeof windows> | undefined
  return {
    put(ref, value) {
      const target = targetName(ref)
      if (!valid(value)) throw Object.assign(new Error('凭据内容或长度无效'), { code: 'INVALID_INPUT' })
      const bytes = Buffer.from(value)
      try {
        const api = native ??= windows()
        if (!api.write({
          Flags: 0, Type: GENERIC, TargetName: target, UserName: 'MuAgents',
          Persist: LOCAL_MACHINE, CredentialBlobSize: bytes.length, CredentialBlob: bytes,
        }, 0)) throw new Error()
      } catch {
        // 不把 FFI 错误或参数通过 cause、日志或模型上下文转发。
        throw unavailable()
      } finally {
        bytes.fill(0)
      }
    },
    get(ref) {
      const target = targetName(ref)
      try {
        const api = native ??= windows()
        const out: [bigint | null] = [null]
        if (!api.read(target, GENERIC, 0, out) || !out[0]) throw new Error()
        let bytes: Buffer | undefined
        try {
          const entry = koffi.decode(out[0], api.credential)
          const size: number = entry.CredentialBlobSize
          if (!entry.CredentialBlob || !Number.isInteger(size) || size < 1 || size > MAX_BLOB_SIZE)
            throw new Error()
          bytes = Buffer.from(koffi.view(entry.CredentialBlob, size))
          if (entry.Type !== GENERIC || entry.TargetName !== target || entry.Persist !== LOCAL_MACHINE)
            throw new Error()
          const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
          if (!valid(value)) throw new Error()
          return value
        } finally {
          bytes?.fill(0)
          api.free(out[0])
        }
      } catch {
        throw Object.assign(new Error('无法读取已绑定凭据，请重新配置'), { code: 'MODEL_AUTH' })
      }
    },
    remove(ref) {
      const target = targetName(ref)
      try {
        const api = native ??= windows()
        if (!api.remove(target, GENERIC, 0) && api.lastError() !== ERROR_NOT_FOUND) throw new Error()
      } catch {
        throw unavailable()
      }
    },
  }
}
