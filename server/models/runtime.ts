import { createHash, randomUUID } from 'node:crypto'
import {
  isContextOverflow, type AssistantMessage, type AssistantMessageEvent, type Context, type Models, type Tool, type ToolCall,
} from '@earendil-works/pi-ai'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { ApiError, Id } from '../../shared/base.ts'
import { ModelProfile, type Usage } from '../../shared/domain.ts'
import type { CallActivity } from '../../shared/events.ts'
import { CatalogItem } from '../../shared/http.ts'
import { ToolName } from '../../shared/tools.ts'
import { validateEndpoint, type AuthorizedTarget } from './target.ts'
import { connect, isolatedAuth, supported } from './transport.ts'

export type ModelEvent = { callId: Id } & (
  | ({ type: 'phase' } & CallActivity)
  | { type: 'text', text: string }
  | { type: 'tool', toolCallId: string, name: string, args: ToolCall['arguments'] }
  | { type: 'end', reason: 'stop' | 'toolUse' | 'length', usage: Usage }
  | { type: 'error', error: ApiError, usage: Usage }
)
export type ProbeResult = { ok: true, usage: Usage } | { ok: false, error: ApiError, usage: Usage }

const errors = {
  MODEL_AUTH: '无法使用已绑定凭据，请重新配置',
  MODEL_TOOLS_UNAVAILABLE: '未收到完整有效的工具请求，请检查模型工具调用能力',
  MODEL_UNAVAILABLE: '模型配置或服务不可用，请检查模型、接口和认证方式',
  MODEL_CANCELLED: '模型请求已取消',
  MODEL_TIMEOUT: '模型请求超时',
  MODEL_INTERRUPTED: '模型响应中断，未执行工具',
  MODEL_REDIRECT: '模型服务返回重定向，请直接配置实际接收地址',
  CONTEXT_LIMIT: '模型输入超出上下文窗口',
}
type Code = keyof typeof errors

function failure(requestId: Id, code: Code): ApiError {
  return { requestId, code, message: errors[code], retryable: ['MODEL_UNAVAILABLE', 'MODEL_TIMEOUT'].includes(code) }
}

