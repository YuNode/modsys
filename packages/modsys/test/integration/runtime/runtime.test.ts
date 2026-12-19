import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IEventService, IMod, IService, ISysService } from '../../../src/types.js'
import { EventBus } from '../../../src/events/bus.js'
import { Registry, serviceKey } from '../../../src/runtime-support/di/registry.js'
import { SysStateStore } from '../../../src/sys-state/store.js'
import { SharedEngine, type SharedContext } from '../../../src/actions/shared/index.js'
import { createLoadModsUseCase } from '../../../src/actions/load-mods/index.js'
import { createUnloadModsUseCase } from '../../../src/actions/unload-mods/index.js'
import { createReplaceModsUseCase } from '../../../src/actions/replace-mods/index.js'
import { assembleRuntimeMod } from '../../../src/builtin-mods/runtime/index.js'
import { runSys } from '../../../src/actions/run-sys/index.js'
import { createQueue } from '../../../src/utils/queue.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { recordEvents } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'

installSequenceClock()
after(() => uninstallClock())

/**
 * 复刻 runSys 的引导装配，但把 recorder 挂在总线上，
 * 以便观察「runtime 前置同步加载」阶段广播的事件。
 */
function bootstrap() {
  const bus = new EventBus()
  const recorder = recordEvents(bus)
  const registry = new Registry()
  const store = new SysStateStore()
  const ctx: SharedContext = { bus, registry, store, queue: createQueue() }
  const loadMods = createLoadModsUseCase(ctx)
  const unloadMods = createUnloadModsUseCase(ctx)
  const replaceMods = createReplaceModsUseCase(ctx)
  const runtimeMod = assembleRuntimeMod({ bus, loadMods, unloadMods, replaceMods })
  const engine = new SharedEngine(ctx)
  engine.preloadRuntimeSync(runtimeMod)
  return { bus, recorder, registry, store, ctx, loadMods, unloadMods, replaceMods, runtimeMod, engine }
}

/** 仅执行「同步前置加载」，用于验证 runtime 工厂必须同步的失败路径。 */
function preloadOnly(def: IMod): void {
  const bus = new EventBus()
  const registry = new Registry()
  const store = new SysStateStore()
  const ctx: SharedContext = { bus, registry, store, queue: createQueue() }
  new SharedEngine(ctx).preloadRuntimeSync(def)
}

class EchoService implements IService {}

describe('integration/runtime：内置 runtime Mod 的前置同步加载', () => {
  it('前置同步加载：runtime 的两个工厂同步完成，广播完整 mod:* / service:* 事件', () => {
    const b = bootstrap()

    assert.deepEqual(
      b.recorder.names(),
      ['mod:loading', 'service:loaded', 'service:loaded', 'mod:loaded'],
      'runtime 前置加载广播完整加载时序',
    )
    const loading = b.recorder.timeline.find((t) => t.type === 'event' && t.name === 'mod:loading')
    assert.ok(loading && loading.type === 'event')
    assert.equal((loading.payload as { mod: IMod }).mod.name, 'runtime')

    const svcTags = b.recorder.timeline
      .filter((t) => t.type === 'event' && t.name === 'service:loaded')
      .map((t) => (t.type === 'event' ? (t.payload as { serviceTag: string }).serviceTag : ''))
    assert.deepEqual(svcTags, ['eventService', 'sysService'], '两个服务逐个广播 service:loaded')

    const loaded = b.recorder.timeline.find((t) => t.type === 'event' && t.name === 'mod:loaded')
    assert.ok(loaded && loaded.type === 'event')
    const loadedPayload = loaded.payload as { mod: IMod; instancedServices: Record<string, unknown> }
    assert.equal(loadedPayload.mod.name, 'runtime')
    assert.deepEqual(Object.keys(loadedPayload.instancedServices), ['eventService', 'sysService'])

    // 接口标签即时占用：宿主 Mod 可经接口引用注入 ISysService / IEventService
    assert.equal(b.registry.findInterfaceOwner('IEventService')?.key, serviceKey('runtime', 'eventService'))
    assert.equal(b.registry.findInterfaceOwner('ISysService')?.key, serviceKey('runtime', 'sysService'))
    assert.ok(b.registry.getInstance(serviceKey('runtime', 'sysService')), 'sysService 服务实例已登记')
  })

  it('先于用户 Mods 加载：runtime 事件全部派发完毕后，用户 Mod 才开始加载时序', async () => {
    const b = bootstrap()
    const user = makeMod({
      name: 'user',
      serviceDefs: [makeServiceDef({ serviceTag: 'u', serviceImpl: EchoService })],
    })

    await b.loadMods([user])

    assert.deepEqual(b.recorder.names(), [
      'mod:loading',
      'service:loaded',
      'service:loaded',
      'mod:loaded',
      'mod:loading',
      'service:loaded',
      'mod:loaded',
    ])
    const userLoaded = [...b.recorder.timeline]
      .reverse()
      .find((t) => t.type === 'event' && t.name === 'mod:loaded')
    assert.ok(userLoaded && userLoaded.type === 'event')
    assert.equal((userLoaded.payload as { mod: IMod }).mod.name, 'user')
  })

  it('工厂必须同步：异步工厂在前置阶段直接 throw（不纳入 sys:error 体系）', () => {
    const asyncFactory = makeMod({
      name: 'runtime',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'event',
          serviceImpl: () => Promise.resolve(new EchoService()),
          serviceInterfaceTag: 'IEventService',
        }),
        makeServiceDef({ serviceTag: 'sys', serviceImpl: () => new EchoService() }),
      ],
    })
    assert.throws(() => preloadOnly(asyncFactory), /must be synchronous/)
  })

  it('工厂同步抛错：原始错误直接传播（前置异常不产生终态事件）', () => {
    const syncThrow = makeMod({
      name: 'runtime',
      serviceDefs: [makeServiceDef({ serviceTag: 'event', serviceImpl: () => { throw new Error('boom') } })],
    })
    assert.throws(() => preloadOnly(syncThrow), /boom/)
  })

  it('runtime 不得声明拦截器：前置阶段直接 throw', () => {
    const withInterceptor = makeMod({
      name: 'runtime',
      serviceDefs: [],
      interceptors: [{ target: 'interface:IX', handler: () => async () => undefined }],
    })
    assert.throws(() => preloadOnly(withInterceptor), /must not declare interceptors/)
  })

  it('runtime 生命周期钩子必须同步：异步钩子直接 throw', () => {
    const asyncHook = makeMod({
      name: 'runtime',
      serviceDefs: [],
      lifecycle: { onModLoading: () => Promise.resolve() },
    })
    assert.throws(() => preloadOnly(asyncHook), /hooks must be synchronous/)
  })

  it('runtime 前置预检：依赖未满足直接 throw', () => {
    const missingDep = makeMod({
      name: 'runtime',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's', serviceImpl: EchoService, dependencies: ['x=interface:INever'] }),
      ],
    })
    assert.throws(() => preloadOnly(missingDep), /runtime preflight failed/)
  })
})

