import { isUtf8 } from 'node:buffer'

// 内部版本保留半开行区间。零长区间表示删除发生的位置，不向模型或用户暴露。
export interface SourceSpan { start: number; end: number; sourceTaskIds: string[] }
export interface FileVersion {
  bytes: Buffer
  executable: boolean | null
  sourceTaskIds: string[]
  spans?: SourceSpan[]
  modeSourceTaskIds?: string[]
  bomSourceTaskIds?: string[]
  binarySourceTaskIds?: string[]
}
type Merge = { conflict: true } | { conflict: false; value: FileVersion | null }
const unique = (ids: string[]) => [...new Set(ids)]
const bom = Buffer.from([0xef, 0xbb, 0xbf])

interface Text {
  lines: string[]
  authors: string[][]
  removed: Map<number, string[]>
  ids: string[]
  bom: boolean
}
interface Edit {
  start: number
  end: number
  side: Text
  from: number
  to: number
}

function text(file: FileVersion): Text {
  const mark = file.bytes.subarray(0, 3).equals(bom)
  const content = file.bytes.toString('utf8', mark ? 3 : 0)
  const lines = content ? content.split(/(?<=\n)/u) : []
  const ids = unique(file.sourceTaskIds)
  const authors = Array<string[]>(lines.length).fill(file.spans ? [] : ids)
  const removed = new Map<number, string[]>()
  if (!lines.length && !file.spans && ids.length) removed.set(0, ids)
  for (const { start, end, sourceTaskIds } of file.spans ?? []) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > lines.length ||
        start > end || sourceTaskIds.some(id => !ids.includes(id))) throw new Error('无效的文件来源区间')
    const owners = unique(sourceTaskIds)
    if (start === end) removed.set(start, owners)
    else authors.fill(owners, start, end)
  }
  return { lines, authors, removed, ids, bom: mark }
}

// Myers 双向搜索。每条对角线只保存最远匹配，找到相交点后分治，无需分配行数乘积大小的矩阵。
function midpoint(a: string[], left: number, right: number, b: string[], from: number, to: number) {
  const n = right - left
  const m = to - from
  const depth = Math.ceil((n + m) / 2)
  const center = depth + 1
  const forward = new Int32Array(2 * depth + 3).fill(-1)
  const backward = forward.slice()
  forward[center + 1] = backward[center + 1] = 0
  for (let d = 0; d <= depth; d++) {
    for (const reverse of [false, true]) {
      const here = reverse ? backward : forward
      const there = reverse ? forward : backward
      for (let k = -d; k <= d; k += 2) {
        const at = center + k
        let x = k === -d || k !== d && here[at - 1]! < here[at + 1]!
          ? here[at + 1]! : here[at - 1]! + 1
        let y = x - k
        if (x > n || y > m) continue
        while (x < n && y < m && (reverse
          ? a[right - 1 - x] === b[to - 1 - y]
          : a[left + x] === b[from + y])) { x++; y++ }
        here[at] = x
        const cross = n - m - k
        const distance = reverse ? d : d - 1
        if (Math.abs(cross) > distance || (distance - cross) % 2) continue
        const reached = there[center + cross]!
        if (reached >= 0 && x + reached >= n)
          return reverse ? [right - x, to - y] as const : [left + x, from + y] as const
      }
    }
  }
}

function changes(base: Text, side: Text): Edit[] {
  const groups: Edit[] = []
  const a = base.lines
  const b = side.lines
  // 等长版本优先保持行号对应。重复行或互换行可能让最短编辑路径把
  // 同一位置的竞争替换拆成不同位置的插入和删除，绕过后续冲突检查。
  if (a.length === b.length) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) groups.push({ start: i, end: i + 1, from: i, to: i + 1, side })
    }
    return groups
  }
  function visit(start: number, end: number, from: number, to: number) {
    while (start < end && from < to && a[start] === b[from]) { start++; from++ }
    while (start < end && from < to && a[end - 1] === b[to - 1]) { end--; to-- }
    if (start === end && from === to) return
    if (start < end && from < to) {
      const names = new Set(a.slice(start, end))
      if (b.slice(from, to).some(line => names.has(line))) {
        const mid = midpoint(a, start, end, b, from, to)
        if (mid && !(mid[0] === start && mid[1] === from) && !(mid[0] === end && mid[1] === to)) {
          visit(start, mid[0], from, mid[1])
          visit(mid[0], end, mid[1], to)
          return
        }
      }
    }
    // 分治点可能落在一次连续插入或替换中。先把同一侧无间隔的片段还原为同一次修改。
    const previous = groups.at(-1)
    if (previous && previous.end === start && previous.to === from) {
      previous.end = end
      previous.to = to
    } else groups.push({ start, end, from, to, side })
  }
  visit(0, a.length, 0, b.length)
  const edits: Edit[] = []
  for (const { start, end, from, to } of groups) {
    // 相邻等长替换按行区分，避免把双方相同的第一行与另一方新增的第二行误判为冲突。
    if (end - start === to - from) {
      for (let i = 0; i < end - start; i++)
        edits.push({ start: start + i, end: start + i + 1, from: from + i, to: from + i + 1, side })
    } else {
      edits.push({ start, end, from, to, side })
    }
  }
  return edits
}

