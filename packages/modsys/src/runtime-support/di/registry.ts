/**
 * di.registry：接口标签注册表 + 服务实例登记处 + 拦截栈管理。
 *
 * - 接口标签：占用 / 释放 / 冲突预检（先于实例化，不产生孤儿实例）/ 按标签取存活实例；
 * - 服务实例：`{ raw, stack, proxy }` 三元结构；proxy 为稳定 Proxy，stack 与 replace 栈均可变（即时生效）；
 * - 拦截 binding：切面侧持有已实例化的 handler（目标被替换后重绑时复用，仅更换包装对象）；
 * - replace 声明表：同一 target 允许多个声明方叠加，currentImpl = 最后激活者（嵌套），全部移除即回落 raw。
 */

import type { DependencyDesc, InterfaceTag, InterceptorHandler, IService } from '../../types.js'
import { createServiceProxy, type ActiveHandler } from '../aop/interceptor.js'

export function serviceKey(modName: string, serviceTag: string): string {
  return `${modName}.${serviceTag}`
}

/**
 * 拦截绑定键：全局唯一且稳定。
 * seq = 该拦截器在切面 `interceptors` 数组中的声明序：同一切面允许声明多个
 * 同 target / method 的拦截器（按声明序叠加），故键必须含声明序。
 */
export function bindingKeyOf(aspectModName: string, target: string, method: string | null, seq = 0): string {
  return `${aspectModName}|${target}|${method ?? '*'}|${seq}`
}

export interface AliveServiceEntry {
  key: string
  modName: string
  serviceTag: string
  interfaceTag?: InterfaceTag
  depDescs: DependencyDesc[]
  /** 物理实例（禁止经此缓存对外分发；对外一律 proxy） */
  raw: IService
  /** 稳定 Proxy：注入依赖、事件观测均用它 */
  proxy: IService
  /** 拦截栈：bindingKey 列表，顺序 = 激活顺序 */
  stack: string[]
}

export interface BindingRecord {
  bindingKey: string
  aspectModName: string
  /** 原始 target 描述（'interface:IXxx' 或 'mod:a.b'），非解析后的 key */
  target: string
  targetKey: string
  method: string | null
  /** store 侧拦截器记录键（interceptorKeyOf）；目标下线重置 waiting 时定位用 */
  interceptorKey: string
  handler: InterceptorHandler<any>
}

/** replace 声明记录：代理实例归声明方所有，随其卸载即时失效 */
export interface ReplaceRecord {
  /** `${aspectModName}|${targetKey}`，全局唯一且稳定 */
  recordKey: string
  aspectModName: string
  /** 原始 target 描述（回滚 / 事件用） */
  target: string
  targetKey: string
  /** 代理实现实例（物理对象，经稳定 proxy 的 getImpl 分派） */
  impl: IService
  /** store 侧记录键；绑定失败回滚 / 解绑时定位用 */
  interceptorKey: string
}

interface TagOwner {
  key: string
  modName: string
  serviceTag: string
}

export function replaceKeyOf(aspectModName: string, targetKey: string): string {
  return `${aspectModName}|${targetKey}`
}

export class Registry {
  private entries = new Map<string, AliveServiceEntry>()
  private bindings = new Map<string, BindingRecord>()
  private tagOwners = new Map<InterfaceTag, TagOwner>()
  /** targetKey -> replace 记录（激活序，末尾为最外层） */
  private replaces = new Map<string, ReplaceRecord[]>()

  /* ------------------------------ 接口标签 ------------------------------ */

  /** 冲突预检：同标签已有其它存活实例即抛错（报错误含冲突双方 modName.serviceTag） */
  checkConflict(tag: InterfaceTag, modName: string, serviceTag: string): void {
    const owner = this.tagOwners.get(tag)
    if (owner && owner.key !== serviceKey(modName, serviceTag)) {
      throw new Error(
        `[modsys] interface tag conflict on "${tag}": ` +
          `claimed by "${owner.modName}.${owner.serviceTag}" and "${modName}.${serviceTag}"`,
      )
    }
  }

  tryOccupy(tag: InterfaceTag, modName: string, serviceTag: string): void {
    this.checkConflict(tag, modName, serviceTag)
    this.tagOwners.set(tag, { key: serviceKey(modName, serviceTag), modName, serviceTag })
  }

  release(tag: InterfaceTag): void {
    this.tagOwners.delete(tag)
  }

  findInterfaceOwner(tag: InterfaceTag): (TagOwner & { proxy: IService }) | undefined {
    const owner = this.tagOwners.get(tag)
    if (!owner) return undefined
    const entry = this.entries.get(owner.key)
    if (!entry) return undefined
    return { ...owner, proxy: entry.proxy }
  }

  /* ------------------------------ 服务实例 ------------------------------ */

