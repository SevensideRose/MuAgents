import { z } from 'zod'

export const Id = z.uuid()
export const Hash = z.string().regex(/^[a-f0-9]{64}$/)
export const Time = z.iso.datetime()
export const UInt = z.int().nonnegative()
export const Positive = z.int().positive()
export const NonBlank = z.string().regex(/\S/u)
export function validImageRef(ref: string | null): ref is string {
  return !!ref && /^[a-zA-Z0-9][a-zA-Z0-9./:@_-]*$/.test(ref)
}
export const Entity = { id: Id, createdAt: Time, updatedAt: Time, version: Positive }

// 契约只排除可由字符串识别的非法路径。访问磁盘还须逐组件核验真实身份。
export const Path = z.string().min(1).regex(
  /^(?!(?:.*\/)?(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|\/|$))(?!.*[. ](?:\/|$))[^\\/:*?"<>|\x00-\x1f]+(?:\/[^\\/:*?"<>|\x00-\x1f]+)*$/iu,
)
export const Directory = z.union([z.literal('.'), Path])
export const ApiError = z.strictObject({
  code: NonBlank, message: NonBlank, retryable: z.boolean(), requestId: Id,
  details: z.strictObject({
    paths: z.array(Path).optional(), fields: z.array(NonBlank).optional(),
    suggestion: NonBlank.optional(), index: UInt.optional(),
  }).optional(),
}).refine(e => e.code !== 'WORKSPACE_CHANGED' || !!e.details?.paths?.length)

export type Id = z.infer<typeof Id>
export type Hash = z.infer<typeof Hash>
export type Time = z.infer<typeof Time>
export type Path = z.infer<typeof Path>
export type UInt = z.infer<typeof UInt>
export type Positive = z.infer<typeof Positive>
export type Directory = z.infer<typeof Directory>
export type NonBlank = z.infer<typeof NonBlank>
export type ApiError = z.infer<typeof ApiError>
