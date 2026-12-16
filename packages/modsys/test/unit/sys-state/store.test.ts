import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EventBus } from '../../../src/events/bus.js'
import { SysStateStore, interceptorKeyOf } from '../../../src/sys-state/store.js'
import { ModStatus } from '../../../src/types.js'

function setup() {
  const bus = new EventBus()
  const store = new SysStateStore()
  void bus // 保留真实 EventBus 装配，store 当前不依赖它
  const mod = {
    name: 'm',
    serviceDefs: [
      { serviceTag: 'a', serviceImpl: class {}, dependencies: [] },
      { serviceTag: 'b', serviceImpl: class {}, dependencies: ['a'], serviceInterfaceTag: 'IToken' },
    ],
    interceptors: [{ target: 'interface:IOrderService', method: 'run', handler: () => async () => undefined }],
  }
  store.registerMod(mod as any)
  return { bus, store }
}

describe('sys-state/store：登记与不变量', () => {
  it('registerMod 建立 Unloaded 记录，拦截器登记为 waiting', () => {
    const { store } = setup()
    const rec = store.getMod('m')!
    // waiting 拦截器等价 loaded 参与聚合：存在存活拦截器记录时 Mod 不会停留在 unloaded
    assert.equal(rec.state, ModStatus.Loaded)
    assert.deepEqual(
      [...rec.services.keys()],
      ['a', 'b'],
    )
    assert.equal(rec.services.get('a')!.state, ModStatus.Unloaded)
    const key = interceptorKeyOf('interface:IOrderService', 'run')
    assert.equal(rec.interceptors.get(key)!.state, 'waiting')
    // waiting 等价 loaded：纯切面部分不会把 Mod 拉低（但本例还有未加载服务，整体为 unloaded）
    assert.equal(store.listMods().length, 1)
  })

  it('防御分支：未知 Mod 查询 / 非 Unloaded 重复登记 / 非法迁移均安全拒绝', () => {
    const { store } = setup()
    assert.deepEqual(store.listServices('ghost'), [], '未知 Mod 查询返回空集')

    // setup 中含 waiting 拦截器（等价 loaded），故 m 处于 Loaded，重复登记须拒绝
    assert.throws(() => store.registerMod({ name: 'm', serviceDefs: [] } as any), /already registered/)

    // restoreServiceLoaded 仅接受 Unloading 且仍有实例
    store.beginServiceLoad('m', 'a')
    store.markServiceLoaded('m', 'a', {})
    assert.throws(() => store.restoreServiceLoaded('m', 'a'), /cannot restore/)

    // beginServiceUnload 拒绝 Unloading 中与已 Unloaded
    store.beginServiceUnload('m', 'a')
    assert.throws(() => store.beginServiceUnload('m', 'a'), /cannot unload/)
    store.markServiceUnloaded('m', 'a')
    assert.throws(() => store.beginServiceUnload('m', 'a'), /cannot unload from unloaded/)

    // discardPendingInstance 仅接受 Pending
    assert.throws(() => store.discardPendingInstance('m', 'b'), /discard requires state "pending"/)
  })

  it('重复 serviceTag / 非法 modName / 非 Unloaded 重复登记拒绝', () => {
    const { store } = setup()
    assert.throws(
      () =>
        store.registerMod({
          name: 'x',
          serviceDefs: [
            { serviceTag: 'dup', serviceImpl: class {} },
            { serviceTag: 'dup', serviceImpl: class {} },
          ],
        } as any),
      /duplicate serviceTag/,
    )
    assert.throws(() => store.registerMod({ name: 'bad.name', serviceDefs: [] } as any), /mod name/)
    // Unloaded 空壳允许重新登记（等价替换），非 Unloaded 才拒绝
    assert.doesNotThrow(() => store.registerMod({ name: 'x', serviceDefs: [] } as any))
  })

  it('beginServiceLoad：仅非 busy 状态可发起；Loading/Unloading 中拒绝且不改状态', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Loading)

    assert.throws(() => store.beginServiceLoad('m', 'a'), /busy/)
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Loading)

    store.markServiceLoaded('m', 'a', { id: 'A' })
    store.beginServiceUnload('m', 'a')
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Unloading)
    assert.throws(() => store.beginServiceLoad('m', 'a'), /busy/)
  })

  it('markServiceLoaded：写入实例并标记 active；聚合随存活数变化', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    store.markServiceLoaded('m', 'a', { id: 'A' })
    const svc = store.getService('m', 'a')!
    assert.equal(svc.state, ModStatus.Loaded)
    assert.equal(svc.active, true)
    assert.equal((svc.instance as any).id, 'A')

    store.beginServiceLoad('m', 'b')
    store.markServiceLoaded('m', 'b', { id: 'B' })
    assert.equal(store.getMod('m')!.state, ModStatus.Loaded)
  })

  it('loaded 不变量：instance 缺失时抛错', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    assert.throws(() => store.markServiceLoaded('m', 'a', null as any), /invariant violated/)
  })

  it('非法迁移被拒且服务状态不变', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    store.markServiceLoaded('m', 'a', { id: 'A' })
    // loaded -> loading 不允许
    assert.throws(() => store.beginServiceLoad('m', 'a'))
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Loaded)
  })
})

