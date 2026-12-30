import { z } from 'zod'
import { ApiError, Entity, Hash, Id, NonBlank, Path, Positive, Time, UInt } from './base.ts'
import { Command, ContextRef, memberTools, Remedies, ToolName } from './tools.ts'

function unique(values: string[]) { return new Set(values).size === values.length }
const ids = z.array(Id).refine(unique)
const text = z.string()
const maybeId = Id.nullable()

const modelFields = {
  ...Entity, name: NonBlank, provider: NonBlank, modelId: NonBlank,
  kind: z.enum(['builtin', 'openai-compatible']), baseUrl: z.string().regex(/^\S+$/u).pipe(z.url()),
  auth: z.enum(['key', 'none']), contextWindow: Positive, maxOutput: Positive,
  state: z.enum(['unverified', 'ready', 'invalid', 'disabled']), lastCheckAt: Time.nullable(),
}
export const ModelProfile = z.strictObject({ ...modelFields, secretRef: maybeId })
  .refine(p => p.maxOutput < p.contextWindow && (p.auth === 'none'
    ? p.kind === 'openai-compatible' && p.secretRef === null
    : p.state !== 'ready' || p.secretRef !== null))
export const PublicModel = z.strictObject({ ...modelFields, hasKey: z.boolean() })
  .refine(p => p.maxOutput < p.contextWindow && (p.auth !== 'none' || !p.hasKey))
export function toPublicModel(model: ModelProfile): PublicModel {
  const { secretRef, ...publicFields } = ModelProfile.parse(model)
  return PublicModel.parse({ ...publicFields, hasKey: secretRef !== null })
}

const allowedMemberTools = new Set<string>(memberTools)
export const AgentProfile = z.strictObject({
  ...Entity, name: NonBlank, kind: z.enum(['main','member']),
  modelProfileId: Id, modelProfileVersion: Positive, role: NonBlank.nullable(), instructions: NonBlank.nullable(),
  tools: z.array(ToolName).refine(unique), state: z.enum(['active','retired']),
}).refine(a => a.kind === 'main' || a.tools.every(tool => allowedMemberTools.has(tool)))

export const SessionState = z.enum(['idle','active','reviewing','applying','recovery'])
export const Session = z.strictObject({
  ...Entity, title: NonBlank, projectId: Id, mainId: Id, memberIds: ids, teamVersion: Positive,
  // 保留旧会话记录的只读字段。新会话固定为 null，不能用于选择沙箱。
  imageRef: NonBlank.nullable(), state: SessionState, activeRootId: maybeId, lastSeq: UInt, lastMessageAt: Time.nullable(),
}).refine(s => (s.state === 'idle') === (s.activeRootId === null) && !s.memberIds.includes(s.mainId))

export const Usage = z.strictObject({
  input: UInt.nullable(), output: UInt.nullable(), cacheRead: UInt.nullable(), cacheWrite: UInt.nullable(),
  knownCalls: UInt, totalCalls: UInt,
}).refine(u => u.knownCalls <= u.totalCalls)
export const Reduction = z.strictObject({ callId: Id, removedMessageIds: ids, truncatedEvidenceIds: ids, reason: NonBlank })
export const Budget = z.strictObject({
  limit: Positive, used: UInt, regularRemaining: UInt, reserveRemaining: UInt,
  mode: z.enum(['open','closing']), version: Positive,
}).refine(b => b.limit >= 64 && (b.limit - 64) % 16 === 0 && b.used <= b.limit &&
  b.regularRemaining === Math.max(0, b.limit - b.used - 2) && b.reserveRemaining === Math.min(2, b.limit - b.used))
export function budgetAt(used: number, limit = 64, version = 1, mode: Budget['mode'] = 'open'): Budget {
  const remaining = limit - used
  return Budget.parse({ limit, used, regularRemaining: Math.max(0, remaining - 2),
    reserveRemaining: Math.min(2, remaining), mode, version })
}

export const TaskState = z.enum(['queued','running','waiting_children','waiting_approval','waiting_budget',
  'blocked','reviewing','applying','recovery','cancelling','succeeded','failed','interrupted','cancelled'])
export const Result = z.strictObject({ summary: text, patchId: maybeId, evidenceIds: ids,
  outstanding: z.array(text), remedies: Remedies.optional() })
