import type { FastifyInstance } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { writeMeta } from './models.ts'

export function runtimeRoutes(app: FastifyInstance, runtime: SandboxRuntime) {
  const { retryTask, endVerification } = routes
  app.post(retryTask.path, async (request, reply) => {
    retryTask.query.parse(request.query)
    const { sessionId, id } = retryTask.params.parse(request.params)
    const task = await runtime.retry(writeMeta(request), sessionId!, id!, request.body)
    return reply.header('ETag', etag(task.version)).send(task)
  })
  app.post(endVerification.path, async (request, reply) => {
    endVerification.query.parse(request.query)
    const { sessionId, id } = endVerification.params.parse(request.params)
    const task = await runtime.endVerification(writeMeta(request), sessionId!, id!, request.body)
    return reply.header('ETag', etag(task.version)).send(task)
  })
}
