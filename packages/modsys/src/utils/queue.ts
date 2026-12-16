/**
 * 串行队列（promise 链）：
 * - 任务严格串行，前一次彻底结束（含 await）后才执行下一次；
 * - 并发入队按调用顺序排队；
 * - 前一个任务失败（reject）不阻塞后续任务。
 */

export interface SerialQueue {
  /** 入队并返回任务结果；任务抛错则该次调用 reject */
  enqueue<T>(task: () => T | Promise<T>): Promise<T>
  /** 队列是否空闲（无排队中的任务） */
  isIdle(): boolean
}

export function createQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve()
  let pendingCount = 0

  const run = <T>(task: () => T | Promise<T>): Promise<T> => {
    pendingCount++
    const result = tail.then(task, task)
    // 维护链条：无论成功失败都继续
    tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result.finally(() => {
      pendingCount--
    })
  }

  return {
    enqueue: run,
    isIdle: () => pendingCount === 0,
  }
}
