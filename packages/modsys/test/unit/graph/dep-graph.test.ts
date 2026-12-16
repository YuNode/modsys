import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  dependentsClosure,
  topoSortLocal,
  type GraphServiceNode,
} from '../../../src/runtime-support/graph/dep-graph.js'
import type { InterfaceTag } from '../../../src/types.js'

function node(key: string, depDescs: string[] = [], interfaceTag?: InterfaceTag): GraphServiceNode {
  const dot = key.indexOf('.')
  return {
    key,
    modName: key.slice(0, dot),
    serviceTag: key.slice(dot + 1),
    depDescs,
    interfaceTag,
  }
}

describe('graph.topoSortLocal：拓扑排序与环检测', () => {
  it('依赖链与分支合并；并列节点保持声明序', () => {
    const nodes = [
      node('m.a'),
      node('m.b', ['a']),
      node('m.c', ['a']),
      node('m.d', ['b', 'c']),
    ]
    // 声明序 a,b,c,d；Kahn 稳定顺序 = a,b,c,d
    assert.deepStrictEqual(topoSortLocal(nodes), ['m.a', 'm.b', 'm.c', 'm.d'])

    // 并列节点顺序跟随「输入数组」的声明序：打乱输入后 b/c 的相对次序随之变化
    const shuffled = [nodes[3], nodes[2], nodes[1], nodes[0]]
    assert.deepStrictEqual(topoSortLocal(shuffled), ['m.a', 'm.c', 'm.b', 'm.d'])
  })

  it('就绪队列按声明序插入中间位置（稳定排序分支）', () => {
    // 声明序 a,b,c；b 依赖 a。取 a 后 b 就绪，须插入到仍在队列的 c 之前
    const nodes = [node('m.a'), node('m.b', ['a']), node('m.c')]
    assert.deepStrictEqual(topoSortLocal(nodes), ['m.a', 'm.b', 'm.c'])
  })

  it('外部引用（接口 / 跨 Mod）不参与本 Mod 拓扑', () => {
    const nodes = [
      node('m.a', ['x=interface:IX']),
      node('m.b', ['mod:other.svc']),
      node('m.c', []),
    ]
    assert.deepStrictEqual(topoSortLocal(nodes), ['m.a', 'm.b', 'm.c'])
  })

  it('空图返回空数组；引用未知本地服务抛错', () => {
    assert.deepStrictEqual(topoSortLocal([]), [])
    assert.throws(() => topoSortLocal([node('m.a', ['ghost'])]), /unknown local service/)
  })

  it('自环 / 二元环 / 多元环均报错误列环节点', () => {
    assert.throws(() => topoSortLocal([node('m.a', ['a'])]), /circular dependency/)

    assert.throws(
      () => topoSortLocal([node('m.a', ['b']), node('m.b', ['a'])]),
      (e: unknown) => {
        const msg = (e as Error).message
        assert.ok(msg.includes('m.a') && msg.includes('m.b'))
        assert.ok(msg.includes('mod "m"'))
        return true
      },
    )

    assert.throws(
      () => topoSortLocal([node('m.a', ['b']), node('m.b', ['c']), node('m.c', ['a'])]),
      /circular dependency/,
    )
  })
})

describe('graph.dependentsClosure：被依赖闭包', () => {
  it('直接 / 间接依赖者与去重；不含种子自身', () => {
    const nodes = [
      node('auth.token', [], 'ITokenService'),
      node('order.order', ['token=interface:ITokenService']),
      node('order.sales', ['order']),
      node('report.report', ['mod:order.sales']),
    ]
    const seeds = new Set(['auth.token'])
    const closure = dependentsClosure(seeds, nodes)
    assert.deepStrictEqual([...closure].sort(), ['order.order', 'order.sales', 'report.report'])
    assert.ok(!closure.has('auth.token'))
  })

  it('接口引用反查：同标签多提供者时全部命中', () => {
    const nodes = [
      node('a.token', [], 'ITokenService'),
      node('b.token', [], 'ITokenService'),
      node('consumer.svc', ['t=interface:ITokenService']),
    ]
    const closure = dependentsClosure(new Set(['a.token']), nodes)
    assert.deepStrictEqual([...closure], ['consumer.svc'])
  })

  it('边界：空种子、空图、无依赖节点', () => {
    assert.equal(dependentsClosure(new Set(), []).size, 0)
    assert.equal(dependentsClosure(new Set(['x.y']), []).size, 0)
    assert.equal(dependentsClosure(new Set(['x.y']), [node('x.y'), node('z.w')]).size, 0)
  })
})
