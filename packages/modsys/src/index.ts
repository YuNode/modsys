/**
 * 包唯一公共出口：
 * - 值导出：仅 runSys；
 * - 其余全部为 type-only 导出（含 ModStatus 枚举的类型侧），内部实现不得泄漏。
 */
export { runSys } from './actions/run-sys/index.js'
export type * from './types.js'
