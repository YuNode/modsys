/**
 * sys-state.store：运行时状态的唯一事实源（single source of truth）。
 *
 * - 保存所有 Mod / 服务的状态与实例引用、拦截器记录（waiting / active）；
 * - 只被上层（actions.shared 及用例）单向读写，不反向依赖 actions / events / runtime-support；
 * - 每次写入 = 迁移校验 → 应用变更 → 重算所属 Mod 聚合，一次完成（基于完全串行假设，无锁）。
 */

import type { IMod, IModLifecycleService, IService, ModStatus, ProxyMode } from '../types.js'
import { ModStatus as MS } from '../types.js'
import { normalizeProxies, type NormalizedProxyDef } from '../runtime-support/aop/proxy.js'
import { aggregate, assertTransition, canTransition, type ProxyState } from './state-machine.js'
import { probeEnv } from '../utils/env.js'

export interface ServiceRecord {
  modName: string
  serviceTag: string
  state: ModStatus
  /** 仅在 loaded 或级联 pending（保留旧实例）时存在 */
  instance?: IService
  /** 是否在对外供给：级联 pending 时为 false（保留实例但停止供给） */
  active: boolean
  /** state === 'error' 时的失败原因 */
  error?: unknown
  /** state === 'pending' 时最近一次的缺失项，供 mod:pending 使用 */
  missing?: string[]
}

export interface ProxyRecord {
  modName: string
  target: string
  method: string | null
  /** wrap=调用链包装；replace=解析层替换（method 恒为 null） */
  mode: ProxyMode
  state: ProxyState
  /**
   * 绑定成功后写入的定位键：wrap → registry bindingKey；replace → registry replace recordKey。
   * 卸载 / 回滚据此弹栈或移除声明。
   */
  bindingKey?: string
}

export interface ModRecord {
  name: string
  def: IMod
  state: ModStatus
  services: Map<string, ServiceRecord>
  /** 归一化代理声明（IMod.proxies 声明序） */
  proxies: NormalizedProxyDef[]
  proxyRecords: Map<string, ProxyRecord> // key = proxyKeyOf(target, method, seq)
  /** 钩子失败等 Mod 级失败的强制标记；重新加载开始时清除 */
  forcedError?: unknown
  /**
   * 生命周期服务实例（独立于 serviceDefs，由引擎在加载早期创建、卸载 / 失败后清除）。
   * 仅持有引用，不注册为服务、不参与聚合。
   */
  lifecycleInstance?: IModLifecycleService
  /**
   * 本 Mod 最近一次生效的显式入参（《配置设计》sys:args 源）。
   * 未显式传入过入参时为 undefined（解析时按空对象处理）。
   */
  sysArgs?: Record<string, unknown>
}

/**
 * 代理记录键：含声明序 seq（同一目标允许同 target / method 的多条声明按序叠加）。
 */
export function proxyKeyOf(target: string, method: string | null, seq = 0): string {
  return `${target}#${method ?? '*'}@${seq}`
}

export class SysStateStore {
  private mods = new Map<string, ModRecord>()
  /** 宿主全局默认表（最近一次入口显式设置；整体替换） */
  private envDefaults: Record<string, string> = {}
  /** 探测 + 默认的合并快照（冻结缓存，保证同一时刻所有 Mod 拿到同一对象） */
  private envSnapshot: Record<string, string> | null = null
  /** 按 Mod name 记忆最近一次生效入参；卸载不清除，供重建沿用 */
  private lastModArgs = new Map<string, Record<string, unknown>>()

  /* ------------------------------ 查询 ------------------------------ */

  /**
   * 设置宿主全局默认表：仅在显式提供时**整体替换**，随后刷新环境快照。
   * 未提供（undefined）时保留旧默认表（对应「未传则沿用旧值」）。
   */
  setEnvDefaults(env?: Record<string, string>): void {
    if (env) this.envDefaults = { ...env }
    this.refreshEnvSnapshot()
  }

