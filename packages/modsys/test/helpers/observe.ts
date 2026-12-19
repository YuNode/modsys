/** 观测 Mod：经 DI 注入 IEventService / ISysService，收集事件与终态（runSys 无法直接监听总线）。 */
import type { IEventService, IMod, ISysService, ModEventMap } from '../../src/types.js'
import { EVENT_NAMES, type Recorder } from './timeline.js'

export type Terminal = 'ready' | 'error'

export interface SysObserverOptions {
  /** 每个已知事件派发时回调（可返回 Promise 以验证「等待型 emit」） */
  onEvent?: (name: keyof ModEventMap, payload: ModEventMap[keyof ModEventMap]) => void | Promise<void>
  /** sys:ready 回调（同步执行；返回 Promise 会延迟终态 emit 的完成） */
  onReady?: (sys: ISysService) => void | Promise<void>
  /** sys:error 回调 */
  onError?: (payload: ModEventMap['sys:error'], sys: ISysService) => void | Promise<void>
}

export interface SysObserver {
  mod: IMod
  /** sys:ready / sys:error 二者恰好其一 resolve */
  terminal: Promise<Terminal>
}

/**
 * 观测 Mod：排在批次最前可避免被 fail-fast 中止而丢失观测。
 * 会把全部已知事件写入共享 recorder，并在终态处插入标记、resolve terminal。
 */
export function createSysObserverMod(
  recorder: Recorder,
  label = 'observer',
  opts: SysObserverOptions = {},
): SysObserver {
  let resolveTerminal!: (t: Terminal) => void
  const terminal = new Promise<Terminal>((res) => {
    resolveTerminal = res
  })

  class Observer {
    constructor(options: { eventService: IEventService; sysService: ISysService }) {
      for (const name of EVENT_NAMES) {
        options.eventService.on(name, (payload) => {
          recorder.timeline.push({ type: 'event', name, payload })
          if (opts.onEvent) return opts.onEvent(name, payload)
        })
      }
      options.eventService.on('sys:ready', (p) => {
        recorder.mark(`sys:ready:${p.timestamp}`)
        const r = opts.onReady?.(options.sysService)
        resolveTerminal('ready')
        return r
      })
      options.eventService.on('sys:error', (p) => {
        recorder.mark(`sys:error:${p.errors.length}/${p.aborted?.length ?? 0}`)
        const r = opts.onError?.(p, options.sysService)
        resolveTerminal('error')
        return r
      })
    }
  }

  return {
    mod: {
      name: label,
      serviceDefs: [
        {
          serviceTag: 'observer',
          serviceImpl: Observer,
          dependencies: ['mod:runtime.eventService', 'mod:runtime.sysService'],
        },
      ],
    },
    terminal,
  }
}
