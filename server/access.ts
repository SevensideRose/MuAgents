import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

function randomToken() {
  return randomBytes(32).toString('base64url')
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

// 每次刷新发放独立随机值，其他标签页持有的同会话令牌仍可用。
function csrf(key: Buffer, nonce = randomToken()) {
  return nonce + '.' + createHmac('sha256', key).update(nonce).digest('base64url')
}

// 入口和浏览器会话只属于当前进程，重启后自动失效。
export function createAccess(now: () => number) {
  const entries = new Map<string, number>()
  const sessions = new Map<string, Buffer>()

  function issue() {
    const time = now()
    for (const [key, deadline] of entries) {
      if (time >= deadline) entries.delete(key)
    }
    const token = randomToken()
    entries.set(digest(token).toString('hex'), time + 60_000)
    return token
  }

  function exchange(token: string) {
    const key = digest(token).toString('hex')
    const deadline = entries.get(key)
    entries.delete(key)
    if (!deadline || now() >= deadline) return
    const cookie = randomToken()
    const keyMaterial = randomBytes(32)
    sessions.set(digest(cookie).toString('hex'), keyMaterial)
    return { cookie, csrfToken: csrf(keyMaterial) }
  }

  function lookup(cookie?: string) {
    if (cookie) return sessions.get(digest(cookie).toString('hex'))
  }

  function refresh(cookie?: string) {
    const key = lookup(cookie)
    if (key) return csrf(key)
  }

  function authorized(key: Buffer, provided: unknown) {
    return typeof provided === 'string' && /^[\w-]{43}\.[\w-]{43}$/.test(provided) &&
      timingSafeEqual(digest(csrf(key, provided.slice(0, 43))), digest(provided))
  }

  return { issue, exchange, lookup, refresh, authorized }
}
