import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Registry,
  bindingKeyOf,
  serviceKey,
} from '../../../src/runtime-support/di/registry.js'

function rawService(tag: string): object {
  return { tag, hello() { return tag } }
}

describe('di.registry：接口标签', () => {
  it('占用 / 释放 / 释放后可再占用', () => {
    const r = new Registry()
    const proxy = r.registerInstance('auth', 'token', 'IToken', [], rawService('token'))
    r.tryOccupy('IToken', 'auth', 'token')
    const owner = r.findInterfaceOwner('IToken')
    assert.equal(owner?.key, 'auth.token')
    assert.equal(owner?.modName, 'auth')
    assert.equal(owner?.serviceTag, 'token')
    assert.equal(owner?.proxy, proxy)

    r.release('IToken')
    assert.equal(r.findInterfaceOwner('IToken'), undefined)

    r.registerInstance('auth2', 'token', 'IToken', [], rawService('token'))
    r.tryOccupy('IToken', 'auth2', 'token')
    assert.equal(r.findInterfaceOwner('IToken')?.modName, 'auth2')
  })

  it('重复占用同标签且不同属主 → 冲突抛错；同属主视为幂等', () => {
    const r = new Registry()
    r.tryOccupy('IShared', 'm1', 'a')
    assert.throws(() => r.tryOccupy('IShared', 'm2', 'b'), /interface tag conflict/)
    assert.doesNotThrow(() => r.tryOccupy('IShared', 'm1', 'a'))
  })

  it('冲突预检先于实例化：冲突抛出时不产生孤儿实例', () => {
    const r = new Registry()
    r.registerInstance('m1', 'svc', 'IShared', [], rawService('svc'))
    r.tryOccupy('IShared', 'm1', 'svc')

    // 第二个属主发起占用时应在其实例化之前被拒绝
    assert.throws(
      () => r.tryOccupy('IShared', 'm2', 'svc'),
      /interface tag conflict.*m1\.svc.*m2\.svc/s,
    )
    assert.equal(r.listAlive().length, 1, '无孤儿实例产生')
    assert.equal(r.getInstance('m2.svc'), undefined)
  })
})

describe('di.registry：服务实例与拦截栈三元结构', () => {
  it('registerInstance 返回稳定 Proxy，多次获取为同一对象', () => {
    const r = new Registry()
    const proxy = r.registerInstance('m', 's', undefined, [], rawService('s'))
    assert.equal(r.getInstance('m.s')?.proxy, proxy)
    assert.equal((r.getInstance('m.s')?.raw as any).tag, 's')
    assert.equal(proxy, r.getInstance('m.s')?.proxy)
  })

  it('stack 压栈顺序 = activeHandlersOf 顺序；弹栈即时生效', () => {
    const r = new Registry()
    const proxy = r.registerInstance('m', 's', undefined, [], rawService('s'))
    const h1 = async () => 'one'
    const h2 = async () => 'two'
    const bk1 = bindingKeyOf('aspect1', 'interface:IX', 'run')
    const bk2 = bindingKeyOf('aspect2', 'interface:IX', 'run')

    r.pushBinding({ bindingKey: bk1, aspectModName: 'aspect1', target: 'interface:IX', targetKey: 'm.s', method: 'run', interceptorKey: 'interface:IX#run@0', handler: h1 as any })
    r.pushBinding({ bindingKey: bk2, aspectModName: 'aspect2', target: 'interface:IX', targetKey: 'm.s', method: 'run', interceptorKey: 'interface:IX#run@0', handler: h2 as any })

    const handlers = r.activeHandlersOf('m.s')
    assert.equal(handlers.length, 2)
    assert.equal(handlers[0].handler, h1)
    assert.equal(handlers[1].handler, h2)

    r.popBinding(bk1)
    assert.equal(r.activeHandlersOf('m.s').length, 1)
    assert.equal(r.activeHandlersOf('m.s')[0].handler, h2)
    void proxy
  })

  it('pushBinding 目标不存活时抛错', () => {
    const r = new Registry()
    assert.throws(
      () => r.pushBinding({ bindingKey: 'bk', aspectModName: 'a', target: 'interface:IX', targetKey: 'ghost.s', method: null, interceptorKey: 'interface:IX#*@0', handler: (() => {}) as any }),
      /not alive/,
    )
  })

  it('listBindingsOfAspect：按切面 Mod 名过滤存活绑定', () => {
    const r = new Registry()
    r.registerInstance('m', 's', undefined, [], rawService('s'))
    const bk1 = bindingKeyOf('a1', 'interface:IX', 'run')
    const bk2 = bindingKeyOf('a2', 'interface:IX', 'run')
    const h = (async () => 'x') as any
    r.pushBinding({ bindingKey: bk1, aspectModName: 'a1', target: 'interface:IX', targetKey: 'm.s', method: 'run', interceptorKey: 'k1', handler: h })
    r.pushBinding({ bindingKey: bk2, aspectModName: 'a2', target: 'interface:IX', targetKey: 'm.s', method: 'run', interceptorKey: 'k2', handler: h })

    assert.deepEqual(
      r.listBindingsOfAspect('a1').map((b) => b.bindingKey),
      [bk1],
    )
    assert.equal(r.listBindingsOfAspect('ghost').length, 0)
  })

  it('removeInstance 移除条目并释放标签，返回受影响 binding', () => {
    const r = new Registry()
    r.registerInstance('m', 's', 'ITag', [], rawService('s'))
    r.tryOccupy('ITag', 'm', 's')
    const bk = bindingKeyOf('a', 'interface:IX', null)
    r.pushBinding({ bindingKey: bk, aspectModName: 'a', target: 'interface:IX', targetKey: 'm.s', method: null, interceptorKey: 'interface:IX#*@0', handler: (() => {}) as any })

    const affected = r.removeInstance('m.s')
    assert.equal(affected.length, 1)
    assert.equal(affected[0].bindingKey, bk)
    assert.equal(r.getInstance('m.s'), undefined)
    assert.equal(r.findInterfaceOwner('ITag'), undefined)
    assert.deepEqual(serviceKey('a', 'b'), 'a.b')
  })
})
