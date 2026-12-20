import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { recordEvents, payloadOf, type Recorder } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef, recordingLifecycle, ThrowingService } from '../../helpers/mods.js'
import { EventBus } from '../../../src/events/bus.js'
import { Registry } from '../../../src/runtime-support/di/registry.js'
import { SysStateStore } from '../../../src/sys-state/store.js'
import { createLoadModsUseCase } from '../../../src/actions/load-mods/index.js'

installSequenceClock()
after(() => uninstallClock())

interface Scenario {
  h: Harness
  recorder: Recorder
}

function scenario(): Scenario {
  const h = createHarness()
  return { h, recorder: recordEvents(h.bus) }
}

class EchoService implements IService {
  constructor(public readonly options: Record<string, unknown>) {}
  echo(): string {
    return 'echo'
  }
}

function tokenMod(name = 'auth'): IMod {
  return makeMod({
    name,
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

function consumerMod(dep = 't=interface:ITokenService'): IMod {
  return makeMod({
    name: 'consumer',
    serviceDefs: [makeServiceDef({ serviceTag: 'svc', serviceImpl: EchoService, dependencies: [dep] })],
  })
}

describe('integration/load：成功路径时序（①-⑩）', () => {
  it('事件与钩子交错顺序固定；service:loaded 逐实例广播；mod:loaded 携带实例映射', async () => {
    const { h, recorder } = scenario()
    const mod = makeMod({
      name: 'app',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'a', serviceImpl: EchoService, dependencies: [] }),
        makeServiceDef({ serviceTag: 'b', serviceImpl: EchoService, dependencies: ['a'] }),
      ],
      lifecycle: recordingLifecycle((n) => recorder.mark(n)),
    })

    const outcome = await h.loadMods([mod])
    assert.deepEqual(outcome.succeeded, ['app'])
    assert.deepEqual(outcome.pending, [])
    assert.equal(outcome.errors.length, 0)

    assert.deepStrictEqual(recorder.all(), [
      'mod:loading',
      'onModLoading',
      'service:loaded',
      'service:loaded',
      'onModLoaded',
      'mod:loaded',
    ])

    const loaded = payloadOf(recorder, 'mod:loaded')
    assert.deepEqual(Object.keys(loaded.instancedServices).sort(), ['a', 'b'])
    const svcEvents = recorder.timeline.filter(
      (t): t is { type: 'event'; name: string; payload: any } =>
        t.type === 'event' && t.name === 'service:loaded',
    )
    assert.equal(svcEvents.length, 2)
    for (const e of svcEvents) {
      assert.equal(loaded.instancedServices[e.payload.serviceTag].service, e.payload.service)
    }
  })
})

describe('integration/load：入口判定与初始 Pending', () => {
  it('依赖未满足：恰一次 mod:pending，不视为失败、无钩子、Promise resolve', async () => {
    const { h, recorder } = scenario()
    const outcome = await h.loadMods([consumerMod()])
    assert.deepEqual(outcome.pending, ['consumer'])

    assert.deepStrictEqual(recorder.names(), ['mod:pending'])
    const pending = payloadOf(recorder, 'mod:pending')
    assert.equal(pending.modName, 'consumer')
    assert.deepEqual(pending.missing, ['ITokenService'])

    // 提供方上线后由 settle 自动激活，完整重走加载时序
    const outcome2 = await h.loadMods([tokenMod()])
    assert.deepEqual(outcome2.succeeded, ['auth'])

    const names = recorder.names()
    assert.equal(names.filter((n) => n === 'mod:pending').length, 1, 'Pending 只广播一次')
    const idxProvider = names.indexOf('mod:loading')
    assert.ok(idxProvider > 0)
    assert.deepStrictEqual(names.slice(idxProvider), [
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      'mod:loading',
      'service:loaded',
      'mod:loaded',
    ])
  })

  it('strict:true 残留 Pending 即 reject SysErrorPayload（默认 strict:false 允许 resolve）', async () => {
    const { h } = scenario()
    await h.loadMods([consumerMod()]) // 默认 resolve

    const { h: h2 } = scenario()
    const err = await h2.loadMods([consumerMod()], { strict: true }).then(
      () => null,
      (e) => e,
    )
    assert.ok(err && typeof err === 'object')
    assert.equal(err.errors.length, 1)
    assert.equal(err.errors[0].modName, 'consumer')
    assert.equal(typeof err.timestamp, 'number')
  })
})

