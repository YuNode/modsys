/**
 * actions.replace-mods：ISysService.replaceMods 用例。
 *
 * 单任务内先卸后载：阶段一严格等价 unloadMods(old)，阶段二严格等价 loadMods(new, { strict })；
 * 两阶段之间**不执行** settle 扫描，任务彻底结束后统一执行一次（窗口最小、外部无法插入操作）。
 * 失败语义：阶段一失败则 newMods 未被尝试（计入 aborted）；阶段二失败默认直接 reject，
 * rollbackOnFailure: true 时在本任务内重新装载旧批（旧实例已销毁，按定义重建）。
 */

import type { IMod, IReplaceModsOptions, ModErrorEntry } from '../../types.js'
import { SharedEngine, isInsideInstantiation, settle, type SharedContext } from '../shared/index.js'
import { createQueue } from '../../utils/queue.js'
import { makeErrorEntry, makeSysErrorPayload } from '../../utils/errors.js'
import { now } from '../../utils/clock.js'
import { rejectReservedNames } from '../load-mods/load-mods.js'

export interface ReplaceBatchOutcome {
  succeeded: string[]
  pending: string[]
  errors: ModErrorEntry[]
  aborted: string[]
  autoErrors: ModErrorEntry[]
  replaced: Array<{ from: IMod; to: IMod }>
}

export type ReplaceModsUseCase = (
  oldMods: IMod[],
  newMods: IMod[],
  opts?: IReplaceModsOptions,
) => Promise<ReplaceBatchOutcome>

export function createReplaceModsUseCase(ctx: SharedContext): ReplaceModsUseCase {
  const engine = new SharedEngine(ctx)
  // 与 load / unload 用例共用同一串行链：替换任务不被其它调用穿插
  const queue = ctx.queue ?? createQueue()

  return (oldMods: IMod[], newMods: IMod[], opts?: IReplaceModsOptions): Promise<ReplaceBatchOutcome> => {
    if (isInsideInstantiation()) {
      throw new Error(
        '[modsys] reentrant call: loadMods / unloadMods / replaceMods must not be invoked during service instantiation; use event callbacks instead',
      )
    }
    rejectReservedNames(newMods)
    return queue.enqueue(async () => {
      // 阶段一：严格等价 unloadMods(oldMods)
      const phase1 = await engine.unloadBatch(oldMods)
      if (phase1.errors.length > 0) {
        // newMods 未被尝试，计入 aborted
        throw makeSysErrorPayload(phase1.errors, newMods.map((m) => m.name))
      }

      // 阶段二：严格等价 loadMods(newMods, { strict })；sys 仅作用于新批
      const phase2 = await engine.loadBatch(newMods, opts?.sys)
      const strictFailure =
        !!opts?.strict && phase2.pending.length > 0
          ? makeSysErrorPayload(makePendingEntries(engine, phase2.pending))
          : null

      if (phase2.errors.length > 0 || strictFailure) {
        if (opts?.rollbackOnFailure) {
          // 在本任务内重新装载旧批（按定义重建，非状态恢复）
          const rollback = await engine.loadBatch(oldMods)
          if (rollback.errors.length > 0) {
            throw makeSysErrorPayload(rollback.errors, rollback.aborted)
          }
          const settledAfterRollback = await settle(engine)
          return {
            succeeded: oldMods.map((m) => m.name),
            pending: [],
            errors: [],
            aborted: [],
            autoErrors: settledAfterRollback.autoErrors,
            replaced: pairByNames(oldMods, newMods),
          }
        }
        throw phase2.errors.length > 0 ? makeSysErrorPayload(phase2.errors, phase2.aborted) : strictFailure!
      }

      // 任务彻底结束后统一执行一次 settle（两阶段之间不执行）
      const settled = await settle(engine)

      const replaced = pairByNames(oldMods, newMods)
      if (replaced.length > 0) {
        await engine.bus.emit('mod:replaced', { replaced, timestamp: now() })
      }

      return {
        succeeded: phase2.succeeded,
        pending: phase2.pending,
        errors: [],
        aborted: [],
        autoErrors: settled.autoErrors,
        replaced,
      }
    })
  }
}

function makePendingEntries(engine: SharedEngine, pending: string[]): ModErrorEntry[] {
  return pending.map((name) => {
    const rec = engine.store.getMod(name)
    const def = rec?.def ?? ({ name, serviceDefs: [] } as IMod)
    const missing = rec ? [...new Set(rec.services ? [...rec.services.values()].flatMap((s) => s.missing ?? []) : [])] : []
    return makeErrorEntry(
      name,
      def,
      new Error(`[modsys] mod "${name}" remains pending (missing: ${missing.length ? missing.join(', ') : 'unknown'})`),
    )
  })
}

/** 同名配对（替换语义以 name 为标识） */
function pairByNames(oldMods: IMod[], newMods: IMod[]): Array<{ from: IMod; to: IMod }> {
  const result: Array<{ from: IMod; to: IMod }> = []
  for (const from of oldMods) {
    const to = newMods.find((m) => m.name === from.name)
    if (to) result.push({ from, to })
  }
  return result
}
