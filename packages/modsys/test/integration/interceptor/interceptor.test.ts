import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IInterceptorDef, IMod, IService, InterceptorHandler } from '../../../src/types.js'
import { createHarness, type Harness } from '../../helpers/harness.js'
import { payloadOf, recordEvents, type Recorder } from '../../helpers/timeline.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef, recordingLifecycle } from '../../helpers/mods.js'
import { deferred } from '../../helpers/deferred.js'

installSequenceClock()
after(() => uninstallClock())

const TARGET_KEY = 'target.echo'

class EchoService implements IService {
  hello(name: string): string {
    return `hello ${name}`
  }
  add(a: number, b: number): number {
    return a + b
  }
  boom(): void {
    throw new Error('kaboom')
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

function aspect(name: string, interceptors: IInterceptorDef[], recorder?: Recorder): IMod {
  return makeMod({
    name,
    serviceDefs: [],
    interceptors,
    // 钩子标记写入共享时间线，与事件交错断言（见测试设计 §5.1）
    lifecycle: recorder ? recordingLifecycle((n) => recorder.mark(n)) : undefined,
  })
}

function proxyOf(h: Harness): any {
  const entry = h.registry.getInstance(TARGET_KEY)
  if (!entry) throw new Error('target service not alive')
  return entry.proxy
}

/** 截取时间线中第 occurrence 次指定信号起、至该 Mod 终态事件（loaded / unloaded / error）的段。 */
function segment(recorder: Recorder, start: 'mod:loading' | 'mod:unloading', occurrence = 1): string[] {
  const all = recorder.all()
  let from = -1
  for (let k = 0; k < occurrence; k++) from = all.indexOf(start, from + 1)
  assert.ok(from >= 0, `时间线中应出现第 ${occurrence} 次 ${start}`)
  const out: string[] = []
  for (let i = from; i < all.length; i++) {
    out.push(all[i])
    if (all[i] === 'mod:loaded' || all[i] === 'mod:unloaded' || all[i] === 'mod:error') break
  }
  return out
}

describe('integration/interceptor：绑定时机与 waiting', () => {
  it('绑定位于 onModLoaded 之后、mod:loaded 之前；观察到 mod:loaded 时拦截已生效', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const seen: string[] = []
    const asp = aspect(
      'aspect',
      [
        {
          target: 'interface:IEchoService',
          method: 'hello',
          handler: () => async (_ctx, next) => `X:${await next()}`,
        },
      ],
      recorder,
    )

    // 在 mod:loaded 派发瞬间调用目标：绑定必须已经生效
    h.bus.on('mod:loaded', async (p) => {
      if (p.mod.name === 'aspect') seen.push(await proxyOf(h).hello('bob'))
    })

    const outcome = await h.loadMods([targetMod(), asp])
    assert.deepEqual(outcome.succeeded, ['target', 'aspect'])
    assert.deepEqual(seen, ['X:hello bob'], 'mod:loaded 观测时拦截已生效')

    assert.deepEqual(segment(recorder, 'mod:loading', 2), [
      'mod:loading',
      'onModLoading',
      'onModLoaded',
      'interceptor:bound',
      'mod:loaded',
    ])
  })

  it('目标未加载：进入 waiting 不算失败；目标上线后 settle 顺带绑定并广播 interceptor:bound', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const asp = aspect('aspect', [
      { target: 'interface:IEchoService', method: 'hello', handler: () => async (_ctx, next) => `X:${await next()}` },
    ])

    const first = await h.loadMods([asp])
    assert.deepEqual(first.succeeded, ['aspect'], 'waiting 不视为失败')
    assert.deepEqual(recorder.names(), ['mod:loading', 'mod:loaded'], 'waiting 期间无 interceptor:bound')

    const second = await h.loadMods([targetMod()])
    assert.deepEqual(second.succeeded, ['target'])
    assert.deepEqual(recorder.names().slice(2), [
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      'interceptor:bound',
    ])
    assert.equal(await proxyOf(h).hello('bob'), 'X:hello bob')
  })

  it('dependencies 未满足：进入 waiting；依赖上线后经 settle 绑定并成功注入 options', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    let injected = ''
    const asp = aspect('aspect', [
      {
        target: 'interface:IEchoService',
        method: 'hello',
        dependencies: ['t=interface:ITokenService'],
        handler: (options: { t: { who(): string } }) => {
          injected = options.t.who()
          return async (_ctx, next) => `X:${await next()}`
        },
      },
    ])

    await h.loadMods([targetMod(), asp])
    assert.equal(recorder.names().filter((n) => n === 'interceptor:bound').length, 0, '依赖未满足保持 waiting')

    const token = makeMod({
      name: 'auth',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'token',
          serviceImpl: class {
            who(): string {
              return 'v1'
            }
          },
          serviceInterfaceTag: 'ITokenService',
        }),
      ],
    })
    await h.loadMods([token])
    assert.equal(injected, 'v1', '绑定时 options 按 dependencies 组装注入')
    assert.equal(recorder.names().filter((n) => n === 'interceptor:bound').length, 1)
  })
})

