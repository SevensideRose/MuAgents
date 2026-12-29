import fs from 'node:fs'
import { basename, resolve, toNamespacedPath } from 'node:path'
import koffi from 'koffi'
import { Path } from '../../shared/base.ts'
import { win32Failure } from './publish.ts'

const SE_FILE_OBJECT = 1
const DACL = 4
const PROTECTED = 0x80000000
const UNPROTECTED = 0x20000000
const READ_CONTROL = 0x20000
const WRITE_DAC = 0x40000
const READ_ATTRIBUTES = 0x80
const OPEN_REPARSE_POINT = 0x00200000

function invalid(): never { throw new Error('无法安全核验文件权限') }

function linuxPermissions() {
  if (process.arch !== 'x64' && process.arch !== 'arm64') invalid()
  // Linux x64、arm64 的 ssize_t 为 long。只取名称，不读扩展属性中的数据。
  // https://man7.org/linux/man-pages/man2/listxattr.2.html
  const list = koffi.load(null).func('long flistxattr(int, void *, size_t)')
  const buffer = Buffer.alloc(65536)
  return (pinned: number, directory: boolean) => {
    const stat = fs.fstatSync(pinned, { bigint: true })
    if (!stat.ino || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) invalid()
    // 父目录链持有的是 O_PATH 描述符。核实类型后只经该描述符重开，拒绝设备、FIFO 和链接。
    const fd = fs.openSync('/proc/self/fd/' + pinned, fs.constants.O_RDONLY)
    try {
      const size = Number(list(fd, buffer, buffer.length))
      if (size < 0 || size > buffer.length || size && buffer[size - 1] !== 0) invalid()
      const attributes = buffer.toString('latin1', 0, size).split('\0')
      // 当前交付只承载标准模式位。拒绝继承额外 ACL、篡改原有权限或丢失文件能力。
      if (attributes.includes('system.posix_acl_access') || attributes.includes('security.capability') ||
          directory && attributes.includes('system.posix_acl_default')) invalid()
      const after = fs.fstatSync(fd, { bigint: true })
      if (stat.ino !== after.ino || stat.dev !== after.dev || stat.ctimeNs !== after.ctimeNs ||
          stat.nlink !== after.nlink) invalid()
    } finally { fs.closeSync(fd) }
  }
}

let inspectPermissions: ReturnType<typeof linuxPermissions> | undefined

// 仅接收 withDirectory 的固定目录、该目录的单段叶子或调用方已经持有的 fd。
export function verifyPermissions(path: string | number, directory: boolean): void {
  if (process.platform === 'win32') return
  if (process.platform !== 'linux') invalid()
  inspectPermissions ??= linuxPermissions()
  if (typeof path === 'number') return inspectPermissions(path, directory)
  const parts = /^\/proc\/self\/fd\/(\d+)(?:\/([^/]+))?$/.exec(path)
  if (!parts || !path.isWellFormed()) invalid()
  const parent = Number(parts[1])
  if (!fs.fstatSync(parent).isDirectory()) invalid()
  const leaf = parts[2]
  if (!leaf) return inspectPermissions(parent, directory)
  if (!Path.safeParse(leaf).success) invalid()
  const fd = fs.openSync(path, 0x200000 | fs.constants.O_NOFOLLOW) // O_PATH
  try {
    inspectPermissions(fd, directory)
    const actual = fs.lstatSync(path, { bigint: true })
    const pinned = fs.fstatSync(fd, { bigint: true })
    if (actual.ino !== pinned.ino || actual.dev !== pinned.dev || actual.ctimeNs !== pinned.ctimeNs) invalid()
  } finally { fs.closeSync(fd) }
}

