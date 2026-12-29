import type { FastifyInstance } from 'fastify'
import { etag, routes } from '../../shared/http.ts'
import { createSession, sessionSnapshot, turns, type Dispatch, type Redactor } from '../core/sessions.ts'
import { setTeam } from '../models/team.ts'
import type { Journal } from '../storage/journal.ts'
import { writeMeta } from './models.ts'
import { failure } from '../storage/transaction.ts'
import { Integration } from '../workspace/integrate.ts'
import { totalUsage } from '../core/progress.ts'
import type { lifecycle } from '../core/lifecycle.ts'

export function sessionRoutes(app: FastifyInstance, journal: Journal, root: string, dispatch: Dispatch,
  redactor: Redactor, cancel: ReturnType<typeof lifecycle>['cancel']) {
  const queue = turns(journal, root, dispatch, redactor)
  const integration = new Integration(journal, root)
  app.addHook('onClose', async () => queue.drain())
  app.post(routes.cancelTask.path, async (request, reply) => {
    routes.cancelTask.query.parse(request.query)
    const { sessionId, id } = routes.cancelTask.params.parse(request.params)
    const task = await cancel(writeMeta(request), sessionId!, id!, request.body)
    return reply.header('ETag', etag(task.version)).send(task)
  })
  app.post(routes.createSession.path, async (request, reply) => {
    routes.createSession.query.parse(request.query)
    const session = await createSession(journal, writeMeta(request), request.body)
    return reply.code(201).header('ETag', etag(session.version)).send(session)
  })
  app.get(routes.listSessions.path, async request => {
    routes.listSessions.query.parse(request.query)
    return journal.listSessions()
  })
  app.get(routes.getSession.path, async (request, reply) => {
    routes.getSession.query.parse(request.query)
    const { sessionId } = routes.getSession.params.parse(request.params)
    const view = sessionSnapshot(journal, sessionId!)
    return reply.header('ETag', etag(view.session.version)).send(view)
  })
  app.get(routes.getTask.path, async (request, reply) => {
    routes.getTask.query.parse(request.query)
    const { sessionId: sid, id } = routes.getTask.params.parse(request.params)
    const sessionId = sid!
    const detail = journal.read(() => {
      const task = journal.get('task', sessionId, id!)
      if (!task) throw failure(404, 'NOT_FOUND')
      const children = journal.records('task', sessionId).filter(c => c.parentId === task.id)
      return routes.getTask.responses[200].parse({
        task, children, tools: journal.toolSummaries(sessionId, task.id),
        outputs: journal.outputs(sessionId).filter(o => o.taskId === task.id),
        usage: totalUsage([task, ...children].map(t => t.usage)), reductions: task.reductions,
        diff: integration.diff(sessionId, task.id), excluded: journal.baseline(sessionId, task.rootId)?.excluded ?? [],
        evidenceIds: journal.evidenceIds(sessionId, task.id),
      })
    })
    return reply.header('ETag', etag(detail.task.version)).send(detail)
  })
  app.get(routes.getEvidence.path, async request => {
    routes.getEvidence.query.parse(request.query)
    const { sessionId, id } = routes.getEvidence.params.parse(request.params)
    const item = journal.evidence(sessionId!, id!)
    if (!item) throw failure(404, 'NOT_FOUND')
    return item
  })
  app.get(routes.getApproval.path, async (request, reply) => {
    routes.getApproval.query.parse(request.query)
    const { sessionId, approvalId } = routes.getApproval.params.parse(request.params)
    const item = journal.get('approval', sessionId!, approvalId!)
    if (!item) throw failure(404, 'NOT_FOUND')
    return reply.header('ETag', etag(item.version)).send(item)
  })
  app.put(routes.setTeam.path, async (request, reply) => {
    routes.setTeam.query.parse(request.query)
    const { sessionId } = routes.setTeam.params.parse(request.params)
    const session = await setTeam(journal, writeMeta(request), sessionId!, request.body)
    return reply.header('ETag', etag(session.version)).send(session)
  })
  app.post(routes.sendMessage.path, async (request, reply) => {
    routes.sendMessage.query.parse(request.query)
    const { sessionId } = routes.sendMessage.params.parse(request.params)
    const result = await queue.send(writeMeta(request), sessionId!, request.body)
    return reply.code(202).send(result)
  })
}
