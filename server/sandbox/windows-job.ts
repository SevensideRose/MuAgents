import { setTimeout as sleep } from 'node:timers/promises'
import koffi from 'koffi'
import { tokenApi } from './windows-token.ts'

const INVALID = 0xffffffffffffffffn
const waitTimeout = 258
const suspended = 4
const unicodeEnvironment = 0x400
const extendedStartupInfo = 0x80000
const noWindow = 0x08000000

interface ProcessSpec {
  executable: string
  line: string
  cwd: string
  environment: Buffer
  sid: Buffer
  connected: boolean
  directories: string[]
  privateRoots: string[]
}

function handles(...values: bigint[]) {
  return Buffer.from(new BigUint64Array(values).buffer)
}

export function jobApi() {
  const token = tokenApi()
  const kernel = koffi.load('kernel32.dll')
  const createJob = kernel.func('void *CreateJobObjectW(void *, str16)')
  const openJob = kernel.func('void *OpenJobObjectW(uint32_t, int, str16)')
  const set = kernel.func('int SetInformationJobObject(void *, int, void *, uint32_t)')
  const processorCount = kernel.func('uint32_t GetActiveProcessorCount(uint16_t)')
  const query = kernel.func('int QueryInformationJobObject(void *, int, void *, uint32_t, void *)')
  const terminate = kernel.func('int TerminateJobObject(void *, uint32_t)')
  const inJob = kernel.func('int IsProcessInJob(void *, void *, void *)')
  const close = kernel.func('int CloseHandle(void *)')
  const error = kernel.func('uint32_t GetLastError()')
  const init = kernel.func('int InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, void *)')
  const update = kernel.func('int UpdateProcThreadAttribute(void *, uint32_t, size_t, void *, size_t, void *, void *)')
  const destroy = kernel.func('void DeleteProcThreadAttributeList(void *)')
  const create = koffi.load('advapi32.dll').func(
    'int CreateProcessAsUserW(void *, str16, void *, void *, void *, int, uint32_t, void *, str16, void *, void *)')
  const resume = kernel.func('uint32_t ResumeThread(void *)')
  const wait = kernel.func('uint32_t WaitForSingleObject(void *, uint32_t)')
  const exitCode = kernel.func('int GetExitCodeProcess(void *, void *)')
  const pipe = kernel.func('int CreatePipe(void *, void *, void *, uint32_t)')
  const inherit = kernel.func('int SetHandleInformation(void *, uint32_t, uint32_t)')
  const peek = kernel.func('int PeekNamedPipe(void *, void *, uint32_t, void *, void *, void *)')
  const read = kernel.func('int ReadFile(void *, void *, uint32_t, void *, void *)')
  const systemDirectory = kernel.func('uint32_t GetSystemDirectoryW(void *, uint32_t)')
  const system = Buffer.alloc(65536)
  const length = systemDirectory(system, 32768)
  if (!length || length >= 32768) throw new Error()
  const system32 = system.toString('utf16le', 0, length * 2)

  function active(job: bigint) {
    const data = Buffer.alloc(48) // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    if (!query(job, 1, data, data.length, null)) throw new Error()
    return data.readUInt32LE(40)
  }

  // 作业名含服务端随机的 256 位标识。恢复时只查询，不尝试终止复用 PID 或同名的未知对象。
  function absent(name: string) {
    const existing = openJob(4, 0, name)
    if (!existing) return error() === 2
    close(existing)
    return false
  }

  function allocate(name: string) {
    const owned = new Set<bigint>()
    function keep(h: bigint) {
      if (!h || h === INVALID) throw new Error()
      owned.add(h)
      return h
    }
    function release(h: bigint) {
      if (!close(h)) throw new Error()
      owned.delete(h)
    }
    let job: bigint | undefined
    let child: bigint, thread: bigint, stdout: bigint
    let started = false
    function streams() {
      const first = Buffer.alloc(8), second = Buffer.alloc(8)
      if (!pipe(first, second, null, 65536)) throw new Error()
      return [keep(first.readBigUInt64LE()), keep(second.readBigUInt64LE())] as const
    }

    function prepare(spec: ProcessSpec) {
      const created = keep(createJob(null, name))
      if (error() === 183) throw new Error() // ERROR_ALREADY_EXISTS
      job = created
      const limits = Buffer.alloc(144) // JOBOBJECT_EXTENDED_LIMIT_INFORMATION，Win64
      limits.writeUInt32LE(0x2000 | 0x200 | 0x8 | 0x400, 16) // kill-on-close，作业内存，进程数，禁止错误弹窗
      limits.writeUInt32LE(256, 40)
      limits.writeBigUInt64LE(2n ** 31n, 120)
      if (!set(job, 9, limits, limits.length)) throw new Error()
      // CPU 硬上限按整机处理时间的万分比设置，整个进程树合计最多占两个逻辑处理器。
      const processors = processorCount(0xffff) // ALL_PROCESSOR_GROUPS
      if (!processors) throw new Error()
      const rate = Math.min(10000, Math.floor(20000 / processors))
      const cpu = new Uint32Array([1 | 4, rate]) // ENABLE | HARD_CAP
      if (!rate || !set(job, 15, cpu, cpu.byteLength)) throw new Error()
      const [stdin, end] = streams()
      release(end)
      const [reader, writer] = streams()
      stdout = reader
      if (!inherit(stdin, 1, 1) || !inherit(writer, 1, 1)) throw new Error()
      // 属性及其间接指针必须一直存活到 DeleteProcThreadAttributeList。
      const attributes = new Map([
        [0x20002, handles(stdin, writer)],       // HANDLE_LIST
        [0x2000d, handles(job)],                // JOB_LIST，进程创建时原子加入
        [0x2000f, Buffer.from([1, 0, 0, 0])],   // ALL_APPLICATION_PACKAGES_POLICY: opt out (LPAC)
      ])
      const size = Buffer.alloc(8)
      init(null, attributes.size, 0, size)
      const list = Buffer.alloc(Number(size.readBigUInt64LE()))
      if (!list.length || !init(list, attributes.size, 0, size)) throw new Error()
      try {
        for (const [key, data] of attributes)
          if (!update(list, 0, key, data, data.length, null, null)) throw new Error()
        const startup = Buffer.alloc(112) // STARTUPINFOEXW
        startup.writeUInt32LE(startup.length)
        startup.writeUInt32LE(0x100, 60) // STARTF_USESTDHANDLES
        handles(stdin, writer, writer, koffi.address(list)).copy(startup, 80)
        const result = Buffer.alloc(24)
        const line = Buffer.from(spec.line + '\0', 'utf16le')
        const flags = suspended | unicodeEnvironment | extendedStartupInfo | noWindow
        token.withToken(spec.sid, spec.connected, primary => {
          if (!create(primary, spec.executable, line, null, null, 1, flags, spec.environment, spec.cwd, startup, result))
            throw new Error('CreateProcessAsUserW ' + error())
        })
        child = keep(result.readBigUInt64LE())
        thread = keep(result.readBigUInt64LE(8))
      } finally {
        destroy(list)
        // koffi.address 仅取指针，不持有 JS 对象。
        attributes.clear()
      }
      release(stdin)
      release(writer)
      const member = Buffer.alloc(4)
      if (!inJob(child, job, member) || !member.readUInt32LE() || active(job) !== 1) throw new Error()
      token.verify(child, spec.sid, spec.connected, spec.directories, spec.privateRoots)
    }

    async function start(signal: AbortSignal, output: (chunk: Buffer) => void) {
      if (started || signal.aborted || !job || !token.networkIsolation()) return null
      started = true
      if (resume(thread) !== 1) return null
      const data = Buffer.alloc(65536), count = Buffer.alloc(4)
      // PeekNamedPipe 后仅仅读取已到达的字节。即使超过保留上限也持续排空，并定期让出事件循环。
      function drain() {
        if (!peek(stdout, null, 0, null, count, null)) {
          if (error() === 109) return false // ERROR_BROKEN_PIPE
          throw new Error()
        }
        const n = Math.min(count.readUInt32LE(), data.length)
        if (!n) return false
        if (!read(stdout, data, n, count, null) || !count.readUInt32LE()) throw new Error()
        output(data.subarray(0, count.readUInt32LE()))
        return true
      }
      while (!signal.aborted) {
        const state = wait(child, 0)
        if (state === 0) {
          // 不等待仍持有写端的后代自然退出。根进程退出时已写出的数据最多占一个管道缓冲。
          if (!terminate(job, 1)) return null
          while (drain()) { /* 管道关闭前排空 */ }
          if (!exitCode(child, count)) return null
          return count.readUInt32LE()
        }
        if (state !== waitTimeout) return null
        let n = 0
        while (n < 16 && drain()) n++
        await sleep(n ? 1 : 8)
      }
      return null
    }

    async function cleanup() {
      let ok = true
      try {
        if (job && active(job)) {
          if (!terminate(job, 1)) return false
          for (let i = 0; i < 500 && active(job); i++) await sleep(10)
          ok = !active(job)
        }
      } finally {
        for (const handle of owned) if (!close(handle)) ok = false
        owned.clear()
      }
      return ok && absent(name)
    }

    return { prepare, start, cleanup }
  }

  return { token, allocate, absent, system32 }
}
