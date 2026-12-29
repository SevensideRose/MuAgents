import { failure } from '../storage/transaction.ts'
import { decodeText } from './text.ts'

type Edit = { oldText: string; newText: string }

function invalid(code: string, index: number): never {
  throw Object.assign(failure(422, code), { details: { index } })
}

function valid(text: string) {
  return text.isWellFormed() && !text.includes('\0')
}

function lineStyle(text: string, fallback = '\n') {
  return /\r?\n/u.exec(text)?.[0] ?? fallback
}

function normalize(text: string, eol = '\n') {
  return text.replace(/\r?\n/gu, eol)
}

function preserveEnd(text: string, final: boolean, eol: string) {
  return final ? (text.endsWith('\n') ? text : text + eol) : text.replace(/(?:\r?\n)+$/u, '')
}

export function rewrite(original: Buffer | null, content: string): Buffer {
  if (!valid(content)) throw failure(422, 'INVALID_INPUT')
  const text = content.replace(/^\ufeff/u, '')
  if (!original) return Buffer.from(normalize(text))
  const source = decodeText(original)
  const eol = lineStyle(source.text)
  const body = preserveEnd(source.eol === 'mixed' ? text : normalize(text, eol), source.finalNewline, eol)
  if (source.eol === 'mixed' && (!body.includes('\r\n') || !/(?<!\r)\n/u.test(body)))
    throw failure(422, 'MIXED_EOL')
  return Buffer.from((source.bom ? '\ufeff' : '') + body)
}

export function editText(original: Buffer, edits: readonly Edit[]): Buffer {
  if (!edits.length) throw failure(422, 'INVALID_INPUT')
  const { text, finalNewline, bom } = decodeText(original)
  const normalized = normalize(text)
  const eol = lineStyle(text)
  // 只在匹配视图折叠 CRLF，偏移采用 JS 字符串下标。替换边界必须落在完整码点上。
  const crlf: number[] = []
  for (const hit of text.matchAll(/\r\n/gu)) crlf.push(hit.index - crlf.length)
  function offset(index: number) {
    let lo = 0, hi = crlf.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (crlf[mid]! < index) lo = mid + 1
      else hi = mid
    }
    return index + lo
  }
  const spans = edits.map(({ oldText, newText }, index) => {
    if (!oldText || !valid(oldText) || !valid(newText)) invalid('INVALID_INPUT', index)
    const needle = normalize(oldText)
    const hit = normalized.indexOf(needle)
    if (hit < 0) invalid('NO_MATCH', index)
    if (normalized.indexOf(needle, hit + 1) >= 0) invalid('AMBIGUOUS_MATCH', index)
    const start = offset(hit)
    const end = offset(hit + needle.length)
    const style = lineStyle(text.slice(start), eol)
    const replacement = normalize(newText, style)
    const value = end === text.length ? preserveEnd(replacement, finalNewline, style) : replacement
    return { index, start, end, value: Buffer.from(value) }
  }).sort((a, b) => a.start - b.start)
  for (let i = 1; i < spans.length; i++) {
    const a = spans[i - 1]!, b = spans[i]!
    if (a.end > b.start) invalid('OVERLAPPING_EDITS', Math.max(a.index, b.index))
  }

  // 逆序只编码替换片段，原文未命中的部分直接使用原字节，保留 BOM 和每一处行尾。
  const parts: Buffer[] = []
  let char = text.length, byte = original.length
  for (const span of spans.toReversed()) {
    const end = byte - Buffer.byteLength(text.slice(span.end, char))
    const start = end - Buffer.byteLength(text.slice(span.start, span.end))
    parts.push(original.subarray(end, byte), span.value)
    byte = start
    char = span.start
  }
  parts.push(original.subarray(0, byte))
  const result = Buffer.concat(parts.reverse())
  if (result.length > (bom ? 3 : 0) && (result.at(-1) === 10) !== finalNewline)
    invalid('EOL_MISMATCH', spans.at(-1)!.index)
  return result
}
