/**
 * actions.unload-mods：ISysService.unloadMods 用例。
 *
 * - 入队（完全串行）；多 Mod 卸载按传入顺序处理（调用方自行保证顺序）；
 * - 驱动 shared 引擎，任务结束后统一执行一次 settle；
 * - fail-fast；卸载 runtime 按失败条目处理（计入 errors）。
 */

import type { IMod, ModErrorEntry } from '../../types.js'
import { SharedEngine, isInsideInstantiation, settle, type BatchResult, type SharedContext } from '../shared/index.js'
import { createQueue } from '../../utils/queue.js'
import { makeSysErrorPayload } from '../../utils/errors.js'

export interface UnloadBatchOutcome extends BatchResult {
  /** settle 阶段产生的失败条目 */
  autoErrors: ModErrorEntry[]
}

export type UnloadModsUseCase = (mods: IMod[]) => Promise<UnloadBatchOutcome>

export function createUnloadModsUseCase(ctx: SharedContext): UnloadModsUseCase {
  const engine = new SharedEngine(ctx)
  // 与 load / replace 用例共用同一串行链，保证跨 API 完全串行
  const queue = ctx.queue ?? createQueue()

  return (mods: IMod[]): Promise<UnloadBatchOutcome> => {
    if (isInsideInstantiation()) {
      throw new Error(
        '[modsys] reentrant call: loadMods / unloadMods / replaceMods must not be invoked during service instantiation; use event callbacks instead',
      )
    }
    return queue.enqueue(async () => {
      const result = await engine.unloadBatch(mods)
      const settled = await settle(engine)
      if (result.errors.length > 0) {
        throw makeSysErrorPayload(result.errors, result.aborted)
      }
      return { ...result, autoErrors: settled.autoErrors }
    })
  }
}
