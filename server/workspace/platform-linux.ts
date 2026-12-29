import fs from 'node:fs'
import koffi from 'koffi'
import type { Reader } from './platform.ts'

// 只在已知 Linux ABI 上用 openat 逐级获取 O_PATH 描述符。O_NOFOLLOW 保留链接自身，
// fstat 确认为普通单链接文件后才能经已固定的描述符重开，不会打开设备或 FIFO。
export function linuxReader(): Reader {
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error()
  const openat = koffi.load(null).func('int openat(int, const char *, int)')
  const flags = 0x200000 | 0x80000 | fs.constants.O_NOFOLLOW // O_PATH | O_CLOEXEC
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  return (root, components, use, deleting = false) => {
    const names = [...(root === '/' ? [] : root.slice(1).split('/')), ...components]
    const handles: number[] = []
    let active = true
    let removed = false
    // 打开的句柄固定了对象，却不保证原名仍指向它。沿已固定的父目录从叶到根
    // 逐个重开并比较身份，避免上级目录已被移动或替换时发布过期的内容。
    function checkChain(length: number) {
      for (let i = length - 1; i >= 0; i--) {
        const current = openat(handles[i]!, names[i]!, flags)
        if (current < 0) throw new Error()
        try {
          const pinned = fs.fstatSync(handles[i + 1]!, { bigint: true })
          const actual = fs.fstatSync(current, { bigint: true })
          if (pinned.ino !== actual.ino || pinned.dev !== actual.dev) throw new Error()
        } finally {
          fs.closeSync(current)
        }
      }
    }
    try {
      let fd = fs.openSync('/', flags | fs.constants.O_DIRECTORY)
      handles.push(fd)
      for (const name of names) {
        fd = openat(fd, name, flags)
        if (fd < 0) throw new Error()
        handles.push(fd)
      }
      const stat = fs.fstatSync(fd, { bigint: true })
      if (!stat.ino || !components.length && !stat.isDirectory()) throw new Error()
      const regular = stat.isFile() && stat.nlink === 1n
      const pinned = '/proc/self/fd/' + fd
      function remove() {
        if (!active || removed || !deleting || !components.length || (!regular && !stat.isDirectory()))
          throw new Error()
        // 校验内容后复核祖先和叶子身份，用父句柄定位，不递归删除。
        checkChain(names.length - 1)
        const path = '/proc/self/fd/' + handles.at(-2) + '/' + names.at(-1)
        const current = fs.lstatSync(path, { bigint: true })
        if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeNs !== stat.ctimeNs ||
            (regular && (current.nlink !== 1n || current.size !== stat.size))) throw new Error()
        if (regular) fs.unlinkSync(path)
        else fs.rmdirSync(path)
        removed = true
      }
      const result = use({
        pinnedPath: pinned,
        ...(deleting && components.length ? { remove } : {}),
        identity: 'linux:' + stat.dev + ':' + stat.ino,
        kind: stat.isDirectory() ? 'directory' : regular ? 'file' : 'excluded',
        executable: regular ? (stat.mode & 0o111n) !== 0n : null,
        list: () => fs.readdirSync(pinned, { encoding: 'buffer' }).map(name => decode.decode(name)),
        read: () => fs.readFileSync(pinned),
      })
      if (regular && !removed) {
        const after = fs.fstatSync(fd, { bigint: true })
        if (after.nlink !== 1n || stat.ctimeNs !== after.ctimeNs || stat.size !== after.size)
          throw new Error()
      }
      checkChain(removed ? names.length - 1 : names.length)
      return result
    } finally {
      active = false
      for (const fd of handles.reverse()) fs.closeSync(fd)
    }
  }
}
