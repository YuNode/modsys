/**
 * builtin-mods/runtime/sys-service.ts：薄适配层。
 *
 * 组合 actions/load-mods + actions/unload-mods + actions/replace-mods 三个用例，
 * 凑成完整的 ISysService；不含业务逻辑。
 */

import type { ILoadModsOptions, IMod, IReplaceModsOptions, ISysService } from '../../types.js'
import type { LoadModsUseCase } from '../../actions/load-mods/load-mods.js'
import type { UnloadModsUseCase } from '../../actions/unload-mods/unload-mods.js'
import type { ReplaceModsUseCase } from '../../actions/replace-mods/replace-mods.js'

export interface SysServiceDeps {
  loadMods: LoadModsUseCase
  unloadMods: UnloadModsUseCase
  replaceMods: ReplaceModsUseCase
}

export class SysServiceImpl implements ISysService {
  constructor(private readonly deps: SysServiceDeps) {}

  loadMods(mods: IMod[], opts?: ILoadModsOptions): Promise<void> {
    return this.deps.loadMods(mods, opts).then(() => undefined)
  }

  unloadMods(mods: IMod[]): Promise<void> {
    return this.deps.unloadMods(mods).then(() => undefined)
  }

  replaceMods(oldMods: IMod[], newMods: IMod[], opts?: IReplaceModsOptions): Promise<void> {
    return this.deps.replaceMods(oldMods, newMods, opts).then(() => undefined)
  }
}
