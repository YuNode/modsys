import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { recordEvents } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'
import { deferred, flushMicrotasks, type Deferred } from '../../helpers/deferred.js'

installSequenceClock()
after(() => uninstallClock())

class EchoService implements IService {}

/** 工厂进入即登记后由 gate 决定完成时机的服务实现。 */
function gatedImpl(log: string[], who: string, gate: Deferred<IService>): () => Promise<IService> {
  return () => {
    log.push(`${who}:start`)
    return gate.promise
  }
}

describe('integration/serial：完全串行（同 API 并发入队）', () => {
  it('前一个任务彻底结束才执行下一个：并发 loadMods 严格按调用顺序，无穿插', async () => {
    const h: Harness = createHarness()
    const gate = deferred<IService>()
    const log: string[] = []
    const m1 = makeMod({
      name: 'm1',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: gatedImpl(log, 'm1', gate) })],
    })
    const m2 = makeMod({
      name: 'm2',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: () => {
            log.push('m2:start')
            return new EchoService()
          },
        }),
      ],
    })

    const p1 = h.loadMods([m1])
    await flushMicrotasks()
    assert.deepEqual(log, ['m1:start'], '首个任务已进入工厂')

    const p2 = h.loadMods([m2])
    await flushMicrotasks()
    assert.deepEqual(log, ['m1:start'], '前一任务未结束，后一任务不得开始')

    gate.resolve(new EchoService())
    await Promise.all([p1, p2])
    assert.deepEqual(log, ['m1:start', 'm2:start'], '按调用顺序串行完成')
  })

  it('跨用例互斥：loadMods 与 unloadMods 共用串行链，无穿插', async () => {
    const h = createHarness()
    const order: string[] = []
    const victim = makeMod({
      name: 'victim',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
  service: () => ({
    onModUnloading: () => {
      order.push('victim:unloading')
    },
  }),
},
    })
    await h.loadMods([victim])

    const gate = deferred<IService>()
    const loading = makeMod({
      name: 'loading',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: gatedImpl(order, 'loading', gate) })],
    })
    const p1 = h.loadMods([loading])
    await flushMicrotasks()
    assert.deepEqual(order, ['loading:start'])

    const p2 = h.unloadMods([victim])
    await flushMicrotasks()
    assert.deepEqual(order, ['loading:start'], '卸载任务不得在前一加载任务结束前插入')

    gate.resolve(new EchoService())
    await Promise.all([p1, p2])
    assert.deepEqual(order, ['loading:start', 'victim:unloading'])
  })
})

describe('integration/serial：重复调用的幂等语义', () => {
  it('Loaded 再次 loadMods：零状态迁移、零事件', async () => {
    const h = createHarness()
    const mod = makeMod({
      name: 'm',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    await h.loadMods([mod])

    const recorder = recordEvents(h.bus)
    const outcome = await h.loadMods([mod])
    assert.deepEqual(outcome.succeeded, [])
    assert.deepEqual(outcome.pending, [])
    assert.equal(outcome.errors.length, 0)
    assert.deepEqual(recorder.names(), [], '对 Loaded 的重复加载不产生任何事件')
  })

  it('Loading 期间再次 loadMods：排队后跳过，工厂只执行一次', async () => {
    const h = createHarness()
    const gate = deferred<IService>()
    let builds = 0
    const mod = makeMod({
      name: 'm',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: () => {
            builds++
            return gate.promise
          },
        }),
      ],
    })

    const recorder = recordEvents(h.bus)
    const p1 = h.loadMods([mod])
    await flushMicrotasks()
    assert.equal(builds, 1)

    const p2 = h.loadMods([mod]) // 排队；前任务结束后该 Mod 已 Loaded
    await flushMicrotasks()
    assert.equal(builds, 1)

    gate.resolve(new EchoService())
    await Promise.all([p1, p2])
    assert.equal(builds, 1, 'Loading 中的重复请求不得重复实例化')
    assert.deepEqual(recorder.names(), ['mod:loading', 'service:loaded', 'mod:loaded'], '整套加载时序只出现一次')
  })

  it('Unloading 期间再次 unloadMods：排队后跳过，卸载事件只出现一次', async () => {
    const h = createHarness()
    const gate = deferred()
    const mod = makeMod({
      name: 'm',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
  service: () => ({
    onModUnloading: () => gate.promise.then(() => undefined),
  }),
},
    })
    await h.loadMods([mod])

    const p1 = h.unloadMods([mod])
    await flushMicrotasks() // 推进到 onModUnloading 等待 gate
    const recorder = recordEvents(h.bus)

    const p2 = h.unloadMods([mod]) // 排队；前任务结束后该 Mod 已 Unloaded
    await flushMicrotasks()

    gate.resolve()
    await Promise.all([p1, p2])
    assert.deepEqual(recorder.names(), ['service:unloaded', 'mod:unloaded'], '整套卸载时序只出现一次')
  })

  it('Error / Pending / Unloaded 会真正进入加载（非幂等跳过）', async () => {
    const h = createHarness()
    let builds = 0
    const bad = makeMod({
      name: 'bad',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: () => {
            builds++
            throw new Error('boom')
          },
        }),
      ],
    })
    const first = await h.loadMods([bad]).then(
      () => null,
      (e) => e,
    )
    assert.equal(first.errors[0].modName, 'bad')
    assert.equal(builds, 1)

    const fixed = makeMod({
      name: 'bad',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    const retry = await h.loadMods([fixed])
    assert.deepEqual(retry.succeeded, ['bad'], 'Error 可经 loadMods 重试并真正重新加载')

    // Pending：依赖未满足 → 提供方上线后自动激活（settle 重建）
    const pending = makeMod({
      name: 'pending',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's', serviceImpl: EchoService, dependencies: ['x=interface:INever'] }),
      ],
    })
    const pOutcome = await h.loadMods([pending])
    assert.deepEqual(pOutcome.pending, ['pending'])
  })
})

describe('integration/serial：任务边界与事件回调排队', () => {
  it('事件 listener 中调用 loadMods 作为新任务排队，不重入、不穿插', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    let queued: Promise<unknown> | undefined

    const m1 = makeMod({
      name: 'm1',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    const m2 = makeMod({
      name: 'm2',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    h.bus.on('mod:loaded', (p) => {
      if (p.mod.name === 'm1') queued = h.loadMods([m2]) as Promise<unknown>
    })

    await h.loadMods([m1])
    assert.ok(queued, 'mod:loaded listener 中已把后续加载作为新任务入队')
    await queued

    assert.deepEqual(recorder.names(), [
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      'mod:loading',
      'service:loaded',
      'mod:loaded',
    ])
  })

  it('onModLoaded 钩子中发起的新任务在本任务结束之后执行', async () => {
    const h = createHarness()
    const order: string[] = []
    let pending: Promise<unknown> | undefined
    const m2 = makeMod({
      name: 'm2',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    const m1 = makeMod({
      name: 'm1',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        service: () => ({
          onModLoaded: () => {
            order.push('m1:onModLoaded')
            pending = h.loadMods([m2]).then(() => order.push('m2:done'))
          },
        }),
      },
    })

    await h.loadMods([m1])
    assert.ok(pending, '钩子中已把后续加载作为新任务入队')
    await pending
    assert.deepEqual(order, ['m1:onModLoaded', 'm2:done'])
  })
})
