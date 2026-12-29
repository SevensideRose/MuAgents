import type { FastifyInstance } from 'fastify'
import { CursorError, encodeEvent, readCursor } from '../../shared/events.ts'
import { eventStream } from '../../shared/http.ts'
import type { Journal } from '../storage/journal.ts'
import { failure } from '../storage/transaction.ts'

export function eventRoutes(app: FastifyInstance, journal: Journal) {
  const active = new Set<() => void>()
  let closing = false
  // onClose 在所有连接结束后才会运行，长连接必须在 preClose 主动结束。
  app.addHook('preClose', async () => {
    closing = true
    for (const stop of active) stop()
  })

  app.get(eventStream.path, { exposeHeadRoute: false }, (request, reply) => {
    if (closing) throw failure(503, 'STORAGE_UNAVAILABLE')
    const id = eventStream.params.parse(request.params).sessionId!
    const query = eventStream.query.parse(request.query)
    const last = request.headers['last-event-id']
    if (Array.isArray(last)) throw new CursorError()
    const socket = reply.raw
    let cursor = 0
    let high = 0
    let stopped = false
    let work: NodeJS.Immediate | undefined
    let heartbeat: NodeJS.Timeout | undefined

    // 只缓冲已提交的最高序号。客户端阻塞时不复制或排队事件正文，恢复后按序从 SQLite 读取。
    const unsubscribe = journal.subscribe(id, events => {
      for (const event of events) {
        if (event.sessionId === id) high = Math.max(high, event.seq)
      }
      schedule()
    })

    function stop() {
      if (stopped) return
      stopped = true
      unsubscribe()
      active.delete(stop)
      clearImmediate(work)
      clearInterval(heartbeat)
      socket.off('drain', schedule)
      if (!socket.destroyed) {
        if (socket.writableNeedDrain) socket.destroy()
        else socket.end()
      }
    }

    function schedule() {
      if (stopped || work || !socket.headersSent || socket.writableNeedDrain || cursor >= high) return
      work = setImmediate(() => {
        work = undefined
        if (socket.destroyed) return stop()
        if (socket.writableNeedDrain) return
        try {
          const batch = journal.replay(id, cursor, Math.min(high - cursor, 32))
          if (!batch.length) return stop()
          for (const event of batch) {
            if (event.sessionId !== id || event.seq !== cursor + 1) return stop()
            // write 返回 false 时该帧已接收，等待 drain 后从下一帧开始。
            const ready = socket.write(encodeEvent(event))
            cursor = event.seq
            if (!ready) return
          }
          schedule()
        } catch {
          // 响应头已发出，终止流让客户端从最后一条完整事件重连。
          stop()
        }
      })
    }

    try {
      const session = journal.get('session', id, id)
      if (!session) throw failure(404, 'NOT_FOUND')
      high = Math.max(high, session.lastSeq)
      cursor = readCursor(id, high, last !== undefined ? { lastEventId: last }
        : query.after !== undefined ? { after: query.after } : {})
    } catch (error) {
      unsubscribe()
      throw error
    }
    reply.hijack()
    active.add(stop)
    socket.once('close', stop)
    socket.once('error', stop)
    socket.on('drain', schedule)
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) socket.setHeader(name, value)
    }
    socket.setHeader('content-type', 'text/event-stream; charset=utf-8')
    socket.setHeader('cache-control', 'no-store, no-transform')
    socket.flushHeaders()
    heartbeat = setInterval(() => {
      if (!socket.writableNeedDrain) socket.write(': heartbeat\n\n')
    }, 15_000)
    heartbeat.unref()
    schedule()
  })
}
