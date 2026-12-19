/**
 * actions.shared.engine：一次 load / unload 的完整时序骨架（《使用细节设计》两张时序表的实现）。
 *
 * - loadBatch / unloadBatch：批次编排（fail-fast、幂等跳过），单 Mod 时序见 loadMod / unloadMod；
 * - 入口判定 → Pending；校验 → 实例化 → 事件 / 钩子时序；失败按「不留半个 Mod」回滚；
 * - settle 相关：activatePendingMods（服务激活）、settleBindWaitingInterceptors（waiting 代理重绑）；
 * - preloadRuntimeSync：runSys 的同步前置加载（runtime 工厂必须同步，失败直接 throw）。
 */

import type {
  DependencyDesc,
  IEventService,
  IInstanceService,
  IMod,
  IService,
  IServiceDef,
  ModErrorEntry,
  ModEventMap,
  ModStatus,
  ISysOptions,
} from '../../types.js'
import { ModStatus as MS } from '../../types.js'
import { Registry, bindingKeyOf, serviceKey } from '../../runtime-support/di/registry.js'
import { parseDependency, type ParsedDependency } from '../../runtime-support/di/dependency.js'
import { buildOptions, instantiateService } from '../../runtime-support/di/instantiator.js'
import { dependentsClosure, topoSortLocal, type GraphServiceNode } from '../../runtime-support/graph/dep-graph.js'
import { parseInterceptorTarget } from '../../runtime-support/aop/interceptor.js'
import type { NormalizedProxyDef } from '../../runtime-support/aop/proxy.js'
import { SysStateStore, interceptorKeyOf, type ModRecord } from '../../sys-state/store.js'
import { callModErrorHook, callModHook } from './lifecycle.js'
import { now } from '../../utils/clock.js'
import { makeErrorEntry } from '../../utils/errors.js'
import type { SerialQueue } from '../../utils/queue.js'

export interface SharedContext {
  bus: IEventService
  registry: Registry
  store: SysStateStore
  /**
 * 用例层共用的串行队列：loadMods / unloadMods 必须互斥且完全串行
 * （《使用细节设计》「串行执行与并发调用」）。
   * 未显式提供时各用例退化为独立队列（仅推荐在隔离测试中使用）。
   */
  queue?: SerialQueue
}

export interface BatchResult {
  /** 完成加载（Loaded）或卸载（Unloaded）的 mod 名 */
  succeeded: string[]
  /** 结束时仍 Pending 的 mod 名（strict 时构成失败） */
  pending: string[]
  /** fail-fast：至多 1 条（卸载回滚额外失败可能追加） */
  errors: ModErrorEntry[]
  /** 因 fail-fast 未尝试的 mod 名 */
  aborted: string[]
}

interface PlannedStep {
  sd: IServiceDef
  deps: ParsedDependency[]
}

/* ------------------------------ 重入防护 ------------------------------ */

let instantiatingMod: string | null = null

/** 是否处于 service 实例化（构造器 / 工厂同步执行）窗口内 */
export function isInsideInstantiation(): boolean {
  return instantiatingMod !== null
}

function enterInstantiation(modName: string): void {
  instantiatingMod = modName
}

function leaveInstantiation(): void {
  instantiatingMod = null
}

function isThenable<T>(v: T | Promise<T>): v is Promise<T> {
  return typeof v === 'object' && v !== null && typeof (v as any).then === 'function'
}

/* ------------------------------ 引擎 ------------------------------ */

export class SharedEngine {
  constructor(private readonly ctx: SharedContext) {}

  get store(): SysStateStore {
    return this.ctx.store
  }

  get registry(): Registry {
    return this.ctx.registry
  }

  get bus(): IEventService {
    return this.ctx.bus
  }

  /* ============================== 加载 ============================== */

  /**
   * 批次加载。`sys` 为本次入口提供的系统级输入（env 默认表 / per-Mod 入参）：
   * 已提供的项覆盖旧值，未提供的项沿用 store 中最近一次生效值（见《配置设计》）。
   */
  async loadBatch(mods: IMod[], sys?: ISysOptions): Promise<BatchResult> {
    // 环境默认表仅在显式提供时整体替换（随后 store 内部刷新快照）
    if (sys?.env) this.ctx.store.setEnvDefaults(sys.env)
    const res: BatchResult = { succeeded: [], pending: [], errors: [], aborted: [] }
    for (let i = 0; i < mods.length; i++) {
      const def = mods[i]
      const rec = this.ctx.store.getMod(def.name)
      // 幂等：Loaded / Loading / Unloading 再次 load 不产生状态迁移与重复事件
      if (rec && (rec.state === MS.Loaded || rec.state === MS.Loading || rec.state === MS.Unloading)) {
        continue
      }
      try {
        const outcome = await this.loadMod(def, { sys })
        if (outcome === 'loaded') res.succeeded.push(def.name)
        else res.pending.push(def.name)
      } catch (e) {
        res.errors.push(makeErrorEntry(def.name, def, e))
        res.aborted = mods.slice(i + 1).map((m) => m.name)
        break
      }
    }
    if (res.errors.length === 0) {
      res.pending = [...new Set(this.ctx.store.listMods().filter((m) => m.state === MS.Pending).map((m) => m.name))]
    }
    return res
  }

