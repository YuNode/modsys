/** 受控 Promise：手动触发 resolve / reject，用于精确控制异步时机（禁止 sleep）。 */
export interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * 冲刷微任务队列（有限次数；仅用于让已入队任务推进到下一个真实 await 边界）。
 * 禁止 sleep；需要「等待某件事发生」时优先用 deferred。
 */
export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}
