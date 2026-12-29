import type { ModelProfile } from '../../shared/domain.ts'

export interface AuthorizedTarget {
  readonly profile: Readonly<ModelProfile>
  readonly apiKey: string | null
}

type Endpoint = Pick<ModelProfile, 'auth' | 'kind' | 'baseUrl'>

function invalid(): never {
  throw Object.assign(new Error('请检查模型服务地址和认证方式'), { code: 'INVALID_ENDPOINT' })
}

export function validateEndpoint({ auth, kind, baseUrl }: Endpoint): void {
  // URL 会把 127.1、十六进制 IPv4 和压缩前的 IPv6 规范化，必须先保留原始主机。
  const raw = /^https?:\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(baseUrl)
  if (!raw || /[\s\\\x00-\x1f\x7f]/.test(baseUrl) || raw[1]!.includes('@')) invalid()
  const authority = /^(\[[^\]]+\]|[^:]+)(?::[0-9]+)?$/.exec(raw[1]!)
  const url = URL.parse(baseUrl)
  if (!authority || !url || url.username || url.password || url.port === '0') invalid()
  const path = raw[2] ?? '/'
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c|00)/i.test(path)) invalid()
  if (url.protocol === 'https:' && auth === 'key') return
  const host = authority[1]
  if (kind !== 'openai-compatible' || (host !== '127.0.0.1' && host !== '[::1]') ||
      host !== url.hostname) invalid()
}
