/**
 * builtin-mods/runtime/sys-service.ts：薄适配层。
 *
 * 组合 actions/load-mods + actions/unload-mods 两个用例，
 * 凑成完整的 ISysService；不含业务逻辑。
 */

import type { ILifecycleObserveDef, ILoadModsOptions, IMod, ISysService } from '../../types.js'
import type { LoadModsUseCase } from '../../actions/load-mods/load-mods.js'
import type { UnloadModsUseCase } from '../../actions/unload-mods/unload-mods.js'
import type { LifecycleObserveRegistry } from '../../runtime-support/lifecycle-observe/index.js'
import { currentLifecycleOwner } from '../../runtime-support/lifecycle-observe/owner.js'

export interface SysServiceDeps {
  loadMods: LoadModsUseCase
  unloadMods: UnloadModsUseCase
  /** 生命周期观察注册表：注册动作经此落地，归属窗口由引擎维护 */
  observe: LifecycleObserveRegistry
}

export class SysServiceImpl implements ISysService {
  constructor(private readonly deps: SysServiceDeps) {}

  loadMods(mods: IMod[], opts?: ILoadModsOptions): Promise<void> {
    return this.deps.loadMods(mods, opts).then(() => undefined)
  }

  unloadMods(mods: IMod[]): Promise<void> {
    return this.deps.unloadMods(mods).then(() => undefined)
  }

  registerLifecycleObserveDef(def: ILifecycleObserveDef): () => void {
    // 引擎窗口内调用 → 捕获注册方 Mod；窗口外为 null（不归属，需自行注销）
    return this.deps.observe.register(def, currentLifecycleOwner() ?? undefined)
  }
}
