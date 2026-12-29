import type { Id } from '../../shared/base.ts'
import type { Op } from '../../shared/domain.ts'
import { parseTool, type ToolCall } from '../../shared/tools.ts'
import { failure } from '../storage/transaction.ts'
import type { Copies } from './copies.ts'
import { updatePrivate } from './edit-file.ts'
import { editText, rewrite } from './edit-text.ts'

export { editText, rewrite }
export { changePrivateFile } from './edit-file.ts'

type Mutation = Extract<ToolCall, { name: 'write' | 'edit' | 'delete' }>

export async function mutateFile(copies: Copies, op: Op, workspaceId: Id, input: Mutation) {
  let call: Mutation
  try { call = parseTool('member', ['write', 'edit', 'delete'], input.name, input.args) as Mutation }
  catch { throw failure(400, 'INVALID_INPUT') }
  const { path, expectedHash } = call.args
  return copies.withEditable(op, workspaceId, (dir, location, view) => {
    const hash = updatePrivate(dir, location.identity, path, expectedHash, original => {
      if (call.name === 'write') return rewrite(original, call.args.content)
      if (!original) throw failure(409, 'HASH_MISMATCH')
      if (call.name === 'delete') return null
      return editText(original, call.args.edits)
    }, undefined, view)
    return { hash }
  }, { path, kind: call.name })
}