  /**
   * 单 Mod 加载时序（①-⑩，不含 settle）。
   * 返回 'loaded' | 'pending'；失败（校验 / 钩子 / 实例化 / 拦截器绑定）时完成回滚后抛错。
   */
  private async loadMod(
    def: IMod,
    opts?: { announcePending?: boolean; sys?: ISysOptions },
  ): Promise<'loaded' | 'pending'> {
    const name = def.name
    const announcePending = opts?.announcePending !== false
    if (!this.ctx.store.hasMod(name)) this.ctx.store.registerMod(def)
    let failedTag: string | undefined
    try {
      // 加载期形状校验（归属本 Mod；sys: 目标名白名单在此校验）
      this.validateModShape(def)

      // ②′ 组装系统级输入：args 按 Mod 记录（显式覆盖 / 未传沿用旧值）；env 由 resolver 取全局快照
      const explicitArgs = opts?.sys?.modArgs?.[name]
      if (explicitArgs !== undefined) this.ctx.store.setModArgs(name, explicitArgs)

      // ① 入口判定：外部依赖未满足 → Pending（不算失败、不触发钩子、不占标签）
      const missing = this.collectMissingDeps(def.serviceDefs.flatMap((sd) => sd.dependencies ?? []))
      if (missing.length > 0) {
        for (const sd of def.serviceDefs) this.ctx.store.markServicePending(name, sd.serviceTag, missing)
        // settle 重试不重复广播：只有入口判定（首次转 Pending）才发 mod:pending
        if (announcePending) {
          await this.emit('mod:pending', { modName: name, missing, timestamp: now() })
        }
        return 'pending'
      }

      // ② 置 Loading + 依赖解析 / 可见性 / 冲突预检 / 环检测
      for (const sd of def.serviceDefs) this.ctx.store.beginServiceLoad(name, sd.serviceTag)
      const plan = this.planServices(def)

      // ③ 广播 mod:loading（等待型）
      await this.emit('mod:loading', { modName: name, mod: def, timestamp: now() })

      // ④ onModLoading（抛错 = 该 Mod 失败）
      await callModHook(def, 'onModLoading', def)

      // ⑤ 逐服务实例化并即时登记（按拓扑序）
      const instanced: Record<string, IInstanceService> = {}
      for (const step of plan) {
        failedTag = step.sd.serviceTag
        const proxy = await this.instantiateStep(name, step)
        instanced[step.sd.serviceTag] = { serviceTag: step.sd.serviceTag, service: proxy }
      }
      failedTag = undefined

      // ⑥⑦ 汇总并逐个广播 service:loaded
      for (const step of plan) {
        await this.emit('service:loaded', {
          modName: name,
          serviceTag: step.sd.serviceTag,
          service: instanced[step.sd.serviceTag].service,
          timestamp: now(),
        })
      }

      // ⑧ onModLoaded
      await callModHook(def, 'onModLoaded', def, instanced)

      // ⑧′ 代理绑定（wrap / replace；失败按「钩子抛错 = 该 Mod 失败」处理）
      await this.bindProxies(def)

      // ⑨ 聚合写回 Loaded（服务全 loaded、拦截器 active/waiting 均视为就绪），广播 mod:loaded
      await this.emit('mod:loaded', { mod: def, instancedServices: instanced, timestamp: now() })
      return 'loaded'
    } catch (e) {
      await this.rollbackLoad(def, e, failedTag)
      throw e
    }
  }

  /** 加载失败回滚：逆序销毁已登记服务 → 失败服务标 error → onModError（吞错）→ mod:error */
  private async rollbackLoad(def: IMod, error: unknown, failedTag?: string): Promise<void> {
    const name = def.name
    const rec = this.ctx.store.getMod(name)
    if (rec) {
      const loadedTags = [...rec.services.values()].filter((s) => s.state === MS.Loaded).map((s) => s.serviceTag)
      for (const tag of [...loadedTags].reverse()) {
        // Loaded -> Unloading -> Unloaded；destroyServiceInstance 内部完成后续迁移与事件
        this.ctx.store.beginServiceUnload(name, tag)
        await this.destroyServiceInstance(name, tag)
      }
    }
    if (failedTag) {
      this.ctx.store.markServiceError(name, failedTag, error)
    } else if (rec) {
      const hasError = [...rec.services.values()].some((s) => s.state === MS.Error)
      if (!hasError) this.ctx.store.markModError(name, error)
    }
    await callModErrorHook(def, error)
    await this.emit('mod:error', { modName: name, mod: def, error, timestamp: now() })
  }

