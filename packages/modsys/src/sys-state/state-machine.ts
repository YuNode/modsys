/**
 * sys-state.state-machine：ModStatus 迁移表与服务状态 → Mod 状态的聚合（纯函数，无 I/O）。
 */

import { ModStatus } from '../types.js'

/**
 * 合法迁移边（来源《使用细节设计》「状态机合法路径」，并补充服务级实现所需的初始 Pending 边）。
 * - `unloaded -> pending`：入口判定未满足时的初始 Pending（actions-shared 加载时序 ①）；
 * - `pending -> loading`：依赖满足后自动激活 / 重新加载。
 */
const TRANSITIONS: Record<ModStatus, ModStatus[]> = {
  [ModStatus.Unloaded]: [ModStatus.Loading, ModStatus.Pending],
  [ModStatus.Pending]: [ModStatus.Loading],
  [ModStatus.Loading]: [ModStatus.Loaded, ModStatus.Error],
  [ModStatus.Loaded]: [ModStatus.Unloading, ModStatus.Pending],
  [ModStatus.Error]: [ModStatus.Loading],
  [ModStatus.Unloading]: [ModStatus.Unloaded, ModStatus.Error],
}

export function canTransition(from: ModStatus, to: ModStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false
}

/** 非法迁移即 throw */
export function assertTransition(from: ModStatus, to: ModStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`[modsys] illegal status transition: ${from} -> ${to}`)
  }
}

/** 拦截器状态（独立两态，不复用 ModStatus） */
export type InterceptorState = 'waiting' | 'active'

const RANK: Record<ModStatus, number> = {
  [ModStatus.Unloaded]: 1,
  [ModStatus.Loaded]: 2,
  [ModStatus.Loading]: 3,
  [ModStatus.Unloading]: 3,
  [ModStatus.Pending]: 4,
  [ModStatus.Error]: 5,
}

export interface AggregateInput {
  serviceStates: ModStatus[]
  interceptorStates: InterceptorState[]
}

/**
 * 聚合优先级：Error > Pending > Loading / Unloading > Loaded > Unloaded。
 * - 拦截器 active / waiting 均视为已就绪（等价按 loaded 参与聚合，不降级）；
 * - liveCount = 0（既无服务也无拦截器）返回 unloaded——纯切面 Mod 据此可聚合为 loaded。
 */
export function aggregate(input: AggregateInput): ModStatus {
  const { serviceStates, interceptorStates } = input
  const liveCount = serviceStates.length + interceptorStates.length
  if (liveCount === 0) return ModStatus.Unloaded
  const states: ModStatus[] = [
    ...serviceStates,
    ...interceptorStates.map(() => ModStatus.Loaded as ModStatus),
  ]
  return states.reduce((a, b) => (RANK[b] > RANK[a] ? b : a))
}
