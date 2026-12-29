import type { FastifyInstance } from 'fastify'
import { routes } from '../../shared/http.ts'
import type { Journal } from '../storage/journal.ts'
import { scan } from '../workspace/scan.ts'
import { writeMeta } from './models.ts'

export function projectRoutes(app: FastifyInstance, journal: Journal, root: string) {
  const route = routes.inspectProject
  let tail = Promise.resolve()
  app.post(route.path, async request => {
    route.query.parse(request.query)
    const body = route.body.parse(request.body)
    const input = { ...writeMeta(request), route: 'inspectProject' as const, params: {}, body }
    const result = tail.then(async () => {
      const previous = journal.inspected(input)
      if (previous) return previous
      const inspection = await scan({ kind: 'inspect', path: body.path, root })
      const { excluded, ...project } = inspection
      const response = await journal.request(input, {
        authorize() {}, check: () => undefined,
        apply(tx) {
          tx.saveProject(project)
          return { status: 200, body: { ...project, excluded } }
        },
      })
      return response.body
    })
    tail = result.then(() => {}, () => {})
    return result
  })
}
