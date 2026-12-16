import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IService } from '../../../../src/types.js'
import type { ParsedDependency } from '../../../../src/runtime-support/di/dependency.js'
import type { GraphServiceNode } from '../../../../src/runtime-support/graph/dep-graph.js'
import { createHarness } from '../../../helpers/harness.js'
import { recordEvents } from '../../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../../helpers/mods.js'

installSequenceClock()
after(() => uninstallClock())

/**
 * SharedEngine 防御分支单测。
 *
 * 这些分支在正常契约路径下不可达（由上游校验 / 时序不变量提前拦截），
 * 属于「输入已违反不变量时仍须安全收敛」的兜底逻辑。此处经 harness 装配真实
 * store / registry，显式构造越界状态后验证其行为，防止回归漂移。
 */
interface EngineInternals {
  destroyServiceInstance(modName: string, tag: string): Promise<void>
  makeResolver(modName: string): (parsed: ParsedDependency) => IService
  missingRefsFor(
    node: GraphServiceNode,
    seedKeys: Set<string>,
    nodeByKey: Map<string, GraphServiceNode>,
  ): string[]
}

class EchoService implements IService {}

function simpleMod(name = 'm'): ReturnType<typeof makeMod> {
  return makeMod({
    name,
    serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
  })
}

describe('unit/actions/shared/engine：销毁与解析防御分支', () => {
  it('destroyServiceInstance：Loaded 但实例引用丢失时统一先入 Unloading，最终收敛 Unloaded', async () => {
    const h = createHarness()
    const eng = h.engine as unknown as EngineInternals
    await h.loadMods([simpleMod()])

    // 构造越界状态：状态 Loaded、instance 已被外部清空（正常时序不会在半途丢失实例）
    h.store.dropServiceInstance('m', 's')
    assert.equal(h.store.getService('m', 's')!.state, 'loaded')

    const recorder = recordEvents(h.bus)
    await eng.destroyServiceInstance('m', 's')

    assert.deepEqual(recorder.names(), ['service:unloaded'], '仍广播一次 service:unloaded')
    assert.equal(h.store.getService('m', 's')!.state, 'unloaded')
  })

  it('makeResolver：local 引用目标缺失时抛错（含 local service 与 not loaded）', () => {
    const h = createHarness()
    const eng = h.engine as unknown as EngineInternals
    const resolver = eng.makeResolver('m')

    assert.throws(
      () => resolver({ desc: 'ghost', alias: 'ghost', kind: 'local', serviceTag: 'ghost' }),
      /local service "ghost" which is not loaded/,
    )
  })

  it('makeResolver：mod 引用目标未加载时抛错（含 mod:<mod>.<tag> 与 not loaded）', () => {
    const h = createHarness()
    const eng = h.engine as unknown as EngineInternals
    const resolver = eng.makeResolver('consumer')

    assert.throws(
      () =>
        resolver({
          desc: 'mod:auth.token',
          alias: 'token',
          kind: 'mod',
          modName: 'auth',
          serviceTag: 'token',
        }),
      /mod:auth\.token" which is not loaded/,
    )
  })

  it('missingRefsFor：local / mod 依赖命中被卸种子键时正确收集 missing', () => {
    const h = createHarness()
    const eng = h.engine as unknown as EngineInternals

    const seedKeys = new Set(['m.b1'])
    const nodeByKey = new Map<string, GraphServiceNode>([
      ['m.b1', { key: 'm.b1', modName: 'm', serviceTag: 'b1', depDescs: [] }],
    ])
    const localNode: GraphServiceNode = {
      key: 'm.b2',
      modName: 'm',
      serviceTag: 'b2',
      depDescs: ['b1'],
    }
    const modNode: GraphServiceNode = {
      key: 'k.k1',
      modName: 'k',
      serviceTag: 'k1',
      depDescs: ['x=mod:m.b1'],
    }

    assert.deepEqual(eng.missingRefsFor(localNode, seedKeys, nodeByKey), ['m.b1'])
    assert.deepEqual(eng.missingRefsFor(modNode, seedKeys, nodeByKey), ['m.b1'])
  })
})

describe('unit/actions/shared/engine：卸载失败回滚防御分支', () => {
  it('rollbackUnload：服务 Unloading 且实例已丢失 → 标记 Error 不可恢复，Mod 转 Error', async () => {
    const h = createHarness()
    await h.loadMods([simpleMod()])

    // 构造越界状态：已进入 Unloading 但实例引用丢失（正常销毁中途不会如此）
    h.store.beginServiceUnload('m', 's')
    h.store.dropServiceInstance('m', 's')

    const recorder = recordEvents(h.bus)
    // 经公共入口触发：beginServiceUnload 二次调用抛 busy → unloadBatch 捕获并走 rollbackUnload
    const payload = await h.unloadMods([simpleMod()]).then(
      () => null,
      (e) => e,
    )

    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'm')
    assert.equal(h.store.getMod('m')!.state, 'error')
    assert.equal(h.store.getService('m', 's')!.state, 'error')
    assert.deepEqual(recorder.names(), ['mod:error'])
  })
})