  /**
   * 登记服务实例：创建 `{ raw, stack, proxy }` 并返回 proxy。
   * 调用时机：实例化成功之后（引擎随后立即占用其接口标签）。
   */
  registerInstance(
    modName: string,
    serviceTag: string,
    interfaceTag: InterfaceTag | undefined,
    depDescs: DependencyDesc[] | undefined,
    raw: IService,
  ): IService {
    const key = serviceKey(modName, serviceTag)
    const entry: AliveServiceEntry = {
      key,
      modName,
      serviceTag,
      interfaceTag,
      depDescs: depDescs ?? [],
      raw,
      proxy: undefined as unknown as IService,
      stack: [],
    }
    entry.proxy = createServiceProxy(raw, {
      modName,
      serviceTag,
      getHandlers: () => this.activeHandlersOf(key),
      getImpl: () => this.currentImplOf(key),
    })
    this.entries.set(key, entry)
    return entry.proxy
  }

  getInstance(key: string): AliveServiceEntry | undefined {
    return this.entries.get(key)
  }

  listAlive(): AliveServiceEntry[] {
    return [...this.entries.values()]
  }

  /**
   * 移除实例（销毁）：返回受影响的拦截 binding（其 handler 仍保留在 bindings 中，
   * 供目标重载后由 settle 重绑复用；是否重置状态 / 发 unbound 由引擎决定）。
   */
  removeInstance(key: string): BindingRecord[] {
    const entry = this.entries.get(key)
    if (!entry) return []
    const affected = entry.stack.map((bk) => this.bindings.get(bk)).filter((b): b is BindingRecord => !!b)
    this.entries.delete(key)
    if (entry.interfaceTag) this.release(entry.interfaceTag)
    return affected
  }

  /* ------------------------------ 拦截栈 ------------------------------ */

  activeHandlersOf(targetKey: string): ActiveHandler[] {
    const entry = this.entries.get(targetKey)
    if (!entry) return []
    const result: ActiveHandler[] = []
    for (const bk of entry.stack) {
      const binding = this.bindings.get(bk)
      if (binding) result.push({ method: binding.method, handler: binding.handler })
    }
    return result
  }

  pushBinding(record: BindingRecord): void {
    const entry = this.entries.get(record.targetKey)
    if (!entry) {
      throw new Error(`[modsys] cannot bind interceptor: target "${record.targetKey}" is not alive`)
    }
    this.bindings.set(record.bindingKey, record)
    entry.stack.push(record.bindingKey)
  }

  /** 切面卸载 / 失效：弹栈；默认同时删除 binding（释放 handler） */
  popBinding(bindingKey: string, opts?: { keepRecord?: boolean }): void {
    const binding = this.bindings.get(bindingKey)
    if (!binding) return
    const entry = this.entries.get(binding.targetKey)
    if (entry) {
      const idx = entry.stack.indexOf(bindingKey)
      if (idx >= 0) entry.stack.splice(idx, 1)
    }
    if (!opts?.keepRecord) this.bindings.delete(bindingKey)
  }

  getBinding(bindingKey: string): BindingRecord | undefined {
    return this.bindings.get(bindingKey)
  }

  listBindingsOfAspect(modName: string): BindingRecord[] {
    return [...this.bindings.values()].filter((b) => b.aspectModName === modName)
  }

  /* ------------------------------ replace 声明表 ------------------------------ */

  /**
   * 登记 replace 声明：返回 recordKey。同一声明方对同一 target 重复登记会覆盖旧记录
   * （引擎侧 key 唯一，正常路径不会发生；防御性处理避免叠加出幽灵层）。
   */
  pushReplace(record: Omit<ReplaceRecord, 'recordKey'>): string {
    const recordKey = replaceKeyOf(record.aspectModName, record.targetKey)
    const list = this.replaces.get(record.targetKey) ?? []
    const idx = list.findIndex((r) => r.recordKey === recordKey)
    if (idx >= 0) list.splice(idx, 1)
    list.push({ ...record, recordKey })
    this.replaces.set(record.targetKey, list)
    return recordKey
  }

  /** 移除指定 replace 记录（声明方卸载 / 回滚）：返回被移除记录（不存在则 undefined） */
  popReplace(recordKey: string): ReplaceRecord | undefined {
    for (const [targetKey, list] of this.replaces) {
      const idx = list.findIndex((r) => r.recordKey === recordKey)
      if (idx < 0) continue
      const [removed] = list.splice(idx, 1)
      if (list.length === 0) this.replaces.delete(targetKey)
      return removed
    }
    return undefined
  }

  /** 当前生效实现：无 replace 时为物理实例本身（不改变既有行为） */
  currentImplOf(targetKey: string): IService {
    const entry = this.entries.get(targetKey)
    if (!entry) throw new Error(`[modsys] cannot resolve impl of unknown service "${targetKey}"`)
    const list = this.replaces.get(targetKey)
    return list && list.length > 0 ? list[list.length - 1].impl : entry.raw
  }

  listReplacesOfAspect(modName: string): ReplaceRecord[] {
    const result: ReplaceRecord[] = []
    for (const list of this.replaces.values()) {
      for (const r of list) if (r.aspectModName === modName) result.push(r)
    }
    return result
  }
}