import type { Id } from '../../shared/base.ts'
import { Budget, budgetAt, type Task } from '../../shared/domain.ts'
import { BudgetView, routes } from '../../shared/http.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'
import { saveBudget } from './reservation.ts'

type Meta = Pick<WriteRequest, 'key' | 'ifMatch' | 'user'>
type Closing = { begin(tx: Transaction, task: Task): Task, drain(sid: Id, id: Id): void }

export function budgets(db: Journal, closing: Closing) {
  function view(sessionId: Id, id: Id) {
    const session = db.get('session', sessionId, sessionId)
    const root = db.get('task', sessionId, id)
    if (!root?.budget || root.rootId !== id || !session) throw failure(404, 'NOT_FOUND')
    const { budget, state } = root
    const actions: BudgetView['actions'] = []
    if (session.activeRootId === id && (session.state === 'active' || session.state === 'reviewing') &&
        state !== 'cancelling' && budget.mode === 'open') {
      actions.push('add')
      if (!budget.regularRemaining && (state === 'waiting_budget' || state === 'waiting_children' &&
          db.records('task', sessionId).some(c => c.parentId === id && c.state === 'waiting_budget')))
        actions.push('finish')
    }
    return BudgetView.parse({ budget, actions })
  }

  async function change(meta: Meta, sessionId: Id, id: Id, raw: unknown) {
    const body = routes.changeBudget.body.parse(raw)
    let start = false
    const response = await db.request({ ...meta, route: 'changeBudget', params: { sessionId, id }, body }, {
      authorize(reader) {
        if (reader.get('task', sessionId, id)?.rootId !== id) throw failure(404, 'NOT_FOUND')
      },
      check: reader => reader.get('task', sessionId, id)?.budget?.version,
      apply(tx) {
        const { budget: prior, actions } = view(sessionId, id)
        if (!actions.includes(body.action)) throw failure(409, 'TASK_STALE')
        const root = tx.get('task', sessionId, id)!
        start = body.action === 'finish'
        const next = budgetAt(prior.used, prior.limit + (start ? 0 : 16), prior.version + 1, start ? 'closing' : 'open')
        saveBudget(tx, start ? closing.begin(tx, root) : root, next)
        return { status: start ? 202 : 200, body: next }
      },
    })
    if (start) closing.drain(sessionId, id)
    return { status: response.status, budget: Budget.parse(response.body) }
  }
  return { view, change }
}
