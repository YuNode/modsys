/**
 * 调试日志：默认静默（仅错误经此输出），避免污染宿主。
 * listener 抛错隔离的记录也走这里。
 */

let enabled = false

export function setDebugEnabled(v: boolean): void {
  enabled = v
}

export const logger = {
  debug(...args: unknown[]): void {
    if (enabled) console.log('[modsys]', ...args)
  },
  /** 非致命问题记录（如 listener 抛错、容器内部异常隔离） */
  warn(...args: unknown[]): void {
    console.warn('[modsys]', ...args)
  },
}
