/**
 * integration/load：配置设计落地——sys:env / sys:args 注入。
 *
 * 覆盖：双对象注入与只读冻结、探测环境优先、per-Mod 隔离、全局 env 同对象、
 * sys: 引用不产生 Pending、未传入参为空、卸载后重载沿用旧值、replaceMods 仅作用新批、
 * 非法 sys 目标加载期报错、runSys 第二参数透传。
 */
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'
import { serviceKey } from '../../../src/runtime-support/di/registry.js'
import { runSys } from '../../../src/actions/run-sys/index.js'
import { createRecorder } from '../../helpers/timeline.js'
import { createSysObserverMod } from '../../helpers/observe.js'

class CaptureService implements IService {
  constructor(public readonly options: Record<string, unknown>) {}
}

function configMod(name = 'app'): IMod {
  return makeMod({
    name,
    serviceDefs: [
      makeServiceDef({
        serviceTag: 'svc',
        serviceImpl: CaptureService,
        dependencies: ['env=sys:env', 'cfg=sys:args'],
      }),
    ],
  })
}

function rawOptions(h: Harness, modName = 'app'): Record<string, unknown> {
  const entry = h.registry.getInstance(serviceKey(modName, 'svc'))
  assert.ok(entry, `service ${modName}.svc should be alive`)
  return (entry.raw as CaptureService).options
}

describe('integration/load：sys:env / sys:args 注入', () => {
  it('别名缺省取目标名；字面量类型保留；注入对象只读冻结', async () => {
    const h = createHarness()
    await h.loadMods([configMod()], {
      sys: {
        env: { APP_MODE: 'host' },
        modArgs: { app: { apiUrl: 'http://x', timeout: 1000 } },
      },
    })

    const o = rawOptions(h)
    assert.equal((o.env as Record<string, string>).APP_MODE, 'host')
    assert.deepEqual(o.cfg, { apiUrl: 'http://x', timeout: 1000 })
    assert.ok(Object.isFrozen(o.env))
    assert.ok(Object.isFrozen(o.cfg))
  })

  it('探测环境同名键优先于宿主默认表（部署权威）', async () => {
    const KEY = 'MODSYS_TEST_PROBE_OVERRIDE'
    process.env[KEY] = 'from-probe'
    try {
      const h = createHarness()
      await h.loadMods([configMod()], { sys: { env: { [KEY]: 'from-host' } } })
      assert.equal((rawOptions(h).env as Record<string, string>)[KEY], 'from-probe')
    } finally {
      delete process.env[KEY]
    }
  })

  it('args per-Mod 隔离（未传入为空）；env 全局同一快照对象', async () => {
    const h = createHarness()
    await h.loadMods([configMod('a'), configMod('b')], {
      sys: { env: { SHARED: 'v' }, modArgs: { a: { only: 1 } } },
    })

    const oa = rawOptions(h, 'a')
    const ob = rawOptions(h, 'b')
    assert.deepEqual(oa.cfg, { only: 1 })
    assert.deepEqual(ob.cfg, {})
    assert.equal(oa.env, ob.env)
    assert.equal((oa.env as Record<string, string>).SHARED, 'v')
  })

  it('sys: 引用永不缺失：仅依赖 sys 的 Mod 直接 Loaded', async () => {
    const h = createHarness()
    const outcome = await h.loadMods([configMod()])
    assert.deepEqual(outcome.succeeded, ['app'])
    assert.deepEqual(outcome.pending, [])
    assert.equal(rawOptions(h).cfg && Object.keys(rawOptions(h).cfg as object).length, 0)
  })

  it('卸载后重载未提供入参：沿用 store 中最近一次生效值', async () => {
    const h = createHarness()
    const m = configMod()
    await h.loadMods([m], { sys: { modArgs: { app: { v: 'old' } } } })
    await h.unloadMods([m])
    await h.loadMods([m])
    assert.deepEqual(rawOptions(h).cfg, { v: 'old' })
  })

  it('replaceMods 的 sys 仅作用于新批并整体覆盖', async () => {
    const h = createHarness()
    const m = configMod()
    await h.loadMods([m], { sys: { modArgs: { app: { v: 'old' } } } })
    await h.replaceMods([m], [m], { sys: { modArgs: { app: { v: 'new' } } } })
    assert.deepEqual(rawOptions(h).cfg, { v: 'new' })
  })

  it('非法 sys 目标：加载期报错（reject SysErrorPayload，归属该 Mod）', async () => {
    const h = createHarness()
    const bad = makeMod({
      name: 'bad',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: CaptureService,
          dependencies: ['x=sys:nope'],
        }),
      ],
    })
    await assert.rejects(
      () => h.loadMods([bad]),
      (e: unknown) => {
        const payload = e as { errors?: Array<{ error?: { message?: string } }> }
        assert.equal(payload.errors?.length, 1)
        assert.match(String(payload.errors?.[0]?.error?.message), /sys:nope/)
        return true
      },
    )
  })

  it('runSys 第二参数透传：env / modArgs 随入口注入', async () => {
    let captured: Record<string, unknown> | undefined
    class Capture {
      constructor(public readonly options: Record<string, unknown>) {
        captured = options
      }
    }
    const recorder = createRecorder()
    const observer = createSysObserverMod(recorder)
    runSys(
      [
        observer.mod,
        makeMod({
          name: 'app',
          serviceDefs: [
            makeServiceDef({
              serviceTag: 'svc',
              serviceImpl: Capture,
              dependencies: ['env=sys:env', 'cfg=sys:args'],
            }),
          ],
        }),
      ],
      { env: { FROM_RUNSYS: 'yes' }, modArgs: { app: { ok: true } } },
    )

    assert.equal(await observer.terminal, 'ready')
    assert.ok(captured)
    assert.equal((captured!.env as Record<string, string>).FROM_RUNSYS, 'yes')
    assert.deepEqual(captured!.cfg, { ok: true })
  })
})
