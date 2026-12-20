import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness } from '../../helpers/harness.js'
import { recordEvents } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'

installSequenceClock()
after(() => uninstallClock())

class EchoService implements IService {}

function provider(): IMod {
  return makeMod({
    name: 'auth',
    serviceDefs: [
      makeServiceDef({
        serviceTag: 'token',
        serviceImpl: class {
          who(): string {
            return 'v1'
          }
        },
        serviceInterfaceTag: 'ITokenService',
      }),
    ],
  })
}

describe('integration/lifecycle：生命周期服务（ILifecycleDef）', () => {
  it('dependencies 注入其他 Mod 的服务；options 按别名组装', async () => {
    const h = createHarness()
    await h.loadMods([provider()])

    let injected = ''
    const mod = makeMod({
      name: 'app',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['t=interface:ITokenService'],
        service: (opts: { t: { who(): string } }) => {
          injected = opts.t.who()
          return {}
        },
      },
    })
    const outcome = await h.loadMods([mod])
    assert.deepEqual(outcome.succeeded, ['app'])
    assert.equal(injected, 'v1')
  })

  it('dependencies 未满足：随入口判定进入 Pending，提供方上线后自动激活并重走时序', async () => {
    const h = createHarness()
    const marks: string[] = []
    // 携带一个 serviceDef：Mod 的 Pending 状态由服务记录承载（lifecycle-only Mod 无此载体）
    const app = makeMod({
      name: 'app',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['t=interface:ITokenService'],
        service: () => ({
          onModLoaded: () => {
            marks.push('loaded')
          },
        }),
      },
    })
    const recorder = recordEvents(h.bus)

    const out1 = await h.loadMods([app])
    assert.deepEqual(out1.pending, ['app'])
    assert.deepEqual(recorder.names(), ['mod:pending'], 'Pending 不触发任何生命周期钩子')

    await h.loadMods([provider()])
    assert.deepEqual(marks, ['loaded'], '依赖满足后自动激活并触发 onModLoaded')
  })

  it('禁止依赖本 Mod 自身的服务：local / mod:self 均在加载期报错', async () => {
    const h = createHarness()

    const localRef = makeMod({
      name: 'self-local',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: { dependencies: ['s'], service: () => ({}) },
    })
    const p1 = await h.loadMods([localRef]).then(
      () => null,
      (e) => e,
    )
    assert.ok(p1 && p1.errors.length === 1)
    assert.match(String(p1.errors[0].error), /must not reference its own services/)

    const selfRef = makeMod({
      name: 'self-mod',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: { dependencies: ['mod:self-mod.s'], service: () => ({}) },
    })
    const p2 = await h.loadMods([selfRef]).then(
      () => null,
      (e) => e,
    )
    assert.ok(p2 && p2.errors.length === 1)
    assert.match(String(p2.errors[0].error), /must not reference its own services/)
  })

  it('每次加载创建新实例：卸载后重新加载不复用旧实例', async () => {
    const h = createHarness()
    const events: number[] = []
    let seq = 0
    const mod: IMod = makeMod({
      name: 'm',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        service: () => {
          const id = ++seq
          events.push(id)
          return {
            onModUnloaded: () => {
              events.push(-id)
            },
          }
        },
      },
    })

    await h.loadMods([mod])
    await h.unloadMods([mod])
    await h.loadMods([mod])
    assert.deepEqual(events, [1, -1, 2], '第二次加载使用新实例（旧实例已随卸载释放）')
  })

  it('service 非函数：加载期报错', async () => {
    const h = createHarness()
    const bad = makeMod({
      name: 'bad',
      serviceDefs: [],
      lifecycle: { service: {} as unknown as () => object },
    })
    const p = await h.loadMods([bad]).then(
      () => null,
      (e) => e,
    )
    assert.ok(p && p.errors.length === 1)
    assert.match(String(p.errors[0].error), /factory function/)
  })

  it('onModLoading / onModError 可用：独立于 serviceDefs，实例化前与回滚后均有实例', async () => {
    const h = createHarness()
    const marks: string[] = []

    const ok = makeMod({
      name: 'ok',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        service: () => ({
          onModLoading: () => {
            marks.push('loading')
          },
        }),
      },
    })
    await h.loadMods([ok])
    assert.deepEqual(marks, ['loading'])

    const failing = makeMod({
      name: 'failing',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: class {
            constructor() {
              throw new Error('boom')
            }
          },
        }),
      ],
      lifecycle: {
        service: () => ({
          onModError: () => {
            marks.push('error')
          },
        }),
      },
    })
    await h.loadMods([failing]).then(
      () => null,
      () => null,
    )
    assert.deepEqual(marks, ['loading', 'error'], '失败回滚不影响生命周期实例存活')
  })

  it('异步工厂与异步钩子被 await：异步钩子抛错归因该 Mod', async () => {
    const h = createHarness()
    const mod = makeMod({
      name: 'async',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        service: async () => ({
          onModLoading: async () => {
            throw new Error('async hook boom')
          },
        }),
      },
    })
    const p = await h.loadMods([mod]).then(
      () => null,
      (e) => e,
    )
    assert.ok(p && p.errors.length === 1)
    assert.equal(p.errors[0].modName, 'async')
    assert.match(String(p.errors[0].error), /async hook boom/)
  })
})
