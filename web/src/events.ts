import type { Id } from '../../shared/base.ts'
import { CursorError, decodeEvent, eventCursor, type AgentEvent } from '../../shared/events.ts'
import { eventStream } from '../../shared/http.ts'

type Send = (path: string, init: RequestInit) => Promise<Response>

// 仅解析服务端约定的单行 JSON。连接断开时丢弃没有以空行结束的残帧。
async function* readEvents(sessionId: Id, body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) return
      let chunk: string
      try { chunk = decoder.decode(result.value, { stream: true }) }
      catch { throw new CursorError() }
      const frames = (pending + chunk).split(/\r?\n\r?\n/u)
      pending = frames.pop()!
      for (const raw of frames) {
        if (!raw || raw.startsWith(':')) continue
        const fields = /^id: ([^\r\n]+)\r?\nevent: ([^\r\n]+)\r?\ndata: ([^\r\n]+)$/u.exec(raw)
        if (!fields) throw new CursorError()
        yield decodeEvent(sessionId, { lastEventId: fields[1]!, type: fields[2]!, data: fields[3]! })
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, delay)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

// 只产生按序的新事件。CursorError 要求调用方重取 GET S，其他 HTTP 错误交给页面处理。
// fetch 允许检查 401/409，并在收到乱序帧时按照实际已消费位置恢复。
export async function* sessionEvents(sessionId: Id, lastSeq: number, signal: AbortSignal,
  send: Send = fetch, online?: (value: boolean) => void): AsyncGenerator<AgentEvent, void> {
  const after = eventCursor(sessionId, lastSeq)
  const path = eventStream.path.replace(':sessionId', sessionId) + '?after=' + encodeURIComponent(after)
  let reconnect = false
  let gap: number | undefined
  let delay = 500
  while (!signal.aborted) {
    const headers = new Headers({ accept: 'text/event-stream' })
    if (reconnect) headers.set('Last-Event-ID', eventCursor(sessionId, lastSeq))
    reconnect = true
    let missing = false
    try {
      const response = await send(path, {
        method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal, headers,
      })
      if (response.status !== 200 || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(
        response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 409 || response.ok) throw new CursorError()
        throw Object.assign(new Error('无法订阅会话事件'), { status: response.status })
      }
      if (signal.aborted) {
        await response.body.cancel().catch(() => {})
        return
      }
      online?.(true)
      for await (const event of readEvents(sessionId, response.body)) {
        if (signal.aborted) return
        if (event.seq <= lastSeq) continue
        if (event.seq !== lastSeq + 1) {
          if (gap === lastSeq) throw new CursorError()
          gap = lastSeq
          missing = true
          break
        }
        lastSeq = event.seq
        delay = 500
        yield event
      }
    } catch (error) {
      if (signal.aborted) return
      if (!(error instanceof TypeError)) throw error
    }
    if (signal.aborted) return
    online?.(false)
    if (!missing) {
      await waitForRetry(delay, signal)
      delay = Math.min(10_000, delay * 2)
    }
  }
}
