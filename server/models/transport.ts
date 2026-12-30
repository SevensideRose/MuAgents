import { randomUUID } from 'node:crypto'
import { createModels, createProvider, type Model, type Models, type ProviderStreams } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy'
import { mistralConversationsApi } from '@earendil-works/pi-ai/api/mistral-conversations.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { piMessagesApi } from '@earendil-works/pi-ai/api/pi-messages.lazy'
import type { AuthorizedTarget } from './target.ts'

export const isolatedAuth = { env: async () => undefined, fileExists: async () => false }

// 只接入已核对支持自定义 fetch 的 HTTP 流式协议。动态端点和隐式凭据不进入目录。
const protocols = new Map<string, () => ProviderStreams>([
  ['openai-completions', openAICompletionsApi],
  ['openai-responses', openAIResponsesApi],
  ['anthropic-messages', anthropicMessagesApi],
  ['google-generative-ai', googleGenerativeAIApi],
  ['mistral-conversations', mistralConversationsApi],
  ['pi-messages', piMessagesApi],
])

export function supported(model: Model<string>) {
  return !/[{}]/u.test(model.baseUrl) && (protocols.has(model.api) || model.api === 'faux')
}

function compatible({ profile }: AuthorizedTarget): Model<'openai-completions'> {
  return {
    id: profile.modelId, name: profile.name, provider: profile.provider, api: 'openai-completions',
    baseUrl: profile.baseUrl, input: ['text'], reasoning: false, contextWindow: profile.contextWindow,
    maxTokens: profile.maxOutput, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsFinishReason: true, supportsStore: false,
      ...(new URL(profile.baseUrl).hostname !== 'api.openai.com' && { maxTokensField: 'max_tokens' }),
    },
  }
}

function allowedUrl(model: Model<string>, url: string) {
  const base = new URL(model.baseUrl).href.replace(/\/+$/u, '')
  switch (model.api) {
    case 'openai-completions': return url === base + '/chat/completions'
    case 'openai-responses': return url === base + '/responses'
    case 'mistral-conversations': return url === base + '/v1/chat/completions'
    case 'pi-messages': return url === base + '/messages'
    case 'anthropic-messages': return url === base + '/v1/messages' || url === base + '/v1/messages?beta=true'
    case 'google-generative-ai': return url === base + '/models/' + model.id + ':streamGenerateContent?alt=sse'
    default: return false
  }
}

export function connect(collection: Models, target: AuthorizedTarget, signal: AbortSignal) {
  const { profile, apiKey } = target
  const model = profile.kind === 'openai-compatible'
    ? compatible(target) : collection.getModel(profile.provider, profile.modelId)
  if (!model || !supported(model) || model.baseUrl !== profile.baseUrl ||
      model.contextWindow !== profile.contextWindow || model.maxTokens !== profile.maxOutput) return
  const api = model.api === 'faux' ? collection.getProvider(model.provider) : protocols.get(model.api)?.()
  if (!api) return
  if ((model.api.startsWith('openai-') && process.env.OPENAI_LOG) ||
      (model.api === 'anthropic-messages' && process.env.ANTHROPIC_LOG)) return

  // 目录只用于查找模型。每次重新建立独立实例，禁止提供商在共享凭据库或环境中自动发现密钥。
  const models = createModels({ authContext: isolatedAuth })
  models.setProvider(createProvider({
    id: model.provider, models: [model], api,
    auth: { apiKey: { name: 'MuAgents', resolve: async () => ({ auth: {} }) } },
  }))
  let status: number | undefined
  let sent = false
  let anthropicBeta = ''
  function onPayload(payload: unknown) {
    // SDK 会把 ANTHROPIC_CUSTOM_HEADERS 混入请求。只保留 pi-ai 在组装请求时声明的协议特性。
    if (model?.api === 'anthropic-messages' && payload && typeof payload === 'object' && 'betas' in payload &&
        Array.isArray(payload.betas)) anthropicBeta = payload.betas.join(',')
  }
  const guardedFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    if (sent || request.method !== 'POST' || !allowedUrl(model, request.url))
      throw new Error('模型目标未获准或调用已发送')
    const headers = new Headers({ accept: 'text/event-stream', 'content-type': 'application/json' })
    if (model.api === 'anthropic-messages') {
      headers.set('anthropic-version', '2023-06-01')
      if (anthropicBeta) headers.set('anthropic-beta', anthropicBeta)
    }
    if (apiKey !== null) {
      if (model.api === 'anthropic-messages' && model.provider !== 'github-copilot') headers.set('x-api-key', apiKey)
      else if (model.api === 'google-generative-ai') headers.set('x-goog-api-key', apiKey)
      else headers.set('authorization', 'Bearer ' + apiKey)
    }
    const requestSignal = AbortSignal.any([signal, request.signal])
    requestSignal.throwIfAborted()
    sent = true
    const response = await fetch(request, {
      headers, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal: requestSignal,
    })
    status = response.status
    if (status >= 300 && status < 400) {
      await response.body?.cancel()
      throw new Error('禁止模型请求重定向')
    }
    return response
  }
  return {
    models, model, status: () => status,
    options: {
      signal, fetch: guardedFetch, onPayload, maxRetries: 0, transport: 'sse' as const, cacheRetention: 'none' as const,
      // SDK 要求非空值，避免触发自动认证。占位符不会出站，密钥只在校验目标后注入。
      apiKey: 'sk-' + randomUUID(),
    },
  }
}