describe('integration/interceptor：绑定失败归属切面 Mod', () => {
  it('handler 工厂抛错：不留半个切面（mod:error，无 interceptor:bound，目标不受影响）', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const bad = aspect(
      'bad-aspect',
      [
        {
          target: 'interface:IEchoService',
          method: 'hello',
          handler: () => {
            throw new Error('factory boom')
          },
        },
      ],
      recorder,
    )

    const payload = await h.loadMods([targetMod(), bad]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'bad-aspect')
    assert.ok(!recorder.names().includes('interceptor:bound'))
    assert.deepEqual(segment(recorder, 'mod:loading', 2), [
      'mod:loading',
      'onModLoading',
      'onModLoaded',
      'onModError',
      'mod:error',
    ])
    assert.equal(await proxyOf(h).hello('bob'), 'hello bob', '目标服务不受切面失败影响')
  })

  it('部分绑定后失败：本次已绑定项被回退（无 bound 效果、栈复原）', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const asp = aspect('partial', [
      { target: 'interface:IEchoService', method: 'hello', handler: () => async (_ctx, next) => `A:${await next()}` },
      {
        target: 'interface:IEchoService',
        method: 'add',
        handler: () => {
          throw new Error('second boom')
        },
      },
    ])

    const payload = await h.loadMods([targetMod(), asp]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'partial')

    const names = recorder.names()
    assert.deepEqual(names, ['mod:loading', 'service:loaded', 'mod:loaded', 'mod:loading', 'interceptor:bound', 'mod:error'])
    const entry = h.registry.getInstance(TARGET_KEY)!
    assert.equal(entry.stack.length, 0, '已绑定项被回退')
    assert.equal(await proxyOf(h).hello('bob'), 'hello bob')
  })

  it('method 指定但目标属性非函数：归属切面 Mod 走失败路径', async () => {
    const h = createHarness()
    const asp = aspect('bad-method', [
      { target: 'interface:IEchoService', method: 'nope', handler: () => async (_ctx, next) => next() },
    ])
    const payload = await h.loadMods([targetMod(), asp]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'bad-method')
    assert.match(String(payload.errors[0].error), /not a function/)
  })

  it('target 格式非法（裸 tag）：加载期校验失败，无 mod:loading', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const asp = aspect('bad-target', [
      { target: 'echo', method: 'hello', handler: () => async (_ctx, next) => next() },
    ])
    const payload = await h.loadMods([asp]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'bad-target')
    assert.deepEqual(recorder.names(), ['mod:error'])
  })
})

describe('integration/interceptor：解绑与重绑', () => {
  it('解绑位于 mod:unloading 之后、onModUnloading 之前；弹栈即时生效', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const asp = aspect(
      'aspect',
      [{ target: 'interface:IEchoService', method: 'hello', handler: () => async (_ctx, next) => `X:${await next()}` }],
      recorder,
    )
    await h.loadMods([targetMod(), asp])

    const calls: string[] = []
    h.bus.on('interceptor:unbound', () => {
      calls.push(proxyOf(h).hello('bob'))
    })

    const outcome = await h.unloadMods([asp])
    assert.deepEqual(outcome.succeeded, ['aspect'])
    assert.deepEqual(segment(recorder, 'mod:unloading'), [
      'mod:unloading',
      'interceptor:unbound',
      'onModUnloading',
      'onModUnloaded',
      'mod:unloaded',
    ])
    assert.deepEqual(calls, ['hello bob'], 'unbound 观测时弹栈已生效')
  })

  it('目标被卸由仍存活切面重绑：重发 interceptor:bound，已实例化的 handler 复用', async () => {
    const h = createHarness()
    let factories = 0
    const asp = aspect('aspect', [
      {
        target: 'interface:IEchoService',
        method: 'hello',
        handler: () => {
          factories++
          return async (_ctx, next) => `R:${await next()}`
        },
      },
    ])
    await h.loadMods([targetMod(), asp])
    assert.equal(factories, 1)

    const recorder = recordEvents(h.bus)
    await h.unloadMods([targetMod()])
    assert.deepEqual(recorder.names(), [
      'mod:unloading',
      'interceptor:unbound',
      'service:unloaded',
      'mod:unloaded',
    ])

    await h.loadMods([targetMod()])
    assert.deepEqual(recorder.names().slice(4), [
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      'interceptor:bound',
    ])
    assert.equal(factories, 1, '重绑复用已实例化的 handler，不重新调用工厂')
    assert.equal(await proxyOf(h).hello('bob'), 'R:hello bob')
  })
})

