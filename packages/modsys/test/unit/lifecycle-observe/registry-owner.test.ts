/**
 * unit/lifecycle-observe/registry.owner：注册归属窗口为 **per-container** 状态。
 *
 * owner 曾实现为模块级变量：同进程运行多个容器（多次 runSys / 多个测试装配）时窗口互相串味。
 * 现状由每个 LifecycleObserveRegistry 实例各自持有，本例断言实例间互不影响。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LifecycleObserveRegistry } from '../../../src/runtime-support/lifecycle-observe/index.js'
import { EventBus } from '../../../src/events/bus.js'
import { Registry } from '../../../src/runtime-support/di/registry.js'
import { SysStateStore } from '../../../src/sys-state/store.js'

function makeObserve(): LifecycleObserveRegistry {
  return new LifecycleObserveRegistry({
    bus: new EventBus(),
    registry: new Registry(),
    store: new SysStateStore(),
  })
}

describe('unit/lifecycle-observe：owner 窗口 per-container', () => {
  it('窗口外 owner 为 null', () => {
    const observe = makeObserve()
    assert.equal(observe.getOwner(), null)
  })

  it('两个注册表实例的窗口互不影响', () => {
    const a = makeObserve()
    const b = makeObserve()

    a.setOwner('modA')
    assert.equal(a.getOwner(), 'modA')
    assert.equal(b.getOwner(), null)

    b.setOwner('modB')
    assert.equal(a.getOwner(), 'modA')
    assert.equal(b.getOwner(), 'modB')

    a.setOwner(null)
    assert.equal(a.getOwner(), null)
    assert.equal(b.getOwner(), 'modB')
  })
})
