import type { z } from 'zod'
import type { AgentProfile, ApprovalRequest, ChangeSet, PublicModel, Session } from '../../shared/domain.ts'
import { ApiError, Id, validImageRef } from '../../shared/base.ts'
import { etag, routes, TeamInput, type ModelInput, type ModelUpdate, type SessionSnapshot,
  type ApprovalDecision, type ReviewDecision } from '../../shared/http.ts'
import { ToolName, memberTools } from '../../shared/tools.ts'
import { sessionEvents } from './events.ts'

export { validImageRef }
export type Inspection = ReturnType<typeof routes.inspectProject.responses[200]['parse']>
export type AgentDraft = ReturnType<typeof agentDraft>
export type SetupSession = Pick<SessionSnapshot, 'session' | 'project' | 'team' | 'tasks'>
export interface SessionDraft {
  title: string
  path: string
  project: Inspection | undefined
  imageRef: string
  agents: AgentDraft[]
}

export function agentDraft(kind: 'main' | 'member', source?: AgentProfile) {
  return {
    key: source?.id ?? crypto.randomUUID(), ...(source ? { id: source.id } : {}),
    name: source?.name ?? (kind === 'main' ? '主 Agent' : '协作成员'),
    role: source?.role ?? '', instructions: source?.instructions ?? '',
    modelProfileId: source?.modelProfileId ?? '', modelProfileVersion: source?.modelProfileVersion ?? 0,
    tools: [...source?.tools ?? (kind === 'main' ? ToolName.options : memberTools)],
  }
}

export function modelFor(agent: AgentDraft, models: readonly PublicModel[]) {
  return models.find(m => m.id === agent.modelProfileId && m.version === agent.modelProfileVersion && m.state === 'ready')
}

export function teamInput(agents: AgentDraft[], models: readonly PublicModel[]) {
  const [main, ...members] = agents.map((agent, i) => {
    if (!modelFor(agent, models)) throw new Error('模型已失效')
    const { key, ...input } = agent
    return { ...input, name: input.name.trim(), tools: input.tools.filter(name => !i || memberTools.some(t => t === name)) }
  })
  return TeamInput.parse({ main, members })
}

export function buildSession(draft: SessionDraft, models: readonly PublicModel[]) {
  const { path, project, agents, imageRef, title } = draft
  if (!project || path !== project.canonicalPath) throw new Error('请检查项目目录')
  if (imageRef.trim() && !validImageRef(imageRef.trim())) throw new SetupError('INVALID_IMAGE')
  return routes.createSession.body.parse({
    title: title.trim(), imageRef: imageRef.trim() || null, projectId: project.projectId,
    identityHash: project.identityHash, team: teamInput(agents, models),
  })
}

const environmentErrors = new Set(['SANDBOX_UNAVAILABLE', 'SANDBOX_PERMISSIONS', 'SANDBOX_CLEANUP', 'SANDBOX_BUSY'])
type TaskState = Pick<SessionSnapshot['tasks'][number], 'rootId' | 'state' | 'error'>
export function canChangeImage(session: Pick<Session, 'state' | 'activeRootId'>, tasks: readonly TaskState[]) {
  if (session.state === 'idle') return true
  const current = tasks.filter(t => t.rootId === session.activeRootId)
  return session.state === 'active' && !current.some(t => t.state === 'cancelling') &&
    current.some(t => t.state === 'blocked' && t.error?.retryable && environmentErrors.has(t.error.code))
}

// 必须先检查原始 authority，否则浏览器会把 127.1 等别名解析成 127.0.0.1。最终判定由后端执行。
export function endpointAllowed(value: string, auth: 'key' | 'none') {
  const raw = /^https?:\/\/(\[[^\]]+\]|[^/?#:@]+)(?::\d+)?(\/[^?#]*)?$/i.exec(value)
  if (!raw || /[\s\\\x00-\x1f\x7f]/.test(value)) return false
  const path = raw[2] ?? '/'
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c|00)/i.test(path)) return false
  let url
  try { url = new URL(value) } catch { return false }
  if (url.port === '0' || url.username || url.password) return false
  if (url.protocol === 'https:' && auth === 'key') return true
  return (raw[1] === '127.0.0.1' || raw[1] === '[::1]') && raw[1] === url.hostname
}

