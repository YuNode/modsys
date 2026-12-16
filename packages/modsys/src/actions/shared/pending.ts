/**
 * actions.shared.pending：settle 扫描——每次 load / unload 任务**彻底结束后**执行一次。
 *
 * 1. 服务激活：仍处 Pending 且依赖已满足者自动重新 Loading（级联 Pending 先销毁旧实例）；
 *    失败归属被激活方（转 Error、发 mod:error），不改变其它 Mod 的结果。
 * 2. 拦截器绑定：waiting 拦截器在目标 / 自身依赖就绪后绑定，成功广播 interceptor:bound。
 */

import type { ModErrorEntry } from '../../types.js'
import type { SharedEngine } from './engine.js'

export interface SettleResult {
  /** 本次激活完成的 mod 名 */
  activated: string[]
  /** 激活 / 绑定失败的条目（归属各自的 Mod） */
  autoErrors: ModErrorEntry[]
}

export async function settle(engine: SharedEngine): Promise<SettleResult> {
  const result: SettleResult = { activated: [], autoErrors: [] }

  const act = await engine.activatePendingMods()
  result.activated.push(...act.activated)
  result.autoErrors.push(...act.autoErrors)

  const bindFailures = await engine.settleBindWaitingInterceptors()
  result.autoErrors.push(...bindFailures)

  return result
}
