import { startServer } from './app.ts'
import { launch } from './control.ts'
import { defaultDataDir } from './storage/local.ts'

if (process.versions.node.split('.')[0] !== '24') throw new Error('请使用 Node.js 24')
const local = await launch(defaultDataDir(), dataDir => startServer({ dataDir }))
process.stdout.write(`请在 60 秒内打开本机入口，链接仅限本人使用。\n${local.entry}\n`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void local.close())
}
