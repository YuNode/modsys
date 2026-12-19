/** 集成测试装配：真实 EventBus / Registry / Store / 用例 + 已前置同步加载的 runtime。 */
import { EventBus } from '../../src/events/bus.js'
import { Registry, serviceKey } from '../../src/runtime-support/di/registry.js'
import { SysStateStore } from '../../src/sys-state/store.js'
import { SharedEngine, type SharedContext } from '../../src/actions/shared/index.js'
import {
  createLoadModsUseCase,
  type LoadModsUseCase,
} from '../../src/actions/load-mods/index.js'
import {
  createUnloadModsUseCase,
  type UnloadModsUseCase,
} from '../../src/actions/unload-mods/index.js'
import {
  createReplaceModsUseCase,
  type ReplaceModsUseCase,
} from '../../src/actions/replace-mods/index.js'
import { assembleRuntimeMod } from '../../src/builtin-mods/runtime/index.js'
import { createQueue } from '../../src/utils/queue.js'
import type { IMod, ISysService } from '../../src/types.js'

export interface Harness {
  bus: EventBus
  registry: Registry
  store: SysStateStore
  ctx: SharedContext
  engine: SharedEngine
  loadMods: LoadModsUseCase
  unloadMods: UnloadModsUseCase
  replaceMods: ReplaceModsUseCase
  runtimeMod: IMod
  /** runtime 提供的 ISysService 代理（用于验证服务契约层） */
  sysService: ISysService
}

export function createHarness(): Harness {
  const bus = new EventBus()
  const registry = new Registry()
  const store = new SysStateStore()
  // 与 runSys 一致：三个用例共用一条串行链
  const ctx: SharedContext = { bus, registry, store, queue: createQueue() }

  const loadMods = createLoadModsUseCase(ctx)
  const unloadMods = createUnloadModsUseCase(ctx)
  const replaceMods = createReplaceModsUseCase(ctx)

  const runtimeMod = assembleRuntimeMod({ bus, loadMods, unloadMods, replaceMods })
  // 与 runSys 相同：runtime 必须同步前置加载成功，否则测试无意义
  new SharedEngine(ctx).preloadRuntimeSync(runtimeMod)

  const sysEntry = registry.getInstance(serviceKey('runtime', 'sysService'))
  if (!sysEntry) throw new Error('[test] runtime sys service not registered')

  return {
    bus,
    registry,
    store,
    ctx,
    engine: new SharedEngine(ctx),
    loadMods,
    unloadMods,
    replaceMods,
    runtimeMod,
    sysService: sysEntry.proxy as unknown as ISysService,
  }
}
