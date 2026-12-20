/**
 * lifecycle-observe.registry：生命周期观察注册表（只读旁路）。
 *
 * - 由 `ISysService.registerLifecycleObserveDef` 驱动：校验定义 → 组装 options → 调用
 *   handler 工厂 → 按 events 订阅总线；目标事件到达时按 `target` 精确匹配（payload.modName）。
 * - 归属治理：owner（注册归属窗口）为 **per-container** 状态，由本注册表持有：
 *   引擎在 service / lifecycle.service / wrap handler 工厂 / 生命周期方法执行期间经
 *   `setOwner` 写入（与 SharedContext.instantiation 同步），注册时捕获；
 *   `unregisterByOwner` 由引擎在注册方卸载 / 失败收尾时调用，避免监听残留。
 * - 失败隔离：注册过程（校验 / 依赖解析 / handler 工厂）的任何异常一律记录后忽略并返回
 *   空注销函数；运行期 handler 抛错同样记录忽略——既不影响目标 Mod，也不影响注册方成败。
 * - evt 以浅拷贝传给 handler（只读语义）；handler 为异步时其 Promise 并入总线的等待链
 *   （与框架「事件派发完毕」契约一致）。
 */

import type {
  IEventService,
  ILifecycleObserveDef,
  IModLifecycleEvent,
  LifecycleEventType,
} from '../../types.js'
import type { Registry } from '../di/registry.js'
import { buildOptions } from '../di/instantiator.js'
import { createServiceResolver } from '../di/resolver.js'
import type { SysStateStore } from '../../sys-state/store.js'
import { logger } from '../../utils/logger.js'

/** 可选订阅的生命周期事件闭集（与 IModLifecycleEventMap 一一对应） */
const OBSERVABLE_EVENTS: ReadonlySet<string> = new Set<LifecycleEventType>([
  'mod:loading',
  'mod:loaded',
  'mod:error',
  'mod:unloading',
  'mod:unloaded',
])

interface ObserveEntry {
  /** 注册方 Mod（引擎窗口内捕获）；undefined = 窗口外注册，需自行注销 */
  owner: string | undefined
  offs: Array<() => void>
}

export interface LifecycleObserveRegistryDeps {
  bus: IEventService
  registry: Registry
  store: SysStateStore
}

export class LifecycleObserveRegistry {
  private readonly entries: ObserveEntry[] = []
  /** 注册归属窗口：当前正代表某 Mod 执行的 Mod 名；null = 窗口外 */
  private currentOwner: string | null = null

  constructor(private readonly deps: LifecycleObserveRegistryDeps) {}

  /** 进入 / 离开注册归属窗口；引擎成对调用（per-container 状态） */
  setOwner(name: string | null): void {
    this.currentOwner = name
  }

  /** 当前注册归属窗口对应的 Mod 名；null 表示窗口外 */
  getOwner(): string | null {
    return this.currentOwner
  }

  /** 当前存活的观察注册数（测试 / 诊断用） */
  get size(): number {
    return this.entries.length
  }

  /**
   * 注册一条观察。成功返回注销函数；任何失败（格式非法 / 依赖未满足 / handler 工厂抛错）
   * 均记录后忽略，返回空注销函数——绝不把异常抛回注册方（失败隔离契约）。
   */
  register(def: ILifecycleObserveDef, owner: string | undefined): () => void {
    const fail = (reason: string): (() => void) => {
      logger.warn(
        `[modsys] lifecycle observe registration ignored (owner: ${owner ?? '<none>'}): ${reason}`,
      )
      return () => {}
    }

    let targetName: string
    let events: LifecycleEventType[]
    let handlerFn: (evt: IModLifecycleEvent) => void | Promise<void>
    try {
      targetName = parseObserveTarget(def?.target)
      events = parseObserveEvents(def?.events)
      if (typeof def?.handler !== 'function') {
        return fail('handler must be a factory function')
      }
      // 窗口外注册（owner 为 undefined）时以空串作为解析上下文：sys:args 解析为空对象
      const options = buildOptions(def.dependencies, createServiceResolver(this.deps, owner ?? ''))
      const produced = def.handler(options)
      if (typeof produced !== 'function') {
        return fail('handler factory must return a function')
      }
      handlerFn = produced
    } catch (e) {
      return fail(String(e instanceof Error ? e.message : e))
    }

    const offs: Array<() => void> = []
    try {
      for (const event of events) {
        offs.push(
          this.deps.bus.on(event, (payload) => {
            // mod:loaded 的 payload 无 modName，统一回退 mod.name
            const name = 'modName' in payload ? payload.modName : payload.mod.name
            if (name !== targetName) return
            // 浅拷贝 + 补 event 判别字段：观察 evt 与 IModLifecycleEvent 完全对齐（总线原生 payload 无该字段）；
            // async 使观察处理并入总线等待链
            return (async () => {
              try {
                await handlerFn({ ...(payload as object), event } as unknown as IModLifecycleEvent)
              } catch (err) {
                logger.warn(
                  `[modsys] lifecycle observe handler threw (ignored): target=${def.target}, event=${event}`,
                  err,
                )
              }
            })()
          }),
        )
      }
    } catch (e) {
      // 理论上 bus.on 不抛错，防御性清理已订阅项
      for (const off of offs) off()
      return fail(String(e instanceof Error ? e.message : e))
    }

    const entry: ObserveEntry = { owner, offs }
    this.entries.push(entry)
    return () => {
      const idx = this.entries.indexOf(entry)
      if (idx < 0) return
      this.entries.splice(idx, 1)
      for (const off of offs) off()
    }
  }

  /** 注销某注册方的全部观察（引擎在其卸载 / 失败收尾时调用） */
  unregisterByOwner(owner: string): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]
      if (entry.owner !== owner) continue
      this.entries.splice(i, 1)
      for (const off of entry.offs) off()
    }
  }
}

/** target 仅接受精确 'mod:<name>'；名字规则与 Mod 一致（非空、不含 '.'） */
function parseObserveTarget(target: unknown): string {
  if (typeof target !== 'string' || !target.startsWith('mod:')) {
    throw new Error(`invalid lifecycle observe target "${String(target)}": expected "mod:<name>"`)
  }
  const name = target.slice('mod:'.length)
  if (!name || name.includes('.')) {
    throw new Error(`invalid lifecycle observe target "${target}": name must be non-empty and must not contain "."`)
  }
  return name
}

function parseObserveEvents(events: unknown): LifecycleEventType[] {
  if (!Array.isArray(events) || events.some((e) => typeof e !== 'string' || !OBSERVABLE_EVENTS.has(e))) {
    throw new Error(`invalid lifecycle observe events: expected a subset of [${[...OBSERVABLE_EVENTS].join(', ')}]`)
  }
  return [...new Set(events as LifecycleEventType[])]
}
