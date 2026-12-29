import { z } from 'zod'
import { Access, accessPath, api, Exchange, Health, healthPath } from './access.ts'
import { ApiError, Hash, Id, NonBlank, Path, Positive, Time, UInt, validImageRef } from './base.ts'
import {
  AgentProfile, ApprovalRequest, Budget, ChangeSet, Decision, Evidence, Exclusion, FileDelta,
  Message, ModelProfile, PublicModel, Reduction, Session, Task, TaskOutput, TaskState, Usage,
} from './domain.ts'
import { BudgetView, ToolSummary } from './events.ts'
import { ToolName } from './tools.ts'

export { BudgetView, ToolSummary }

export function etag(version: number) {
  return '"v' + Positive.parse(version) + '"'
}

// 仅在鉴权、幂等重放和领域冲突检查完成后调用。
export function checkVersion(ifMatch: string | undefined, version: number) {
  if (ifMatch === undefined) return { status: 428, code: 'PRECONDITION_REQUIRED' } as const
  if (!/^"v[1-9]\d*"$/.test(ifMatch) || !Number.isSafeInteger(Number(ifMatch.slice(2, -1)))) {
    return { status: 400, code: 'INVALID_INPUT' } as const
  }
  if (ifMatch !== etag(version)) return { status: 412, code: 'VERSION_MISMATCH' } as const
}

export const HttpFailure = z.strictObject({
  status: z.literal([400, 401, 403, 404, 409, 412, 422, 428, 500, 503]),
  error: ApiError,
}).refine(({ error }) => error.code !== 'WORKSPACE_CHANGED')
export type HttpFailure = z.infer<typeof HttpFailure>

const model = ModelProfile.shape
const target = { name: model.name, provider: model.provider, modelId: model.modelId }
const limits = { baseUrl: model.baseUrl, contextWindow: Positive, maxOutput: Positive }
export const CatalogItem = z.strictObject({ ...target, ...limits })
  .refine(p => p.maxOutput < p.contextWindow)
export type CatalogItem = z.infer<typeof CatalogItem>

// 内置配置的实际地址和窗口始终取自目录。PATCH 还要在合并旧配置后校验完整目标。
const fields = { ...target, ...limits, kind: model.kind, auth: model.auth, apiKey: NonBlank.nullish() }
const modelFields = z.strictObject(fields)
const partialModel = modelFields.partial()
function validModel(p: z.infer<typeof partialModel>) {
  if (p.auth === 'none' && (p.apiKey != null || p.kind === 'builtin')) return false
  return p.maxOutput === undefined || p.contextWindow === undefined || p.maxOutput < p.contextWindow
}
export const ModelInput = z.discriminatedUnion('kind', [
  modelFields.extend({ kind: z.literal('openai-compatible') }),
  modelFields.partial({ baseUrl: true, contextWindow: true, maxOutput: true })
    .extend({ kind: z.literal('builtin'), auth: z.literal('key') }),
]).refine(validModel)
export type ModelInput = z.infer<typeof ModelInput>
export const ModelUpdate = partialModel.extend({
  disabled: z.boolean().optional(), revokeKey: z.boolean().optional(),
}).refine(p => Object.keys(p).length > 0 && validModel(p) && !(p.revokeKey && p.apiKey != null))
export type ModelUpdate = z.infer<typeof ModelUpdate>

export const AgentInput = z.strictObject({
  id: Id.nullish(), name: NonBlank, modelProfileId: Id, modelProfileVersion: Positive,
  role: z.string().nullish(), instructions: z.string().nullish(), tools: z.array(ToolName),
})
export type AgentInput = z.infer<typeof AgentInput>
export const TeamInput = z.strictObject({ main: AgentInput, members: z.array(AgentInput) })
  .refine(({ main, members }) => {
    const ids = [main, ...members].flatMap(a => a.id ? [a.id] : [])
    return new Set(ids).size === ids.length
  })