  /* ============================== 卸载 ============================== */

  async unloadBatch(mods: IMod[]): Promise<BatchResult> {
    const res: BatchResult = { succeeded: [], pending: [], errors: [], aborted: [] }
    for (let i = 0; i < mods.length; i++) {
      const def = mods[i]
      const name = def.name
      const rec = this.ctx.store.getMod(name)
      if (name === 'runtime') {
        res.errors.push(makeErrorEntry(name, def, new Error('[modsys] builtin "runtime" mod cannot be unloaded')))
        res.aborted = mods.slice(i + 1).map((m) => m.name)
        break
      }
      if (!rec || rec.state === MS.Unloaded) continue
      try {
        await this.unloadMod(def, rec)
        res.succeeded.push(name)
      } catch (e) {
        const extra = await this.rollbackUnload(def, e)
        res.errors.push(makeErrorEntry(name, def, e), ...extra)
        res.aborted = mods.slice(i + 1).map((m) => m.name)
        break
      }
    }
    return res
  }

  /** 单 Mod 卸载时序（①-⑧，不含 settle） */
  private async unloadMod(def: IMod, rec: ModRecord): Promise<void> {
    const name = def.name

    // ⑤ 前的实例快照（供 onModUnloaded payload）
    const instanceSnapshot = new Map<string, IService>()
    for (const svc of rec.services.values()) {
      if (svc.instance) instanceSnapshot.set(svc.serviceTag, svc.instance)
    }

    // ① 置 Unloading（存活服务）
    const aliveTags = [...rec.services.values()].filter((s) => s.state !== MS.Unloaded).map((s) => s.serviceTag)
    for (const tag of aliveTags) this.ctx.store.beginServiceUnload(name, tag)

    // ② 依赖闭包扫描：全链先 Pending，后销毁
    const allNodes: GraphServiceNode[] = this.ctx.registry.listAlive().map((e) => ({
      key: e.key,
      modName: e.modName,
      serviceTag: e.serviceTag,
      depDescs: e.depDescs,
      interfaceTag: e.interfaceTag,
    }))
    const nodeByKey = new Map(allNodes.map((n) => [n.key, n]))
    const seedKeys = new Set(aliveTags.map((t) => serviceKey(name, t)))
    const closure = dependentsClosure(seedKeys, allNodes)
    const cascadedMissingByMod = new Map<string, string[]>()
    for (const key of closure) {
      const node = nodeByKey.get(key)
      if (!node) continue
      const svc = this.ctx.store.getService(node.modName, node.serviceTag)
      if (!svc || svc.state !== MS.Loaded) continue
      const missing = this.missingRefsFor(node, seedKeys, nodeByKey)
      this.ctx.store.markServiceCascaded(node.modName, node.serviceTag, missing)
      const entry = this.ctx.registry.getInstance(key)
      if (entry?.interfaceTag) this.ctx.registry.release(entry.interfaceTag)
      const arr = cascadedMissingByMod.get(node.modName) ?? []
      arr.push(...missing)
      cascadedMissingByMod.set(node.modName, arr)
    }
    // 按 Mod 去重广播 mod:pending
    for (const [modName, missingAll] of cascadedMissingByMod) {
      await this.emit('mod:pending', { modName, missing: [...new Set(missingAll)], timestamp: now() })
    }

    // ③ 广播 mod:unloading（早于任何实例销毁）
    await this.emit('mod:unloading', { modName: name, mod: def, timestamp: now() })

    // ③′ 代理解绑（本 Mod 声明的切面随卸载失效；弹栈 / 移除 replace 即时生效）
    const icEntries = [...rec.interceptors.entries()]
    for (let idx = 0; idx < icEntries.length; idx++) {
      const [key, ic] = icEntries[idx]
      if (ic.mode === 'replace') {
        this.ctx.registry.popReplace(ic.bindingKey ?? '')
      } else {
        this.ctx.registry.popBinding(ic.bindingKey ?? bindingKeyOf(name, ic.target, ic.method, idx))
      }
      this.ctx.store.removeInterceptor(name, key)
      await this.emit('proxy:unbound', {
        modName: name,
        target: ic.target,
        mode: ic.mode,
        method: ic.method,
        timestamp: now(),
      })
    }

    // ④ onModUnloading（抛错 → 失败路径）
    await callModHook(def, 'onModUnloading', def)

    // ⑤ 逆序销毁实例（各广播一次 service:unloaded）
    for (const tag of [...aliveTags].reverse()) {
      await this.destroyServiceInstance(name, tag)
    }

    // ⑥ onModUnloaded
    const instanced: Record<string, IInstanceService> = {}
    for (const [tag, svc] of instanceSnapshot) {
      instanced[tag] = { serviceTag: tag, service: svc }
    }
    await callModHook(def, 'onModUnloaded', def, instanced)

    // ⑦ 服务全 Unloaded → 聚合 Unloaded，彻底移除记录
    this.ctx.store.unregisterMod(name)
    await this.emit('mod:unloaded', { modName: name, timestamp: now() })
  }

