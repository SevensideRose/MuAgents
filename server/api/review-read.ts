import type { FastifyInstance } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import { readChange, readFile } from '../review/read.ts'
import type { Journal } from '../storage/journal.ts'

export function reviewReadRoutes(app: FastifyInstance, db: Journal, storage: string) {
  const { getChange, getFile } = routes
  app.get(getChange.path, async (request, reply) => {
    getChange.query.parse(request.query)
    const { sessionId, changeId } = getChange.params.parse(request.params)
    const change = readChange(db, storage, sessionId!, changeId!)
    return reply.header('ETag', etag(change.version)).send(change)
  })
  app.get(getFile.path, async request => {
    getFile.query.parse(request.query)
    const { sessionId, changeId, fileId } = getFile.params.parse(request.params)
    return readFile(db, storage, sessionId!, changeId!, fileId!)
  })
}