export type TeamInput = z.infer<typeof TeamInput>
export const Project = z.strictObject({ projectId: Id, canonicalPath: NonBlank, identityHash: Hash })
export type Project = z.infer<typeof Project>
const CreateSession = z.strictObject({
  title: NonBlank, projectId: Id, identityHash: Hash, imageRef: NonBlank.refine(validImageRef).nullish(),
  team: TeamInput.refine(t => [t.main, ...t.members].every(a => a.id === undefined)),
})
const TaskView = Task.safeExtend({ tools: z.array(ToolSummary), excluded: z.array(Exclusion).optional(),
  binding: z.strictObject({ name: NonBlank, modelProfileId: Id, modelProfileVersion: Positive,
    modelId: NonBlank, provider: NonBlank, baseUrl: model.baseUrl }).optional(),
  integration: z.strictObject({ action: z.enum(['accept','return']), reason: NonBlank }).optional(),
})
  .refine(t => t.parentId !== null || t.excluded !== undefined)
export const SessionSnapshot = z.strictObject({
  session: Session, project: Project,
  team: z.strictObject({ main: AgentProfile, members: z.array(AgentProfile) }),
  messages: z.array(Message), tasks: z.array(TaskView), outputs: z.array(TaskOutput),
  approvals: z.array(ApprovalRequest), changes: z.array(ChangeSet), lastSeq: UInt,
}).refine(s => s.session.lastSeq === s.lastSeq && s.project.projectId === s.session.projectId
  && s.team.main.id === s.session.mainId && s.team.main.kind === 'main'
  && s.team.members.length === s.session.memberIds.length
  && s.team.members.every((m, i) => m.id === s.session.memberIds[i] && m.kind === 'member')
  && [...s.tasks, ...s.messages, ...s.approvals, ...s.changes].every(row => row.sessionId === s.session.id)
  && s.outputs.every(o => s.tasks.some(t => t.id === o.taskId && t.parentId !== null)))
export type SessionSnapshot = z.infer<typeof SessionSnapshot>
export const TaskDetail = z.strictObject({
  task: Task, children: z.array(Task), tools: z.array(ToolSummary), usage: Usage,
  diff: z.array(FileDelta), outputs: z.array(TaskOutput), reductions: z.array(Reduction),
  excluded: z.array(Exclusion), evidenceIds: z.array(Id),
}).refine(({ task, children, outputs }) =>
  children.every(c => c.parentId === task.id && c.sessionId === task.sessionId)
  && outputs.every(o => o.taskId === task.id && task.parentId !== null))
export type TaskDetail = z.infer<typeof TaskDetail>

export const ApprovalDecision = z.strictObject({ action: z.enum(['grant', 'deny']), bindingHash: Hash })
export type ApprovalDecision = z.infer<typeof ApprovalDecision>
export const ReviewDecision = z.strictObject({
  action: Decision.shape.action, reviewHash: Hash, note: z.string().nullish(), acceptRisk: z.boolean(),
}).refine(d => d.action !== 'revise' || !!d.note?.trim())
export type ReviewDecision = z.infer<typeof ReviewDecision>
export const ApplyAccepted = z.strictObject({ operationId: Id, changeId: Id, state: z.literal('applying') })
export type ApplyAccepted = z.infer<typeof ApplyAccepted>
const FileContent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string(), executable: z.boolean().nullable().optional() }),
  z.strictObject({ type: z.literal('binary'), mediaType: NonBlank, size: UInt, base64: z.base64(),
    executable: z.boolean().nullable().optional() }),
]).nullable()
export const FileDetail = z.strictObject({ delta: FileDelta, before: FileContent, after: FileContent })
  .refine(f => (f.before === null) === (f.delta.before === null)
    && (f.after === null) === (f.delta.after === null)
    && (f.before?.type === 'binary' || f.after?.type === 'binary') === f.delta.binary)
export type FileDetail = z.infer<typeof FileDetail>

const none = z.strictObject({})
const noBody = none.optional()
const provider = z.strictObject({ provider: NonBlank.optional() })
const key = z.strictObject({ 'idempotency-key': Id })
type VersionTarget = 'ModelProfile' | 'Session' | 'Task' | 'ApprovalRequest' | 'Budget' | 'ChangeSet'

