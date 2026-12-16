import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { recordEvents, payloadOf } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef, ThrowingService } from '../../helpers/mods.js'
import { deferred, flushMicrotasks } from '../../helpers/deferred.js'

installSequenceClock()
after(() => uninstallClock())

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

function consumer(log: string[]): IMod {
  return makeMod({
    name: 'consumer',
    serviceDefs: [
      makeServiceDef({
        serviceTag: 'svc',
        serviceImpl: class implements IService {
          constructor(options: { t: { who(): string } }) {
            log.push(options.t.who())
          }
        },
        dependencies: ['t=interface:ITokenService'],
      }),
    ],
  })
}

describe('integration/replace：两阶段时序与单任务边界', () => {
  it('阶段一等价 unload、阶段二等价 load；两阶段之间不 settle，任务结束后统一执行一次', async () => {
    const h = createHarness()
    const log: string[] = []
    await h.loadMods([provider('auth', 'v1'), consumer(log)])
    assert.deepEqual(log, ['v1'])

    const recorder = recordEvents(h.bus)
    const outcome = await h.replaceMods([provider('auth', 'v1')], [provider('auth', 'v2')])

    assert.deepEqual(outcome.succeeded, ['auth'])
    assert.equal(outcome.errors.length, 0)
    assert.deepEqual(log, ['v1', 'v2'], '依赖方在替换完成后按新实现重建')

    const names = recorder.names()
    assert.deepStrictEqual(names, [
      // 阶段一：严格等价 unloadMods(old)（含级联 Pending）
      'mod:pending',
      'mod:unloading',
      'service:unloaded',
      'mod:unloaded',
      // 阶段二：严格等价 loadMods(new)——窗口内没有任何 settle 激活
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      // 任务彻底结束后统一执行一次 settle：先销毁旧实例再重走加载时序
      'service:unloaded',
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      // 汇总事件
      'mod:replaced',
    ])

    const replaced = payloadOf(recorder, 'mod:replaced')
    assert.equal(replaced.replaced.length, 1)
    assert.equal(replaced.replaced[0].from.name, 'auth')
    assert.equal(replaced.replaced[0].to.name, 'auth')
  })

  it('old / new 含同一 Mod：按定义顺序执行（效果 = 重建一次），不特殊报错', async () => {
    const h = createHarness()
    await h.loadMods([provider('auth', 'v1')])
    const recorder = recordEvents(h.bus)

    const outcome = await h.replaceMods([provider('auth', 'v1')], [provider('auth', 'v2')])
    assert.deepEqual(outcome.succeeded, ['auth'])

    const names = recorder.names()
    assert.equal(names.filter((n) => n === 'mod:unloading').length, 1)
    assert.equal(names.filter((n) => n === 'mod:loading').length, 1)
    const owner = h.registry.findInterfaceOwner('ITokenService')
    assert.equal(owner?.modName, 'auth')
  })

  it('单任务：replace 进行期间其它用例调用不得插入（共享串行链）', async () => {
    const h = createHarness()
    const gate = deferred()
    const order: string[] = []
    const victim = makeMod({
      name: 'victim',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: class implements IService {} })],
      lifecycle: { onModUnloading: () => gate.promise },
    })
    await h.loadMods([victim])

    const replacement = provider('victim', 'v2')
    const pReplace = h.replaceMods([victim], [replacement])
    await flushMicrotasks() // 推进到阶段一 onModUnloading 等待 gate

    const other = makeMod({
      name: 'other',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: () => {
            order.push('other:build')
            return {}
          },
        }),
      ],
    })
    const pLoad = h.loadMods([other])
    await flushMicrotasks()
    assert.deepEqual(order, [], '替换任务未结束，其它加载不得插入')

    gate.resolve()
    await Promise.all([pReplace, pLoad])
    assert.deepEqual(order, ['other:build'])
  })
})

