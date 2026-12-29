import { createHash, randomUUID } from 'node:crypto'
import { Id, type ApiError } from '../../shared/base.ts'
import { ModelProfile, PublicModel, toPublicModel, type AgentProfile } from '../../shared/domain.ts'
import { ModelInput, ModelUpdate, routes } from '../../shared/http.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'
import { createRuntime, credentialForms, type ModelEvent } from './runtime.ts'
import { validateEndpoint, type AuthorizedTarget } from './target.ts'
import type { Vault } from './vault.ts'

type Runtime = ReturnType<typeof createRuntime>
type Meta = Pick<WriteRequest, 'user' | 'key' | 'ifMatch'>
type ProbeView = ReturnType<typeof routes.probeModel.responses[200]['parse']>

function parseInput<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw failure(400, 'INVALID_INPUT')
  return result.data
}

// 在系统凭据库内再绑定一次接收方。即便本机数据库中的两个引用被调换也不能借用。
function binding(model: ModelProfile) {
  return createHash('sha256').update(JSON.stringify([
    model.id, model.kind, model.provider, model.baseUrl, model.secretRef,
  ])).digest('hex')
}

function unavailable(requestId: Id, code: 'MODEL_AUTH' | 'MODEL_UNAVAILABLE'): ApiError {
  return { requestId, code, retryable: false, message: code === 'MODEL_AUTH'
    ? '无法使用已绑定凭据，请重新配置' : '模型配置不可用，请重新选择并执行连接测试' }
}

function nextVersion(runtime: Runtime, input: ModelUpdate, previous?: ModelProfile) {
  const merged = { ...previous, ...input }
  const desired = parseInput(ModelInput, {
    name: merged.name, provider: merged.provider, kind: merged.kind, modelId: merged.modelId,
    baseUrl: merged.baseUrl, auth: merged.auth, contextWindow: merged.contextWindow,
    maxOutput: merged.maxOutput, apiKey: input.apiKey,
  })
  const { name, provider, kind, modelId, auth, apiKey } = desired
  const source = desired.kind === 'builtin'
    ? runtime.catalog(provider).find(m => m.provider === provider && m.modelId === modelId)
    : desired
  if (!source) throw failure(422, 'MODEL_UNAVAILABLE')
  const { baseUrl, contextWindow, maxOutput } = source
  try { validateEndpoint({ kind, auth, baseUrl }) } catch { throw failure(400, 'INVALID_ENDPOINT') }
  if (apiKey && (/[\x00-\x1f\x7f]/.test(apiKey) || !apiKey.isWellFormed() ||
      [name, provider, modelId, baseUrl].some(text => text.includes(apiKey)))) throw failure(400, 'INVALID_INPUT')

  const sameTarget = previous && previous.kind === kind && previous.provider === provider && previous.baseUrl === baseUrl
  const secretRef = auth === 'none' || input.revokeKey ? null
    : apiKey ? randomUUID() : sameTarget ? previous.secretRef : null
  const disabled = input.disabled ?? previous?.state === 'disabled'
  const unchanged = sameTarget && previous.auth === auth && previous.secretRef === secretRef &&
    previous.modelId === modelId && previous.contextWindow === contextWindow && previous.maxOutput === maxOutput
  const now = new Date().toISOString()
  return ModelProfile.parse({
    id: previous?.id ?? randomUUID(), version: (previous?.version ?? 0) + 1,
    createdAt: previous?.createdAt ?? now, updatedAt: now, name, provider, kind, modelId,
    baseUrl, contextWindow, maxOutput, auth, secretRef,
    state: disabled ? 'disabled' : unchanged && previous.state !== 'disabled' ? previous.state : 'unverified',
    lastCheckAt: unchanged ? previous.lastCheckAt : null,
  })
}

