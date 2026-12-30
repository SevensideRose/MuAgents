import { useCallback, useEffect, useRef, useState } from 'react'
import { CursorError, type AgentEvent } from '../../shared/events.ts'
import type { BudgetView, SessionSnapshot } from '../../shared/http.ts'
import { waitForRetry } from './events.ts'
import { errorText, SetupError, type Client } from './setup.ts'

export interface LiveView {
  snapshot: SessionSnapshot
  budget: BudgetView | null
  status: 'connecting' | 'online' | 'reconnecting' | 'offline'
  error: string
}

function initialView(snapshot: SessionSnapshot): LiveView {
  return { snapshot, budget:null, status:'connecting', error:'' }
}

// 流增量与工具投影只更新对应行。任务状态事件不包含完整任务和绑定信息，应从已提交的快照补齐。
function project(view: LiveView, event: AgentEvent): LiveView | undefined {
  const { snapshot } = view
  const { taskId, rootId, agentId, sessionId, at, seq } = event
  if (sessionId !== snapshot.session.id || seq !== snapshot.lastSeq+1) throw new CursorError()
  const next = { ...snapshot, lastSeq:seq, session:{ ...snapshot.session, lastSeq:seq } }
  if (event.type === 'budget.changed') {
    if (rootId !== next.session.activeRootId) return
    const root = next.tasks.find(t=>t.id===rootId)
    if (!root?.budget || event.payload.budget.version < root.budget.version) return
    next.tasks = next.tasks.map(t=>t.id===rootId ? { ...t,budget:event.payload.budget } : t)
    return { ...view,snapshot:next,budget:event.payload }
  }

  const task = next.tasks.find(t=>t.id===taskId)
  if (!task || task.rootId !== rootId || task.agentId !== agentId) return
  if ((event.type === 'message.done' || event.type === 'task.output.done') &&
      task.activity?.callId === event.payload.callId) {
    const { activity, ...ended } = task
    next.tasks = next.tasks.map(t=>t===task ? ended : t)
  }
  switch (event.type) {
    case 'call.progressed':
      if (task.state !== 'running' || rootId !== next.session.activeRootId) return
      next.tasks = next.tasks.map(t=>t===task ? { ...t, activity:event.payload } : t)
      break
    case 'message.delta':
    case 'message.done': {
      const { messageId:id, callId, text } = event.payload
      const prior = next.messages.find(m=>m.id===id)
      if (!rootId || taskId!==rootId || prior && (prior.rootId!==rootId || prior.callId!==callId ||
          prior.state!=='streaming')) return
      const row = { id, sessionId, rootId, callId, at:prior?.at ?? at, author:'main' as const,
        ...(event.type==='message.done' ? { text, state:event.payload.state }
          : { text:(prior?.text ?? '') + text, state:'streaming' as const }) }
      next.messages = prior ? next.messages.map(m=>m===prior ? row : m) : [...next.messages,row]
      next.session.lastMessageAt = next.session.updatedAt = at
      break
    }
    case 'task.output.delta':
    case 'task.output.done': {
      const { callId,text } = event.payload
      const prior = next.outputs.find(o=>o.taskId===taskId && o.callId===callId)
      if (!task.parentId || prior && prior.state!=='streaming') return
      const row = { taskId:task.id,callId,
        ...(event.type==='task.output.done' ? { text,state:event.payload.state }
          : { text:(prior?.text ?? '') + text, state:'streaming' as const }) }
      next.outputs = prior ? next.outputs.map(o=>o===prior ? row : o) : [...next.outputs,row]
      break
    }
    case 'tool.started':
    case 'tool.finished': {
      const tool = event.payload
      const index = task.tools.findIndex(t=>t.toolCallId===tool.toolCallId)
      const tools = index<0 ? [...task.tools,tool] : task.tools.with(index,tool)
      const updated = { ...task,tools }
      if (event.type === 'tool.started') delete updated.activity
      next.tasks = next.tasks.map(t=>t===task ? updated : t)
      break
    }
    default: return
  }
  return { ...view,snapshot:next }
}

type Source = Pick<Client,'session'|'events'|'getBudget'>
export function watchSession(api: Source, initial: SessionSnapshot, publish: (value: LiveView)=>void) {
  const id = initial.session.id
  let view = initialView(initial)
  let controller: AbortController | undefined
  let closed = false

  async function connect(reload: boolean) {
    if (closed) return
    controller?.abort()
    controller = new AbortController()
    const { signal } = controller
    function update(fields: Partial<LiveView>) {
      if (signal.aborted) return
      view = { ...view, ...fields }
      publish(view)
    }
    async function load(snapshot: SessionSnapshot, minimum = 0) {
      signal.throwIfAborted()
      if (snapshot.session.id!==id || snapshot.lastSeq<minimum) throw new CursorError()
      const rootId = snapshot.session.activeRootId
      const budget = rootId ? await api.getBudget(id,rootId,signal) : null
      // 两个 GET 之间可能已进入下一次占位。仅开放与当前快照版本一致的操作。
      const version = snapshot.tasks.find(t=>t.id===rootId)?.budget?.version
      update({ snapshot, budget:budget?.budget.version===version ? budget : null, error:'' })
    }

    function recover(error: unknown) {
      if (signal.aborted) return
      const status = error instanceof Error && 'status' in error ? error.status : undefined
      const failure = error instanceof SetupError ? error : new SetupError(
        status===401 || status===403 ? 'UNAUTHORIZED' : status===404 ? 'NOT_FOUND' :
          error instanceof CursorError ? 'CURSOR_INVALID' : 'UNCONFIRMED')
      if (failure.code==='UNAUTHORIZED' || failure.code==='NOT_FOUND') {
        update({ status:'offline',error:errorText(failure),budget:null })
        return
      }
      update({ status:'reconnecting',budget:null,error:errorText(failure) })
      void waitForRetry(error instanceof CursorError ? 300 : 2000,signal).then(()=>{
        if (!signal.aborted) void connect(true)
      })
    }

    async function listen() {
      const online = (connected:boolean) => update({ status:connected ? 'online' : 'reconnecting' })
      for await (const event of api.events(id,view.snapshot.lastSeq,signal,online)) {
        if (signal.aborted) return
        if (event.seq<=view.snapshot.lastSeq) continue
        const projected = project(view,event)
        if (projected) update(projected)
        else {
          // 同一提交常同时包含状态、授权、额度和用量。用一次读取的高水位跳过已归并事件。
          await waitForRetry(40,signal)
          if (!signal.aborted) await load(await api.session(id,signal),event.seq)
        }
      }
    }

    update({ status:'connecting',error:'',budget:null })
    try {
      await load(reload ? await api.session(id,signal) : initial)
      if (!signal.aborted) void listen().catch(recover)
    } catch (error) { recover(error) }
  }
  void connect(false)
  return { refresh:()=>connect(true), close:()=>{ closed=true; controller?.abort() } }
}

export function useLiveSession(api: Client, initial: SessionSnapshot) {
  const watcher = useRef<ReturnType<typeof watchSession> | null>(null)
  const [current,setCurrent] = useState(()=>({initial,view:initialView(initial)}))
  useEffect(()=>{
    const subscription = watchSession(api,initial,view=>setCurrent({initial,view}))
    watcher.current = subscription
    return ()=>{ watcher.current=null; subscription.close() }
  },[api,initial])
  const refresh = useCallback(async ()=>{ await watcher.current?.refresh() },[])
  return { ...(current.initial===initial ? current.view : initialView(initial)), refresh }
}
