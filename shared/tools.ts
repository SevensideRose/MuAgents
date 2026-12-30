import { z } from 'zod'
import { Directory, Hash, Id, NonBlank, Path, Positive, UInt } from './base.ts'

export const Command = z.strictObject({
  argv: z.array(z.string().regex(/^[^\0]*$/u)).min(1)
    .refine(args => args[0] !== '', '缺少可执行程序'),
  cwd: Directory,
  timeoutMs: Positive.max(600_000).default(120_000),
})
export type Command = z.infer<typeof Command>

export const ContextRef = z.strictObject({ kind: z.enum(['task', 'evidence']), id: Id })
export type ContextRef = z.infer<typeof ContextRef>

export const Remedy = z.strictObject({
  failedTaskId: Id, explanation: NonBlank,
  evidenceIds: z.array(Id).min(1).refine(ids => new Set(ids).size === ids.length),
})
export type Remedy = z.infer<typeof Remedy>
export const Remedies = z.array(Remedy).max(12)
  .refine(items => new Set(items.map(item => item.failedTaskId)).size === items.length)

const Job = z.strictObject({
  memberId: Id,
  goal: NonBlank,
  criteria: z.array(NonBlank).min(1),
  contextRefs: z.array(ContextRef),
  replacesId: Id.nullish(),
})

const PrepStep = z.discriminatedUnion('network', [
  z.strictObject({ command: Command, network: z.literal('offline'), reason: z.string().optional() }),
  z.strictObject({ command: Command, network: z.literal('request'), reason: NonBlank }),
])
export const VerifyPlan = z.strictObject({ prepare: z.array(PrepStep), tests: z.array(Command) })
export type VerifyPlan = z.infer<typeof VerifyPlan>

const ConflictSide = z.strictObject({ conflictId: Id, side: z.enum(['base', 'ours', 'theirs']) })
const TextEdit = z.strictObject({ oldText: z.string().min(1), newText: z.string() })
const memberSchemas = {
  list: z.strictObject({ path: Directory }),
  read: z.strictObject({ path: Path, offset: UInt, limit: Positive }),
  search: z.strictObject({ path: Directory, query: z.string().min(1) }),
  write: z.strictObject({ path: Path, expectedHash: Hash.nullable(), content: z.string() }),
  edit: z.strictObject({ path: Path, expectedHash: Hash, edits: z.array(TextEdit).min(1) }),
  delete: z.strictObject({ path: Path, expectedHash: Hash }),
  run: z.strictObject({ command: Command }),
  request_network: z.strictObject({ command: Command, reason: NonBlank }),
  finish: z.strictObject({ summary: NonBlank, evidenceIds: z.array(Id), outstanding: z.array(NonBlank) }),
}
export const memberTools = Object.freeze(Object.keys(memberSchemas) as (keyof typeof memberSchemas)[])

const schemas = {
  ...memberSchemas,
  finish: memberSchemas.finish.extend({ remedies: Remedies.optional() }),
  read: memberSchemas.read.extend({ path: z.union([Path, ConflictSide]) }),
  delegate: z.strictObject({ jobs: z.array(Job).min(1).max(12) }),
  integrate: z.strictObject({ taskId: Id, action: z.enum(['accept', 'return']), reason: NonBlank }),
  resolve_conflict: z.strictObject({
    conflictId: Id,
    expectedHead: Id,
    resolution: z.enum(['keep_current', 'take_incoming', 'write_merged', 'delete']),
    content: z.string().optional(),
    reason: NonBlank,
  }).refine(args => (args.resolution === 'write_merged') === (args.content !== undefined),
    '仅合并重写时须提供 content').meta({
    // 保持工具根节点为 object，补齐 Zod 自定义校验对应的 JSON Schema 条件。
    if: { properties: { resolution: { const: 'write_merged' } } },
    then: { required: ['content'] },
    else: { not: { required: ['content'] } },
  }),
  verify: z.strictObject({ plan: VerifyPlan }),
}

export const ToolName = z.enum(Object.keys(schemas) as (keyof typeof schemas)[])
export type ToolName = z.infer<typeof ToolName>
export type ToolCall = {
  [K in ToolName]: { name: K; args: z.infer<typeof schemas[K]> }
}[ToolName]

const commandHelp = 'Windows 沙箱仅支持 argv 形式 ["node", ...参数] 或 ["cmd","/d","/s","/c","单段脚本"]。cwd 是副本内相对目录，根目录用 . 表示。'

const descriptions: Record<ToolName, string> = {
  list: '列出本任务副本的相对目录，根目录用 . 表示。',
  read: '分段读取文本，返回原始字节摘要及文本格式。',
  search: '在本任务副本的指定范围查找文本。',
  write: '完整写入文本。仅新建时 expectedHash 为 null，覆盖须提供原始摘要。',
  edit: '按同一原版批量替换唯一且互不重叠的文本片段。',
  delete: '按原始摘要删除指定文件。',
  run: '离线执行一条命令。' + commandHelp,
  request_network: '申请单次联网，在本次调用中等待用户决定并返回执行结果或拒绝原因。' + commandHelp,
  finish: '提交结果摘要、证据与未完成项，必须是本次响应的最后一个工具。',
  delegate: '从同一分派版本向指定成员分配一批任务。',
  integrate: '说明理由并采纳或退回指定成员任务的候选成果。',
  resolve_conflict: '针对当前集成版本解决一项冲突。仅 write_merged 时提供 content。',
  verify: '在独立验证副本中按序准备依赖，再离线执行测试。联网准备须逐条审批。' + commandHelp,
}

type Kind = 'main' | 'member'

function allowed(kind: Kind, enabled: readonly ToolName[], name: ToolName) {
  return enabled.includes(name) && (kind === 'main' || (kind === 'member' && Object.hasOwn(memberSchemas, name)))
}

function schemaFor(kind: Kind, name: ToolName) {
  if (kind === 'member' && (name === 'finish' || name === 'read')) return memberSchemas[name]
  return schemas[name]
}

// 身份和配置来自服务端固定的团队版本。执行层仍须检查归属、代次与当前状态。
export function parseTool(kind: Kind, enabled: readonly ToolName[], rawName: unknown, args: unknown): ToolCall {
  const name = ToolName.refine(n => allowed(kind, enabled, n), '无权使用此工具').parse(rawName)
  return { name, args: schemaFor(kind, name).parse(args) } as ToolCall
}

export function toolDefinitions(kind: Kind, enabled: readonly ToolName[]) {
  return ToolName.options.filter(name => allowed(kind, enabled, name)).map(name => ({
    name,
    description: descriptions[name] + (kind === 'main' && name === 'finish'
      ? '自行补做时，remedies 按失败任务 ID、说明、该任务失败后的主任务工作证据逐项填写。' : ''),
    parameters: z.toJSONSchema(schemaFor(kind, name), { target: 'draft-07', io: 'input' }),
  }))
}
