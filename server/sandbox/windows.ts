import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { release } from 'node:os'
import { dirname, join } from 'node:path'
import { inspectPath, listDirectory, withDirectory } from '../workspace/platform.ts'
import { environment } from './approval.ts'
import type { Driver, Launch, Prepared } from './driver.ts'
import { grantTree, removeTemporary, revokeTree } from './windows-access.ts'
import { jobApi } from './windows-job.ts'

let native: ReturnType<typeof jobApi> | undefined

function platform() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error()
  return native ??= jobApi()
}

// 使用应用当前的 Node 和 System32 的 cmd。既不搜索用户 PATH，也不用副本内同名程序启动。
function probe() {
  const api = platform()
  if (!api.token.networkIsolation()) return
  const hash = createHash('sha256').update(JSON.stringify([environment, release(), process.version]))
  for (const path of [process.execPath, join(api.system32, 'cmd.exe')]) {
    const stat = fs.statSync(path, { bigint: true })
    hash.update([path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('\0'))
  }
  return 'sha256:' + hash.digest('hex')
}

// Windows CRT 参数转义。只有显式 cmd /d /s /c 的最后一个参数按脚本处理。
function quote(value: string) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"'
}

function commandLine(argv: string[], cmd: string, node: string) {
  if (argv.some(s => !s.isWellFormed() || s.includes('\0'))) return
  const name = argv[0]!.toLowerCase()
  if (name === 'node' || name === 'node.exe')
    return { executable: node, line: [node, ...argv.slice(1)].map(quote).join(' ') }
  if ((name === 'cmd' || name === 'cmd.exe') && argv.length === 5 &&
      argv.slice(1, 4).join(' ').toLowerCase() === '/d /s /c' && !/[\r\n]/.test(argv[4]!))
    return { executable: cmd, line: quote(cmd) + ' /d /s /c "' + argv[4] + '"' }
}

function variables(system: string, bin: string, home: string) {
  const values = [
    'APPDATA=' + home, 'ComSpec=' + join(system, 'cmd.exe'), 'HOME=' + home, 'LOCALAPPDATA=' + home,
    // Node 的默认模块 realpath 会尝试读取卷根。副本已逐项拒绝链接，不给祖先补权限。
    'NODE_OPTIONS=--preserve-symlinks --preserve-symlinks-main',
    'NoDefaultCurrentDirectoryInExePath=1', 'PATH=' + bin + ';' + system, 'PATHEXT=.COM;.EXE;.BAT;.CMD',
    'SystemRoot=' + dirname(system), 'TEMP=' + home, 'TMP=' + home, 'USERPROFILE=' + home, 'windir=' + dirname(system),
  ]
  return Buffer.from(values.join('\0') + '\0\0', 'utf16le')
}

function resources(api: ReturnType<typeof jobApi>, directory: string, id: string) {
  return {
    name: 'Local\\MuAgents-' + id,
    temporary: join(dirname(directory), '.muagents-' + id),
    // 派生名上限 64 字符，使用随机标识的前 192 位。
    sid: api.token.packageSid(id.slice(0, 48)),
  }
}

async function prepare(input: Launch): Promise<Prepared> {
  const unavailable: Prepared = {
    error: 'SANDBOX_UNAVAILABLE', start: async () => null, cleanup: async () => true,
  }
  const { directory, command, containerId, connected } = input
  const api = platform()
  const { name, temporary, sid } = resources(api, directory, containerId)
  const home = join(temporary, 'home'), bin = join(temporary, 'bin')
  const cmd = join(api.system32, 'cmd.exe'), node = join(bin, 'node.exe')
  const launch = commandLine(command.argv, cmd, node)
  if (!launch || launch.line.length >= 32767) return { ...unavailable, error: 'INVALID_COMMAND' }
  if (temporary.includes(';') || probe() !== input.imageId) return unavailable

  const job = api.allocate(name)
  let identity: string | undefined, tempIdentity: string | undefined
  let createdTemporary = false
  let granted = false
  let error: Prepared['error'] = 'UNSAFE_WORKSPACE'
  async function cleanup() {
    if (!await job.cleanup()) return false
    let ok = true
    if (granted) {
      try {
        withDirectory(directory, '.', (_, current) => {
          if (current !== identity) throw new Error()
          revokeTree(directory, sid)
        })
      } catch { ok = false }
    }
    if (createdTemporary) {
      // 创建与首次读取身份之间也可能出现路径替换。保留锁，禁止按名称删除未知对象。
      if (!tempIdentity) return false
      try { removeTemporary(temporary, tempIdentity) } catch { ok = false }
    }
    return ok
  }
  try {
    identity = inspectPath(directory, '.').identity
    const cwd = inspectPath(directory, command.cwd)
    if (cwd.kind !== 'directory') throw new Error()
    error = 'SANDBOX_PERMISSIONS'
    withDirectory(directory, '.', () => {
      fs.mkdirSync(temporary)
      createdTemporary = true
      tempIdentity = withDirectory(temporary, '.', (_, current) => current)
    })
    await input.registerTemporary(tempIdentity!)
    withDirectory(temporary, '.', (_, current) => {
      if (current !== tempIdentity) throw new Error()
      fs.mkdirSync(home)
      fs.mkdirSync(bin)
      // 只向本次包授予 Node 副本的读执行权限，不修改安装目录 ACL。
      fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_EXCL)
      grantTree(bin, sid, true)
      grantTree(home, sid)
      withDirectory(directory, '.', (_, root) => {
        if (root !== identity) throw new Error()
        granted = true
        grantTree(directory, sid)
        withDirectory(directory, command.cwd, (path, currentCwd) => {
          if (currentCwd !== cwd.identity) throw new Error()
          job.prepare({ ...launch, cwd: path, environment: variables(api.system32, bin, home), sid, connected,
            directories: [directory, home, path], privateRoots: [dirname(directory), input.project] })
        })
      })
    })
    return { start: job.start, cleanup }
  } catch {
    return { ...unavailable, error, cleanup }
  }
}

export const windowsDriver: Driver = {
  async probe() {
    try { return probe() } catch { return undefined }
  },
  async prepare(input) {
    try { return await prepare(input) }
    catch { return { error: 'SANDBOX_UNAVAILABLE', start: async () => null, cleanup: async () => true } }
  },
  async recover(row, directory) {
    if (row.backend !== 'appcontainer' || !row.containerId) return false
    const api = platform()
    const { name, sid, temporary } = resources(api, directory, row.containerId)
    if (!api.absent(name)) return false
    revokeTree(directory, sid)
    if (listDirectory(dirname(directory), '.').includes('.muagents-' + row.containerId)) {
      if (!row.temporaryIdentity) return false
      removeTemporary(temporary, row.temporaryIdentity)
    }
    return true
  },
}
