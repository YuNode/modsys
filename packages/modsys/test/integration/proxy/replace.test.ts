/**
 * integration/proxy：replace 模式（解析层替换）行为契约，对应《service代理设计（replace 模式）》。
 *
 * - 动态生效：稳定 proxy 背后切换当前实现，已注入消费者即时感知；
 * - 回落：声明方卸载即移除该层，全部移除回落物理实现；
 * - 嵌套：多声明方按激活序叠加，后激活者在最外层；
 * - waiting / settle、失败归属、options 组装、mod: 形式 target、与 wrap 共存。
 */
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { payloadOf, recordEvents, type Recorder } from '../../helpers/timeline.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'

const TARGET_KEY = 'target.echo'

class EchoService implements IService {
  hello(name: string): string {
    return `hello ${name}`
  }
}

function targetMod(): IMod {
  return makeMod({
    name: 'target',
    serviceDefs: [
      makeServiceDef({ serviceTag: 'echo', serviceImpl: EchoService, serviceInterfaceTag: 'IEchoService' }),
    ],
  })
}

/** 已注入消费者：持有 interface:IEchoService 解析出的 proxy 引用 */
function consumerMod(): IMod {
  class User {
    svc: any
    constructor(options: { svc: any }) {
      this.svc = options.svc
    }
  }
  return makeMod({
    name: 'consumer',
    serviceDefs: [
      makeServiceDef({
        serviceTag: 'user',
        serviceImpl: User,
        dependencies: ['svc=interface:IEchoService'],
      }),
    ],
  })
}

function replaceAspect(name: string, impl: IService | ((o: any) => IService), deps?: string[]): IMod {
  return makeMod({
    name,
    serviceDefs: [],
    proxies: [
      {
        mode: 'replace',
        target: 'interface:IEchoService',
        ...(deps ? { dependencies: deps } : {}),
        serviceImpl: impl as any,
      },
    ],
  })
}

function proxyOf(h: Harness): any {
  const entry = h.registry.getInstance(TARGET_KEY)
  if (!entry) throw new Error('target service not alive')
  return entry.proxy
}

function injectedOf(h: Harness): any {
  const entry = h.registry.getInstance('consumer.user')
  if (!entry) throw new Error('consumer user not alive')
  return (entry.raw as any).svc
}

class ReplacedEcho implements IService {
  prefix: string
  constructor(prefix = 'R') {
    this.prefix = prefix
  }
  hello(name: string): string {
    return `${this.prefix}:${name}` // 依赖 this 绑定指向当前实现
  }
}

describe('integration/proxy：replace 动态生效与回落', () => {
  it('已注入消费者即时走替换实现；稳定 proxy 引用不变', async () => {
    const h = createHarness()
    await h.loadMods([targetMod(), consumerMod()])

    const ref = injectedOf(h)
    assert.equal(ref.hello('bob'), 'hello bob')
    const stable = proxyOf(h)

    await h.loadMods([replaceAspect('aspect', () => new ReplacedEcho())])
    assert.equal(injectedOf(h), ref, '同一物理引用句柄')
    assert.equal(proxyOf(h), stable, 'registry 分发的稳定 proxy 不变')
    assert.equal(ref.hello('bob'), 'R:bob', '已注入引用即时生效')
    assert.equal(stable.hello('bob'), 'R:bob')
  })

  it('属性透传反映当前实现（替换实现的字段立即可见）', async () => {
    const h = createHarness()
    await h.loadMods([targetMod()])
    assert.equal((proxyOf(h) as any).prefix, undefined)
    await h.loadMods([replaceAspect('aspect', () => new ReplacedEcho('P'))])
    assert.equal((proxyOf(h) as any).prefix, 'P', '未拦截属性取当前实现')
  })

  it('卸载声明方即回落原实现（无需重建消费者）', async () => {
    const h = createHarness()
    await h.loadMods([targetMod(), consumerMod()])
    const ref = injectedOf(h)
    const asp = replaceAspect('aspect', () => new ReplacedEcho())
    await h.loadMods([asp])
    assert.equal(ref.hello('bob'), 'R:bob')

    const outcome = await h.unloadMods([asp])
    assert.deepEqual(outcome.succeeded, ['aspect'])
    assert.equal(ref.hello('bob'), 'hello bob', '移除 replace 层后回落物理实现')
  })

  it('多声明方按激活序嵌套；卸载后者回落前者', async () => {
    const h = createHarness()
    await h.loadMods([targetMod()])
    const a1 = replaceAspect('a1', () => new ReplacedEcho('A1'))
    const a2 = replaceAspect('a2', () => new ReplacedEcho('A2'))
    await h.loadMods([a1])
    assert.equal(proxyOf(h).hello('x'), 'A1:x')
    await h.loadMods([a2])
    assert.equal(proxyOf(h).hello('x'), 'A2:x', '后激活者在最外层')
    await h.unloadMods([a2])
    assert.equal(proxyOf(h).hello('x'), 'A1:x')
    await h.unloadMods([a1])
    assert.equal(proxyOf(h).hello('x'), 'hello x', '全部移除后回落')
  })

  it('与 wrap 共存：wrap 包裹 replace 后的当前实现', async () => {
    const h = createHarness()
    await h.loadMods([targetMod()])
    const wrapAsp = makeMod({
      name: 'wrap',
      serviceDefs: [],
      proxies: [
        {
          mode: 'wrap',
          target: 'interface:IEchoService',
          method: 'hello',
          handler: () => async (_ctx, next) => `W:${await next()}`,
        },
      ],
    })
    await h.loadMods([wrapAsp, replaceAspect('rep', () => new ReplacedEcho('R'))])
    assert.equal(await proxyOf(h).hello('bob'), 'W:R:bob')
  })
})

