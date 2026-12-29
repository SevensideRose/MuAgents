import { parentPort, workerData } from 'node:worker_threads'
import { capture, confirmProject, inspectProject } from './snapshot.ts'
import type { Scan } from './scan.ts'

const request: Scan = workerData
try {
  const value = request.kind === 'inspect' ? inspectProject(request.path, request.root) :
    capture(confirmProject(request.project, request.project.identityHash), request.root)
  parentPort!.postMessage({ value })
} catch (err) {
  const error = err instanceof Error ? err : new Error()
  parentPort!.postMessage({
    code: 'code' in error ? error.code : 'WORKSPACE_UNREADABLE',
    details: 'details' in error ? error.details : undefined,
    residue: 'cleanupBlocked' in error && error.cleanupBlocked && 'snapshotId' in error ? error.snapshotId : undefined,
  })
}
