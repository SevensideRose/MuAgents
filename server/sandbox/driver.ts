import type { Command } from '../../shared/tools.ts'
import type { CommandRecord } from './runtime-schema.ts'

export { windowsDriver } from './windows.ts'

export interface Launch {
  commandId: string
  workspaceId: string
  directory: string
  // 仅供令牌权限反查，不能传入子进程或用作工作目录。
  project: string
  command: Command
  connected: boolean
  imageId: string
  containerId: string
  registerTemporary(identity: string): Promise<void>
}

// prepare 只创建挂起的受限进程。部分失败同样必须返回 cleanup，不能以异常隐瞒残留作业。
export interface Prepared {
  error?: 'SANDBOX_PERMISSIONS' | 'SANDBOX_UNAVAILABLE' | 'INVALID_COMMAND' | 'UNSAFE_WORKSPACE'
  start(signal: AbortSignal, output: (chunk: Buffer) => void): Promise<number | null>
  cleanup(): Promise<boolean>
}

export interface Driver {
  probe(): Promise<string | undefined>
  prepare(input: Launch): Promise<Prepared>
  recover(row: CommandRecord, directory: string): Promise<boolean>
}