const errors: Record<string, string> = {
  TURN_ACTIVE: '本轮仍在进行，请先处理当前任务或审阅。',
  APPROVAL_STALE: '联网请求已失效。请核对最新审批状态。',
  REVIEW_STALE: '待审版本已变化，请重新核对差异和验证结果。',
  RISK_CONFIRMATION_REQUIRED: '当前版本未完整通过验证，请先查看并确认风险。',
  APPLY_UNAVAILABLE: '此版本暂未开放写回。',
  RECOVERY_REQUIRED: '项目仍有待核对的写回记录，请先检查恢复清单。',
  BUDGET_LIMIT: '常规调用余额不足。追加后请重新提交修改意见。',
  SANDBOX_UNAVAILABLE: '本机命令环境暂不可用，请检查 Docker Linux 引擎与镜像。',
  CURSOR_INVALID: '事件位置已失效，正在重新获取会话快照。',
  PRECONDITION_REQUIRED: '缺少操作所需的版本，请刷新后核对。',
  INVALID_IMAGE: '请填写本机镜像名或摘要，不要加入命令参数。',
  SANDBOX_BUSY: '会话中仍有容器或命令占用工作区，请待清理完成后重试。',
  TASK_STALE: '任务状态已变化，请重新打开会话后核对。',
  PROJECT_CHANGED: '目录身份已变化，请重新检查项目。',
  WORKSPACE_CHANGED: '项目文件已变化，请重新检查项目。',
  UNSAFE_PATH: '无法安全访问该路径。请选择可读取的本机独立目录，避开链接和应用数据目录。',
  INDEX_UNREADABLE: '无法安全读取 Git 索引，请检查仓库状态。',
  WORKSPACE_UNREADABLE: '项目中有无法读取的文件，请检查权限。',
  MODEL_UNAVAILABLE: '模型暂不可用，请检查配置与服务状态。',
  MODEL_AUTH: '鉴权失败，请检查密钥和接收地址。',
  MODEL_REDIRECT: '服务重定向已被阻止，请直接填写最终接收地址。',
  MODEL_TIMEOUT: '连接超时，请检查服务状态后手动重试。',
  MODEL_INTERRUPTED: '响应中断，未能确认工具能力。',
  MODEL_CANCELLED: '模型请求已取消，请确认服务状态后手动重试。',
  CONTEXT_LIMIT: '超过模型上下文窗口，请检查窗口和最大输出设置。',
  MODEL_TOOLS_UNAVAILABLE: '未获得完整工具请求，请检查模型是否支持工具调用。',
  VAULT_UNAVAILABLE: '系统凭据库不可用，请先检查本机凭据服务。',
  STORAGE_UNAVAILABLE: '本机存储不可用，请检查数据目录和可用空间。',
  INVALID_ENDPOINT: '服务地址或认证方式无效，请检查协议和主机。',
  INVALID_INPUT: '请检查必填字段、数值与配置格式。',
  VERSION_MISMATCH: '操作对象已变化，请刷新后重新确认。',
  IDEMPOTENCY_CONFLICT: '请求已变化，请重新载入当前状态。',
  PROBE_PENDING: '上一次测试的结果未知。请先核对服务商记录，再决定是否发起新的测试。',
  UNAUTHORIZED: '授权已失效，请从本机入口重新打开。',
  CSRF_INVALID: '当前凭证已失效，请重新授权。',
  NOT_FOUND: '记录不存在或已失效，请重新载入。',
  UNCONFIRMED: '未收到有效响应。请核对最新状态，再决定是否重试。',
}

export class SetupError extends Error {
  code: string
  paths: readonly string[]
  constructor(code: string, paths: readonly string[] = []) {
    super(Object.hasOwn(errors, code) ? errors[code] : '无法完成请求，请检查本机服务并重试。')
    this.code = code
    this.paths = paths
  }
}

// 当前模型列表无法还原旧版服务地址，历史清单按当轮团队版本展示。
type Round = Pick<SessionSnapshot['tasks'][number], 'id' | 'parentId' | 'createdAt' | 'teamVersion' | 'excluded' | 'error'>
const projectErrors = new Set(['PROJECT_CHANGED', 'WORKSPACE_CHANGED', 'UNSAFE_PATH', 'INDEX_UNREADABLE', 'WORKSPACE_UNREADABLE'])
export function roundHistory(tasks: readonly Round[]) {
  return tasks.filter(task => task.parentId === null).map(({ id, createdAt, teamVersion, excluded, error }) => ({
    id, createdAt, teamVersion, excluded: excluded ?? [],
    issue: error && projectErrors.has(error.code) ? new SetupError(error.code, error.details?.paths) : undefined,
  }))
}

export const errorText = (err: unknown) => err instanceof SetupError ? err.message : errors.INVALID_INPUT!

type Send = (path: string, init: RequestInit) => Promise<Response>
type Request = { method: string; path: string }
type Resource = Pick<Session, 'id' | 'version'>
type ChangeRef = Pick<ChangeSet, 'sessionId' | 'id' | 'rootId' | 'version' | 'reviewHash'>
type Options<T> = {
  id?: string
  params?: Record<string,string>
  body?: unknown
  version?: number
  signal?: AbortSignal | undefined
  confirm?: (value: T) => boolean
}
export type Client = ReturnType<typeof client>

