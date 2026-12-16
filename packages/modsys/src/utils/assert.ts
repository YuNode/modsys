/** 断言工具：条件不满足即抛出带消息的错误（内部不变量校验用） */
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[modsys] assertion failed: ${message}`)
  }
}
