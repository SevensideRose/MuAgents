import { Worker } from 'node:worker_threads'
import { ApiError, Id } from '../../shared/base.ts'
import type { Project, Snapshot, inspectProject } from './snapshot.ts'
import { failure } from '../storage/transaction.ts'

export type Scan = { kind: 'inspect'; path: string; root: string } | { kind: 'capture'; project: Project; root: string }

// 原生文件遍历是同步操作，放在独立工作线程，避免阻塞服务上的授权、停止和事件流。
export function scan(request: Scan & { kind: 'inspect' }): Promise<ReturnType<typeof inspectProject>>
export function scan(request: Scan & { kind: 'capture' }): Promise<Snapshot>
export function scan(request: Scan) {
  return new Promise<Snapshot | ReturnType<typeof inspectProject>>((resolve, reject) => {
    const worker = new Worker(new URL('./scan-worker.ts', import.meta.url), { workerData: request })
    const unavailable = () => reject(failure(422, 'WORKSPACE_UNREADABLE'))
    worker.once('error', unavailable)
    worker.once('exit', unavailable)
    worker.once('message', ({ value, code, details, residue }) => {
      if (value) return resolve(value)
      const error = code === 'WORKSPACE_CHANGED' ? failure(409, 'PROJECT_CHANGED') :
        code === 'STORAGE_UNAVAILABLE' ? failure(503, code) :
        failure(422, ['UNSAFE_PATH', 'INDEX_UNREADABLE', 'HASH_MISMATCH'].includes(code) ? code : 'WORKSPACE_UNREADABLE')
      const safe = ApiError.shape.details.safeParse(details)
      if (safe.success && safe.data?.paths?.length) Object.assign(error, { details: { paths: safe.data.paths } })
      if (Id.safeParse(residue).success) Object.assign(error, { cleanupBlocked: true, snapshotId: residue })
      reject(error)
    })
  })
}
