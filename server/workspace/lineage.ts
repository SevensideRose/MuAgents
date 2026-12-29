import { z } from 'zod'
import { Id, Path, UInt, NonBlank } from '../../shared/base.ts'
import { attributeFile, type FileVersion } from './merge.ts'
import { openSnapshot, type Snapshot } from './snapshot.ts'

export const Contribution = z.strictObject({
  sourceTaskIds: z.array(Id), resolutionIds: z.array(Id),
  spans: z.array(z.strictObject({ start: UInt, end: UInt, sourceTaskIds: z.array(Id) })).optional(),
  modeSourceTaskIds: z.array(Id).optional(), bomSourceTaskIds: z.array(Id).optional(),
  binarySourceTaskIds: z.array(Id).optional(),
})
export const Sources = z.array(z.tuple([Path, Contribution]))
export const IntegrationDecision = z.strictObject({
  taskId: Id, from: Id, to: Id, action: z.enum(['accept', 'return']), reason: NonBlank,
})
export type Sources = z.infer<typeof Sources>
export type IntegrationDecision = z.infer<typeof IntegrationDecision>

export function credit(file: FileVersion | null, fallback: Id, resolutionIds: Id[] = []): Sources[number][1] {
  if (!file) return { sourceTaskIds: [fallback], resolutionIds }
  const { bytes, executable, ...metadata } = file
  return { ...metadata, resolutionIds }
}

export function attributed(file: FileVersion, saved: Sources[number][1] | undefined): FileVersion {
  if (!saved) return file
  const { resolutionIds, ...metadata } = saved
  return { ...file, ...metadata } as FileVersion
}

export function changedPaths(base: Snapshot, head: Snapshot) {
  const left = new Map(base.files.map(f => [f.path, f]))
  const right = new Map(head.files.map(f => [f.path, f]))
  return [...new Set([...left.keys(), ...right.keys()])].filter(path => {
    const a = left.get(path), b = right.get(path)
    return a?.hash !== b?.hash || a?.executable !== b?.executable
  }).sort()
}

export function lineage(storage: string, before: Snapshot, after: Snapshot, taskId: Id,
  prior: Sources, rewrites: Set<string>): Sources {
  const result = new Map(prior)
  const oldFiles = new Map(before.files.map(f => [f.path, f]))
  const newFiles = new Map(after.files.map(f => [f.path, f]))
  const source = openSnapshot(storage, before)
  const target = openSnapshot(storage, after)
  for (const path of changedPaths(before, after)) {
    const old = oldFiles.get(path), next = newFiles.get(path)
    const saved = result.get(path)
    const first = old && !rewrites.has(path)
      ? attributed({ bytes: source.read(path), executable: old.executable, sourceTaskIds: [] }, saved) : null
    const changed = next ? attributeFile(first, { bytes: target.read(path),
      executable: next.executable, sourceTaskIds: [taskId] }) : null
    result.set(path, credit(changed, taskId, saved?.resolutionIds))
  }
  return [...result]
}
