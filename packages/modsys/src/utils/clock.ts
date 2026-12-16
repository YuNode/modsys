/**
 * 可注入时钟：所有事件 payload 的 timestamp 统一由此生成，
 * 测试时可替换为确定性时钟（自增序列等）。
 */

export type ClockFn = () => number

let current: ClockFn = () => Date.now()

/** 获取当前时间戳 */
export function now(): number {
  return current()
}

/** 注入自定义时钟（测试专用注入点） */
export function setClock(fn: ClockFn): void {
  current = fn
}

/** 恢复默认时钟（Date.now） */
export function resetClock(): void {
  current = () => Date.now()
}