describe('integration/interceptor：工厂形态与目标形态', () => {
  it('handler 工厂异步返回：绑定等待工厂完成，bound 仍先于 mod:loaded', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const gate = deferred<InterceptorHandler>()
    const asp = aspect(
      'async-factory',
      [{ target: 'interface:IEchoService', method: 'hello', handler: () => gate.promise }],
      recorder,
    )
    // 在 mod:loading 观测点放行工厂：若实现不 await 工厂结果，绑定时将拿不到中间件
    h.bus.on('mod:loading', (p) => {
      if (p.mod.name === 'async-factory') {
        gate.resolve(async (_ctx, next) => `A:${await next()}`)
      }
    })

    const outcome = await h.loadMods([targetMod(), asp])
    assert.deepEqual(outcome.succeeded, ['target', 'async-factory'])
    assert.equal(await proxyOf(h).hello('bob'), 'A:hello bob', '异步工厂完成后拦截生效')
    assert.deepEqual(segment(recorder, 'mod:loading', 2), [
      'mod:loading',
      'onModLoading',
      'onModLoaded',
      'interceptor:bound',
      'mod:loaded',
    ])
  })

  it('handler 工厂返回非函数：归属切面 Mod 失败（不留半个切面）', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const bad = aspect(
      'bad-return',
      [{ target: 'interface:IEchoService', method: 'hello', handler: () => 42 as any }],
      recorder,
    )

    const payload = await h.loadMods([targetMod(), bad]).then(
      () => null,
      (e) => e,
    )
    assert.ok(payload)
    assert.equal(payload.errors[0].modName, 'bad-return')
    assert.match(String(payload.errors[0].error), /must return a function/)
    assert.ok(!recorder.names().includes('interceptor:bound'))
    assert.equal(h.registry.getInstance(TARGET_KEY)!.stack.length, 0, '栈无残留')
    assert.equal(await proxyOf(h).hello('bob'), 'hello bob', '目标不受影响')
  })

  it('target 为 mod:<mod>.<tag>：经服务键定位目标并绑定生效', async () => {
    const h = createHarness()
    const recorder = recordEvents(h.bus)
    const asp = aspect(
      'mod-target',
      [{ target: 'mod:target.echo', method: 'hello', handler: () => async (_ctx, next) => `X:${await next()}` }],
      recorder,
    )

    const outcome = await h.loadMods([targetMod(), asp])
    assert.deepEqual(outcome.succeeded, ['target', 'mod-target'])
    assert.equal(await proxyOf(h).hello('bob'), 'X:hello bob')
    assert.equal(payloadOf(recorder, 'interceptor:bound').target, 'mod:target.echo')
  })
})

describe('integration/interceptor：叠加与顺序', () => {
  it('跨切面按激活顺序嵌套，同切面按 interceptors 声明序；重复 loadMods 不重复入栈', async () => {
    const h = createHarness()
    const calls: string[] = []
    const mw = (label: string) => () => async (_ctx: any, next: any) => {
      calls.push(`${label}:before`)
      const r = await next()
      calls.push(`${label}:after`)
      return `${label}<${r}>`
    }
    const a = aspect('a', [{ target: 'interface:IEchoService', method: 'hello', handler: mw('a') }])
    const b = aspect('b', [{ target: 'interface:IEchoService', method: 'hello', handler: mw('b') }])
    const c = aspect('c', [
      { target: 'interface:IEchoService', method: 'hello', handler: mw('c1') },
      { target: 'interface:IEchoService', method: 'hello', handler: mw('c2') },
    ])

    await h.loadMods([targetMod(), a, b, c])
    const result = await proxyOf(h).hello('x')
    assert.equal(result, 'a<b<c1<c2<hello x>>>>')
    assert.deepEqual(calls, ['a:before', 'b:before', 'c1:before', 'c2:before', 'c2:after', 'c1:after', 'b:after', 'a:after'])

    const recorder = recordEvents(h.bus)
    const again = await h.loadMods([a])
    assert.equal(again.errors.length, 0)
    assert.deepEqual(recorder.names(), [], '重复加载零事件')
    assert.equal(h.registry.getInstance(TARGET_KEY)!.stack.length, 4, '幂等不重复入栈')
  })
})

