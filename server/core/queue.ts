// 每批已经原子校验过任务数、成员和分派基准。这里只在原队列中选取可启动的项。
export async function runQueue<T extends { agentId: string }>(
  jobs: readonly T[], run: (job: T) => Promise<void>, signal: AbortSignal,
): Promise<void> {
  const pending = [...jobs]
  const active = new Map<string, Promise<void>>()
  let failure: { error: unknown } | undefined

  // 普通任务失败由 run 记录。调度出现异常时停止发放新任务，保留首个异常直到成员都退出。
  async function execute(job: T) {
    try { await run(job) }
    catch (error) { failure ??= { error } }
  }

  for (;;) {
    while (!signal.aborted && !failure && active.size < 3) {
      const index = pending.findIndex(job => !active.has(job.agentId))
      if (index < 0) break
      const job = pending.splice(index, 1)[0]!
      const id = job.agentId
      active.set(id, execute(job).finally(() => { active.delete(id) }))
    }
    if (!active.size) break
    await Promise.race(active.values())
  }
  if (failure) throw failure.error
}
