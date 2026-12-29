import { createHash } from 'node:crypto'
import { failure } from '../storage/transaction.ts'

export function decodeText(bytes: Buffer) {
  if (bytes.includes(0)) throw failure(422, 'BINARY_FILE')
  const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw failure(422, 'BINARY_FILE') }
  const crlf = text.includes('\r\n')
  const lf = /(?<!\r)\n/u.test(text)
  const eol = crlf ? (lf ? 'mixed' : 'crlf') : (lf ? 'lf' : 'none')
  const lines = text.split(/(?<=\n)/u)
  return { text, lines, hash: createHash('sha256').update(bytes).digest('hex'), bom, eol,
    finalNewline: text.endsWith('\n') }
}