export const Task = z.strictObject({
  ...Entity, sessionId: Id, rootId: Id, parentId: maybeId, replacesId: maybeId, agentId: Id, teamVersion: Positive,
  workspaceId: maybeId, goal: NonBlank, criteria: z.array(text), contextRefs: z.array(ContextRef),
  state: TaskState, reason: text.nullable(), epoch: UInt, startedAt: Time.nullable(), endedAt: Time.nullable(),
  result: Result.nullable(), error: ApiError.nullable(), usage: Usage, callCount: UInt, budget: Budget.nullable(),
  reductions: z.array(Reduction),
}).refine(t => t.id === t.rootId
  ? t.parentId === null && t.replacesId === null && t.budget !== null
  : t.parentId === t.rootId && t.replacesId !== t.id && t.replacesId !== t.rootId && t.budget === null &&
    t.result?.remedies === undefined &&
    !['waiting_children','reviewing','applying','recovery'].includes(t.state))

export const Exclusion = z.strictObject({ path: Path, reason: NonBlank })
export const Workspace = z.strictObject({
  ...Entity, sessionId: Id, rootId: Id, ownerTaskId: Id, kind: z.enum(['integration','member','verification']),
  rootSnapshotId: Id, baseSnapshotId: Id, headSnapshotId: Id, storageRef: Id, manifestHash: Hash,
  state: z.enum(['preparing','ready','frozen','retained','cleaning','released','cleanup_failed']),
  excluded: z.array(Exclusion),
})
export const ApprovalState = z.enum(['pending','granted','denied','expired','revoked','consumed'])
export const ApprovalRequest = z.strictObject({
  ...Entity, sessionId: Id, taskId: Id, workspaceId: Id, commandId: Id,
  command: Command, reason: NonBlank, bindingHash: Hash,
  state: ApprovalState, expiresAt: Time, decidedAt: Time.nullable(), consumedAt: Time.nullable(),
}).refine(a => (a.state === 'consumed') === (a.consumedAt !== null) &&
  (a.state === 'pending' ? !a.decidedAt : ['expired','revoked'].includes(a.state) || !!a.decidedAt))

export const FileDelta = z.strictObject({
  fileId: Id, path: Path, op: z.enum(['add','modify','delete']), before: Hash.nullable(), after: Hash.nullable(),
  binary: z.boolean(), contentRef: Id, sourceTaskIds: ids, resolutionIds: ids,
}).refine(f => (f.op === 'add') === (f.before === null) && (f.op === 'delete') === (f.after === null))
export const Conflict = z.strictObject({
  id: Id, path: Path, taskId: Id, base: maybeId, ours: maybeId, theirs: maybeId, state: z.enum(['open','resolved']),
})
export const Resolution = z.strictObject({
  id: Id, conflictId: Id, actorTaskId: Id, resolution: z.enum(['keep_current','take_incoming','write_merged','delete']),
  reason: NonBlank, previousHead: Id, newHead: Id, at: Time,
}).refine(r => r.previousHead !== r.newHead)
export const Check = z.strictObject({
  commandId: maybeId, snapshotId: Id, workspaceId: maybeId, phase: z.enum(['prepare','test']),
  status: z.enum(['passed','failed','blocked','not_run']), exitCode: z.int().nullable(), summary: text,
  outputRef: maybeId, reason: text.nullable(),
}).refine(c => c.status !== 'passed' || (c.exitCode === 0 && c.commandId !== null && c.workspaceId !== null))
export function verificationStatus(checks: readonly Check[]): Check['status'] {
  if (checks.some(c => c.reason === 'VERIFICATION_INPUT_CHANGED')) return 'blocked'
  const tests = checks.filter(c => c.phase === 'test')
  if (tests.some(c => c.status === 'failed')) return 'failed'
  if (tests.some(c => c.status === 'blocked')) return 'blocked'
  if (!tests.length || tests.some(c => c.status === 'not_run')) return 'not_run'
  return 'passed'
}

export const Decision = z.strictObject({
  action: z.enum(['apply','revise','discard']), reviewHash: Hash, note: text.nullable(), acceptRisk: z.boolean(), requestId: Id,
}).refine(d => d.action !== 'revise' || !!d.note?.trim())

