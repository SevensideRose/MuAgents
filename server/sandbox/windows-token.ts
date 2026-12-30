import koffi from 'koffi'
import { withDirectory } from '../workspace/platform.ts'

// 仅在原生驱动探测 Windows x64 后加载。无配置文件注册、账户创建、回环豁免或防火墙写入。
export function tokenApi() {
  const adv = koffi.load('advapi32.dll')
  const kernel = koffi.load('kernel32.dll')
  const user = koffi.load('userenv.dll')
  const close = kernel.func('int CloseHandle(void *)')
  const tokenOf = adv.func('int OpenProcessToken(void *, uint32_t, void *)')
  const self = kernel.func('void *GetCurrentProcess()')
  const lowBox = koffi.load('ntdll.dll').func(
    'int32_t NtCreateLowBoxToken(void *, void *, uint32_t, void *, void *, uint32_t, void *, uint32_t, void *)')
  const info = adv.func('int GetTokenInformation(void *, int, void *, uint32_t, void *)')
  const equal = adv.func('int EqualSid(void *, void *)')
  const derive = user.func('int DeriveAppContainerSidFromAppContainerName(str16, void *)')
  const free = adv.func('void *FreeSid(void *)')
  const duplicate = adv.func('int DuplicateToken(void *, int, void *)')
  const access = adv.func('int AccessCheck(void *, void *, uint32_t, void *, void *, void *, void *, void *)')
  const sddl = adv.func('int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32_t, void *, void *)')
  const localFree = kernel.func('void *LocalFree(void *)')
  const fileSecurity = adv.func('int GetFileSecurityW(str16, uint32_t, void *, uint32_t, void *)')
  const manager = adv.func('void *OpenSCManagerW(void *, void *, uint32_t)')
  const service = adv.func('void *OpenServiceW(void *, str16, uint32_t)')
  const status = adv.func('int QueryServiceStatus(void *, void *)')
  const closeService = adv.func('int CloseServiceHandle(void *)')

  function packageSid(id: string) {
    const sid = Buffer.alloc(8)
    if (derive('MuAgents.' + id, sid) !== 0 || !sid.readBigUInt64LE()) throw new Error()
    const address = sid.readBigUInt64LE()
    try {
      const value = Buffer.from(koffi.view(address, 40))
      if (value[0] !== 1 || value[1] !== 8 || value[7] !== 15 || value.readUInt32LE(8) !== 2) throw new Error()
      return Buffer.from(value)
    } finally { free(address) }
  }

  // S-1-15-3-1。无服务器、私有网络或回环豁免。
  const internetClient = Buffer.from('010200000000000f0300000001000000', 'hex')

  // Windows 的 Winsock 目录授予 registryRead 读取权。没有它 Node 在 WSAStartup 阶段即失败。
  const registry = Buffer.from(new Uint32Array([0xa01, 0x0f000000, 3, 1024,
    1065365936, 1281604716, 3511738428, 1654721687, 432734479, 3232135806, 4053264122, 3456934681]).buffer)

  // 直接派生受限主令牌。使用 SECURITY_CAPABILITIES 让系统隐式查找未注册的包会失败。
  // 不给低权限令牌附加对象句柄。接口缺失或系统拒绝时不得改用服务进程令牌。
  function withToken<T>(sid: Buffer, connected: boolean, use: (token: bigint) => T) {
    const source = Buffer.alloc(8), result = Buffer.alloc(8)
    if (!tokenOf(self(), 0x0a, source)) throw new Error() // TOKEN_DUPLICATE | TOKEN_QUERY
    try {
      const group = new BigUint64Array([koffi.address(registry), 4n, koffi.address(internetClient), 4n]) // SE_GROUP_ENABLED
      const status = lowBox(result, source.readBigUInt64LE(), 0x0b, null, sid, // 加 TOKEN_ASSIGN_PRIMARY
        connected ? 2 : 1, group, 0, null)
      if (status !== 0 || !result.readBigUInt64LE()) throw new Error()
      try { return use(result.readBigUInt64LE()) } finally { close(result.readBigUInt64LE()) }
    } finally { close(source.readBigUInt64LE()) }
  }

  function networkIsolation() {
    const scm = manager(null, null, 1) // SC_MANAGER_CONNECT
    if (!scm) return false
    try {
      for (const name of ['BFE', 'MpsSvc']) {
        const handle = service(scm, name, 4) // SERVICE_QUERY_STATUS
        if (!handle) return false
        try {
          const data = Buffer.alloc(28)
          if (!status(handle, data) || data.readUInt32LE(4) !== 4) return false
        } finally { closeService(handle) }
      }
      return true
    } finally { closeService(scm) }
  }

  function permits(token: bigint, descriptor: bigint | Buffer, requested: number) {
    const result = Buffer.alloc(4), granted = Buffer.alloc(4)
    const privileges = Buffer.alloc(1024)
    const mapping = new Uint32Array([0x120089, 0x120116, 0x1200a0, 0x1f01ff])
    if (!access(descriptor, token, requested, mapping, privileges, new Uint32Array([privileges.length]),
      granted, result)) throw new Error()
    return !!result.readUInt32LE() && (granted.readUInt32LE() & requested) === requested
  }

  function verify(processHandle: bigint, sid: Buffer, connected: boolean, writable: string[], privateRoots: string[]) {
    const primary = Buffer.alloc(8), copy = Buffer.alloc(8)
    if (!tokenOf(processHandle, 10, primary)) throw new Error() // TOKEN_QUERY | TOKEN_DUPLICATE
    const token = primary.readBigUInt64LE()
    function read(kind: number) {
      const buffer = Buffer.alloc(4096)
      if (!info(token, kind, buffer, buffer.length, Buffer.alloc(4))) throw new Error()
      return buffer
    }
    try {
      const app = read(31) // TokenAppContainerSid
      const capabilities = read(30) // TokenCapabilities, TOKEN_GROUPS x64
      if (read(29).readUInt32LE() !== 1 || !app.readBigUInt64LE() || !equal(app.readBigUInt64LE(), sid) ||
          capabilities.readUInt32LE() !== 1 + Number(connected) ||
          !(capabilities.readUInt32LE(16) & 4) || !equal(capabilities.readBigUInt64LE(8), registry) || connected &&
          (!(capabilities.readUInt32LE(32) & 4) || !equal(capabilities.readBigUInt64LE(24), internetClient)))
        throw new Error()
      if (!duplicate(token, 1, copy)) throw new Error() // SecurityIdentification，不能冒充调用方访问文件
      const identity = copy.readBigUInt64LE()
      try {
        // 检查 LPAC opt-out 生效。仅给 Everyone 和 ALL APPLICATION PACKAGES 的合成对象必须拒绝。
        const descriptor = Buffer.alloc(8)
        if (!sddl('O:SYG:SYD:P(A;;FR;;;WD)(A;;FR;;;S-1-15-2-1)', 1, descriptor, null)) throw new Error()
        try {
          if (permits(identity, descriptor.readBigUInt64LE(), 1)) throw new Error()
        } finally { localFree(descriptor.readBigUInt64LE()) }
        const security = Buffer.alloc(65536)
        function check(path: string, allow: boolean) {
          withDirectory(path, '.', pinned => {
            if (!fileSecurity(pinned, 7, security, security.length, Buffer.alloc(4))) throw new Error()
            if (allow) {
              if (!permits(identity, security, 1 | 2 | 4 | 32)) throw new Error() // 列目录、建文件、建目录、遍历
            } else {
              // 拒绝数据根或原项目对受限应用开放的异常配置，不能只验证缺少某一项组合权限。
              for (const right of [1, 2, 4, 64, 0x10000, 0x40000, 0x80000])
                if (permits(identity, security, right)) throw new Error()
            }
          })
        }
        for (const path of new Set(writable)) check(path, true)
        for (const path of privateRoots) check(path, false)
      } finally { close(identity) }
    } finally { close(token) }
  }

  return { packageSid, withToken, verify, networkIsolation }
}