  /** 卸载失败回滚：恢复被卸 Mod（unloading 且有实例）+ 经激活路径恢复依赖者；无法恢复则转 Error */
  private async rollbackUnload(def: IMod, error: unknown): Promise<ModErrorEntry[]> {
    const name = def.name
    const rec = this.ctx.store.getMod(name)
    let recoverable = !!rec
    if (rec) {
      for (const svc of rec.services.values()) {
        if (svc.state === MS.Unloading) {
          if (svc.instance) {
            this.ctx.store.restoreServiceLoaded(name, svc.serviceTag)
          } else {
            // 实例已销毁，无法恢复供给
            this.ctx.store.markServiceError(name, svc.serviceTag, error)
            recoverable = false
          }
        } else if (svc.state === MS.Unloaded) {
          recoverable = false
        }
      }
    }
    // 依赖者恢复：仍 Pending 且依赖重新满足者自动激活
    const act = await this.activatePendingMods()
    await callModErrorHook(def, error)
    if (!recoverable || (rec && [...rec.services.values()].some((s) => s.state === MS.Error))) {
      this.ctx.store.markModError(name, error)
    }
    await this.emit('mod:error', { modName: name, mod: def, error, timestamp: now() })
    return act.autoErrors
  }

  /* ============================== settle 相关 ============================== */

  /**
   * 激活 Pending 服务所属 Mod（多轮直到无进展）：重建而非复用（级联 Pending 先销毁旧实例再走加载时序）。
   * 失败归属**被激活方**（转 Error、发 mod:error），不影响其它 Mod 的激活。
   */
  async activatePendingMods(): Promise<{ activated: string[]; autoErrors: ModErrorEntry[] }> {
    const activated: string[] = []
    const autoErrors: ModErrorEntry[] = []
    for (let round = 0; round < 256; round++) {
      const pendingMods = [...new Set(this.ctx.store.findPending().map((s) => s.modName))]
      if (pendingMods.length === 0) break
      let progress = false
      for (const modName of pendingMods) {
        try {
          const outcome = await this.activateMod(modName)
          if (outcome === 'loaded') {
            activated.push(modName)
            progress = true
          }
        } catch (e) {
          const rec = this.ctx.store.getMod(modName)
          const def = rec?.def ?? ({ name: modName, serviceDefs: [] } as IMod)
          autoErrors.push(makeErrorEntry(modName, def, e))
          progress = true
        }
      }
      if (!progress) break
    }
    return { activated, autoErrors }
  }

  /** 单个 Mod 的自动激活：级联 Pending 先销毁旧实例，再重走完整加载时序 */
  private async activateMod(modName: string): Promise<'loaded' | 'pending'> {
    const rec = this.ctx.store.getMod(modName)
    if (!rec) return 'pending'
    const hasPending = [...rec.services.values()].some((s) => s.state === MS.Pending)
    if (!hasPending) return 'loaded'
    // 依赖仍未满足：保留级联 Pending 旧实例，等待供给方上线后再「先销毁、后重建」
    const missing = this.collectMissingDeps(rec.def.serviceDefs.flatMap((sd) => sd.dependencies ?? []))
    if (missing.length > 0) {
      for (const svc of rec.services.values()) {
        if (svc.state === MS.Pending) this.ctx.store.markServicePending(rec.name, svc.serviceTag, missing)
      }
      return 'pending'
    }
    for (const svc of rec.services.values()) {
      if (svc.state === MS.Pending && svc.instance) {
        await this.destroyServiceInstance(modName, svc.serviceTag)
      }
    }
    return this.loadMod(rec.def, { announcePending: false })
  }

  /** settle 用：全局扫描 waiting 代理并按模式绑定（失败归属声明方 Mod：转 Error + mod:error） */
  async settleBindWaitingInterceptors(): Promise<ModErrorEntry[]> {
    const failures: ModErrorEntry[] = []
    for (const rec of this.ctx.store.findWaitingInterceptors()) {
      const modRec = this.ctx.store.getMod(rec.modName)
      // 记录登记序 == 归一化 proxies 声明序（registerMod 按序插入）
      const seq = modRec ? [...modRec.interceptors.keys()].indexOf(rec.key) : -1
      const pd = seq >= 0 ? modRec?.proxies[seq] : undefined
      if (!modRec || !pd) continue
      try {
        await this.bindOneProxy(rec.modName, rec.key, pd, seq)
      } catch (e) {
        const modRec = this.ctx.store.getMod(rec.modName)
        const def = modRec?.def ?? ({ name: rec.modName, serviceDefs: [] } as IMod)
        this.ctx.store.markModError(rec.modName, e)
        await this.emit('mod:error', { modName: rec.modName, mod: def, error: e, timestamp: now() })
        failures.push(makeErrorEntry(rec.modName, def, e))
      }
    }
    return failures
  }