function errorCode(signal: AbortSignal, status?: number, message?: AssistantMessage): Code {
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'MODEL_TIMEOUT' : 'MODEL_CANCELLED'
  if (status === 401 || status === 403) return 'MODEL_AUTH'
  if (status && status >= 300 && status < 400) return 'MODEL_REDIRECT'
  if (status === 408 || status === 504) return 'MODEL_TIMEOUT'
  if (message && isContextOverflow(message)) return 'CONTEXT_LIMIT'
  if (status && status >= 400) return 'MODEL_UNAVAILABLE'
  return message ? 'MODEL_INTERRUPTED' : 'MODEL_UNAVAILABLE'
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

// pi-ai 将缺报维度归零。仅记录原始事件中出现过的计数字段，实际 Token 换算仍采用 pi-ai。
function usageTracker() {
  const seen = new Set<string>()
  function observe(data: unknown) {
    const event = fields(data)
    const first = Array.isArray(event.choices) ? fields(event.choices[0]) : {}
    const usage = fields(event.usage ?? fields(event.response).usage ?? fields(event.message).usage ??
      event.usageMetadata ?? first.usage)
    const details = fields(usage.prompt_tokens_details ?? usage.input_tokens_details ?? usage.prompt_token_details)
    function mark(key: string, ...values: unknown[]) {
      if (values.some(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) seen.add(key)
    }
    mark('input', usage.input, usage.prompt_tokens, usage.input_tokens, usage.promptTokenCount)
    mark('output', usage.output, usage.completion_tokens, usage.output_tokens, usage.candidatesTokenCount)
    mark('cacheRead', usage.cacheRead, usage.cache_read_input_tokens, usage.cachedContentTokenCount,
      details.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens, usage.num_cached_tokens)
    mark('cacheWrite', usage.cacheWrite, usage.cache_creation_input_tokens, details.cache_write_tokens)
  }

  const usage: Usage = { input: null, output: null, cacheRead: null, cacheWrite: null, totalCalls: 0, knownCalls: 0 }
  function update(message: AssistantMessage) {
    for (const key of ['input','output','cacheRead','cacheWrite'] as const) {
      const n = message.usage?.[key]
      if (Number.isSafeInteger(n) && (n > 0 || (n === 0 && seen.has(key)))) {
        usage[key] = n
        usage.knownCalls = 1
      }
    }
  }
  return { usage, observe, update }
}

const quote = (value: string) => JSON.stringify(value).slice(1, -1)

// 目标与历史是 JSON 字符串，引用的证据还会再编码一次。先处理较长的已转义形式。
export function credentialForms(key: string | null) {
  return key ? [...new Set([quote(quote(key)), quote(key), key])] : []
}

function clean(text: string, forms: readonly string[]) {
  for (const value of forms) text = text.replaceAll(value, '[已脱敏]')
  return text
}

function containsCredential(value: unknown, forms: readonly string[]) {
  if (!forms.length) return false
  const json = JSON.stringify(value)
  return forms.some(secret => json.includes(quote(secret)))
}

// 暂留可能构成密钥前缀的尾部，避免相邻文本增量拼成明文。
function publicText(forms: readonly string[]) {
  let tail = ''
  return (delta: string, done: boolean) => {
    const safe = clean(tail + delta, forms)
    let retained = 0
    if (!done) for (const key of forms) {
      let n = Math.min(key.length - 1, safe.length)
      while (n > retained && !safe.endsWith(key.slice(0, n))) n--
      retained = Math.max(retained, n)
    }
    tail = safe.slice(safe.length - retained)
    return safe.slice(0, safe.length - retained)
  }
}

function phaseOf(event: AssistantMessageEvent, forms: readonly string[]): Omit<CallActivity, 'callId'> | undefined {
  switch (event.type) {
    case 'thinking_start': case 'thinking_delta':
      return { phase: 'thinking', toolName: null }
    case 'text_start': case 'text_delta':
      return { phase: 'responding', toolName: null }
    case 'toolcall_start': case 'toolcall_delta': {
      const block = event.partial.content[event.contentIndex]
      const name = block?.type === 'toolCall' ? ToolName.safeParse(block.name).data : null
      return { phase: 'calling_tool', toolName: name && !containsCredential(name, forms) ? name : null }
    }
  }
}

function incomplete(tool: ToolCall) {
  return !tool.id || !tool.name || tool.argumentsError !== undefined ||
    !tool.arguments || typeof tool.arguments !== 'object' || Array.isArray(tool.arguments)
}

// 只在这次调用的副本中处理展示文本。
function requestContext(context: Omit<Context, 'tools'>, tools: readonly Tool[], forms: readonly string[]) {
  const copy = structuredClone({ ...context, tools: [...tools] })
  if (!forms.length) return copy
  if (copy.systemPrompt) copy.systemPrompt = clean(copy.systemPrompt, forms)
  for (const message of copy.messages) {
    if (typeof message.content === 'string') message.content = clean(message.content, forms)
    else {
      for (const part of message.content) if (part.type === 'text') part.text = clean(part.text, forms)
      if (message.content.length > 1) {
        const combined = message.content.map(p => p.type === 'text' ? p.text : '').join('')
        if (forms.some(secret => combined.includes(secret))) return
      }
    }
  }
  // 历史工具参数、配对标识、定义和协议元数据均不可自动重写，命中时整次调用在本地失败。
  if (containsCredential(copy, forms)) return
  return copy
}

const probeTool: Tool = {
  name: 'connectivity_check', description: '检查工具请求格式，不会执行任何操作。',
  parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
}

// 可选的受控 Chat Completions 联调范围，仅由本机启动代码传入，不进入模型配置或 HTTP 接口。
interface ChatLimits {
  requests: ReadonlyMap<Id, number>
  maxTokens: number
  receipt?: (item: { callId: Id; profileId: Id; status: number; requestHash: string | null }) => void
}

export function createRuntime(collection: Models = builtinModels({ authContext: isolatedAuth }), limits?: ChatLimits) {
  const remaining = new Map(limits?.requests)
  const ceiling = limits?.maxTokens ?? Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(ceiling) || ceiling <= 0 ||
      [...remaining.values()].some(n => !Number.isSafeInteger(n) || n < 0)) throw new RangeError('无效的调用限额')
  function catalog(provider?: string): CatalogItem[] {
    const entries: CatalogItem[] = []
    for (const model of collection.getModels(provider)) {
      if (!supported(model) || !collection.getProvider(model.provider)?.auth.apiKey) continue
      const { provider, baseUrl, name, id: modelId, contextWindow, maxTokens: maxOutput } = model
      try {
        validateEndpoint({ auth: 'key', kind: 'builtin', baseUrl })
      } catch { continue }
      const parsed = CatalogItem.safeParse({ provider, baseUrl, name, modelId, contextWindow, maxOutput })
      if (parsed.success) entries.push(parsed.data)
    }
    return entries
  }

  async function* invoke(
    target: AuthorizedTarget, context: Omit<Context, 'tools'>, tools: readonly Tool[],
    caller: AbortSignal, callId: Id, probing: boolean,
  ): AsyncGenerator<ModelEvent> {
    const tracker = usageTracker()
    const { usage } = tracker
    const error = (code: Code, recoverable = true): ModelEvent => {
      const detail = failure(callId, code)
      if (code === 'MODEL_INTERRUPTED') detail.retryable = !probing && recoverable
      return { type: 'error', callId, error: detail, usage }
    }
    const controller = new AbortController()
    const timeoutMs = probing ? 30_000 : 600_000
    const signal = AbortSignal.any([caller, controller.signal, AbortSignal.timeout(timeoutMs)])
    let connection: ReturnType<typeof connect>
    try {
      signal.throwIfAborted()
      const { apiKey } = target
      const profile = ModelProfile.parse(target.profile)
      validateEndpoint(profile)
      if (profile.state === 'disabled' || (!probing && profile.state !== 'ready')) {
        yield error('MODEL_UNAVAILABLE')
        return
      }
      if (profile.auth === 'key' ? (!profile.secretRef || !apiKey?.trim()) : apiKey !== null) {
        yield error('MODEL_AUTH')
        return
      }
      const forms = credentialForms(apiKey)
      const request = requestContext(context, tools, forms)
      if (!request) {
        yield error('MODEL_AUTH')
        return
      }
      connection = connect(collection, { profile, apiKey }, signal)
      if (!connection) {
        yield error('MODEL_UNAVAILABLE')
        return
      }
      const redact = publicText(forms)
      const { models, model, options } = connection
      const maxTokens = Math.min(probing ? 128 : profile.maxOutput, ceiling, profile.maxOutput)
      if (limits) {
        const left = remaining.get(profile.id) ?? 0
        if (model.api !== 'openai-completions' || left <= 0) {
          yield error('MODEL_UNAVAILABLE')
          return
        }
        // 探测和失败都消耗一个名额。同一轮的并发调用在第一次异步等待前占位。
        remaining.set(profile.id, left - 1)
      }
      const events = models.stream(model, request, {
        ...options, timeoutMs, maxTokens,
        ...(limits && {
          onPayload(payload: unknown) {
            options.onPayload(payload)
            // 该兼容服务单独计算推理额度。联调关闭推理，避免在输出上限之外产生推理用量。
            const disableThinking = new URL(profile.baseUrl).origin === 'https://api.siliconflow.cn'
            return disableThinking ? { ...fields(payload), enable_thinking: false } : payload
          },
          onResponse({ status, headers }) {
            const request = headers['x-request-id'] ?? headers['request-id']
            limits.receipt?.({ callId, profileId: profile.id, status,
              requestHash: request ? createHash('sha256').update(request).digest('hex').slice(0, 12) : null })
          },
        }),
        onProviderStreamEvent: tracker.observe,
      })
      usage.totalCalls = 1
      let previous: ReturnType<typeof phaseOf>
      for await (const event of events) {
        const message = event.type === 'done' ? event.message : event.type === 'error' ? event.error : event.partial
        tracker.update(message)
        if (signal.aborted) {
          yield error(errorCode(signal))
          return
        }
        const phase = probing ? undefined : phaseOf(event, forms)
        if (phase && (phase.phase !== previous?.phase || phase.toolName !== previous.toolName)) {
          previous = phase
          yield { type: 'phase', callId, ...phase }
          signal.throwIfAborted()
        }
        if (event.type === 'text_delta') {
          const text = redact(event.delta, false)
          if (text) yield { type: 'text', callId, text }
          continue
        }
        if (event.type !== 'done' && event.type !== 'error') continue
        const tail = redact('', true)
        if (tail) yield { type: 'text', callId, text: tail }
        signal.throwIfAborted()
        const calls = message.content.filter(block => block.type === 'toolCall')
        // 回显优先于流中断和参数错误，整批禁止重试。
        if (calls.some(tool => containsCredential([tool.id, tool.name, tool.arguments, tool.argumentsError], forms))) {
          yield error(probing ? 'MODEL_TOOLS_UNAVAILABLE' : 'MODEL_INTERRUPTED', false)
          return
        }
        if (event.type === 'error') {
          yield error(errorCode(signal, connection.status(), message))
          return
        }
        if (isContextOverflow(message, model.contextWindow)) {
          yield error('CONTEXT_LIMIT')
          return
        }
        // 只使用正常终止后的全量工具列表。任何一条参数不完整都不能下发部分结果。
        if (event.reason === 'deferred' || (event.reason === 'length' && calls.length > 0) ||
            (event.reason === 'toolUse' && calls.length === 0) || calls.some(incomplete)) {
          yield error(probing ? 'MODEL_TOOLS_UNAVAILABLE' : 'MODEL_INTERRUPTED')
          return
        }
        for (const tool of calls) {
          signal.throwIfAborted()
          yield { type: 'tool', callId, toolCallId: tool.id, name: tool.name, args: tool.arguments }
        }
        signal.throwIfAborted()
        yield { type: 'end', callId, reason: event.reason, usage }
        return
      }
      yield error('MODEL_INTERRUPTED')
    } catch {
      yield error(errorCode(signal, connection?.status()))
    } finally {
      controller.abort()
    }
  }

  function stream(target: AuthorizedTarget, context: Omit<Context, 'tools'>, tools: readonly Tool[],
    signal: AbortSignal, callId: Id = randomUUID()) {
    return invoke(target, context, tools, signal, callId, false)
  }

  async function probe(target: AuthorizedTarget, signal: AbortSignal): Promise<ProbeResult> {
    const callId = randomUUID()
    const context: Context = { messages: [{ role: 'user', timestamp: Date.now(),
      content: '请只调用一次 connectivity_check 工具，参数为 {"ok":true}。' }] }
    let count = 0
    let valid = false
    for await (const event of invoke(target, context, [probeTool], signal, callId, true)) {
      if (event.type === 'tool') {
        count++
        valid = event.name === probeTool.name && event.args.ok === true && Object.keys(event.args).length === 1
      }
      if (event.type === 'error') return { ok: false, usage: event.usage, error: event.error }
      if (event.type === 'end') {
        if (valid && count === 1) return { ok: true, usage: event.usage }
        return { ok: false, usage: event.usage, error: failure(callId, 'MODEL_TOOLS_UNAVAILABLE') }
      }
    }
    return { ok: false, usage: usageTracker().usage, error: failure(callId, 'MODEL_INTERRUPTED') }
  }

  return { catalog, probe, stream }
}
