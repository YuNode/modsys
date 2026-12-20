/**
 * actions.run-sys：runSys 引导入口。
 *
 * 纯引导（bootstrap）：构造 EventBus / Registry / Store → 构造两个用例 →
 * 由 builtin-mods/runtime 组装 runtimeMod → **同步**前置加载 runtime（失败直接 throw，
 * 不纳入 sys:error 体系）→ 入队加载用户 Mods → 本批任务彻底结束后发出终态事件。
 *
 * 终态契约：runtime 前置同步加载成功的前提下，每个批次 sys:ready 与 sys:error
 * 必有且只有一个被 emit；所有 mod:* / service:* / proxy:* 事件先于终态事件派发完毕，
 * 且终态事件自身亦经**等待型 emit** 派发（其 listener 完成后本批任务才算彻底结束）。
 */

import type { IMod, ISysOptions, ModErrorEntry, SysErrorPayload } from '../../types.js'
import { createEventBus } from '../../events/index.js'
import { Registry } from '../../runtime-support/di/registry.js'
import { SysStateStore } from '../../sys-state/store.js'
import { SharedEngine, type SharedContext } from '../shared/index.js'
import { createLoadModsUseCase, rejectReservedNames } from '../load-mods/index.js'
import { createUnloadModsUseCase } from '../unload-mods/index.js'
import { assembleRuntimeMod } from '../../builtin-mods/runtime/index.js'
import { LifecycleObserveRegistry } from '../../runtime-support/lifecycle-observe/index.js'
import { makeErrorEntry, makeSysErrorPayload } from '../../utils/errors.js'
import { now } from '../../utils/clock.js'
import { createQueue } from '../../utils/queue.js'

/**
 * 引导入口：第二参数为可选的系统级输入（env / modArgs，见《配置设计》），
 * 随本批加载生效，经 `sys:env` / `sys:args` 注入服务。
 */
export function runSys(mods: IMod[], opts?: ISysOptions): void {
  const bus = createEventBus()
  const registry = new Registry()
  const store = new SysStateStore()
  // 两个用例共用一条串行链：loadMods / unloadMods 互斥且完全串行
  const observe = new LifecycleObserveRegistry({ bus, registry, store })
  const ctx: SharedContext = { bus, registry, store, queue: createQueue(), lifecycleObserve: observe }

  const loadMods = createLoadModsUseCase(ctx)
  const unloadMods = createUnloadModsUseCase(ctx)

  const runtimeMod = assembleRuntimeMod({ bus, loadMods, unloadMods, observe })

  // 同步前置阶段：完整走加载时序并广播 mod:* / service:* 事件；工厂必须同步，失败直接 throw
  const engine = new SharedEngine(ctx)
  engine.preloadRuntimeSync(runtimeMod)

  // 保留名：调用方传入 "runtime" 直接报错
  rejectReservedNames(mods)

  // 本批加载（入队，串行）；返回 void——成败一律经事件感知。系统级输入随入口下传
  void loadMods(mods, { sys: opts }).then(
    async (outcome) => {
      // runSys 承诺全部 Loaded：结束仍 Pending（或 settle 激活失败）即 sys:error
      const errors: ModErrorEntry[] = [...outcome.autoErrors]
      for (const name of outcome.pending) {
        errors.push(makePendingEntry(store, name))
      }
      // 等待型 emit：终态事件的 listener 完成时机对本批任务可见（契约一致性）
      if (errors.length > 0) {
        await bus.emit('sys:error', makeSysErrorPayload(errors))
      } else {
        await bus.emit('sys:ready', { timestamp: now() })
      }
    },
    async (payload: SysErrorPayload) => {
      await bus.emit('sys:error', payload)
    },
  )
}

function makePendingEntry(store: SysStateStore, modName: string): ModErrorEntry {
  const rec = store.getMod(modName)
  const def = rec?.def ?? ({ name: modName, serviceDefs: [] } as IMod)
  const missing = rec ? [...new Set([...rec.services.values()].flatMap((s) => s.missing ?? []))] : []
  return makeErrorEntry(
    modName,
    def,
    new Error(`[modsys] mod "${modName}" remains pending (missing: ${missing.length ? missing.join(', ') : 'unknown'})`),
  )
}
