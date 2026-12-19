/**
 * builtin-mods/runtime/sys-service.ts：薄适配层。
 *
 * 组合 actions/load-mods + actions/unload-mods 两个用例，
 * 凑成完整的 ISysService；不含业务逻辑。
 */

import type { ILoadModsOptions, IMod, ISysService } from '../../types.js'
import type { LoadModsUseCase } from '../../actions/load-mods/load-mods.js'
import type { UnloadModsUseCase } from '../../actions/unload-mods/unload-mods.js'

export interface SysServiceDeps {
  loadMods: LoadModsUseCase
  unloadMods: UnloadModsUseCase
}

export class SysServiceImpl implements ISysService {
  constructor(private readonly deps: SysServiceDeps) {}

  loadMods(mods: IMod[], opts?: ILoadModsOptions): Promise<void> {
    return this.deps.loadMods(mods, opts).then(() => undefined)
  }

  unloadMods(mods: IMod[]): Promise<void> {
    return this.deps.unloadMods(mods).then(() => undefined)
  }
}