describe('integration/replace：strict 透传与失败语义', () => {
  it('strict 透传：新批残留 Pending 即 reject；默认允许 resolve', async () => {
    const h = createHarness()
    await h.loadMods([provider('auth', 'v1')])
    const late = makeMod({
      name: 'late',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's', serviceImpl: class implements IService {}, dependencies: ['x=interface:INever'] }),
      ],
    })

    const strictPayload = await h
      .replaceMods([provider('auth', 'v1')], [provider('auth', 'v2'), late], { strict: true })
      .then(
        () => null,
        (e) => e,
      )
    assert.ok(strictPayload)
    assert.ok(strictPayload.errors.some((e: any) => e.modName === 'late'))

    const h2 = createHarness()
    await h2.loadMods([provider('auth', 'v1')])
    const relaxed = await h2.replaceMods([provider('auth', 'v1')], [provider('auth', 'v2'), late])
    assert.equal(relaxed.errors.length, 0)
    assert.ok(relaxed.pending.includes('late'))
  })

  it('阶段一失败：newMods 未被尝试（计入 aborted）并直接 reject', async () => {
    const h = createHarness()
    const old = makeMod({
      name: 'old',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: class implements IService {} })],
      lifecycle: { onModUnloading: () => { throw new Error('unload boom') } },
    })
    await h.loadMods([old])

    const recorder = recordEvents(h.bus)
    const fresh = provider('fresh')
    const payload = await h.replaceMods([old], [fresh]).then(
      () => null,
      (e) => e,
    )

    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'old')
    assert.deepEqual(payload.aborted, ['fresh'])
    const loading = recorder.timeline.filter(
      (t): t is { type: 'event'; name: string; payload: any } => t.type === 'event' && t.name === 'mod:loading',
    )
    assert.ok(!loading.some((t) => t.payload.modName === 'fresh'), '新 Mod 不得被尝试')
  })

  it('阶段二失败默认不回滚：旧实例已销毁，直接 reject', async () => {
    const h = createHarness()
    await h.loadMods([provider('auth', 'v1')])
    const bad = makeMod({
      name: 'auth',
      serviceDefs: [makeServiceDef({ serviceTag: 'token', serviceImpl: ThrowingService, serviceInterfaceTag: 'ITokenService' })],
    })

    const payload = await h.replaceMods([provider('auth', 'v1')], [bad]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'auth')
    assert.equal(h.registry.findInterfaceOwner('ITokenService'), undefined, '旧实现已卸载且不回滚')

    // 失败后可重新替换 / 加载恢复供给
    const recovered = await h.replaceMods([bad], [provider('auth', 'v3')])
    assert.equal(recovered.errors.length, 0)
    assert.equal(h.registry.findInterfaceOwner('ITokenService')?.modName, 'auth')
  })

  it('rollbackOnFailure:true：阶段二失败在本任务内重建旧批并 resolve', async () => {
    const h = createHarness()
    await h.loadMods([provider('auth', 'v1')])
    const bad = makeMod({
      name: 'auth',
      serviceDefs: [makeServiceDef({ serviceTag: 'token', serviceImpl: ThrowingService, serviceInterfaceTag: 'ITokenService' })],
    })

    const outcome = await h.replaceMods([provider('auth', 'v1')], [bad], { rollbackOnFailure: true })
    assert.equal(outcome.errors.length, 0)
    assert.deepEqual(outcome.succeeded, ['auth'])
    assert.equal(h.registry.findInterfaceOwner('ITokenService')?.modName, 'auth')
  })

  it('rollbackOnFailure:true 恢复失败：reject 且旧 Mod 转 Error', async () => {
    const h = createHarness()
    let builds = 0
    const oldDef = makeMod({
      name: 'auth',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'token',
          serviceImpl: () => {
            builds++
            if (builds >= 2) throw new Error('rebuild fails')
            return { who: () => 'v1' }
          },
          serviceInterfaceTag: 'ITokenService',
        }),
      ],
    })
    await h.loadMods([oldDef])
    assert.equal(builds, 1)

    const bad = makeMod({
      name: 'auth',
      serviceDefs: [makeServiceDef({ serviceTag: 'token', serviceImpl: ThrowingService, serviceInterfaceTag: 'ITokenService' })],
    })
    const payload = await h.replaceMods([oldDef], [bad], { rollbackOnFailure: true }).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'auth')
    assert.equal(builds, 2, '回滚确实尝试重建旧批')
  })
})

describe('integration/replace：退化边界与 runtime 保护', () => {
  it('old 为空退化为纯 loadMods；new 为空退化为纯 unloadMods；无 mod:replaced', async () => {
    const h = createHarness()
    const m = makeMod({ name: 'm', serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: class implements IService {} })] })

    const recorder = recordEvents(h.bus)
    const loaded = await h.replaceMods([], [m])
    assert.deepEqual(loaded.succeeded, ['m'])
    assert.deepEqual(loaded.replaced, [])
    assert.ok(!recorder.names().includes('mod:replaced'))

    const recorder2 = recordEvents(h.bus)
    const unloaded = await h.replaceMods([m], [])
    assert.equal(unloaded.errors.length, 0)
    assert.deepEqual(unloaded.replaced, [])
    assert.ok(!recorder2.names().includes('mod:replaced'))

    // 行为推断：已卸载的 Mod 再次加载会完整重走加载时序
    const recorder3 = recordEvents(h.bus)
    const reloaded = await h.replaceMods([], [m])
    assert.deepEqual(reloaded.succeeded, ['m'])
    assert.deepEqual(recorder3.names(), ['mod:loading', 'service:loaded', 'mod:loaded'])
  })

  it('runtime 出现在 oldMods：按失败处理，newMods 计入 aborted', async () => {
    const h = createHarness()
    const fresh = provider('fresh')
    const payload = await h.replaceMods([h.runtimeMod], [fresh]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'runtime')
    assert.deepEqual(payload.aborted, ['fresh'])
  })
})
