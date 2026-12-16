import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { aggregate, assertTransition, canTransition } from '../../../src/sys-state/state-machine.js'
import { ModStatus } from '../../../src/types.js'

describe('sys-state/state-machine：合法迁移表', () => {
  const legal: Array<[ModStatus, ModStatus]> = [
    [ModStatus.Unloaded, ModStatus.Loading],
    // 入口判定依赖未满足时先落 Pending，避免「未就绪」被误判为失败
    [ModStatus.Unloaded, ModStatus.Pending],
    [ModStatus.Pending, ModStatus.Loading],
    [ModStatus.Loading, ModStatus.Loaded],
    [ModStatus.Loading, ModStatus.Error],
    [ModStatus.Error, ModStatus.Loading],
    [ModStatus.Loaded, ModStatus.Unloading],
    [ModStatus.Loaded, ModStatus.Pending], // 级联下线先转 Pending（保留实例）
    [ModStatus.Unloading, ModStatus.Unloaded],
    [ModStatus.Unloading, ModStatus.Error],
  ]
  for (const [from, to] of legal) {
    it(`允许 ${from} -> ${to}`, () => assert.equal(canTransition(from, to), true))
  }

  const illegal: Array<[ModStatus, ModStatus]> = [
    [ModStatus.Unloading, ModStatus.Loading],
    [ModStatus.Error, ModStatus.Loaded],
    [ModStatus.Pending, ModStatus.Loaded],
    [ModStatus.Unloaded, ModStatus.Loaded],
    [ModStatus.Unloaded, ModStatus.Unloading],
    [ModStatus.Error, ModStatus.Unloading],
    [ModStatus.Error, ModStatus.Pending],
  ]
  for (const [from, to] of illegal) {
    it(`拒绝 ${from} -> ${to}`, () => {
      assert.equal(canTransition(from, to), false)
      assert.throws(() => assertTransition(from, to), /illegal status transition/)
    })
  }
})

describe('sys-state/state-machine：聚合优先级', () => {
  it('Error > Pending > Loading/Unloading > Loaded > Unloaded（单服务）', () => {
    assert.equal(aggregate({ serviceStates: [ModStatus.Unloaded], interceptorStates: [] }), ModStatus.Unloaded)
    assert.equal(aggregate({ serviceStates: [ModStatus.Loaded], interceptorStates: [] }), ModStatus.Loaded)
    assert.equal(aggregate({ serviceStates: [ModStatus.Loading], interceptorStates: [] }), ModStatus.Loading)
    assert.equal(aggregate({ serviceStates: [ModStatus.Unloading], interceptorStates: [] }), ModStatus.Unloading)
    assert.equal(aggregate({ serviceStates: [ModStatus.Pending], interceptorStates: [] }), ModStatus.Pending)
    assert.equal(aggregate({ serviceStates: [ModStatus.Error], interceptorStates: [] }), ModStatus.Error)
  })

  it('多服务混合按优先级取最严重者；空集合 liveCount=0 → unloaded', () => {
    assert.equal(
      aggregate({ serviceStates: [ModStatus.Loaded, ModStatus.Error, ModStatus.Loading], interceptorStates: [] }),
      ModStatus.Error,
    )
    assert.equal(
      aggregate({ serviceStates: [ModStatus.Loaded, ModStatus.Pending, ModStatus.Loading], interceptorStates: [] }),
      ModStatus.Pending,
    )
    assert.equal(
      aggregate({ serviceStates: [ModStatus.Loaded, ModStatus.Unloading], interceptorStates: [] }),
      ModStatus.Unloading,
    )
    assert.equal(aggregate({ serviceStates: [], interceptorStates: [] }), ModStatus.Unloaded)
  })

  it('拦截器 waiting/active 等价按 loaded 参与聚合、不降级', () => {
    assert.equal(aggregate({ serviceStates: [], interceptorStates: ['waiting'] }), ModStatus.Loaded)
    assert.equal(aggregate({ serviceStates: [], interceptorStates: ['active'] }), ModStatus.Loaded)
    assert.equal(
      aggregate({ serviceStates: [ModStatus.Pending], interceptorStates: ['active'] }),
      ModStatus.Pending,
    )
  })

  it('纯切面 Mod（无服务、仅拦截器）聚合为 loaded', () => {
    assert.equal(aggregate({ serviceStates: [], interceptorStates: ['waiting', 'active'] }), ModStatus.Loaded)
  })
})