describe('integration/interceptor：中间件语义端到端', () => {
  it('改写入参与改写返回值', async () => {
    const h = createHarness()
    const asp = aspect('rewrite', [
      {
        target: 'interface:IEchoService',
        method: 'hello',
        handler: () => async (ctx, next) => {
          const r = await next([(ctx.args[0] as string).toUpperCase()])
          return `${r}!`
        },
      },
    ])
    await h.loadMods([targetMod(), asp])
    assert.equal(await proxyOf(h).hello('bob'), 'hello BOB!')
  })

  it('短路：不调用 next 时目标方法与内层均不执行', async () => {
    const h = createHarness()
    let innerCalled = false
    const asp = aspect('short', [
      {
        target: 'interface:IEchoService',
        method: 'add',
        handler: () => async (ctx, next) => {
          if (ctx.args[0] === 1) return 'short'
          innerCalled = true
          return next()
        },
      },
    ])
    await h.loadMods([targetMod(), asp])
    assert.equal(await proxyOf(h).add(1, 2), 'short')
    assert.equal(innerCalled, false, '短路路径不得调用 next')
    assert.equal(await proxyOf(h).add(2, 3), 5)
  })

  it('错误沿链反向传播：内环抛错可被外环捕获改写', async () => {
    const h = createHarness()
    const asp = aspect('errors', [
      {
        target: 'interface:IEchoService',
        method: 'boom',
        handler: () => async (_ctx, next) => `outer:${await next()}`,
      },
      {
        target: 'interface:IEchoService',
        method: 'boom',
        handler: () => async () => {
          throw new Error('inner boom')
        },
      },
    ])
    await h.loadMods([targetMod(), asp])
    await assert.rejects(() => proxyOf(h).boom(), /inner boom/)
  })

  it('handler 抛错可被外环吞掉；拦截器异常不影响容器加载 / 卸载成败', async () => {
    const h = createHarness()
    const asp = aspect('swallow', [
      {
        target: 'interface:IEchoService',
        method: 'boom',
        handler: () => async () => {
          throw new Error('always')
        },
      },
    ])
    const outcome = await h.loadMods([targetMod(), asp])
    assert.deepEqual(outcome.succeeded, ['target', 'swallow'], '拦截器异常不影响加载成败')
    await assert.rejects(() => proxyOf(h).boom(), /always/)

    const unload = await h.unloadMods([asp])
    assert.deepEqual(unload.succeeded, ['swallow'], '拦截器异常不影响卸载成败')
  })
})

describe('integration/interceptor：函数形态服务', () => {
  it('method 缺省拦调用本身（ctx.method 为空串）；指定 method 拦属性', async () => {
    const h = createHarness()
    const greet: any = (name: string) => `hi ${name}`
    greet.tag = () => 'tag-raw'
    const fnTarget = makeMod({
      name: 'fntarget',
      serviceDefs: [
        makeServiceDef({ serviceTag: 'greet', serviceImpl: () => greet, serviceInterfaceTag: 'IGreetService' }),
      ],
    })

    const seenMethods: string[] = []
    const asp = aspect('fn-aspect', [
      {
        target: 'interface:IGreetService',
        handler: () => async (ctx, next) => {
          seenMethods.push(ctx.method)
          return `M:${await next()}`
        },
      },
      {
        target: 'interface:IGreetService',
        method: 'tag',
        handler: () => async (_ctx, next) => `T:${await next()}`,
      },
    ])

    await h.loadMods([fnTarget, asp])
    const proxy = h.registry.getInstance('fntarget.greet')!.proxy as any
    assert.equal(await proxy('bob'), 'M:hi bob')
    assert.equal(await proxy.tag(), 'T:tag-raw')
    assert.deepEqual(seenMethods, [''], '函数形态主调用 ctx.method 为空串约定')
  })

  it('generator 形态为已知限制：现状经链路包装返回 Promise（防回归漂移）', async () => {
    const h = createHarness()
    function* gen() {
      yield 1
    }
    const genTarget = makeMod({
      name: 'gentarget',
      serviceDefs: [makeServiceDef({ serviceTag: 'gen', serviceImpl: () => gen, serviceInterfaceTag: 'IGenService' })],
    })
    const asp = aspect('gen-aspect', [
      { target: 'interface:IGenService', handler: () => async (_ctx, next) => next() },
    ])

    await h.loadMods([genTarget, asp])
    const proxy = h.registry.getInstance('gentarget.gen')!.proxy as any
    const result = proxy()
    assert.ok(result instanceof Promise, '现状：generator 调用被链路包装为 Promise（迭代协议被破坏）')
  })
})
