import cookie from '@fastify/cookie'
import assets from '@fastify/static'
import Fastify, { type FastifyReply } from 'fastify'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createAccess } from './access.ts'
import { ZodError } from 'zod'
import { ApiError } from '../shared/base.ts'
import { openStorage } from './storage/local.ts'
import { budgets } from './core/budget.ts'
import { budgetRoutes } from './api/budget.ts'
import { reviewReadRoutes } from './api/review-read.ts'
import { decisionRoutes } from './api/decision.ts'
import { reviews } from './review/decision.ts'
import { application } from './review/application.ts'
import { fileWriter, recoverWrites } from './review/recover.ts'
import { createProfiles } from './models/profiles.ts'
import { systemVault } from './models/vault.ts'
import { modelRoutes } from './api/models.ts'
import { projectRoutes } from './api/projects.ts'
import { sessionRoutes } from './api/sessions.ts'
import { eventRoutes } from './api/stream.ts'
import { approvalRoutes } from './api/approvals.ts'
import { Copies } from './workspace/copies.ts'
import { NetworkService } from './sandbox/network.ts'
import { SandboxRuntime } from './sandbox/runtime.ts'
import { runtimeRoutes } from './api/runtime.ts'
import { execution } from './core/loop.ts'
import { lifecycle } from './core/lifecycle.ts'
import { Access, Exchange, Health, api, healthPath, accessPath as path } from '../shared/access.ts'

const host = '127.0.0.1'
const accessPath = api + path

function reject(reply: FastifyReply, status: number, code: string, message: string, details?: unknown) {
  const paths = ApiError.shape.details.safeParse(details)
  return reply.code(status).send({ code, message, retryable: false, requestId: reply.request.id,
    ...(paths.success && paths.data?.paths?.length ? { details: { paths: paths.data.paths } } : {}) })
}

const failures: Record<string, [number, string]> = {
  SANDBOX_UNAVAILABLE: [503, '无法建立 Windows 原生沙箱，请检查系统支持与副本权限'],
  SANDBOX_BUSY: [409, '沙箱仍在运行或尚未完成清理'],
  TASK_STALE: [409, '任务已变化，请刷新后重试'],
  REVIEW_STALE: [409, '待审版本已失效，请刷新后核对'],
  RECOVERY_REQUIRED: [409, '该项目存在未解决的写回记录，请先完成人工核对'],
  BUDGET_LIMIT: [422, '常规调用额度已用尽，请先追加额度再提交修改意见'],
  RISK_CONFIRMATION_REQUIRED: [422, '本版本尚未通过全部验证，请先确认验证风险'],
  APPLY_UNAVAILABLE: [503, '当前版本未开放写回，待审版保持不变'],
  INVALID_INPUT: [400, '请检查请求格式'],
  INVALID_ENDPOINT: [400, '请检查服务地址与认证方式'],
  PROJECT_CHANGED: [409, '项目目录已变化，请重新检查并确认'],
  UNSAFE_PATH: [422, '无法安全核验项目路径，请选择本机可访问的独立目录'],
  INDEX_UNREADABLE: [422, '无法安全读取项目的 Git 索引'],
  WORKSPACE_UNREADABLE: [422, '无法读取项目文件，请检查文件权限'],
  NOT_FOUND: [404, '资源不存在'],
  PROBE_PENDING: [409, '上次探测结果未确认，请核对后再发起新探测'],
  IDEMPOTENCY_CONFLICT: [409, '同一请求标识已用于其他内容'],
  TURN_ACTIVE: [409, '当前会话已有活动轮次，请先完成当前工作'],
  CURSOR_INVALID: [409, '事件游标无效，请重新读取会话快照'],
  APPROVAL_STALE: [409, '授权已失效，请核对最新状态'],
  BASE_MISMATCH: [409, '工作区来源与当前任务不一致'],
  HASH_MISMATCH: [409, '文件内容摘要不匹配'],
  VERSION_MISMATCH: [412, '版本已变化，请刷新后重试'],
  PRECONDITION_REQUIRED: [428, '缺少资源的 If-Match 版本'],
  MODEL_UNAVAILABLE: [422, '模型不可用，请检查配置'],
  MODEL_AUTH: [422, '无法使用模型凭据，请重新配置'],
  VAULT_UNAVAILABLE: [503, '无法访问本机凭据库'],
  STORAGE_UNAVAILABLE: [503, '本机存储不可用'],
}

