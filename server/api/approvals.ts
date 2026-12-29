import type { FastifyInstance } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import type { NetworkService } from '../sandbox/network.ts'
import { writeMeta } from './models.ts'

export function approvalRoutes(app: FastifyInstance, service: NetworkService) {
  const route = routes.decideApproval
  app.post(route.path, async (request, reply) => {
    route.query.parse(request.query)
    const { sessionId, approvalId } = route.params.parse(request.params)
    const saved = await service.decide(writeMeta(request), sessionId!, approvalId!, request.body)
    return reply.header('ETag', etag(saved.version)).send(saved)
  })
}