// 用户身份、幂等键和条件头均由受信任的本机 API 层提供。模型无权创建、修改或探测配置。
export function createProfiles(journal: Journal, vault: Vault, runtime: Runtime = createRuntime()) {
  const running = new Map<string, { ifMatch: string | undefined; result: Promise<ProbeView> }>()
  const queues = new Map<string, Promise<ProbeView>>()

  function list(provider?: string) {
    return journal.listModels(provider).map(toPublicModel)
  }

  function resolve(profile: ModelProfile): AuthorizedTarget {
    validateEndpoint(profile)
    if (profile.auth === 'none') return { profile, apiKey: null }
    const ref = profile.secretRef
    if (!ref || journal.isRevoked(ref)) throw failure(422, 'MODEL_AUTH')
    try {
      const stored = JSON.parse(vault.get(ref))
      if (stored.binding !== binding(profile) || typeof stored.key !== 'string' || !stored.key.trim()) throw new Error()
      return { profile, apiKey: stored.key }
    } catch {
      throw failure(422, 'MODEL_AUTH')
    }
  }

  function remove(ref: string) {
    try { vault.remove(ref) } catch { throw failure(503, 'VAULT_UNAVAILABLE') }
  }

  async function save(meta: Meta, id: string | undefined, input: ModelUpdate): Promise<PublicModel> {
    const creating = id === undefined
    let allocated: string | null = null
    let reply
    try {
      reply = await journal.request({
        ...meta, route: creating ? 'createModel' : 'updateModel', params: creating ? {} : { id }, body: input,
      }, {
        authorize() {},
        check: tx => creating ? undefined : tx.getModel(id)?.version,
        apply(tx) {
          const old = creating ? undefined : tx.getModel(id)
          const model = nextVersion(runtime, input, old)
          if (input.revokeKey && old?.secretRef) tx.revoke(old.secretRef)
          tx.saveModel(model)
          if (input.apiKey && model.secretRef) {
            allocated = model.secretRef
            try { vault.put(allocated, JSON.stringify({ key: input.apiKey, binding: binding(model) })) }
            catch { throw failure(503, 'VAULT_UNAVAILABLE') }
          }
          return { status: creating ? 201 : 200, body: toPublicModel(model) }
        },
      })
    } catch (error) {
      // 凭据写入后的事务提交若失败，只补偿本次分配的随机引用。
      if (allocated) remove(allocated)
      throw error
    }
    const result = PublicModel.parse(reply.body)
    if (input.revokeKey && !creating) {
      // 先提交撤销记录，再删除系统凭据。删除失败也不能恢复旧任务的权限，同键重试可继续清理。
      const ref = journal.getModel(id, result.version - 1)?.secretRef
      if (ref && journal.isRevoked(ref)) remove(ref)
    }
    return result
  }

  async function create(meta: Meta, input: unknown) {
    return save(meta, undefined, parseInput(ModelInput, input))
  }

  async function update(meta: Meta, id: string, patch: unknown) {
    return save(meta, Id.parse(id), parseInput(ModelUpdate, patch))
  }

  async function executeProbe(request: WriteRequest, signal: AbortSignal): Promise<ProbeView> {
    const reservation = await journal.reserveProbe(request)
    if ('response' in reservation) return routes.probeModel.responses[200].parse(reservation.response)
    const { profile } = reservation
    let target: AuthorizedTarget | undefined
    let error: ApiError | undefined
    try { target = resolve(profile) } catch { error = unavailable(request.key, 'MODEL_AUTH') }
    if (target) {
      const result = await runtime.probe(target, signal)
      if (!result.ok) error = result.error
    }
    const state = !error ? 'ready'
      : ['MODEL_AUTH', 'MODEL_TOOLS_UNAVAILABLE'].includes(error.code) ? 'invalid' : profile.state
    const now = new Date().toISOString()
    const version = profile.version + 1
    const response = await journal.request(request, {
      authorize() {},
      check: tx => tx.getModel(profile.id)?.version,
      apply(tx) {
        tx.saveModel({ ...profile, state, version, lastCheckAt: now, updatedAt: now })
        return { status: 200, body: { state, version, lastCheckAt: now, ...(error && { error }) } }
      },
    })
    return routes.probeModel.responses[200].parse(response.body)
  }

  // 每个配置串行探测，同键合并。等待网络时释放写队列，结束时再次检查原始版本。
  async function probe(meta: Meta, id: string, signal: AbortSignal): Promise<ProbeView> {
    const { user, key, ifMatch } = meta
    const request: WriteRequest = { user, key, ifMatch, route: 'probeModel', params: { id: Id.parse(id) } }
    const scope = JSON.stringify([user, id, key])
    const current = running.get(scope)
    if (current) {
      if (current.ifMatch !== ifMatch) throw failure(409, 'IDEMPOTENCY_CONFLICT')
      return current.result
    }
    const start = () => executeProbe(request, signal)
    const result = queues.get(id)?.then(start, start) ?? start()
    queues.set(id, result)
    running.set(scope, { ifMatch, result })
    try { return await result } finally {
      running.delete(scope)
      if (queues.get(id) === result) queues.delete(id)
    }
  }

  async function* stream(id: string, version: number, context: Parameters<Runtime['stream']>[1],
    tools: Parameters<Runtime['stream']>[2], signal: AbortSignal, callId: Id = randomUUID()): AsyncGenerator<ModelEvent> {
    // 只在开始消费时解引用固定版本。调用方不能缓存凭据或用最新模型代替已绑定模型。
    const profile = Number.isSafeInteger(version) && version > 0 ? journal.getModel(id, version) : undefined
    let target: AuthorizedTarget | undefined
    if (profile?.state === 'ready') {
      try { target = resolve(profile) } catch { /* 统一映射鉴权错误，不传递系统错误原文。 */ }
    }
    if (!target) {
      yield { type: 'error', callId, error: unavailable(callId, profile?.state === 'ready' ? 'MODEL_AUTH' : 'MODEL_UNAVAILABLE'),
        usage: { totalCalls: 0, knownCalls: 0, input: null, output: null, cacheRead: null, cacheWrite: null } }
      return
    }
    yield* runtime.stream(target, context, tools, signal, callId)
  }

  // 保持密钥在模型层。文件和命令返回的文本在进入下次上下文、证据和事件前统一过滤。
  function redactor(agents: readonly AgentProfile[], strict = true) {
    const forms = new Set<string>()
    const seen = new Set<Id>()
    for (const agent of agents) {
      const profile = journal.getModel(agent.modelProfileId, agent.modelProfileVersion)
      if (!profile || profile.state !== 'ready') {
        if (strict) throw failure(422, 'MODEL_UNAVAILABLE')
        continue
      }
      if (profile.secretRef && !seen.has(profile.secretRef)) {
        seen.add(profile.secretRef)
        try {
          for (const value of credentialForms(resolve(profile).apiKey)) forms.add(value)
        } catch (error) {
          if (strict) throw error
        }
      }
    }
    const values = [...forms].sort((a, b) => b.length - a.length)
    const clean = (text: string) => {
      for (const value of values) text = text.replaceAll(value, '[已脱敏]')
      return text
    }
    return Object.assign(clean, {
      retain(safe: string) {
        let keep = 0
        for (const key of values) {
          for (let n = Math.min(safe.length, key.length - 1); n > keep; n--) {
            if (safe.endsWith(key.slice(0, n))) { keep = n; break }
          }
        }
        return keep
      },
    })
  }

  return { catalog: runtime.catalog, list, create, update, probe, stream, redactor }
}
