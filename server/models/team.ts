import { randomUUID } from 'node:crypto'
import { Id } from '../../shared/base.ts'
import { AgentProfile, Session } from '../../shared/domain.ts'
import { TeamInput, type AgentInput, type SessionSnapshot } from '../../shared/http.ts'
import { memberTools, ToolName } from '../../shared/tools.ts'
import type { Journal, WriteRequest } from '../storage/journal.ts'
import { failure, type Transaction } from '../storage/transaction.ts'

type Meta = Pick<WriteRequest, 'user' | 'key' | 'ifMatch'>
type Team = SessionSnapshot['team']

// 运行期间允许编辑下一轮团队，已开始的任务始终绑定发起轮次的主 Agent。
export function mainForVersion(db: Journal, session: Session, version: number) {
  return session.teamVersion === version ? session.mainId : db.getTeam(session.id, version)?.main.id
}

type Binding = Pick<AgentProfile, 'modelProfileId' | 'modelProfileVersion'>
type NewSession = Pick<Session, 'id' | 'title' | 'projectId'> & { imageRef?: string | null; team: TeamInput }
const memberAllowed = new Set<ToolName>(memberTools)

// 新轮不能自动替换团队选定的模型版本。已启动的轮次直接按 teamVersion 回读原快照。
function requireReady(tx: Transaction, binding: Binding) {
  const model = tx.getModel(binding.modelProfileId)
  if (!model || model.version !== binding.modelProfileVersion || model.state !== 'ready' ||
      (model.secretRef && tx.isRevoked(model.secretRef))) throw failure(422, 'MODEL_UNAVAILABLE')
}

export function teamForTurn(tx: Transaction, sessionId: Id): Team {
  const session = tx.get('session', sessionId, sessionId)
  if (!session) throw failure(404, 'NOT_FOUND')
  const team = tx.getTeam(sessionId, session.teamVersion)
  if (!team || team.main.id !== session.mainId || team.members.length !== session.memberIds.length ||
      team.members.some((agent, i) => agent.id !== session.memberIds[i])) throw failure(503, 'STORAGE_UNAVAILABLE')
  for (const agent of [team.main, ...team.members]) requireReady(tx, agent)
  return team
}

function assemble(tx: Transaction, input: TeamInput, previous: Team | undefined,
  now: string, allowed: readonly ToolName[]) {
  const available = new Map(previous ? [previous.main, ...previous.members].map(a => [a.id, a]) : [])
  function bind(agent: AgentInput, kind: AgentProfile['kind']) {
    const old = agent.id ? available.get(agent.id) : undefined
    if (agent.id && !old) throw failure(404, 'NOT_FOUND')
    if (old) available.delete(old.id)
    requireReady(tx, agent)
    const tools = [...new Set(agent.tools)].filter(name =>
      allowed.includes(name) && (kind === 'main' || memberAllowed.has(name)))
    return AgentProfile.parse({
      ...agent, id: old?.id ?? randomUUID(), createdAt: old?.createdAt ?? now, updatedAt: now,
      version: (old?.version ?? 0) + 1, kind, tools, state: 'active',
      role: agent.role?.trim() ? agent.role : null,
      instructions: agent.instructions?.trim() ? agent.instructions : null,
    })
  }
  const main = bind(input.main, 'main')
  const members = input.members.map(a => bind(a, 'member'))
  const retired = [...available.values()].map(agent => ({
    ...agent, state: 'retired' as const, version: agent.version + 1, updatedAt: now,
  }))
  return { mainId: main.id, memberIds: members.map(a => a.id), agents: [main, ...members, ...retired] }
}

function persist(tx: Transaction, session: Session, agents: AgentProfile[]) {
  tx.save('session', session)
  tx.saveTeam(session, agents)
  const event = tx.emit(session.id, {
    rootId: session.activeRootId, taskId: null, agentId: null, type: 'session.changed',
    payload: { state: session.state, version: session.version, activeRootId: session.activeRootId },
  })
  return { ...session, lastSeq: event.seq }
}

// 创建时由会话服务在同一写事务中确认项目身份并分配会话 ID。
export function createSessionWithTeam(tx: Transaction, input: NewSession, allowed: readonly ToolName[] = ToolName.options) {
  const parsed = TeamInput.safeParse(input.team)
  if (!parsed.success || [parsed.data.main, ...parsed.data.members].some(a => a.id !== undefined))
    throw failure(400, 'INVALID_INPUT')
  const now = new Date().toISOString()
  const { mainId, memberIds, agents } = assemble(tx, parsed.data, undefined, now, allowed)
  const session = Session.parse({
    id: input.id, title: input.title, projectId: input.projectId, imageRef: input.imageRef ?? null,
    version: 1, createdAt: now, updatedAt: now, mainId, memberIds, teamVersion: 1,
    state: 'idle', activeRootId: null, lastSeq: 0, lastMessageAt: null,
  })
  return persist(tx, session, agents)
}

export async function setTeam(journal: Journal, meta: Meta, sessionId: Id, input: unknown,
  allowed: readonly ToolName[] = ToolName.options): Promise<Session> {
  const parsed = TeamInput.safeParse(input)
  if (!parsed.success || !Id.safeParse(sessionId).success) throw failure(400, 'INVALID_INPUT')
  const result = await journal.request({ ...meta, route: 'setTeam', params: { sessionId }, body: parsed.data }, {
    authorize(reader) {
      if (!reader.get('session', sessionId, sessionId)) throw failure(404, 'NOT_FOUND')
    },
    check: reader => reader.get('session', sessionId, sessionId)?.version,
    apply(tx) {
      const session = tx.get('session', sessionId, sessionId)!
      const previous = tx.getTeam(sessionId, session.teamVersion)
      if (!previous) throw failure(503, 'STORAGE_UNAVAILABLE')
      const updatedAt = new Date().toISOString()
      const { mainId, memberIds, agents } = assemble(tx, parsed.data, previous, updatedAt, allowed)
      const body = persist(tx, { ...session, mainId, memberIds, updatedAt, version: session.version + 1,
        teamVersion: session.teamVersion + 1 }, agents)
      return { status: 200, body }
    },
  })
  return Session.parse(result.body)
}
