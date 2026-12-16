import type { IEventService, ModEventMap } from '../types.js'
import { logger } from '../utils/logger.js'

/** listener 存储结构（返回 any：便于与 IEventService 的 void | Promise<void> 签名互转） */
type Listener = (payload: any) => any

function isThenable(v: unknown): v is Promise<unknown> {
  return typeof v === 'object' && v !== null && typeof (v as any).then === 'function'
}

/**
 * EventBus：IEventService 的实现。
 *
 * - `emit` 为**等待型**：按注册顺序串行触发全部 listener，并等待所有异步 listener 执行完毕；
 *   无异步 listener 时同步完成、返回 void；否则返回 Promise。
 * - listener 抛错 / reject 被记录后忽略，绝不影响容器运行与 emit 的 resolve。
 */
export class EventBus implements IEventService {
  private listeners = new Map<keyof ModEventMap, Set<Listener>>()

  on<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void {
    this.add(event, listener as Listener)
    return () => {
      this.off(event, listener as Listener)
    }
  }

  once<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void {
    const wrapper: Listener = (payload) => {
      this.off(event, wrapper)
      return (listener as Listener)(payload)
    }
    this.add(event, wrapper)
    return () => {
      this.off(event, wrapper)
    }
  }

  off<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): void {
    const set = this.listeners.get(event)
    if (set) {
      set.delete(listener as Listener)
      if (set.size === 0) this.listeners.delete(event)
    }
  }

  clear(event?: keyof ModEventMap): void {
    if (event === undefined) {
      this.listeners.clear()
    } else {
      this.listeners.delete(event)
    }
  }

  listenerCount(event: keyof ModEventMap): number {
    return this.listeners.get(event)?.size ?? 0
  }

  emit<K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): void | Promise<void> {
    const set = this.listeners.get(event)
    if (!set || set.size === 0) return undefined

    // 依次串行触发；任一 listener 返回 Promise 则整体转入等待模式
    let chain: Promise<void> | undefined
    for (const listener of [...set]) {
      if (chain === undefined) {
        chain = this.invokeSyncFirst(listener, payload)
      } else {
        chain = chain.then(() => this.invokeAsync(listener, payload))
      }
    }
    return chain
  }

  /** 第一个 listener：尝试同步完成；若产生 Promise 则转为等待链 */
  private invokeSyncFirst(listener: Listener, payload: unknown): Promise<void> | undefined {
    let result: unknown
    try {
      result = listener(payload)
    } catch (e) {
      logger.warn(`event listener for a modsys event threw (ignored):`, e)
      return undefined
    }
    if (isThenable(result)) {
      return Promise.resolve(result).then(
        () => undefined,
        (e) => {
          logger.warn(`event listener rejected (ignored):`, e)
        },
      )
    }
    return undefined
  }

  /** 后续 listener：始终经 promise 链串行 */
  private async invokeAsync(listener: Listener, payload: unknown): Promise<void> {
    try {
      await listener(payload)
    } catch (e) {
      logger.warn(`event listener threw or rejected (ignored):`, e)
    }
  }

  private add(event: keyof ModEventMap, listener: Listener): void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }
}

export function createEventBus(): IEventService {
  return new EventBus()
}
