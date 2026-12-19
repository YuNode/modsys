/**
 * unit/aop.proxy：IMod.proxies 归一化（seq 序、模式判别、过渡字段合并）。
 * 记录键 / 绑定 / 卸载全程依赖该序，属全局不变量。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { IMod } from '../../../src/types.js'
import { isReplaceProxy, normalizeProxies } from '../../../src/runtime-support/aop/proxy.js'

describe('unit/aop.proxy：normalizeProxies', () => {
  it('空声明返回空数组', () => {
    assert.deepEqual(normalizeProxies({ name: 'm', serviceDefs: [] }), [])
  })

  it('wrap 缺省 mode 归一化为 wrap；replace 保留实现与依赖', () => {
    const serviceImpl = (() => ({}) ) as any
    const out = normalizeProxies({
      name: 'm',
      serviceDefs: [],
      proxies: [
        { target: 'interface:IA', method: 'run', handler: (() => async () => undefined) as any },
        { mode: 'replace', target: 'mod:x.y', dependencies: ['d=mod:z.w'], serviceImpl },
      ],
    })
    assert.equal(out.length, 2)
    assert.equal(out[0].mode, 'wrap')
    assert.equal(out[0].method, 'run')
    assert.equal(out[1].mode, 'replace')
    assert.equal(out[1].method, null)
    assert.deepEqual(out[1].dependencies, ['d=mod:z.w'])
    assert.equal((out[1] as any).serviceImpl, serviceImpl)
  })

  it('过渡字段 interceptors 追加在 proxies 之后（统一记录序）', () => {
    const out = normalizeProxies({
      name: 'm',
      serviceDefs: [],
      proxies: [{ mode: 'replace', target: 'interface:IA', serviceImpl: (() => ({})) as any }],
      interceptors: [{ target: 'interface:IB', handler: (() => async () => undefined) as any }],
    } as IMod)
    assert.deepEqual(
      out.map((p: { mode: string; target: string }) => [p.mode, p.target]),
      [['replace', 'interface:IA'], ['wrap', 'interface:IB']],
    )
  })

  it('isReplaceProxy 判别守卫', () => {
    const out = normalizeProxies({
      name: 'm',
      serviceDefs: [],
      proxies: [
        { target: 'interface:IA', handler: (() => async () => undefined) as any },
        { mode: 'replace', target: 'interface:IB', serviceImpl: (() => ({})) as any },
      ],
    })
    assert.equal(isReplaceProxy(out[0]), false)
    assert.equal(isReplaceProxy(out[1]), true)
  })
})
