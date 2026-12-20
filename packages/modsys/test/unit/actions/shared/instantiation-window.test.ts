/**
 * unit/actions.shared.engine：实例化窗口状态为 **per-container**（存于 SharedContext）。
 *
 * 早期实现为模块级变量（instantiatingMod）：同进程多容器会串味。
 * 现状下窗口状态由各容器的 ctx 各自持有，且未显式提供时惰性初始化。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SharedEngine, type SharedContext } from '../../../../src/actions/shared/index.js'
import { EventBus } from '../../../../src/events/bus.js'
import { Registry } from '../../../../src/runtime-support/di/registry.js'
import { SysStateStore } from '../../../../src/sys-state/store.js'

describe('unit/actions/shared/engine：实例化窗口 per-container', () => {
  it('默认不在窗口内；首次查询惰性初始化 ctx.instantiation', () => {
    const ctx: SharedContext = {
      bus: new EventBus(),
      registry: new Registry(),
      store: new SysStateStore(),
    }
    const engine = new SharedEngine(ctx)
    assert.equal(engine.isInsideInstantiation(), false)
    // 状态必须落在 ctx 上（而非模块级）：修改 ctx 即影响判定依据
    assert.ok(ctx.instantiation)
    assert.equal(ctx.instantiation.modName, null)
  })

  it('两个容器各自持有独立的状态对象', () => {
    const a: SharedContext = {
      bus: new EventBus(),
      registry: new Registry(),
      store: new SysStateStore(),
    }
    const b: SharedContext = {
      bus: new EventBus(),
      registry: new Registry(),
      store: new SysStateStore(),
    }
    const engineA = new SharedEngine(a)
    const engineB = new SharedEngine(b)
    assert.equal(engineA.isInsideInstantiation(), false)
    assert.equal(engineB.isInsideInstantiation(), false)
    assert.notEqual(a.instantiation, b.instantiation)
  })
})
