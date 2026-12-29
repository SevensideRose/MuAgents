import type { FastifyInstance } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import type { budgets } from '../core/budget.ts'
import { writeMeta } from './models.ts'

export function budgetRoutes(app: FastifyInstance, service: ReturnType<typeof budgets>) {
  const { getBudget, changeBudget } = routes
  app.get(getBudget.path, async (request, reply) => {
    getBudget.query.parse(request.query)
    const { sessionId, id } = getBudget.params.parse(request.params)
    const view = service.view(sessionId!, id!)
    return reply.header('ETag', etag(view.budget.version)).send(view)
  })
  app.post(changeBudget.path, async (request, reply) => {
    changeBudget.query.parse(request.query)
    const { sessionId, id } = changeBudget.params.parse(request.params)
    const { status, budget } = await service.change(writeMeta(request), sessionId!, id!, request.body)
    return reply.code(status).header('ETag', etag(budget.version)).send(budget)
  })
}