// headers 只校验框架提取的幂等键及条件头。If-Match 的必填性与版本判断由 checkVersion 处理。
function route<B extends z.ZodType, R extends Record<number, z.ZodType>>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body: B, responses: R,
  version: VersionTarget | null = null, query: typeof provider | typeof none = none,
) {
  const idempotent = method !== 'GET' && path !== accessPath
  const headers = !idempotent ? none : version ? key.extend({ 'if-match': z.string().optional() }) : key
  const params = z.strictObject(Object.fromEntries([...path.matchAll(/:(\w+)/g)].map(([, k]) => [k!, Id])))
  return { method, path: api + path, params, query, body, headers, version, idempotent, responses }
}
function get<S extends z.ZodType>(path: string, schema: S, query?: typeof provider) {
  return route('GET', path, z.undefined(), { 200: schema }, null, query)
}

const session = '/sessions/:sessionId'
const task = session + '/tasks/:id'
const approval = session + '/approvals/:approvalId'
const change = session + '/changes/:changeId'
const probe = z.strictObject({ state: model.state, version: Positive, lastCheckAt: Time.nullable(), error: ApiError.nullish() })
const inspection = Project.extend({ excluded: z.array(Exclusion) })
const turn = z.strictObject({ rootId: Id, state: TaskState })
const discard = z.strictObject({ changeId: Id, state: z.literal('discarded') })
const revise = z.strictObject({ rootId: Id })
const recovery = z.strictObject({ acknowledgedPaths: z.array(Path).min(1) })

/** REST 契约按操作名索引。成功体由 responses[状态码] 解析，失败使用 HttpFailure。 */
export const routes = {
  health: get(healthPath, Health),
  access: get(accessPath, Access),
  exchange: route('POST', accessPath, Exchange, { 200: Access }),
  catalog: get('/catalog', z.array(CatalogItem), provider),
  listModels: get('/models', z.array(PublicModel), provider),
  createModel: route('POST', '/models', ModelInput, { 201: PublicModel }),
  updateModel: route('PATCH', '/models/:id', ModelUpdate, { 200: PublicModel }, 'ModelProfile'),
  probeModel: route('POST', '/models/:id/probe', noBody, { 200: probe }, 'ModelProfile'),
  inspectProject: route('POST', '/projects/inspect', z.strictObject({ path: NonBlank }), { 200: inspection }),
  createSession: route('POST', '/sessions', CreateSession, { 201: Session }),
  listSessions: get('/sessions', z.array(Session)),
  getSession: get(session, SessionSnapshot),
  setRuntime: route('PUT', session + '/runtime', z.strictObject({ imageRef: NonBlank.refine(validImageRef) }), { 200: Session }, 'Session'),
  setTeam: route('PUT', session + '/team', TeamInput, { 200: Session }, 'Session'),
  sendMessage: route('POST', session + '/messages', z.strictObject({ text: NonBlank }), { 202: turn }),
  getTask: get(task, TaskDetail),
  getEvidence: get(session + '/evidence/:id', Evidence),
  getApproval: get(approval, ApprovalRequest),
  getBudget: get(task + '/budget', BudgetView),
  changeBudget: route('POST', task + '/budget', z.strictObject({ action: z.enum(['add', 'finish']) }),
    { 200: Budget, 202: Budget }, 'Budget'),
  retryTask: route('POST', task + '/retry', noBody, { 200: Task }, 'Task'),
  endVerification: route('POST', task + '/end-verification', noBody, { 200: Task }, 'Task'),
  cancelTask: route('POST', task + '/cancel', noBody, { 200: Task }),
  decideApproval: route('POST', approval + '/decision', ApprovalDecision, { 200: ApprovalRequest }, 'ApprovalRequest'),
  getChange: get(change, ChangeSet),
  getFile: get(change + '/files/:fileId', FileDetail),
  decideChange: route('POST', change + '/decision', ReviewDecision,
    { 200: discard, 202: z.union([ApplyAccepted, revise]) }, 'ChangeSet'),
  resolveRecovery: route('POST', change + '/resolve', recovery, { 200: ChangeSet }, 'ChangeSet'),
} as const

export const eventStream = {
  method: 'GET', path: api + session + '/events', params: routes.getSession.params,
  query: z.strictObject({ after: z.string().optional() }),
} as const