describe('integration/runtime：服务契约面（IEventService / ISysService）', () => {
  it('经 DI 注入的 IEventService 全方法可用', async () => {
    const h = createHarness()
    const seen: string[] = []
    class EventFacade implements IService {
      constructor(options: { eventService: IEventService }) {
        const received: string[] = []
        options.eventService.on('mod:loaded', () => {
          received.push('on')
        })
        const offOnce = options.eventService.once('mod:loaded', () => {
          received.push('once')
        })
        options.eventService.off('mod:loaded', () => {
          received.push('never')
        })
        options.eventService.clear('mod:pending')
        seen.push(`count=${options.eventService.listenerCount('mod:loaded')}`)
        void offOnce()
        void options.eventService.emit('mod:loaded', {
          mod: { name: 'x', serviceDefs: [] } as IMod,
          instancedServices: {},
          timestamp: 0,
        })
        seen.push(`received=${received.join(',')}`)
      }
    }
    const mod = makeMod({
      name: 'facade',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'svc', serviceImpl: EventFacade, dependencies: ['mod:runtime.eventService'] }),
      ],
    })
    const outcome = await h.loadMods([mod])
    assert.deepEqual(outcome.succeeded, ['facade'])
    assert.deepEqual(seen, ['count=2', 'received=on'], 'once 退订后不触发；off/clear/listenerCount 语义正确')
  })

  it('经 DI 注入的 ISysService 三方法透传用例并 resolve void', async () => {
    const h = createHarness()
    const target = makeMod({
      name: 'target',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    const recorder = recordEvents(h.bus)

    await h.sysService.loadMods([target])
    assert.ok(h.registry.getInstance('target.s'), 'loadMods 生效')
    await h.sysService.replaceMods([target], [target])
    assert.ok(h.registry.getInstance('target.s'), 'replaceMods 生效')
    await h.sysService.unloadMods([target])
    assert.equal(h.registry.getInstance('target.s'), undefined, 'unloadMods 生效')
    assert.ok(recorder.names().includes('mod:loaded') && recorder.names().includes('mod:unloaded'))
  })
})

describe('integration/runtime：保留名与不可卸载', () => {
  it('"runtime" 为保留名：loadMods / runSys 传入同名 Mod 直接报错', async () => {
    const h: Harness = createHarness()
    const fake = makeMod({ name: 'runtime', serviceDefs: [] })

    assert.throws(() => h.loadMods([fake]), /reserved/, '用例层同步拒绝保留名')
    assert.throws(() => runSys([fake]), /reserved/, 'runSys 入口同步拒绝保留名')
  })

  it('runtime 不可卸载：unloadMods 按失败处理且零事件', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)

    const err = await h.unloadMods([h.runtimeMod]).then(
      () => null,
      (e: any) => e,
    )
    assert.ok(err, 'unloadMods(runtime) 应 reject SysErrorPayload')
    assert.equal(err.errors.length, 1)
    assert.equal(err.errors[0].modName, 'runtime')
    assert.equal(err.aborted, undefined, '无后续未尝试的 Mod')
    assert.deepEqual(recorder.names(), [], '被拒绝的卸载请求不产生任何事件')
  })

  it('replaceMods(old 含 runtime) 同按失败处理：newMods 未被尝试且计入 aborted', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const replacement = makeMod({
      name: 'replacement',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })

    const err = await h.replaceMods([h.runtimeMod], [replacement]).then(
      () => null,
      (e: any) => e,
    )
    assert.ok(err, 'replaceMods(old=[runtime]) 应 reject SysErrorPayload')
    assert.equal(err.errors[0].modName, 'runtime')
    assert.deepEqual(err.aborted, ['replacement'], '新批未被尝试，全部计入 aborted')
    assert.deepEqual(recorder.names(), [], '没有任何 Mod 进入加载 / 卸载时序')
  })
})
