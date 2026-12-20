/**
 * di.resolver：「依赖引用 → 真实值」解析器（引擎与生命周期观察注册共用）。
 *
 * - interface / mod / local → 服务 proxy（含可见性校验）；
 * - sys:env / sys:args → 容器组装的只读上下文对象（非服务，永不失败）。
 */

import type { DependencyDesc } from '../../types.js'
import type { Registry } from './registry.js'
import { serviceKey } from './registry.js'
import type { SysStateStore } from '../../sys-state/store.js'
import type { ParsedDependency } from './dependency.js'
import type { DependencyResolver } from './instantiator.js'

export interface ServiceResolverDeps {
  registry: Registry
  store: SysStateStore
}

export function createServiceResolver(deps: ServiceResolverDeps, modName: string): DependencyResolver {
  const { registry, store } = deps
  return (parsed: ParsedDependency, desc: DependencyDesc): unknown => {
    if (parsed.kind === 'sys') {
      return parsed.sysTarget === 'env' ? store.currentEnv() : store.getModArgs(modName)
    }
    if (parsed.kind === 'interface') {
      const owner = registry.findInterfaceOwner(parsed.interfaceTag!)
      if (!owner) {
        throw new Error(
          `[modsys] mod "${modName}" depends on interface "${parsed.interfaceTag}" which has no live provider`,
        )
      }
      return owner.proxy
    }
    if (parsed.kind === 'mod') {
      const rec = store.getMod(parsed.modName!)
      const targetSd = rec?.def.serviceDefs.find((d) => d.serviceTag === parsed.serviceTag)
      if (targetSd?.serviceScope === 'private' && !targetSd.serviceInterfaceTag) {
        throw new Error(
          `[modsys] mod "${modName}" cannot reference private service "mod:${parsed.modName}.${parsed.serviceTag}"`,
        )
      }
      const entry = registry.getInstance(serviceKey(parsed.modName!, parsed.serviceTag!))
      if (!entry) {
        throw new Error(
          `[modsys] mod "${modName}" depends on "mod:${parsed.modName}.${parsed.serviceTag}" which is not loaded`,
        )
      }
      return entry.proxy
    }
    const entry = registry.getInstance(serviceKey(modName, parsed.serviceTag!))
    if (!entry) {
      throw new Error(`[modsys] mod "${modName}" depends on local service "${parsed.serviceTag}" which is not loaded`)
    }
    return entry.proxy
  }
}
