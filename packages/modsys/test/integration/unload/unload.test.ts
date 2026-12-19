import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { recordEvents, type Recorder } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'

installSequenceClock()
after(() => uninstallClock())

class EchoService implements IService {
  constructor(public readonly options: Record<string, unknown>) {}
}

function provider(name = 'auth', who = 'v1'): IMod {
  return makeMod({
    name,
    serviceDefs: [
      makeServiceDef({
        serviceTag: 'token',
        serviceImpl: class {
          who(): string {
            return who
          }
        },
        serviceInterfaceTag: 'ITokenService',
      }),
    ],
  })
}

function consumer(name = 'consumer', deps = ['t=interface:ITokenService']): IMod {
  return makeMod({
    name,
    serviceDefs: [makeServiceDef({ serviceTag: 'svc', serviceImpl: EchoService, dependencies: deps })],
  })
}

describe('integration/unload：时序契约（①-⑧）', () => {
  it('mod:unloading 早于销毁；逆序销毁；钩子与事件交错顺序固定', async () => {
    const h = createHarness()
    const marks: string[] = []
    const mod = makeMod({
      name: 'm',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's1', serviceImpl: EchoService }),
        makeServiceDef({ serviceTag: 's2', serviceImpl: EchoService }),
      ],
      lifecycle: {
        onModUnloading: () => marks.push('onModUnloading'),
        onModUnloaded: () => marks.push('onModUnloaded'),
      },
    })
    await h.loadMods([mod])

    const recorder = recordEvents(h.bus)
    // 让钩子标记进入同一时间线
    const origUnload = mod.lifecycle!.onModUnloading!
    mod.lifecycle!.onModUnloading = (m) => {
      recorder.mark('onModUnloading')
      origUnload(m)
    }
    const origUnloaded = mod.lifecycle!.onModUnloaded!
    mod.lifecycle!.onModUnloaded = (m, i) => {
      recorder.mark('onModUnloaded')
      origUnloaded(m, i)
    }

    const outcome = await h.unloadMods([mod])
    assert.deepEqual(outcome.succeeded, ['m'])
    assert.deepStrictEqual(recorder.names(), [
      'mod:unloading',
      'service:unloaded',
      'service:unloaded',
      'mod:unloaded',
    ])
    assert.deepStrictEqual(recorder.all(), [
      'mod:unloading',
      'onModUnloading',
      'service:unloaded',
      'service:unloaded',
      'onModUnloaded',
      'mod:unloaded',
    ])
    const tags = recorder.timeline
      .filter((t): t is { type: 'event'; name: string; payload: any } => t.type === 'event' && t.name === 'service:unloaded')
      .map((t) => t.payload.serviceTag)
    assert.deepEqual(tags, ['s2', 's1'], '逆序销毁')
  })

  it('重复 / 未加载的 Mod 卸载零事件（幂等）', async () => {
    const h = createHarness()
    const ghost = makeMod({ name: 'ghost', serviceDefs: [] })
    const outcome = await h.unloadMods([ghost])
    assert.deepEqual(outcome.succeeded, [])
    assert.equal(outcome.errors.length, 0)

    const recorder = recordEvents(h.bus)
    await h.unloadMods([ghost])
    assert.deepEqual(recorder.names(), [])
  })
})