describe('integration/proxy：replace 绑定时机与失败归属', () => {
  it('目标未加载进入 waiting；目标上线后 settle 绑定并广播 proxy:bound(replace)', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const asp = replaceAspect('aspect', () => new ReplacedEcho())

    const first = await h.loadMods([asp])
    assert.deepEqual(first.succeeded, ['aspect'], 'waiting 不视为失败')
    assert.ok(!recorder.names().includes('proxy:bound'))

    await h.loadMods([targetMod()])
    const p = payloadOf(recorder, 'proxy:bound')
    assert.equal(p.mode, 'replace')
    assert.equal(p.target, 'interface:IEchoService')
    assert.equal(p.method, null)
    assert.equal(proxyOf(h).hello('bob'), 'R:bob', 'settle 后替换生效')
  })

  it('工厂抛错归属声明方：mod:error，目标与原引用不受影响', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    await h.loadMods([targetMod(), consumerMod()])
    const ref = injectedOf(h)

    const bad = replaceAspect('bad', () => {
      throw new Error('replace boom')
    })
    // fail-fast：本批存在失败时用例 throw sys:error payload（见《使用细节设计》）
    const payload = await h.loadMods([bad]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'bad')
    assert.match(String(payload.errors[0].error), /replace boom/)
    assert.ok(!recorder.names().includes('proxy:bound'), '失败无 bound 事件')
    assert.equal(ref.hello('bob'), 'hello bob')
    assert.equal(h.store.getMod('target')!.state, 'loaded', '目标不受影响')
  })

  it('dependencies 组装注入代理实现自身的 options', async () => {
    const h = createHarness()
    const token = makeMod({
      name: 'token',
      serviceDefs: [makeServiceDef({ serviceTag: 'value', serviceImpl: (() => ({ v: 'tok' })) as any })],
    })
    await h.loadMods([token, targetMod()])

    let received: unknown
    class EchoWithToken implements IService {
      constructor(options: { tok: unknown }) {
        received = options.tok
      }
      hello(): string {
        return 'x'
      }
    }
    const asp = replaceAspect('aspect', EchoWithToken, ['tok=mod:token.value'])
    await h.loadMods([asp])
    assert.deepEqual(received, { v: 'tok' }, 'replace.dependencies 注入 serviceImpl')
    assert.equal(proxyOf(h).hello('bob'), 'x')
  })

  it('支持 mod:<mod>.<tag> 形式 target', async () => {
    const h = createHarness()
    await h.loadMods([targetMod()])
    const asp = makeMod({
      name: 'aspect',
      serviceDefs: [],
      proxies: [{ mode: 'replace', target: 'mod:target.echo', serviceImpl: () => new ReplacedEcho('M') }],
    })
    await h.loadMods([asp])
    assert.equal(proxyOf(h).hello('bob'), 'M:bob')
  })
})
