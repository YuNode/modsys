/** 事件 + 钩子时间线记录器：事件是本框架唯一对外观测面，时序契约据此断言。 */
import type { IEventService, ModEventMap } from '../../src/types.js'

export const EVENT_NAMES = [
  'mod:pending',
  'mod:loading',
  'mod:loaded',
  'mod:error',
  'mod:unloading',
  'mod:unloaded',
  'service:loaded',
  'service:unloaded',
  'interceptor:bound',
  'interceptor:unbound',
  'mod:replaced',
  'sys:ready',
  'sys:error',
] as const satisfies readonly (keyof ModEventMap)[]

export type TimelineEntry = { type: 'event'; name: string; payload: unknown } | { type: 'mark'; name: string }

export interface Recorder {
  timeline: TimelineEntry[]
  /** 在任意时机插入标记，用于与钩子 / 断言点对齐 */
  mark: (label: string) => void
  /** 仅事件名（保序） */
  names: () => string[]
  /** 事件名 + 钩子标记混合（保序） */
  all: () => string[]
}

/** 纯记录器（不绑定总线）：供无法直接监听总线的入口（如 runSys）经观测 Mod 写入。 */
export function createRecorder(): Recorder {
  const timeline: TimelineEntry[] = []
  return {
    timeline,
    mark: (label) => timeline.push({ type: 'mark', name: label }),
    names: () => timeline.filter((t) => t.type === 'event').map((t) => t.name),
    all: () => timeline.map((t) => t.name),
  }
}

export function recordEvents(event: IEventService): Recorder {
  const recorder = createRecorder()
  for (const name of EVENT_NAMES) {
    event.on(name, (payload) => {
      recorder.timeline.push({ type: 'event', name, payload })
    })
  }
  return recorder
}

/** 事件 payload 的便捷读取（测试内使用） */
export function payloadOf(recorder: Recorder, name: string): any {
  const entry = recorder.timeline.find((t) => t.type === 'event' && t.name === name)
  if (!entry || entry.type !== 'event') throw new Error(`event not found in timeline: ${name}`)
  return entry.payload
}
