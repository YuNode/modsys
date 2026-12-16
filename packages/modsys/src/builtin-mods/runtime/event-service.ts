/**
 * builtin-mods/runtime/event-service.ts：薄适配层。
 *
 * 本身不含业务逻辑，只把 events（EventBus）包装成 service 形态，
 * 使系统能力以「可被 DI 注入、可被加载时序统一管理」的方式暴露。
 */

import type { IEventService, ModEventMap } from '../../types.js'

export class EventServiceImpl implements IEventService {
  constructor(private readonly bus: IEventService) {}

  on<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void {
    return this.bus.on(event, listener)
  }

  once<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void {
    return this.bus.once(event, listener)
  }

  off<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): void {
    this.bus.off(event, listener)
  }

  emit<K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): void | Promise<void> {
    return this.bus.emit(event, payload)
  }

  clear(event?: keyof ModEventMap): void {
    this.bus.clear(event)
  }

  listenerCount(event: keyof ModEventMap): number {
    return this.bus.listenerCount(event)
  }
}
