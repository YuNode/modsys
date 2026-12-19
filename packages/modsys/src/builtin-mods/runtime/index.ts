/**
 * builtin-mods/runtime：内置 runtime Mod 的装配。
 *
 * - eventServiceDef（tag `eventService`，接口 `IEventService`）→ 包装 EventBus；
 * - sysServiceDef（tag `sysService`，接口 `ISysService`）→ 组合 loadMods / unloadMods / replaceMods 三个用例；
 * - 两个工厂**必须同步**（直接返回实例）；由 actions/run-sys 在同步前置阶段加载。
 */

import type { IEventService, IMod, IServiceDef } from '../../types.js'
import type { LoadModsUseCase } from '../../actions/load-mods/load-mods.js'
import type { UnloadModsUseCase } from '../../actions/unload-mods/unload-mods.js'
import type { ReplaceModsUseCase } from '../../actions/replace-mods/replace-mods.js'
import { EventServiceImpl } from './event-service.js'
import { SysServiceImpl } from './sys-service.js'

export interface RuntimeModDeps {
  bus: IEventService
  loadMods: LoadModsUseCase
  unloadMods: UnloadModsUseCase
  replaceMods: ReplaceModsUseCase
}

export function assembleRuntimeMod(deps: RuntimeModDeps): IMod {
  const eventServiceDef: IServiceDef<EventServiceImpl> = {
    serviceTag: 'eventService',
    serviceInterfaceTag: 'IEventService',
    serviceImpl: () => new EventServiceImpl(deps.bus),
  }

  const sysServiceDef: IServiceDef<SysServiceImpl, { eventService: IEventService }> = {
    serviceTag: 'sysService',
    serviceInterfaceTag: 'ISysService',
    serviceImpl: () =>
      new SysServiceImpl({
        loadMods: deps.loadMods,
        unloadMods: deps.unloadMods,
        replaceMods: deps.replaceMods,
      }),
    dependencies: ['eventService'],
  }

  const runtimeMod: IMod = {
    name: 'runtime',
    serviceDefs: [eventServiceDef, sysServiceDef],
  }
  return runtimeMod
}