export const ChangeState = z.enum(['draft','conflicted','verifying','pending','discarded','superseded',
  'applying','applied','stale','rolled_back','recovery_required','resolved'])
export function isAcceptedState(state: ChangeState) {
  return ['applying','applied','stale','rolled_back','recovery_required','resolved'].includes(state)
}
export const ChangeSet = z.strictObject({
  ...Entity, sessionId: Id, rootId: Id, revision: Positive, previousId: maybeId,
  baseSnapshotId: Id, resultSnapshotId: Id, sourceTaskIds: ids, files: z.array(FileDelta),
  checks: z.array(Check), conflicts: z.array(Conflict), resolutions: z.array(Resolution),
  reviewHash: Hash.nullable(), state: ChangeState, decision: Decision.nullable(), decidedAt: Time.nullable(),
  operationId: maybeId, error: ApiError.nullable(),
}).refine(c => {
  if ((c.revision === 1) !== (c.previousId === null) || !!c.decision !== !!c.decidedAt) return false
  if (c.decision && c.decision.reviewHash !== c.reviewHash) return false
  const accepted = isAcceptedState(c.state)
  if ((c.state === 'stale') !== (c.error?.code === 'WORKSPACE_CHANGED')) return false
  if (accepted !== !!c.operationId || accepted !== (c.decision?.action === 'apply')) return false
  if ((c.state === 'pending' && c.decision) || (c.state === 'superseded' && c.decision?.action !== 'revise')) return false
  if (c.state !== 'pending' && c.state !== 'superseded' && !accepted) return true
  const sources = new Set(c.files.flatMap(f => f.sourceTaskIds))
  return !!c.reviewHash && c.files.length > 0 && c.files.every(f => f.sourceTaskIds.length > 0) &&
    unique(c.files.map(f => f.path)) && unique(c.files.map(f => f.fileId)) &&
    sources.size === c.sourceTaskIds.length && c.sourceTaskIds.every(id => sources.has(id)) &&
    !c.conflicts.some(f => f.state === 'open') && c.checks.every(check => check.snapshotId === c.resultSnapshotId) &&
    c.checks.some(check => check.phase === 'test')
})

export const Op = z.strictObject({ sessionId: Id, rootId: Id, taskId: Id, epoch: UInt, requestId: Id })
const OutputState = z.enum(['streaming','complete','interrupted'])
export const Message = z.strictObject({
  id: Id, sessionId: Id, rootId: Id, author: z.enum(['user','main']), callId: maybeId,
  text: text.min(1), at: Time, state: OutputState,
}).refine(m => (m.author === 'user') === (m.callId === null))
export const TaskOutput = z.strictObject({ taskId: Id, callId: Id, text: text.min(1), state: OutputState })
export const Evidence = z.strictObject({ id: Id, taskId: Id, summary: text, text, truncated: z.boolean() })
export type ModelProfile = z.infer<typeof ModelProfile>
export type PublicModel = z.infer<typeof PublicModel>
export type AgentProfile = z.infer<typeof AgentProfile>
export type SessionState = z.infer<typeof SessionState>
export type Session = z.infer<typeof Session>
export type Usage = z.infer<typeof Usage>
export type Reduction = z.infer<typeof Reduction>
export type Budget = z.infer<typeof Budget>
export type TaskState = z.infer<typeof TaskState>
export type Task = z.infer<typeof Task>
export type Result = z.infer<typeof Result>
export type Exclusion = z.infer<typeof Exclusion>
export type Workspace = z.infer<typeof Workspace>
export type ApprovalState = z.infer<typeof ApprovalState>
export type ApprovalRequest = z.infer<typeof ApprovalRequest>
export type FileDelta = z.infer<typeof FileDelta>
export type Conflict = z.infer<typeof Conflict>
export type Resolution = z.infer<typeof Resolution>
export type Check = z.infer<typeof Check>
export type Decision = z.infer<typeof Decision>
export type ChangeState = z.infer<typeof ChangeState>
export type ChangeSet = z.infer<typeof ChangeSet>
export type Op = z.infer<typeof Op>
export type Message = z.infer<typeof Message>
export type TaskOutput = z.infer<typeof TaskOutput>
export type Evidence = z.infer<typeof Evidence>