  /** 刷新环境快照：`{ ...默认表, ...探测环境 }`（探测环境同名键优先） */
  refreshEnvSnapshot(): void {
    this.envSnapshot = Object.freeze({ ...this.envDefaults, ...probeEnv() })
  }

  /** 当前全局环境快照（惰性初始化；同一时刻返回同一冻结对象） */
  currentEnv(): Record<string, string> {
    if (!this.envSnapshot) this.refreshEnvSnapshot()
    return this.envSnapshot as Record<string, string>
  }

  /** 记录某 Mod 本次生效的显式入参（仅入口显式传入时调用） */
  setModArgs(name: string, args: Record<string, unknown>): void {
    const frozen = Object.freeze({ ...args })
    this.lastModArgs.set(name, frozen)
    const rec = this.mods.get(name)
    if (rec) rec.sysArgs = frozen
  }

  /** 取某 Mod 最近一次生效入参（无记录则空对象，冻结） */
  getModArgs(name: string): Record<string, unknown> {
    return this.lastModArgs.get(name) ?? Object.freeze({})
  }

  hasMod(name: string): boolean {
    return this.mods.has(name)
  }

  getMod(name: string): ModRecord | undefined {
    return this.mods.get(name)
  }

  listMods(): ModRecord[] {
    return [...this.mods.values()]
  }

  getService(modName: string, tag: string): ServiceRecord | undefined {
    return this.mods.get(modName)?.services.get(tag)
  }

  listServices(modName: string): ServiceRecord[] {
    const rec = this.mods.get(modName)
    return rec ? [...rec.services.values()] : []
  }

  /** settle 扫描用：所有仍处 pending 的服务 */
  findPending(): ServiceRecord[] {
    const result: ServiceRecord[] = []
    for (const mod of this.mods.values()) {
      for (const svc of mod.services.values()) {
        if (svc.state === MS.Pending) result.push(svc)
      }
    }
    return result
  }

  /**
   * settle 扫描用：所有 waiting 的拦截器。
   * 处于 Error 的 Mod 不参与扫描：其残留的 waiting 记录来自失败的绑定，
   * 重试只会重复失败（失败切面不得被 settle「复活」）。
   */
  findWaitingProxies(): Array<ProxyRecord & { key: string }> {
    const result: Array<ProxyRecord & { key: string }> = []
    for (const mod of this.mods.values()) {
      if (mod.state === MS.Error) continue
      for (const [key, pr] of mod.proxyRecords) {
        if (pr.state === 'waiting') result.push({ ...pr, key })
      }
    }
    return result
  }

  /* ------------------------------ 写入 ------------------------------ */

  /** 建立 Unloaded 空壳（含拦截器登记为 waiting） */
  registerMod(def: IMod): ModRecord {
    if (!def.name || def.name.includes('.')) {
      throw new Error(`[modsys] invalid mod name "${def.name}": must be non-empty and must not contain "."`)
    }
    const existing = this.mods.get(def.name)
    if (existing && existing.state !== MS.Unloaded) {
      throw new Error(`[modsys] mod "${def.name}" is already registered (state: ${existing.state})`)
    }
    const services = new Map<string, ServiceRecord>()
    for (const sd of def.serviceDefs) {
      if (services.has(sd.serviceTag)) {
        throw new Error(`[modsys] duplicate serviceTag "${sd.serviceTag}" in mod "${def.name}"`)
      }
      services.set(sd.serviceTag, {
        modName: def.name,
        serviceTag: sd.serviceTag,
        state: MS.Unloaded,
        active: false,
      })
    }
    const proxies = normalizeProxies(def)
    const proxyRecords = new Map<string, ProxyRecord>()
    for (let i = 0; i < proxies.length; i++) {
      const pd = proxies[i]
      const key = proxyKeyOf(pd.target, pd.method ?? null, i)
      proxyRecords.set(key, {
        modName: def.name,
        target: pd.target,
        method: pd.method ?? null,
        mode: pd.mode,
        state: 'waiting',
      })
    }
    const rec: ModRecord = { name: def.name, def, state: MS.Unloaded, services, proxyRecords, proxies }
    this.mods.set(def.name, rec)
    this.recompute(rec)
    return rec
  }