function windowsPermissions() {
  const kernel = koffi.load('kernel32.dll')
  const security = koffi.load('advapi32.dll')
  const create = kernel.func('void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
  const get = kernel.func('int GetFileInformationByHandleEx(void *, int, void *, uint32_t)')
  const close = kernel.func('int CloseHandle(void *)')
  const lastError = kernel.func('uint32_t GetLastError()')
  const free = kernel.func('void *LocalFree(void *)')
  const output = koffi.out('void **')
  const info = security.func('GetSecurityInfo', 'uint32_t',
    ['void *', 'int', 'uint32_t', 'void *', 'void *', output, 'void *', output])
  const set = security.func('uint32_t SetSecurityInfo(void *, int, uint32_t, void *, void *, void *, void *)')
  const control = security.func('int GetSecurityDescriptorControl(void *, void *, void *)')
  const valid = security.func('int IsValidAcl(void *)')

  // 只复制 DACL 及继承保护标志。返回的 ACL 属于描述符，在 LocalFree 前转为私有备份内容。
  // https://learn.microsoft.com/windows/win32/api/aclapi/nf-aclapi-getsecurityinfo
  function read(handle: bigint) {
    const descriptor: [bigint | null] = [null], acl: [bigint | null] = [null]
    const status = info(handle, SE_FILE_OBJECT, DACL, null, null, acl, null, descriptor)
    if (status) win32Failure(status)
    if (!descriptor[0]) invalid()
    try {
      const flags = Buffer.alloc(2)
      if (!acl[0] || !valid(acl[0]) || !control(descriptor[0], flags, Buffer.alloc(4))) invalid()
      const length = Buffer.from(koffi.view(acl[0], 8)).readUInt16LE(2)
      if (length < 8) invalid()
      const bytes = Buffer.from(koffi.view(acl[0], length))
      return (flags.readUInt16LE() & 0x1000 ? 'P:' : 'U:') + bytes.toString('base64')
    } finally { free(descriptor[0]) }
  }

  // https://learn.microsoft.com/windows/win32/api/aclapi/nf-aclapi-setsecurityinfo
  function write(handle: bigint, acl: string) {
    if (!/^[PU]:/.test(acl) || acl.length > 87382) invalid()
    const bytes = Buffer.from(acl.slice(2), 'base64')
    if (bytes.length < 8 || bytes.readUInt16LE(2) !== bytes.length ||
        bytes.toString('base64') !== acl.slice(2) || !valid(bytes)) invalid()
    const mode = acl.startsWith('P:') ? PROTECTED : UNPROTECTED
    const status = set(handle, SE_FILE_OBJECT, DACL + mode, null, null, bytes, null)
    if (status) win32Failure(status)
    if (read(handle) !== acl) invalid()
  }

  // 调用者持有父目录链。禁止随叶子重解析或在同名替代文件上调整权限。
  return (path: string, expectedIdentity: string, acl?: string) => {
    if (!/^[A-Za-z]:\\/.test(path) || /[:/\0]/.test(path.slice(3)) || !path.isWellFormed() ||
        resolve(path) !== path || !Path.safeParse(basename(path)).success) invalid()
    const access = READ_ATTRIBUTES | READ_CONTROL | (acl === undefined ? 0 : WRITE_DAC)
    const handle = create(toNamespacedPath(path), access, 1, null, 3, OPEN_REPARSE_POINT, null)
    if (!handle || handle === 0xffffffffffffffffn) win32Failure(lastError())
    try {
      const id = Buffer.alloc(24), tag = Buffer.alloc(8), standard = Buffer.alloc(24)
      if (!get(handle, 18, id, id.length) || !get(handle, 9, tag, tag.length) ||
          !get(handle, 1, standard, standard.length) || tag.readUInt32LE() & 0x400 ||
          standard[20] || standard[21] || standard.readUInt32LE(16) !== 1 ||
          'win32:' + id.toString('hex') !== expectedIdentity) invalid()
      if (acl === undefined) return read(handle)
      write(handle, acl)
      return acl
    } finally { close(handle) }
  }
}

let access: ReturnType<typeof windowsPermissions> | undefined

export function captureAcl(path: string, expectedIdentity: string): string | null {
  if (process.platform === 'linux') return null
  if (process.platform !== 'win32') invalid()
  access ??= windowsPermissions()
  return access(path, expectedIdentity)
}

export function restoreAcl(path: string, acl: string, expectedIdentity: string): void {
  if (process.platform !== 'win32') invalid()
  access ??= windowsPermissions()
  access(path, expectedIdentity, acl)
}