  /* ============================== runtime 同步前置加载 ============================== */

  /**
   * runSys 的同步前置加载：走与 loadMod 相同的时序，但要求工厂 / 钩子 / 事件全部同步。
   * 任一环节产生 Promise 即 throw（runtime 的两个工厂内置、无 I/O，必然同步）。
   */
  preloadRuntimeSync(def: IMod): void {
    const name = def.name
    const store = this.ctx.store
    if (!store.hasMod(name)) store.registerMod(def)

    this.validateModShape(def)

    const missing = this.collectMissingDeps(def.serviceDefs.flatMap((sd) => sd.dependencies ?? []))
    if (missing.length > 0) {
      throw new Error(`[modsys] runtime preflight failed: unresolved dependencies [${missing.join(', ')}]`)
    }

    for (const sd of def.serviceDefs) store.beginServiceLoad(name, sd.serviceTag)
    const plan = this.planServices(def)

    const syncEmit = <K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): void => {
      const r = this.ctx.bus.emit(event, payload)
      if (r) throw new Error('[modsys] runtime preflight requires synchronous event listeners')
    }
    const syncHook = (fn: ((...a: any[]) => unknown) | undefined, ...args: any[]): void => {
      if (!fn) return
      const r = fn(...args)
      if (isThenable(r)) throw new Error('[modsys] runtime lifecycle hooks must be synchronous')
    }

    syncEmit('mod:loading', { modName: name, mod: def, timestamp: now() })
    syncHook(def.lifecycle?.onModLoading, def)

    const instanced: Record<string, IInstanceService> = {}
    for (const step of plan) {
      const options = buildOptions(step.sd.dependencies, this.makeResolver(name))
      enterInstantiation(name)
      let raw: IService | Promise<IService>
      try {
        raw = instantiateService(step.sd.serviceImpl, options)
      } catch (e) {
        leaveInstantiation()
        throw e
      }
      if (isThenable(raw)) {
        leaveInstantiation()
        throw new Error(
          `[modsys] runtime service factory "${name}.${step.sd.serviceTag}" must be synchronous`,
        )
      }
      leaveInstantiation()
      const proxy = this.ctx.registry.registerInstance(
        name,
        step.sd.serviceTag,
        step.sd.serviceInterfaceTag,
        step.sd.dependencies,
        raw,
      )
      if (step.sd.serviceInterfaceTag) {
        this.ctx.registry.tryOccupy(step.sd.serviceInterfaceTag, name, step.sd.serviceTag)
      }
      store.markServiceLoaded(name, step.sd.serviceTag, proxy)
      instanced[step.sd.serviceTag] = { serviceTag: step.sd.serviceTag, service: proxy }
    }

    for (const step of plan) {
      syncEmit('service:loaded', {
        modName: name,
        serviceTag: step.sd.serviceTag,
        service: instanced[step.sd.serviceTag].service,
        timestamp: now(),
      })
    }

    syncHook(def.lifecycle?.onModLoaded, def, instanced)

    // runtime 无 proxies（含过渡期 interceptors）；如声明了，必须无异步绑定动作
    if ((def.proxies?.length ?? 0) > 0 || (def.interceptors?.length ?? 0) > 0) {
      throw new Error('[modsys] builtin runtime mod must not declare proxies')
    }