  /** 彻底移除（仅允许 Unloaded 状态） */
  unregisterMod(name: string): void {
    const rec = this.mods.get(name)
    if (!rec) return
    if (rec.state !== MS.Unloaded) {
      throw new Error(`[modsys] cannot unregister mod "${name}": state is ${rec.state}, only "unloaded" can be removed`)
    }
    this.mods.delete(name)
  }

  beginServiceLoad(modName: string, tag: string): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    if (svc.state === MS.Loading || svc.state === MS.Unloading) {
      throw new Error(`[modsys] service "${modName}.${tag}" is busy (${svc.state})`)
    }
    // 重新加载：清除上一次的 Mod 级失败标记
    rec.forcedError = undefined
    this.applyService(svc, MS.Loading, { active: false, missing: undefined, error: undefined, instance: undefined })
  }

  /** 回滚专用：Unloading 且仍有实例 → 恢复 Loaded 并继续供给（内部扩展边） */
  restoreServiceLoaded(modName: string, tag: string): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    if (svc.state !== MS.Unloading || !svc.instance) {
      throw new Error(
        `[modsys] cannot restore "${modName}.${tag}": state=${svc.state}, hasInstance=${!!svc.instance}`,
      )
    }
    svc.state = MS.Loaded
    svc.active = true
    svc.error = undefined
    svc.missing = undefined
    this.recompute(rec)
  }

  markServiceLoaded(modName: string, tag: string, instance: IService): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    this.applyService(svc, MS.Loaded, { instance, active: true })
    if (!svc.instance || !svc.active) {
      throw new Error(`[modsys] invariant violated: loaded service "${modName}.${tag}" must have an active instance`)
    }
  }

  markServiceError(modName: string, tag: string, error: unknown): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    this.applyService(svc, MS.Error, { error, active: false })
  }

  beginServiceUnload(modName: string, tag: string): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    if (svc.state === MS.Unloading || svc.state === MS.Unloaded) {
      throw new Error(`[modsys] service "${modName}.${tag}" cannot unload from ${svc.state}`)
    }
    // 内部扩展：Loaded / Pending / Error 均可进入 Unloading（清理残留实例）
    svc.state = MS.Unloading
    this.recompute(rec)
  }

  markServiceUnloaded(modName: string, tag: string): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    this.applyService(svc, MS.Unloaded, { instance: undefined, active: false, error: undefined, missing: undefined })
  }

  /** 初始 Pending（入口判定未满足，无实例）；已处 Pending 时仅刷新 missing（settle 重入幂等） */
  markServicePending(modName: string, tag: string, missing: string[]): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    if (svc.state === MS.Pending) {
      svc.missing = missing
      return
    }
    this.applyService(svc, MS.Pending, { missing, instance: undefined, active: false, error: undefined })
  }

  /** 级联 Pending（Loaded → Pending：保留实例、active=false） */
  markServiceCascaded(modName: string, tag: string, missing: string[]): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    if (svc.state !== MS.Loaded) {
      throw new Error(
        `[modsys] cascading requires state "loaded", but "${modName}.${tag}" is ${svc.state}`,
      )
    }
    svc.state = MS.Pending
    svc.active = false
    svc.missing = missing
    this.recompute(rec)
  }

  /** 销毁 / 重建前清理实例引用 */
  dropServiceInstance(modName: string, tag: string): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    svc.instance = undefined
  }

  /**
   * 激活前清理「级联 Pending」旧实例（内部扩展边：Pending -> Unloaded）。
   * Pending 无合法迁移到 Unloaded，且此路径只丢弃不对外供给的旧实例，不走 beginServiceUnload。
   */
  discardPendingInstance(modName: string, tag: string): void {
    const rec = this.requireMod(modName)
    const svc = this.requireService(rec, tag)
    if (svc.state !== MS.Pending) {
      throw new Error(
        `[modsys] discard requires state "pending", but "${modName}.${tag}" is ${svc.state}`,
      )
    }
    svc.instance = undefined
    svc.active = false
    svc.missing = undefined
    svc.state = MS.Unloaded
    this.recompute(rec)
  }

  markProxyBound(modName: string, key: string, bindingKey?: string): void {
    const rec = this.requireMod(modName)
    const pr = rec.proxyRecords.get(key)
    if (!pr) throw new Error(`[modsys] proxy record "${key}" not found in mod "${modName}"`)
    if (pr.state !== 'waiting') {
      throw new Error(`[modsys] proxy record "${key}" of mod "${modName}" cannot bind from ${pr.state}`)
    }
    pr.state = 'active'
    if (bindingKey) pr.bindingKey = bindingKey
    this.recompute(rec)
  }

  /** 目标下线：绑定暂时失效，记录回退为 waiting（handler 由 registry 保留，重绑时复用） */
  resetProxyWaiting(modName: string, key: string): void {
    const rec = this.requireMod(modName)
    const pr = rec.proxyRecords.get(key)
    if (!pr) return
    if (pr.state !== 'active') return
    pr.state = 'waiting'
    this.recompute(rec)
  }

  removeProxyRecord(modName: string, key: string): void {
    const rec = this.requireMod(modName)
    rec.proxyRecords.delete(key)
    this.recompute(rec)
  }

  clearProxyRecords(modName: string): void {
    const rec = this.requireMod(modName)
    rec.proxyRecords.clear()
    this.recompute(rec)
  }

  /** 写入生命周期服务实例（引擎加载早期创建后登记） */
  setLifecycleInstance(modName: string, inst: IModLifecycleService): void {
    const rec = this.requireMod(modName)
    rec.lifecycleInstance = inst
  }

  getLifecycleInstance(modName: string): IModLifecycleService | undefined {
    return this.mods.get(modName)?.lifecycleInstance
  }

  /** 清除生命周期服务实例（失败 / 卸载收尾后；实例即弃，资源由钩子自行释放） */
  clearLifecycleInstance(modName: string): void {
    const rec = this.mods.get(modName)
    if (rec) rec.lifecycleInstance = undefined
  }

  /** Mod 级失败（钩子抛错等）：强制聚合为 error，直至下次 beginServiceLoad 清除 */
  markModError(modName: string, error: unknown): void {
    const rec = this.requireMod(modName)
    rec.forcedError = error
    rec.state = MS.Error
  }

  /* ------------------------------ 内部 ------------------------------ */

  private requireMod(name: string): ModRecord {
    const rec = this.mods.get(name)
    if (!rec) throw new Error(`[modsys] mod "${name}" is not registered`)
    return rec
  }

  private requireService(rec: ModRecord, tag: string): ServiceRecord {
    const svc = rec.services.get(tag)
    if (!svc) throw new Error(`[modsys] service "${rec.name}.${tag}" is not defined`)
    return svc
  }

  private applyService(
    svc: ServiceRecord,
    to: ModStatus,
    patch: Partial<Pick<ServiceRecord, 'instance' | 'active' | 'error' | 'missing'>>,
  ): void {
    const from = svc.state
    if (!canTransition(from, to)) {
      throw new Error(`[modsys] illegal status transition for service "${svc.modName}.${svc.serviceTag}": ${from} -> ${to}`)
    }
    svc.state = to
    Object.assign(svc, patch)
    this.recompute(this.requireMod(svc.modName))
  }

  /** Mod 状态恒等于服务 + 拦截器状态的聚合（forcedError 优先），禁止外部直写 */
  private recompute(rec: ModRecord): void {
    const serviceStates = [...rec.services.values()].map((s) => s.state)
    const proxyStates = [...rec.proxyRecords.values()].map((i) => i.state)
    rec.state = rec.forcedError !== undefined ? MS.Error : aggregate({ serviceStates, proxyStates })
  }
}