export function client(csrf: string, expired: () => void, send: Send = fetch) {
  // 连接中断时只在内存保留请求指纹和幂等键，用户明确重试相同请求时沿用原键。
  const uncertain = new Map<string, string>()
  async function request<T>(route: Request, status: number, schema: z.ZodType<T>, options: Options<T> = {}): Promise<T> {
    const path = route.path.replace(/:(\w+)/g, (_, key: string) => Id.parse(options.params?.[key] ?? options.id))
    const headers = new Headers()
    const body = options.body === undefined ? undefined : JSON.stringify(options.body)
    let fingerprint: string | undefined
    if (route.method !== 'GET') {
      const bytes = new TextEncoder().encode(JSON.stringify([route.method, path, options.version, body]))
      fingerprint = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).join('.')
      const key = uncertain.get(fingerprint) ?? crypto.randomUUID()
      uncertain.set(fingerprint, key)
      headers.set('X-CSRF-Token', csrf)
      headers.set('Idempotency-Key', key)
      if (options.version) headers.set('If-Match', etag(options.version))
      if (body !== undefined) headers.set('Content-Type', 'application/json')
    }
    try {
      const response = await send(path, {
        method: route.method, headers, ...(body === undefined ? {} : { body }),
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
      })
      options.signal?.throwIfAborted()
      if (response.status === 401 || response.status === 403) {
        expired()
        throw new SetupError('UNAUTHORIZED')
      }
      if (!response.ok) {
        const data = await response.json() as { code?: unknown }
        const code = typeof data?.code === 'string' && Object.hasOwn(errors, data.code) ? data.code : 'UNKNOWN'
        if (fingerprint && response.status < 500) uncertain.delete(fingerprint)
        // 仅项目检查异常可以带相对路径，服务端原始 message 和 suggestion 一律不回显。
        const details = route === routes.inspectProject && projectErrors.has(code) ? ApiError.safeParse(data) : null
        throw new SetupError(code, details?.success ? details.data.details?.paths : undefined)
      }
      if (response.status !== status) throw new SetupError('UNCONFIRMED')
      const value = schema.parse(await response.json())
      if (options.confirm && !options.confirm(value)) throw new SetupError('UNCONFIRMED')
      if (fingerprint) uncertain.delete(fingerprint)
      return value
    } catch (err) {
      throw err instanceof SetupError ? err : new SetupError('UNCONFIRMED')
    }
  }
  return {
    models: () => request(routes.listModels, 200, routes.listModels.responses[200]),
    catalog: () => request(routes.catalog, 200, routes.catalog.responses[200]),
    createModel: (input: ModelInput) => request(routes.createModel, 201, routes.createModel.responses[201],
      { body: routes.createModel.body.parse(input) }),
    updateModel: ({ id, version }: Resource, update: ModelUpdate) =>
      request(routes.updateModel, 200, routes.updateModel.responses[200],
        { id, version, body: routes.updateModel.body.parse(update) }),
    probe: ({ id, version }: Resource) =>
      request(routes.probeModel, 200, routes.probeModel.responses[200], { id, version, body: {} }),
    inspect: (path: string) => request(routes.inspectProject, 200, routes.inspectProject.responses[200], { body: { path } }),
    create: (input: ReturnType<typeof buildSession>) =>
      request(routes.createSession, 201, routes.createSession.responses[201], { body: routes.createSession.body.parse(input) }),
    sessions: () => request(routes.listSessions, 200, routes.listSessions.responses[200]),
    session: (id: string, signal?: AbortSignal) => request(routes.getSession, 200, routes.getSession.responses[200],
      { id, signal, confirm: v => v.session.id === id }),
    events: (id: string, seq: number, signal: AbortSignal, online: (value: boolean) => void) =>
      sessionEvents(id, seq, signal, async (path, init) => {
        const response = await send(path, init)
        if (!signal.aborted && (response.status === 401 || response.status === 403)) expired()
        return response
      }, online),
    sendMessage: (sessionId: string, text: string) =>
      request(routes.sendMessage, 202, routes.sendMessage.responses[202],
        { params: { sessionId }, body: routes.sendMessage.body.parse({ text }) }),
    getTask: (sessionId: string, id: string, signal?: AbortSignal) =>
      request(routes.getTask, 200, routes.getTask.responses[200], {
        params: { sessionId, id }, signal, confirm: v => v.task.id === id && v.task.sessionId === sessionId,
      }),
    getEvidence: (sessionId: string, id: string, signal?: AbortSignal) =>
      request(routes.getEvidence, 200, routes.getEvidence.responses[200],
        { params: { sessionId, id }, signal, confirm: v => v.id === id }),
    getApproval: (sessionId: string, approvalId: string, signal?: AbortSignal) =>
      request(routes.getApproval, 200, routes.getApproval.responses[200], {
        params: { sessionId, approvalId }, signal, confirm: v => v.id === approvalId && v.sessionId === sessionId,
      }),
    decideApproval: (sessionId: string, card: ApprovalRequest, action: ApprovalDecision['action']) => {
      if (card.sessionId !== sessionId) throw new SetupError('NOT_FOUND')
      const { id: approvalId, bindingHash, version } = card
      return request(routes.decideApproval, 200, routes.decideApproval.responses[200], {
        params: { sessionId, approvalId }, version, body: routes.decideApproval.body.parse({ action, bindingHash }),
        confirm: v => v.id === approvalId && v.sessionId === sessionId && v.bindingHash === bindingHash,
      })
    },
    getBudget: (sessionId: string, id: string, signal?: AbortSignal) =>
      request(routes.getBudget, 200, routes.getBudget.responses[200], { params: { sessionId, id }, signal }),
    changeBudget: (sessionId: string, id: string, version: number, action: 'add' | 'finish') => {
      const status = action === 'add' ? 200 : 202
      return request(routes.changeBudget, status, routes.changeBudget.responses[status], {
        params: { sessionId, id }, version, body: routes.changeBudget.body.parse({ action }),
      })
    },
    retryTask: (sessionId: string, { id, version }: Resource) =>
      request(routes.retryTask, 200, routes.retryTask.responses[200], {
        params: { sessionId, id }, version, body: {}, confirm: v => v.id === id && v.sessionId === sessionId,
      }),
    endVerification: (sessionId: string, { id, version }: Resource) =>
      request(routes.endVerification, 200, routes.endVerification.responses[200], {
        params: { sessionId, id }, version, body: {}, confirm: v => v.id === id && v.sessionId === sessionId,
      }),
    cancelTask: (sessionId: string, id: string) =>
      request(routes.cancelTask, 200, routes.cancelTask.responses[200], {
        params: { sessionId, id }, body: {}, confirm: v => v.id === id && v.sessionId === sessionId,
      }),
    getChange: (sessionId: string, changeId: string, signal?: AbortSignal) =>
      request(routes.getChange, 200, routes.getChange.responses[200], {
        params: { sessionId, changeId }, signal, confirm: v => v.id === changeId && v.sessionId === sessionId,
      }),
    getFile: (sessionId: string, changeId: string, fileId: string, signal?: AbortSignal) =>
      request(routes.getFile, 200, routes.getFile.responses[200], {
        params: { sessionId, changeId, fileId }, signal, confirm: v => v.delta.fileId === fileId,
      }),
    decideChange: (sessionId: string, change: ChangeRef, decision: Omit<ReviewDecision, 'reviewHash'>) => {
      if (change.sessionId !== sessionId || !change.reviewHash) throw new SetupError('REVIEW_STALE')
      const { id: changeId, version, reviewHash } = change
      const options = { params: { sessionId, changeId }, version,
        body: routes.decideChange.body.parse({ ...decision, reviewHash }) }
      return decision.action === 'discard'
        ? request(routes.decideChange, 200, routes.decideChange.responses[200],
            { ...options, confirm: v => v.changeId === changeId })
        : request(routes.decideChange, 202, routes.decideChange.responses[202], { ...options,
            confirm: v => 'operationId' in v ? decision.action === 'apply' && v.changeId === changeId
              : decision.action === 'revise' && v.rootId === change.rootId })
    },
    resolveRecovery: (sessionId: string, change: ChangeRef, acknowledgedPaths: string[]) => {
      if (change.sessionId !== sessionId) throw new SetupError('NOT_FOUND')
      return request(routes.resolveRecovery, 200, routes.resolveRecovery.responses[200], {
        params: { sessionId, changeId: change.id }, version: change.version,
        body: routes.resolveRecovery.body.parse({ acknowledgedPaths }),
        confirm: v => v.id === change.id && v.sessionId === sessionId && v.state === 'resolved',
      })
    },
    setRuntime: async ({ id, version }: Resource, value: string) => {
      const imageRef = value.trim()
      if (!validImageRef(imageRef)) throw new SetupError('INVALID_IMAGE')
      const session = await request(routes.setRuntime, 200, routes.setRuntime.responses[200],
        { id, version, body: routes.setRuntime.body.parse({ imageRef }) })
      if (session.id !== id || session.imageRef !== imageRef) throw new SetupError('UNCONFIRMED')
      return session
    },
    setTeam: ({ id, version }: Resource, input: TeamInput) =>
      request(routes.setTeam, 200, routes.setTeam.responses[200], { id, version, body: TeamInput.parse(input) }),
  }
}