function mergeText(base: Text, ours: Text, theirs: Text) {
  const edits = [...changes(base, ours), ...changes(base, theirs)]
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const lines: string[] = []
  const spans: SourceSpan[] = []
  function source(start: number, end: number, ids: string[]) {
    if (!ids.length) return
    const prev = spans.at(-1)
    if (prev && prev.end === start && prev.start !== prev.end && start !== end &&
        ids.length === prev.sourceTaskIds.length && ids.every((id, i) => id === prev.sourceTaskIds[i])) {
      prev.end = end
    } else if (prev && prev.start === start && start === end && prev.end === end) {
      prev.sourceTaskIds = unique([...prev.sourceTaskIds, ...ids])
    } else spans.push({ start, end, sourceTaskIds: [...ids] })
  }
  function append(side: Text, start: number, end: number) {
    for (let i = start; i < end; i++) {
      const position = lines.length
      source(position, position, side.removed.get(i) ?? [])
      source(position, position + 1, side.authors[i]!)
      lines.push(side.lines[i]!)
    }
  }

  let cursor = 0
  let prior: Edit | undefined
  for (const edit of edits) {
    const { start, end, from, to, side } = edit
    if (prior && (start < cursor || start === end && start === prior.start && prior.start === prior.end)) {
      if (prior.start !== start || prior.end !== end || prior.to - prior.from !== to - from) return
      for (let i = 0; i < to - from; i++)
        if (side.lines[from + i] !== prior.side.lines[prior.from + i]) return
      continue
    }
    append(base, cursor, start)
    // 在删除处重新插入内容才会替换该删除。仅修改紧邻的下一行仍需保留删除来源。
    if (start === end) base.removed.delete(start)
    else source(lines.length, lines.length, base.removed.get(start) ?? [])
    if (from === to) source(lines.length, lines.length, side.removed.get(from) ?? side.ids)
    else append(side, from, to)
    cursor = end
    prior = edit
  }
  append(base, cursor, base.lines.length)
  source(lines.length, lines.length, base.removed.get(base.lines.length) ?? [])
  // 一侧删掉末尾换行，另一侧在该换行后追加时，直接拼接会把两行静默粘在一起。
  if (lines.some((line, i) => i + 1 < lines.length && !line.endsWith('\n'))) return
  return { lines, spans }
}

function same(a: FileVersion, b: FileVersion) {
  return a.executable === b.executable && a.bytes.equals(b.bytes)
}
function binary(f: FileVersion) { return f.bytes.includes(0) || !isUtf8(f.bytes) }

export function mergeFile(base: FileVersion | null, ours: FileVersion | null, theirs: FileVersion | null): Merge {
  if (!ours || !theirs) {
    const other = ours ?? theirs
    if (!other || base && same(base, other)) return { conflict: false, value: null }
    if (base) return { conflict: true }
    ours = theirs = other
  }
  if (!base) {
    if (!same(ours, theirs)) return { conflict: true }
    const { bytes, ...metadata } = ours
    return { conflict: false, value: { ...structuredClone(metadata),
      bytes: Buffer.from(bytes), sourceTaskIds: unique(ours.sourceTaskIds) } }
  }

  const mode = ours.executable !== base.executable ? ours : theirs.executable !== base.executable ? theirs : base
  if (ours.executable !== theirs.executable && ours.executable !== base.executable &&
      theirs.executable !== base.executable) return { conflict: true }
  const executable = mode.executable
  const modeSourceTaskIds = unique(mode.modeSourceTaskIds ?? (mode === base ? [] : mode.sourceTaskIds))
  if (binary(base) || binary(ours) || binary(theirs)) {
    const changed = !ours.bytes.equals(base.bytes)
    if (changed && !theirs.bytes.equals(base.bytes) && !theirs.bytes.equals(ours.bytes)) return { conflict: true }
    const content = changed ? ours : !theirs.bytes.equals(base.bytes) ? theirs : base
    const binarySourceTaskIds = unique(content.binarySourceTaskIds ?? content.sourceTaskIds)
    return { conflict: false, value: {
      bytes: Buffer.from(content.bytes), executable, modeSourceTaskIds, binarySourceTaskIds,
      sourceTaskIds: unique([...binarySourceTaskIds, ...modeSourceTaskIds]),
    } }
  }
  const original = text(base)
  const current = text(ours)
  const incoming = text(theirs)
  const merged = mergeText(original, current, incoming)
  if (!merged) return { conflict: true }
  const header = current.bom !== original.bom ? ours : incoming.bom !== original.bom ? theirs : base
  const bomSourceTaskIds = unique(header.bomSourceTaskIds ?? (header === base ? [] : header.sourceTaskIds))
  const bytes = Buffer.from((header.bytes.subarray(0, 3).equals(bom) ? '\ufeff' : '') + merged.lines.join(''))
  const sourceTaskIds = unique([...merged.spans.flatMap(s => s.sourceTaskIds), ...modeSourceTaskIds, ...bomSourceTaskIds])
  return { conflict: false, value: { bytes, executable, sourceTaskIds, modeSourceTaskIds, bomSourceTaskIds,
    spans: merged.spans } }
}

// changed.sourceTaskIds 只表示本次局部修改的作者，保留区间的贡献从 base 继承。
export function attributeFile(base: FileVersion | null, changed: FileVersion): FileVersion {
  const result = mergeFile(base, base, changed)
  if (result.conflict || !result.value) throw new Error('无法归属文件变更')
  return result.value
}
