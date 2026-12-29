import { spawn } from 'node:child_process'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface Options {
  timeoutMs?: number
  signal?: AbortSignal
  output?: (chunk: Buffer) => void
}

export type Docker = (args: string[], options?: Options) => Promise<{ code: number | null; text: string }>

// 只使用本机引擎，隔离 Docker 用户配置，避免注入宿主代理、凭据或远程上下文。
export const docker: Docker = async (args, options = {}) => {
  const config = mkdtempSync(join(tmpdir(), 'muagents-cli-'))
  try {
    return await new Promise(resolve => {
      const child = spawn('docker', args, {
        cwd: config, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
          DOCKER_CONFIG: config, HOME: config, USERPROFILE: config,
          DOCKER_HOST: process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock',
        },
        signal: options.signal, timeout: options.timeoutMs ?? 10_000, killSignal: 'SIGKILL',
      })
      let failed = false
      let text = ''
      child.stdout.on('data', (chunk: Buffer) => {
        if (options.output) options.output(chunk)
        else if (text.length < 4096) text += chunk.toString('utf8', 0, 4096 - text.length)
      })
      child.stderr.on('data', (chunk: Buffer) => options.output?.(chunk))
      child.on('error', () => { failed = true })
      child.on('close', code => resolve({ code: failed ? null : code, text }))
    })
  } finally {
    rmdirSync(config)
  }
}
