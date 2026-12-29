import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { pipeClient, userProtection } from './control-win32.ts'
import { withDirectory } from './workspace/platform.ts'

interface Local { entry(): string; close(): Promise<void> }
type Protection = ReturnType<typeof userProtection>
const deadline = 8_000
const maxFrame = 4096

// 内核在进程退出后释放名称。名称只负责选中数据目录，不承担身份认证。
export function controlPath(root: string) {
  const id = createHash('sha256').update(root).digest('hex')
  if (process.platform === 'win32') return '\\\\.\\pipe\\muagents-' + id
  if (process.platform === 'linux') return '\0muagents-' + id
  throw new Error('缺少本机控制通道')
}

function privateDirectory(dir: string) {
  try { fs.mkdirSync(dir, { mode: 0o700 }) }
  catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) throw err
  }
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || (process.platform === 'linux' &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) throw new Error()
  return fs.realpathSync.native(dir)
}

function protection(root: string, create: boolean): Protection {
  const binding = Buffer.from('MuAgents/control/1/' + controlPath(root))
  if (process.platform === 'win32') return userProtection(binding)
  const key = withDirectory(root, '.', dir => {
    const path = join(dir, 'control.key')
    if (create && !fs.existsSync(path)) {
      const secret = randomBytes(32)
      try { fs.writeFileSync(path, secret, { flag: 'wx', mode: 0o600, flush: true }) }
      finally { secret.fill(0) }
    }
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size !== 32 || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
          (stat.mode & 0o777) !== 0o600) throw new Error()
      const bytes = fs.readFileSync(fd)
      if (bytes.length !== 32) throw new Error()
      return bytes
    } finally { fs.closeSync(fd) }
  })
  return {
    seal(value) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(binding)
      return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    },
    open(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
        .setAAD(binding).setAuthTag(value.subarray(-16))
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()])
    },
    clear: () => { key.fill(0) },
  }
}

function socketIO(socket: Socket) {
  const chunks = socket[Symbol.asyncIterator]()
  let buffer: Buffer = Buffer.alloc(0)
  return {
    async read(n: number) {
      while (buffer.length < n) {
        const next = await chunks.next()
        if (next.done || buffer.length + next.value.length > maxFrame + 2) throw new Error()
        buffer = Buffer.concat([buffer, next.value])
      }
      const value = buffer.subarray(0, n)
      buffer = buffer.subarray(n)
      return value
    },
    write: (data: Buffer) => new Promise<void>((resolve, reject) => {
      socket.write(data, err => err ? reject(err) : resolve())
    }),
    close: () => socket.destroy(),
  }
}

type Channel = ReturnType<typeof socketIO> | Awaited<ReturnType<typeof pipeClient>>

function frame(protect: Protection, tag: number, ...values: Buffer[]) {
  const encrypted = protect.seal(Buffer.concat([Buffer.from([tag]), ...values]))
  if (encrypted.length > maxFrame) throw new Error()
  const size = Buffer.alloc(2)
  size.writeUInt16BE(encrypted.length)
  return Buffer.concat([size, encrypted])
}

async function readFrame(io: Channel) {
  const size = (await io.read(2)).readUInt16BE()
  if (size < 33 || size > maxFrame) throw new Error()
  return io.read(size)
}

function decode(data: Buffer, protect: Protection, tag: number) {
  const plain = protect.open(data)
  if (plain[0] !== tag) throw new Error()
  return plain.subarray(1)
}

// 三个消息方向分离。客户端必须能解开服务端本次挑战，回复须绑定客户端本次挑战。
async function serve(socket: Socket, protect: Protection, local: Local) {
  const io = socketIO(socket)
  const challenge = randomBytes(32)
  await io.write(frame(protect, 1, challenge))
  const proof = decode(await readFrame(io), protect, 2)
  if (socket.destroyed || proof.length !== 64 || !timingSafeEqual(challenge, proof.subarray(0, 32))) throw new Error()
  socket.end(frame(protect, 3, proof.subarray(32), Buffer.from(local.entry())))
}

async function reopen(path: string, root: string) {
  const signal = AbortSignal.timeout(deadline)
  const io = process.platform === 'win32' ? await pipeClient(path, signal)
    : socketIO(createConnection({ path, signal }))
  let protect: Protection | undefined
  try {
    // 等首个实例就绪后再读密钥，避免并发启动时读到尚未创建的文件。
    const hello = await readFrame(io)
    protect = protection(root, false)
    const challenge = decode(hello, protect, 1)
    if (challenge.length !== 32) throw new Error()
    const nonce = randomBytes(32)
    await io.write(frame(protect, 2, challenge, nonce))
    const response = decode(await readFrame(io), protect, 3)
    if (response.length < 32 || !timingSafeEqual(nonce, response.subarray(0, 32))) throw new Error()
    const entry = response.subarray(32).toString('utf8')
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#token=[\w-]{43}$/.test(entry)) throw new Error()
    return { entry, close: async () => {} }
  } finally {
    io.close()
    protect?.clear()
  }
}

// 先取得控制通道，再打开数据库。已有实例认证失败时不得另起服务。
async function start(dir: string, open: (root: string) => Promise<Local>) {
  const root = privateDirectory(dir)
  const path = controlPath(root)
  const connections = new Set<Socket>()
  let local: Local | undefined
  let protect: Protection | undefined
  let closing: Promise<void> | undefined
  function respond(socket: Socket) {
    if (local && protect && !socket.destroyed) {
      void serve(socket, protect, local).catch(() => socket.destroy())
    }
  }
  const server = createServer(socket => {
    if (closing) return socket.destroy()
    connections.add(socket)
    const timer = setTimeout(() => socket.destroy(), deadline)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      clearTimeout(timer)
      connections.delete(socket)
    })
    respond(socket)
  })
  server.maxConnections = 32
  try {
    server.listen({ path, exclusive: true })
    await once(server, 'listening')
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err.code === 'EADDRINUSE' ||
        process.platform === 'win32' && err.code === 'EACCES')) return reopen(path, root)
    throw err
  }
  async function shutdown() {
    for (const socket of connections) socket.destroy()
    try { await local?.close() }
    finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      protect?.clear()
    }
  }
  const close = () => closing ??= shutdown()
  try {
    protect = protection(root, true)
    local = await open(root)
    for (const socket of connections) respond(socket)
    return { entry: local.entry(), close }
  } catch (err) {
    await close()
    throw err
  }
}

export async function launch(dir: string, open: (root: string) => Promise<Local>) {
  try { return await start(dir, open) }
  catch { throw new Error('无法启动或重新打开本机服务，请检查当前系统用户、私有目录权限和已有实例') }
}