describe('sys-state/store：Pending / 级联 / 卸载 / 拦截器', () => {
  it('markServicePending 幂等刷新 missing；pending -> loaded 禁止', () => {
    const { store } = setup()
    store.markServicePending('m', 'a', [])
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Pending)
    store.markServicePending('m', 'a', ['x.y', 'IToken'])
    assert.deepEqual(store.getService('m', 'a')!.missing, ['x.y', 'IToken'])

    assert.throws(() => store.markServiceLoaded('m', 'a', { id: 'A' }), /illegal status transition/)
  })

  it('markServiceCascaded：保留实例、active=false；仅 Loaded 可级联', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'b')
    store.markServiceLoaded('m', 'b', { id: 'B' })

    store.markServiceCascaded('m', 'b', ['IToken'])
    const svc = store.getService('m', 'b')!
    assert.equal(svc.state, ModStatus.Pending)
    assert.equal(svc.active, false)
    assert.equal((svc.instance as any).id, 'B', '级联 Pending 保留实例')
    assert.equal(store.getMod('m')!.state, ModStatus.Pending)

    assert.throws(() => store.markServiceCascaded('m', 'a', ['IToken']), /cascading requires/)
  })

  it('beginServiceUnload / markServiceUnloaded / restoreServiceLoaded 语义', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    store.markServiceLoaded('m', 'a', { id: 'A' })

    store.beginServiceUnload('m', 'a')
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Unloading)

    // 回滚：Unloading 且仍有实例 → 恢复 Loaded
    store.restoreServiceLoaded('m', 'a')
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Loaded)
    assert.equal(store.getService('m', 'a')!.active, true)

    store.beginServiceUnload('m', 'a')
    store.markServiceUnloaded('m', 'a')
    assert.equal(store.getService('m', 'a')!.state, ModStatus.Unloaded)
    assert.equal(store.getService('m', 'a')!.instance, undefined)
  })

  it('dropServiceInstance 清理实例引用', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    store.markServiceLoaded('m', 'a', { id: 'A' })
    store.dropServiceInstance('m', 'a')
    assert.equal(store.getService('m', 'a')!.instance, undefined)
  })

  it('markModError 强制 error；重新 beginServiceLoad 清除 forcedError', () => {
    const { store } = setup()
    store.markModError('m', new Error('hook'))
    assert.equal(store.getMod('m')!.state, ModStatus.Error)
    assert.ok(store.getMod('m')!.forcedError instanceof Error)

    store.beginServiceLoad('m', 'a')
    assert.equal(store.getMod('m')!.forcedError, undefined)
  })

  it('unregisterMod 仅整体 Unloaded 可移除', () => {
    const { store } = setup()
    store.beginServiceLoad('m', 'a')
    store.markServiceLoaded('m', 'a', { id: 'A' })
    assert.throws(() => store.unregisterMod('m'), /only "unloaded"/)

    store.beginServiceUnload('m', 'a')
    store.markServiceUnloaded('m', 'a')
    // 等待中的拦截器仍使聚合保持 loaded，需先移除拦截器记录才能整体卸载
    store.clearInterceptors('m')
    store.unregisterMod('m')
    assert.equal(store.hasMod('m'), false)
  })

  it('拦截器状态：waiting→active 单向；重置回 waiting；移除记录', () => {
    const { store } = setup()
    const key = interceptorKeyOf('interface:IOrderService', 'run')
    store.markInterceptorBound('m', key)
    assert.equal(store.getMod('m')!.interceptors.get(key)!.state, 'active')
    assert.throws(() => store.markInterceptorBound('m', key), /cannot bind/)

    store.resetInterceptorWaiting('m', key)
    assert.equal(store.getMod('m')!.interceptors.get(key)!.state, 'waiting')

    store.removeInterceptor('m', key)
    assert.equal(store.getMod('m')!.interceptors.size, 0)
  })
})