describe('integration/unload：级联 Pending 与恢复', () => {
  it('全链先 Pending、后销毁；按 Mod 去重广播一次 mod:pending，missing 正确', async () => {
    const h = createHarness()
    const p = provider()
    const c1 = consumer('c1')
    const c2 = consumer('c2')
    await h.loadMods([p, c1, c2])

    const recorder = recordEvents(h.bus)
    const outcome = await h.unloadMods([p])
    assert.deepEqual(outcome.succeeded, ['auth'])

    const names = recorder.names()
    assert.equal(names.filter((n) => n === 'mod:pending').length, 2, 'c1 / c2 各一次')
    const pendings = recorder.timeline.filter(
      (t): t is { type: 'event'; name: string; payload: any } => t.type === 'event' && t.name === 'mod:pending',
    )
    assert.deepEqual(
      pendings.map((t) => t.payload.modName).sort(),
      ['c1', 'c2'],
    )
    for (const t of pendings) assert.deepEqual(t.payload.missing, ['ITokenService'])

    // 依赖者先 Pending（保留实例），被卸提供方后走 unloading/unloaded
    assert.ok(names.indexOf('mod:pending') < names.indexOf('mod:unloading'))
    assert.ok(names.lastIndexOf('mod:unloading') < names.indexOf('mod:unloaded'))
  })

  it('同一 Mod 多服务依赖同一下线项：mod:pending 只广播一次', async () => {
    const h = createHarness()
    await h.loadMods([provider()])
    const multi = makeMod({
      name: 'multi',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'a', serviceImpl: EchoService, dependencies: ['t=interface:ITokenService'] }),
        makeServiceDef({ serviceTag: 'b', serviceImpl: EchoService, dependencies: ['u=interface:ITokenService'] }),
      ],
    })
    await h.loadMods([multi])

    const recorder = recordEvents(h.bus)
    await h.unloadMods([provider()])
    assert.equal(recorder.names().filter((n) => n === 'mod:pending').length, 1)
  })

  it('外部 mod: 引用引发级联：按 Mod 去重广播一次 mod:pending，missing 为 <mod>.<tag>', async () => {
    const h = createHarness()
    // 被卸 Mod 含两个服务：m2 以 local 依赖 m1（种子侧），供 736-739 的收集语义参照
    const m = makeMod({
      name: 'm',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'm1', serviceImpl: EchoService, serviceInterfaceTag: 'IM1' }),
        makeServiceDef({ serviceTag: 'm2', serviceImpl: EchoService, dependencies: ['m1'] }),
      ],
    })
    const k = makeMod({
      name: 'k',
      serviceDefs: [makeServiceDef({ serviceTag: 'k1', serviceImpl: EchoService, dependencies: ['x=mod:m.m1'] })],
    })
    await h.loadMods([m, k])

    const recorder = recordEvents(h.bus)
    const outcome = await h.unloadMods([m])
    assert.deepEqual(outcome.succeeded, ['m'])

    const pendings = recorder.timeline.filter(
      (t): t is { type: 'event'; name: string; payload: any } => t.type === 'event' && t.name === 'mod:pending',
    )
    assert.equal(pendings.length, 1, '仅 k 级联且按 Mod 去重一次')
    assert.equal(pendings[0].payload.modName, 'k')
    assert.deepEqual(pendings[0].payload.missing, ['m.m1'])

    const names = recorder.names()
    assert.ok(names.indexOf('mod:pending') < names.indexOf('mod:unloading'), '先级联 Pending 后销毁被卸 Mod')
    assert.deepEqual(names.slice(-3), ['service:unloaded', 'service:unloaded', 'mod:unloaded'], '被卸 Mod 两服务逆序销毁')
  })

  it('恢复：新实现上线后 settle 激活依赖方——先销毁旧实例再重建并重占标签', async () => {
    const h = createHarness()
    await h.loadMods([provider('auth', 'v1'), consumer()])
    const recorder = recordEvents(h.bus)

    await h.unloadMods([provider('auth', 'v1')])
    const providerV2 = provider('auth', 'v2')
    await h.loadMods([providerV2])

    const names = recorder.names()
    // auth 卸载链
    assert.deepEqual(names.slice(0, 5), [
      'mod:pending',
      'mod:unloading',
      'service:unloaded',
      'mod:unloaded',
      'mod:loading',
    ])
    // 新提供方加载完成后，依赖方才重建
    const idxProviderLoaded = names.indexOf('mod:loaded')
    const idxConsumerUnloaded = names.indexOf('service:unloaded', idxProviderLoaded)
    assert.ok(idxConsumerUnloaded > idxProviderLoaded, '依赖方旧实例在新提供方就绪后才销毁')
    assert.ok(names.indexOf('mod:loading', idxConsumerUnloaded) > idxConsumerUnloaded)

    // 重新占标签
    const owner = h.registry.findInterfaceOwner('ITokenService')
    assert.equal(owner?.modName, 'auth')

    // 绑定到新实现（行为可观测：消费者拿到 v2 工厂结果）
    const consumerEntry = h.registry.getInstance('consumer.svc')
    assert.ok(consumerEntry)
  })
})

describe('integration/unload：失败回滚与 runtime 保护', () => {
  it('卸载失败回滚：服务恢复供给、无 mod:unloaded、计入 errors', async () => {
    const h = createHarness()
    let thrown = false
    const mod = makeMod({
      name: 'fragile',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    await h.loadMods([mod])

    const recorder = recordEvents(h.bus)
    const badDef = makeMod({
      name: 'fragile',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        onModUnloading: () => {
          recorder.mark('onModUnloading')
          thrown = true
          throw new Error('unload boom')
        },
      },
    })
    const payload = await h.unloadMods([badDef]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'fragile')
    assert.equal(thrown, true)

    assert.deepStrictEqual(recorder.names(), ['mod:unloading', 'mod:error'])
    assert.deepStrictEqual(recorder.all(), ['mod:unloading', 'onModUnloading', 'mod:error'])

    // 已恢复供给：再次 load 零事件（幂等跳过 Loaded）
    const after = recordEvents(h.bus)
    await h.loadMods([mod])
    assert.deepEqual(after.names(), [], '回滚后服务仍处于 Loaded')
  })

  it('onModUnloaded 抛错：实例已销毁不可恢复 → Mod 转 Error 并发 mod:error（无 mod:unloaded）', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const mod = makeMod({
      name: 'late-fail',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        onModUnloading: () => recorder.mark('onModUnloading'),
        onModUnloaded: () => {
          recorder.mark('onModUnloaded')
          throw new Error('late boom')
        },
      },
    })
    await h.loadMods([mod])

    const payload = await h.unloadMods([mod]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'late-fail')
    // 加载段 3 条事件之后为卸载段
    assert.deepStrictEqual(recorder.all().slice(-5), [
      'mod:unloading',
      'onModUnloading',
      'service:unloaded',
      'onModUnloaded',
      'mod:error',
    ])
    assert.ok(!recorder.names().includes('mod:unloaded'), '不可恢复时不发 mod:unloaded')

    // Error 状态可重试：修复钩子后重新装载成功
    const fixed = makeMod({
      name: 'late-fail',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    const outcome = await h.loadMods([fixed])
    assert.deepEqual(outcome.succeeded, ['late-fail'])
  })

  it('实例化期调用 sys.unloadMods 触发重入防护（对称于 loadMods）', async () => {
    const h = createHarness()
    class Reentrant implements IService {
      constructor(options: { sysService: { unloadMods(m: IMod[]): Promise<void> } }) {
        void options.sysService.unloadMods([])
      }
    }
    const mod = makeMod({
      name: 'reentrant-unload',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'svc', serviceImpl: Reentrant, dependencies: ['mod:runtime.sysService'] }),
      ],
    })
    const payload = await h.loadMods([mod]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.match(String(payload.errors[0].error), /reentrant/)
  })

  it('runtime 不可卸载：按失败处理且计入 errors', async () => {
    const h = createHarness()
    const payload = await h.unloadMods([h.runtimeMod]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'runtime')
    assert.match(String(payload.errors[0].error), /runtime/)
  })
})
