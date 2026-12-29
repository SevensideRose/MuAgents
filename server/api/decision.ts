import type { FastifyInstance } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import type { reviews } from '../review/decision.ts'
import { writeMeta } from './models.ts'

export function decisionRoutes(app: FastifyInstance, service: ReturnType<typeof reviews>) {
  const { decideChange, resolveRecovery } = routes
  app.addHook('onClose',service.drain)
  app.post(decideChange.path,async (request,reply) => {
    decideChange.query.parse(request.query)
    const { sessionId, changeId } = decideChange.params.parse(request.params)
    const result = await service.decide(writeMeta(request),sessionId!,changeId!,request.body)
    return reply.code(result.status).send(result.body)
  })
  app.post(resolveRecovery.path,async (request,reply) => {
    resolveRecovery.query.parse(request.query)
    const { sessionId, changeId } = resolveRecovery.params.parse(request.params)
    const result = await service.resolve(writeMeta(request),sessionId!,changeId!,request.body)
    return reply.header('ETag',etag(result.version)).send(result)
  })
}
