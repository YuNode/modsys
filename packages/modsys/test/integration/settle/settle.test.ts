import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { recordEvents } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'

installSequenceClock()
after(() => uninstallClock())

function provider(who: string): IMod {
  return makeMod({
    name: 'auth',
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

function consumer(log: string[], opts: { failOn?: string } = {}): IMod {
  return makeMod({
    name: 'consumer',
    serviceDefs: [
      makeServiceDef({
        serviceTag: 'svc',
        serviceImpl: class implements IService {
          constructor(options: { t: { who(): string } }) {
            const who = options.t.who()
            if (opts.failOn && who === opts.failOn) throw new Error(`reject ${who}`)
            log.push(who)
          }
        },
        dependencies: ['t=interface:ITokenService'],
      }),
    ],
  })
}

describe('integration/settle：自动激活语义', () => {
  it('先到先赢且绑定稳定：后续新实现上线不引起已 Loaded 消费者迁移（无抖动）', async () => {
    const h: Harness = createHarness()
    const log: string[] = []
    await h.loadMods([provider('v1')])
    await h.loadMods([consumer(log)])
    assert.deepEqual(log, ['v1'])

    await h.loadMods([provider('v2')])
    assert.deepEqual(log, ['v1'], '不因 v2 上线而重建 / 改绑')
    assert.equal(h.registry.findInterfaceOwner('ITokenService')?.modName, 'auth', '标签归属新提供方但不触发迁移')
  })

  it('重建而非复用：级联 Pending 保留旧实例，供给方上线后先销毁再重走加载时序', async () => {
    const h = createHarness()
    const log: string[] = []
    await h.loadMods([provider('v1'), consumer(log)])
    assert.deepEqual(log, ['v1'])

    const recorder = recordEvents(h.bus)
    await h.unloadMods([provider('v1')])
    await h.loadMods([provider('v2')])

    assert.deepEqual(log, ['v1', 'v2'], '消费者按新实现重建')
    const names = recorder.names()
    // 重建后消费者自身也会发 mod:loaded，故取首个（新提供方的）mod:loaded
    const idxNewProviderLoaded = names.indexOf('mod:loaded')
    const svcUnloaded = names.indexOf('service:unloaded', idxNewProviderLoaded)
    const svcLoaded = names.indexOf('service:loaded', idxNewProviderLoaded)
    assert.ok(svcUnloaded > idxNewProviderLoaded, '新提供方就绪后才销毁旧消费者实例')
    assert.ok(svcLoaded > svcUnloaded, '先销毁旧实例再重建')
  })

  it('激活失败归属被激活方：转 Error + mod:error；本批成功仍 resolve', async () => {
    const h = createHarness()
    const log: string[] = []
    await h.loadMods([consumer(log, { failOn: 'bad' })]) // 初始 Pending

    const recorder = recordEvents(h.bus)
    const outcome = await h.loadMods([provider('bad')])
    assert.equal(outcome.errors.length, 0, '提供方自身加载成功，Promise resolve')
    assert.equal(outcome.autoErrors.length, 1)
    assert.equal(outcome.autoErrors[0].modName, 'consumer')

    const names = recorder.names()
    assert.ok(names.includes('mod:error'))
    const errPayload = recorder.timeline.find(
      (t): t is { type: 'event'; name: string; payload: any } => t.type === 'event' && t.name === 'mod:error',
    )
    assert.equal(errPayload?.payload.modName, 'consumer')
    assert.ok(
      names.indexOf('mod:error') > names.lastIndexOf('mod:loaded'),
      '提供方加载完成后才轮到被激活方失败',
    )
  })

  it('一次任务只激活一次：提供方上线即完成绑定，不重复实例化消费者', async () => {
    const h = createHarness()
    const log: string[] = []
    await h.loadMods([consumer(log)])
    await h.loadMods([provider('v1')])
    assert.deepEqual(log, ['v1'])
    await h.loadMods([provider('v1')]) // 幂等
    assert.deepEqual(log, ['v1'])
  })
})
