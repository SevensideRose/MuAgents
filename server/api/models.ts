import type { FastifyInstance, FastifyRequest } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import { Id } from '../../shared/base.ts'
import type { createProfiles } from '../models/profiles.ts'

export function writeMeta(request: FastifyRequest) {
  const key = Id.parse(request.headers['idempotency-key'])
  return { user: 'local', key, ifMatch: request.headers['if-match'] }
}

export function modelRoutes(app: FastifyInstance, service: ReturnType<typeof createProfiles>) {
  app.get(routes.catalog.path, async request => {
    const { provider } = routes.catalog.query.parse(request.query)
    return routes.catalog.responses[200].parse(service.catalog(provider))
  })
  app.get(routes.listModels.path, async request => {
    const { provider } = routes.listModels.query.parse(request.query)
    return routes.listModels.responses[200].parse(service.list(provider))
  })
  app.post(routes.createModel.path, async (request, reply) => {
    routes.createModel.query.parse(request.query)
    const result = await service.create(writeMeta(request), request.body)
    return reply.code(201).header('ETag', etag(result.version)).send(result)
  })
  app.patch(routes.updateModel.path, async (request, reply) => {
    routes.updateModel.query.parse(request.query)
    const { id } = routes.updateModel.params.parse(request.params)
    const result = await service.update(writeMeta(request), id!, request.body)
    return reply.header('ETag', etag(result.version)).send(result)
  })
  app.post(routes.probeModel.path, async (request, reply) => {
    routes.probeModel.query.parse(request.query)
    routes.probeModel.body.parse(request.body)
    const { id } = routes.probeModel.params.parse(request.params)
    const abort = new AbortController()
    const stop = () => abort.abort()
    reply.raw.once('close', stop)
    try {
      const result = await service.probe(writeMeta(request), id!, abort.signal)
      return reply.header('ETag', etag(result.version)).send(result)
    } finally {
      reply.raw.off('close', stop)
    }
  })
}