describe('integration/load：fail-fast 与部分成功回滚', () => {
  it('本批首个失败即中止：未尝试的 Mod 零事件；errors ≤ 1；aborted 名单正确', async () => {
    const { h, recorder } = scenario()
    const good = tokenMod('good')
    const bad = makeMod({ name: 'bad', serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: ThrowingService })] })
    const never = tokenMod('never')

    const payload = await h.loadMods([good, bad, never]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors.length, 1)
    assert.equal(payload.errors[0].modName, 'bad')
    assert.deepEqual(payload.aborted, ['never'])

    const names = recorder.names()
    assert.ok(!names.some((n) => n.includes('never')), '被中止的 Mod 无任何事件')
    assert.deepEqual(names.filter((n) => n === 'mod:loading'), ['mod:loading', 'mod:loading'])
  })

  it('第 k 个服务失败：前 k−1 个逆序销毁并各广播一次 service:unloaded；标签释放可重试', async () => {
    const { h, recorder } = scenario()
    const mod = makeMod({
      name: 'm',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's1', serviceImpl: EchoService }),
        makeServiceDef({ serviceTag: 's2', serviceImpl: EchoService }),
        makeServiceDef({ serviceTag: 's3', serviceImpl: ThrowingService }),
      ],
      lifecycle: recordingLifecycle((n) => recorder.mark(n)),
    })

    const payload = await h.loadMods([mod]).then(
      () => null,
      (e) => e,
    )
    assert.equal(payload.errors[0].modName, 'm')

    // 实例化（⑤）先于 service:loaded 广播（⑥）：失败点之后不得出现「半个已广播」的服务
    assert.deepStrictEqual(recorder.all(), [
      'mod:loading',
      'onModLoading',
      'service:unloaded',
      'service:unloaded',
      'onModError',
      'mod:error',
    ])
    const unloaded = recorder.timeline.filter(
      (t) => t.type === 'event' && t.name === 'service:unloaded',
    ) as Array<{ type: 'event'; name: string; payload: any }>
    assert.deepEqual(
      unloaded.map((t) => t.payload.serviceTag),
      ['s2', 's1'],
      '逆序销毁',
    )

    // 标签已释放：修复失败后同一 Mod 可重新加载（服务集保持不变，故障服务改为正常实现）
    const retry = makeMod({
      name: 'm',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's1', serviceImpl: EchoService }),
        makeServiceDef({ serviceTag: 's2', serviceImpl: EchoService }),
        makeServiceDef({ serviceTag: 's3', serviceImpl: EchoService }),
      ],
    })
    const outcome = await h.loadMods([retry])
    assert.deepEqual(outcome.succeeded, ['m'])
  })

  it('钩子抛错 = 失败：onModLoading / onModLoaded 任一抛错均进入 Error 并按失败路径回滚', async () => {
    const { h, recorder } = scenario()

    const loadingThrow = makeMod({
      name: 'hook-loading',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        service: () => ({
          onModLoading: () => {
            throw new Error('hook')
          },
        }),
      },
    })
    let payload = await h.loadMods([loadingThrow]).then(() => null, (e) => e)
    assert.equal(payload.errors[0].modName, 'hook-loading')
    assert.ok(!recorder.names().includes('service:loaded'), 'onModLoading 失败前不得实例化服务')

    const { h: h2, recorder: r2 } = scenario()
    const loadedThrow = makeMod({
      name: 'hook-loaded',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        service: () => ({
          onModLoaded: () => {
            throw new Error('hook')
          },
        }),
      },
    })
    payload = await h2.loadMods([loadedThrow]).then(() => null, (e) => e)
    assert.equal(payload.errors[0].modName, 'hook-loaded')
    assert.deepStrictEqual(r2.names(), [
      'mod:loading',
      'service:loaded',
      'service:unloaded',
      'mod:error',
    ])
  })
})