export async function startServer({ now = Date.now, dataDir }: { now?: () => number; dataDir?: string } = {}) {
  const app = Fastify({
    logger: false,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  })
  const access = createAccess(now)
  const cookieName = 'muagents_' + randomUUID()
  await app.register(cookie)
  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    })
    const { headers, method } = request
    const address = app.server.address()
    const write = method !== 'GET' && method !== 'HEAD'
    if (!address || typeof address === 'string' || request.ip !== host ||
        headers.host !== host + ':' + address.port ||
        ((write || headers.origin !== undefined) && headers.origin !== 'http://' + headers.host) ||
        (headers['sec-fetch-site'] && !['same-origin', 'none'].includes(headers['sec-fetch-site']))) {
      return reject(reply, 403, 'ORIGIN_DENIED', '仅允许本机同源访问')
    }

    // 默认保护所有新路由，静态白名单只允许构建后的入口和资源。
    const path = request.url.split('?')[0]!
    if (!write && (path === '/' || path === '/index.html' ||
        /^\/assets\/[\w.-]+$/.test(path) || path === '/api/v1/health')) return
    if (!path.startsWith('/api/v1/')) return reject(reply, 404, 'NOT_FOUND', '资源不存在')
    if (method === 'POST' && path === accessPath) return
    const csrf = access.lookup(request.cookies[cookieName])
    if (!csrf) return reject(reply, 401, 'UNAUTHORIZED', '请从本机入口重新授权')
    if (write && !access.authorized(csrf, headers['x-csrf-token'])) {
      return reject(reply, 403, 'CSRF_INVALID', '请刷新页面后重试')
    }
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) return reject(reply, 400, 'INVALID_INPUT', '请检查请求格式')
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(failures, error.code)) {
      const [status, message] = failures[error.code]!
      return reject(reply, status, error.code, message, 'details' in error ? error.details : undefined)
    }
    const status = error instanceof Error && 'statusCode' in error ? error.statusCode : null
    if (typeof status === 'number' && status >= 400 && status < 500)
      return reject(reply, status, 'INVALID_INPUT', '请检查请求格式')
    return reject(reply, 500, 'INTERNAL_ERROR', '本机服务出错')
  })
  app.setNotFoundHandler((_request, reply) => reject(reply, 404, 'NOT_FOUND', '资源不存在'))
  app.get(api + healthPath, async () => Health.parse({ status: 'ok' }))
  app.post(accessPath, {
    schema: { body: Exchange.toJSONSchema({ target: 'draft-7' }) },
  }, async (request, reply) => {
    const result = access.exchange(Exchange.parse(request.body).token)
    if (!result) return reject(reply, 401, 'ENTRY_INVALID', '入口已失效，请重新获取')
    reply.setCookie(cookieName, result.cookie, { path: '/api/v1', httpOnly: true, sameSite: 'strict' })
    return Access.parse({ csrfToken: result.csrfToken })
  })
  app.get(accessPath, async request => Access.parse({ csrfToken: access.refresh(request.cookies[cookieName]) }))
  await app.register(assets, {
    root: fileURLToPath(new URL('../web/dist/', import.meta.url)),
    cacheControl: false,
  })
  try {
    if (dataDir) {
      const { journal, root } = await openStorage(dataDir)
      app.addHook('onClose', async () => journal.close())
      const copies = new Copies(journal, root)
      const network = new NetworkService(journal, copies, { now })
      const profiles = createProfiles(journal, systemVault())
      const sandbox = new SandboxRuntime(journal, copies, network, { now })
      const loop = execution(journal, root, profiles, copies, sandbox)
      const life = lifecycle(journal, root, sandbox, loop.abort, loop.conclude)
      app.addHook('preClose', async () => {
        loop.close()
        await sandbox.close()
        await network.close()
        await life.close()
      })
      const { unknownDirectories, failedCopies } = await life.recover(() => recoverWrites(journal, root))
      if (unknownDirectories || failedCopies) {
        console.warn(`工作区清理受阻。归属不明的目录有 ${unknownDirectories} 个，清理失败的副本有 ${failedCopies} 个。请保留现场并核对。`)
      }
      budgetRoutes(app, budgets(journal, life.closingBudget))
      reviewReadRoutes(app, journal, root)
      const queue = application(journal, root, fileWriter(journal,root))
      decisionRoutes(app, reviews(journal, root, profiles.redactor, loop.resume, queue))
      runtimeRoutes(app, sandbox)
      approvalRoutes(app, network)
      projectRoutes(app, journal, root)
      sessionRoutes(app, journal, root, loop.dispatch, profiles.redactor, life.cancel)
      eventRoutes(app, journal)
      modelRoutes(app, profiles)
    }
    const origin = await app.listen({ port: 0, host })
    let closing: Promise<void> | undefined
    return { app, origin, entry: () => origin + '/#token=' + access.issue(), close: () => closing ??= app.close() }
  } catch (error) {
    await app.close()
    throw error
  }
}