    syncEmit('mod:loaded', { mod: def, instancedServices: instanced, timestamp: now() })
  }

  /* ============================== 内部：计划与校验 ============================== */

  private validateModShape(def: IMod): void {
    for (const sd of def.serviceDefs) {
      for (const desc of sd.dependencies ?? []) parseDependency(desc)
    }
    for (const pd of this.ctx.store.getMod(def.name)?.proxies ?? []) {
      parseInterceptorTarget(pd.target)
      for (const desc of pd.dependencies) parseDependency(desc)
      if (pd.mode === 'wrap') {
        if (typeof pd.handler !== 'function') {
          throw new Error(
            `[modsys] mod "${def.name}" proxy(wrap) on "${pd.target}": handler must be a factory function`,
          )
        }
      } else if (typeof pd.serviceImpl !== 'function') {
        throw new Error(
          `[modsys] mod "${def.name}" proxy(replace) on "${pd.target}": serviceImpl must be a class or factory function`,
        )
      }
    }
  }

  /** 依赖解析 / 可见性 / 接口冲突预检 / 拓扑排序（先于实例化，避免孤儿实例） */
  private planServices(def: IMod): PlannedStep[] {
    const nodes: GraphServiceNode[] = def.serviceDefs.map((sd) => ({
      key: `${def.name}.${sd.serviceTag}`,
      modName: def.name,
      serviceTag: sd.serviceTag,
      depDescs: sd.dependencies ?? [],
      interfaceTag: sd.serviceInterfaceTag,
    }))
    const order = topoSortLocal(nodes)

    // 接口标签冲突预检 + scope 显式冲突
    for (const sd of def.serviceDefs) {
      if (sd.serviceInterfaceTag) {
        if (sd.serviceScope === 'private') {
          throw new Error(
            `[modsys] mod "${def.name}" service "${sd.serviceTag}" declares both serviceScope: 'private' and serviceInterfaceTag "${sd.serviceInterfaceTag}"`,
          )
        }
        this.ctx.registry.checkConflict(sd.serviceInterfaceTag, def.name, sd.serviceTag)
      }
    }

    // 跨 Mod 引用指向 private 服务（目标已加载时）→ 归属发起引用的 Mod
    for (const sd of def.serviceDefs) {
      for (const desc of sd.dependencies ?? []) {
        const p = parseDependency(desc)
        if (p.kind !== 'mod') continue
        const targetRec = this.ctx.store.getMod(p.modName!)
        const targetSd = targetRec?.def.serviceDefs.find((d) => d.serviceTag === p.serviceTag)
        if (targetSd && targetSd.serviceScope === 'private' && !targetSd.serviceInterfaceTag) {
          throw new Error(
            `[modsys] mod "${def.name}" service "${sd.serviceTag}" references private service "${desc}" of mod "${p.modName}"`,
          )
        }
      }
    }

    return order.map((key) => {
      const sd = def.serviceDefs.find((d) => `${def.name}.${d.serviceTag}` === key)!
      return { sd, deps: (sd.dependencies ?? []).map((d) => parseDependency(d)) }
    })
  }

  /** 入口判定 / settle 判定共用：收集未满足的外部依赖（格式非法在此抛错） */
  private collectMissingDeps(descs: DependencyDesc[]): string[] {
    const missing: string[] = []
    for (const desc of descs) {
      const p = parseDependency(desc)
      if (p.kind === 'interface') {
        if (!this.ctx.registry.findInterfaceOwner(p.interfaceTag!)) missing.push(p.interfaceTag!)
      } else if (p.kind === 'mod') {
        const svc = this.ctx.store.getService(p.modName!, p.serviceTag!)
        if (!svc || svc.state !== MS.Loaded || !svc.active) missing.push(`${p.modName}.${p.serviceTag}`)
      }
      // local 依赖由拓扑排序保证顺序；sys: 引用为容器组装的本地值，永不缺失
    }
    return [...new Set(missing)]
  }

  /* ============================== 内部：代理（wrap / replace） ============================== */

  /** 加载侧 ⑧′：绑定本 Mod 的 waiting 代理；失败时解绑 / 移除本次已绑定项 */
  private async bindProxies(def: IMod): Promise<void> {
    const rec = this.ctx.store.getMod(def.name)
    if (!rec) return
    const bound: Array<{ mode: 'wrap' | 'replace'; key: string }> = []
    try {
      for (let i = 0; i < rec.proxies.length; i++) {
        const pd = rec.proxies[i]
        const key = interceptorKeyOf(pd.target, pd.method ?? null, i)
        const ic = rec.interceptors.get(key)
        if (!ic || ic.state !== 'waiting') continue
        const bk = await this.bindOneProxy(def.name, key, pd, i)
        if (bk) bound.push({ mode: pd.mode, key: bk })
      }
    } catch (e) {
      for (const b of [...bound].reverse()) {
        if (b.mode === 'replace') {
          const rp = this.ctx.registry.popReplace(b.key)
          if (rp) this.ctx.store.resetInterceptorWaiting(rp.aspectModName, rp.interceptorKey)
        } else {
          const binding = this.ctx.registry.getBinding(b.key)
          this.ctx.registry.popBinding(b.key)
          if (binding) {
            this.ctx.store.resetInterceptorWaiting(binding.aspectModName, binding.interceptorKey)
          }
        }
      }
      throw e
    }
  }

  /**
   * 绑定单个 waiting 代理；未就绪（目标未加载 / 依赖未满足）返回 null 保持 waiting。
   * 成功返回定位键（wrap=bindingKey，replace=recordKey）；失败抛错（归属声明方 Mod）。
   * seq = 该代理在归一化 proxies 中的声明序（同 target/method 的多条声明按序叠加，键唯一）。
   */
  private async bindOneProxy(
    modName: string,
    key: string,
    pd: NormalizedProxyDef,
    seq: number,
  ): Promise<string | null> {
    const rec = this.ctx.store.getMod(modName)
    const ic = rec?.interceptors.get(key)
    if (!rec || !ic || ic.state !== 'waiting') return null
    const target = pd.target
    const method = pd.mode === 'wrap' ? pd.method : null

    // 目标就绪检查（replace 与 wrap 同规则：未存活则 waiting）
    const parsedTarget = parseInterceptorTarget(target)
    const targetEntry = this.resolveInterceptorTarget(parsedTarget)
    if (!targetEntry) return null

    // 依赖满足检查（replace 的 dependencies 属于代理实现自身）
    const missing = this.collectMissingDeps(pd.dependencies)
    if (missing.length > 0) return null

    if (pd.mode === 'replace') {
      return this.bindReplace(modName, key, pd, targetEntry.key)
    }

    // method 指定时校验目标属性存在且为函数（全方法模式不检查）
    if (method != null) {
      const v = Reflect.get(targetEntry.raw, method, targetEntry.raw)
      if (typeof v !== 'function') {
        throw new Error(
          `[modsys] mod "${modName}" proxy(wrap) on "${target}": method "${method}" is not a function of "${targetEntry.key}"`,
        )
      }
    }

    const bk = bindingKeyOf(modName, target, method, seq)
    // handler 复用：目标被卸 / 替换后重绑时，沿用已实例化的 handler，仅更换包装对象
    // （binding 记录在目标下线时保留于 registry，切面卸载才释放）
    const existing = this.ctx.registry.getBinding(bk)
    let handler: unknown
    if (existing) {
      handler = existing.handler
    } else {
      // 组装 options → 调用工厂（可 await）；工厂只调用一次
      const options = buildOptions(pd.dependencies, this.makeResolver(modName))
      enterInstantiation(modName)
      let produced: unknown
      try {
        produced = pd.handler(options)
      } catch (e) {
        leaveInstantiation()
        throw e
      }
      if (isThenable(produced)) {
        leaveInstantiation()
        handler = await produced
      } else {
        leaveInstantiation()
        handler = produced
      }
    }
    if (typeof handler !== 'function') {
      throw new Error(
        `[modsys] mod "${modName}" proxy(wrap) handler factory on "${target}" must return a function`,
      )
    }

    this.ctx.registry.pushBinding({
      bindingKey: bk,
      aspectModName: modName,
      target,
      targetKey: targetEntry.key,
      method,
      interceptorKey: key,
      handler: handler as any,
    })
    this.ctx.store.markInterceptorBound(modName, key, bk)
    await this.emit('proxy:bound', { modName, target, mode: 'wrap', method, timestamp: now() })
    return bk
  }

  /**
   * replace 绑定：实例化代理实现并登记进 registry replace 表。
   * 稳定 Proxy 的 getImpl 立即改指新实现——已注入消费者与后续引用同时生效。
   */
  private async bindReplace(
    modName: string,
    key: string,
    pd: NormalizedProxyDef & { mode: 'replace' },
    targetKey: string,
  ): Promise<string> {
    const options = buildOptions(pd.dependencies, this.makeResolver(modName))
    enterInstantiation(modName)
    let produced: unknown
    try {
      produced = instantiateService(pd.serviceImpl, options)
    } catch (e) {
      leaveInstantiation()
      throw e
    }
    if (isThenable(produced)) {
      leaveInstantiation()
      produced = await produced
    } else {
      leaveInstantiation()
    }
    if (typeof produced !== 'object' && typeof produced !== 'function') {
      throw new Error(
        `[modsys] mod "${modName}" proxy(replace) on "${pd.target}": serviceImpl must produce a service instance`,
      )
    }
    const rk = this.ctx.registry.pushReplace({
      aspectModName: modName,
      target: pd.target,
      targetKey,
      impl: produced as IService,
      interceptorKey: key,
    })
    this.ctx.store.markInterceptorBound(modName, key, rk)
    await this.emit('proxy:bound', { modName, target: pd.target, mode: 'replace', method: null, timestamp: now() })
    return rk
  }

  private resolveInterceptorTarget(ref: ReturnType<typeof parseInterceptorTarget>) {
    if (ref.kind === 'interface') {
      const owner = this.ctx.registry.findInterfaceOwner(ref.interfaceTag)
      if (!owner) return undefined
      const entry = this.ctx.registry.getInstance(owner.key)
      return entry
    }
    const key = serviceKey(ref.modName, ref.serviceTag)
    const svc = this.ctx.store.getService(ref.modName, ref.serviceTag)
    if (!svc || svc.state !== MS.Loaded || !svc.active) return undefined
    return this.ctx.registry.getInstance(key)
  }

  /* ============================== 内部：实例化与销毁 ============================== */

  private async instantiateStep(modName: string, step: PlannedStep): Promise<IService> {
    const options = buildOptions(step.sd.dependencies, this.makeResolver(modName))
    enterInstantiation(modName)
    let produced: IService | Promise<IService>
    try {
      produced = instantiateService(step.sd.serviceImpl, options)
    } catch (e) {
      leaveInstantiation()
      throw e
    }
    let raw: IService
    if (isThenable(produced)) {
      leaveInstantiation()
      raw = await produced
    } else {
      leaveInstantiation()
      raw = produced
    }
    const proxy = this.ctx.registry.registerInstance(
      modName,
      step.sd.serviceTag,
      step.sd.serviceInterfaceTag,
      step.sd.dependencies,
      raw,
    )
    if (step.sd.serviceInterfaceTag) {
      this.ctx.registry.tryOccupy(step.sd.serviceInterfaceTag, modName, step.sd.serviceTag)
    }
    this.ctx.store.markServiceLoaded(modName, step.sd.serviceTag, proxy)
    return proxy
  }

  /**
   * 销毁服务实例：弹掉其拦截栈（目标下线 → 拦截器回 waiting 并发 unbound）→
   * 释放标签 → 广播 service:unloaded → 清理状态。
   */
  private async destroyServiceInstance(modName: string, tag: string): Promise<void> {
    const key = serviceKey(modName, tag)
    const affected = this.ctx.registry.removeInstance(key)
    for (const b of affected) {
      this.ctx.store.resetInterceptorWaiting(b.aspectModName, b.interceptorKey)
        // replace 声明不受目标下线影响（代理实例独立存活），此处仅 wrap binding
        await this.emit('proxy:unbound', {
          modName: b.aspectModName,
          target: b.target,
          mode: 'wrap',
          method: b.method,
          timestamp: now(),
        })
    }
    const svc = this.ctx.store.getService(modName, tag)
    const proxy = svc?.instance
    await this.emit('service:unloaded', {
      modName,
      serviceTag: tag,
      service: (proxy ?? {}) as IService,
      timestamp: now(),
    })
    if (!svc) return
    if (svc.state === MS.Pending) {
      // 级联 Pending 旧实例：内部扩展边清理（Pending 无合法迁移到 Unloaded）
      this.ctx.store.discardPendingInstance(modName, tag)
      return
    }
    if (svc.state !== MS.Unloading && svc.state !== MS.Unloaded) {
      // 加载回滚路径：Loaded / Loading / Error 统一先入 Unloading，保证迁移合法
      this.ctx.store.beginServiceUnload(modName, tag)
    }
    this.ctx.store.dropServiceInstance(modName, tag)
    this.ctx.store.markServiceUnloaded(modName, tag)
  }

  /* ============================== 内部：DI resolver ============================== */

  /**
   * 把解析后的引用解析为真实值，注入 options：
   * - interface / mod / local → 服务 proxy（含可见性校验）；
   * - sys:env / sys:args → 容器组装的只读上下文对象（非服务，永不失败）。
   */
  private makeResolver(modName: string) {
    return (parsed: ParsedDependency): unknown => {
      if (parsed.kind === 'sys') {
        return parsed.sysTarget === 'env'
          ? this.ctx.store.currentEnv()
          : this.ctx.store.getModArgs(modName)
      }
      if (parsed.kind === 'interface') {
        const owner = this.ctx.registry.findInterfaceOwner(parsed.interfaceTag!)
        if (!owner) {
          throw new Error(
            `[modsys] mod "${modName}" depends on interface "${parsed.interfaceTag}" which has no live provider`,
          )
        }
        return owner.proxy
      }
      if (parsed.kind === 'mod') {
        const rec = this.ctx.store.getMod(parsed.modName!)
        const targetSd = rec?.def.serviceDefs.find((d) => d.serviceTag === parsed.serviceTag)
        if (targetSd?.serviceScope === 'private' && !targetSd.serviceInterfaceTag) {
          throw new Error(
            `[modsys] mod "${modName}" cannot reference private service "mod:${parsed.modName}.${parsed.serviceTag}"`,
          )
        }
        const entry = this.ctx.registry.getInstance(serviceKey(parsed.modName!, parsed.serviceTag!))
        if (!entry) {
          throw new Error(
            `[modsys] mod "${modName}" depends on "mod:${parsed.modName}.${parsed.serviceTag}" which is not loaded`,
          )
        }
        return entry.proxy
      }
      const entry = this.ctx.registry.getInstance(serviceKey(modName, parsed.serviceTag!))
      if (!entry) {
        throw new Error(
          `[modsys] mod "${modName}" depends on local service "${parsed.serviceTag}" which is not loaded`,
        )
      }
      return entry.proxy
    }
  }

  /* ============================== 内部：工具 ============================== */

  private missingRefsFor(node: GraphServiceNode, seedKeys: Set<string>, nodeByKey: Map<string, GraphServiceNode>): string[] {
    const out: string[] = []
    for (const desc of node.depDescs) {
      const p = parseDependency(desc)
      if (p.kind === 'local') {
        const k = `${node.modName}.${p.serviceTag}`
        if (seedKeys.has(k)) out.push(k)
      } else if (p.kind === 'mod') {
        const k = `${p.modName}.${p.serviceTag}`
        if (seedKeys.has(k)) out.push(k)
      } else if (p.kind === 'interface') {
        for (const seedKey of seedKeys) {
          if (nodeByKey.get(seedKey)?.interfaceTag === p.interfaceTag) {
            out.push(p.interfaceTag!)
            break
          }
        }
      }
      // sys: 引用不构成服务间依赖边，不参与级联扫描
    }
    return out
  }

  private async emit<K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): Promise<void> {
    const r = this.ctx.bus.emit(event, payload)
    if (r) await r
  }
}