describe('integration/load：DI 校验、冲突预检与重入防护', () => {
  it('接口冲突在实例化前检出：报错含双方 modName.serviceTag，且不产生孤儿实例', async () => {
    const { h } = scenario()
    let p1Created = 0
    let p2Created = 0
    const p1 = makeMod({
      name: 'p1',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'a',
          serviceImpl: class {
            constructor() { p1Created++ }
          },
          serviceInterfaceTag: 'IShared',
        }),
      ],
    })
    const p2 = makeMod({
      name: 'p2',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'b',
          serviceImpl: class {
            constructor() { p2Created++ }
          },
          serviceInterfaceTag: 'IShared',
        }),
      ],
    })

    const payload = await h.loadMods([p1, p2]).then(() => null, (e) => e)
    assert.ok(payload.errors[0].error.message.includes('p1.a'))
    assert.ok(payload.errors[0].error.message.includes('p2.b'))
    assert.equal(p2Created, 0, '冲突方工厂不得执行（无孤儿实例）')
    assert.ok(p1Created <= 1)
  })

  it('跨 Mod 引用 private 服务：归属发起引用的 Mod', async () => {
    const { h } = scenario()
    const auth = makeMod({
      name: 'auth',
      serviceDefs: [makeServiceDef({ serviceTag: 'secret', serviceImpl: EchoService, serviceScope: 'private' })],
    })
    await h.loadMods([auth])

    const order = makeMod({
      name: 'order',
      serviceDefs: [makeServiceDef({ serviceTag: 'svc', serviceImpl: EchoService, dependencies: ['mod:auth.secret'] })],
    })
    const payload = await h.loadMods([order]).then(() => null, (e) => e)
    assert.equal(payload.errors[0].modName, 'order', '失败归属引用方')
  })

  it('跨 Mod 引用（mod:<mod>.<tag>）注入成功：options 为提供方实例且可调用', async () => {
    const { h } = scenario()
    await h.loadMods([tokenMod()])

    let injected = ''
    const order = makeMod({
      name: 'order',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'svc',
          serviceImpl: class {
            constructor(options: { t: { who(): string } }) {
              injected = options.t.who()
            }
          },
          dependencies: ['t=mod:auth.token'],
        }),
      ],
    })
    const outcome = await h.loadMods([order])
    assert.deepEqual(outcome.succeeded, ['order'])
    assert.equal(injected, 'v1', 'mod: 引用解析到提供方实例并按别名注入')
  })

  it("serviceScope 'private' 与 serviceInterfaceTag 并存：归属本 Mod 的加载期报错", async () => {
    const { h } = scenario()
    const bad = makeMod({
      name: 'conflict',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: EchoService,
          serviceScope: 'private',
          serviceInterfaceTag: 'IConflict',
        }),
      ],
    })
    const payload = await h.loadMods([bad]).then(() => null, (e) => e)
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'conflict')
    assert.match(String(payload.errors[0].error), /private/)
    assert.match(String(payload.errors[0].error), /serviceInterfaceTag/)
  })

  it('实例化期调用 sys.loadMods 触发重入防护：明确拒绝且状态错乱', async () => {
    const { h, recorder } = scenario()
    class Reentrant implements IService {
      constructor(options: { sysService: { loadMods(m: IMod[]): Promise<void> } }) {
        void options.sysService.loadMods([])
      }
    }
    const mod = makeMod({
      name: 'reentrant',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'svc', serviceImpl: Reentrant, dependencies: ['mod:runtime.sysService'] }),
      ],
    })

    const payload = await h.loadMods([mod]).then(() => null, (e) => e)
    assert.match(payload.errors[0].error.message, /reentrant/)
    assert.ok(!recorder.names().includes('mod:loaded'))
    assert.ok(recorder.names().includes('mod:error'))
  })
})

describe('integration/load：死锁检测与失败语义边界', () => {
  it('本批内部闭环（循环 Pending）按普通加载失败 reject：环上 Mod 各自 mod:error', async () => {
    const { h, recorder } = scenario()
    const m1 = makeMod({
      name: 'm1',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'a',
          serviceImpl: EchoService,
          serviceInterfaceTag: 'IA',
          dependencies: ['x=interface:IB'],
        }),
      ],
    })
    const m2 = makeMod({
      name: 'm2',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'b',
          serviceImpl: EchoService,
          serviceInterfaceTag: 'IB',
          dependencies: ['x=interface:IA'],
        }),
      ],
    })

    const payload = await h.loadMods([m1, m2]).then(() => null, (e) => e)
    assert.ok(payload)
    assert.equal(payload.errors.length, 1)
    assert.match(String(payload.errors[0].error), /circular dependency/)

    const names = recorder.names()
    assert.deepEqual(names, ['mod:pending', 'mod:pending', 'mod:error', 'mod:error'])
    const errEvents = recorder.timeline.filter(
      (t): t is { type: 'event'; name: string; payload: any } => t.type === 'event' && t.name === 'mod:error',
    )
    assert.deepEqual(
      errEvents.map((t) => t.payload.modName).sort(),
      ['m1', 'm2'],
      '环上各 Mod 均转 Error 并各自广播 mod:error',
    )
  })

  it('onModError 自身抛错被忽略：不改变失败结论', async () => {
    const { h, recorder } = scenario()
    const bad = makeMod({
      name: 'bad',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: ThrowingService })],
      lifecycle: {
        service: () => ({
          onModError: () => {
            throw new Error('hook boom')
          },
        }),
      },
    })
    const payload = await h.loadMods([bad]).then(() => null, (e) => e)
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'bad')
    assert.deepEqual(recorder.names(), ['mod:loading', 'mod:error'])
  })

  it('用例层允许缺省 queue：未显式提供时退化为独立串行链', async () => {
    const bus = new EventBus()
    const registry = new Registry()
    const store = new SysStateStore()
    const loadMods = createLoadModsUseCase({ bus, registry, store })

    await loadMods([tokenMod('solo')])
    assert.ok(registry.getInstance('solo.token'), '缺省 queue 下加载照常工作')
  })
})
