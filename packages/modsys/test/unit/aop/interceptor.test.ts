import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  composeChain,
  createServiceProxy,
  parseInterceptorTarget,
  type ActiveHandler,
} from '../../../src/runtime-support/aop/interceptor.js'
import type { InterceptorContext, InterceptorHandler } from '../../../src/types.js'

function handler(fn: (ctx: InterceptorContext, next: (args?: unknown[]) => Promise<unknown>) => Promise<unknown>): InterceptorHandler {
  return fn as InterceptorHandler
}

const base = () => ({ modName: 'm', serviceTag: 's', method: 'run', target: {}, timestamp: 0 })

describe('aop.interceptor：composeChain 中间件语义', () => {
  it('洋葱序：next 前正序、后逆序', async () => {
    const log: string[] = []
    const h1 = handler(async (_ctx, next) => {
      log.push('h1-before')
      const r = await next()
      log.push('h1-after')
      return `A(${r})`
    })
    const h2 = handler(async (_ctx, next) => {
      log.push('h2-before')
      const r = await next()
      log.push('h2-after')
      return `B(${r})`
    })
    const result = await composeChain(
      base(),
      [{ method: null, handler: h1 }, { method: null, handler: h2 }],
      (args) => Promise.resolve(`target:${(args as number[])[0]}`),
    )([1])
    assert.equal(result, 'A(B(target:1))')
    assert.deepStrictEqual(log, ['h1-before', 'h2-before', 'h2-after', 'h1-after'])
  })

  it('next(args) 改写入参；不传参沿用当前入参', async () => {
    const seen: unknown[][] = []
    const h = handler(async (ctx, next) => {
      seen.push(ctx.args)
      return next(['rewritten'])
    })
    const invoke = (args: unknown[]) => {
      seen.push(args)
      return Promise.resolve(args.join(','))
    }
    const r1 = await composeChain(base(), [{ method: null, handler: h }], invoke)(['a'])
    assert.equal(r1, 'rewritten')
    assert.deepStrictEqual(seen[0], ['a'])

    const h2 = handler(async (_ctx, next) => next())
    const r2 = await composeChain(base(), [{ method: null, handler: h2 }], invoke)(['x', 'y'])
    assert.equal(r2, 'x,y')
  })

  it('短路：不调用 next 时目标与内层均不执行，返回 handler 值', async () => {
    let invoked = false
    let innerRan = false
    const outer = handler(async () => 'SHORT')
    const inner = handler(async (_ctx, next) => {
      innerRan = true
      return next()
    })
    const result = await composeChain(
      base(),
      [{ method: null, handler: outer }, { method: null, handler: inner }],
      () => {
        invoked = true
        return Promise.resolve('target')
      },
    )([])
    assert.equal(result, 'SHORT')
    assert.equal(invoked, false)
    assert.equal(innerRan, false)
  })

  it('任意返回值覆盖结果（改写返回）', async () => {
    const h = handler(async (_ctx, next) => {
      await next()
      return { custom: true }
    })
    const result = await composeChain(base(), [{ method: null, handler: h }], () => Promise.resolve('raw'))([])
    assert.deepStrictEqual(result, { custom: true })
  })

  it('错误反向传播：目标抛错沿链上抛；各环可改写或吞掉', async () => {
    const h = handler(async (_ctx, next) => next())
    await assert.rejects(
      () => composeChain(base(), [{ method: null, handler: h }], () => Promise.reject(new Error('target boom')))([]),
      /target boom/,
    )

    const catcher = handler(async (_ctx, next) => {
      try {
        return await next()
      } catch {
        return 'swallowed'
      }
    })
    const r = await composeChain(base(), [{ method: null, handler: catcher }], () => Promise.reject(new Error('x')))([])
    assert.equal(r, 'swallowed')
  })

  it('入参以数组透传（多实参不被折叠）', async () => {
    const received: unknown[] = []
    const result = await composeChain(
      base(),
      [],
      (args) => {
        received.push(...args)
        return Promise.resolve((args as number[]).reduce((a, b) => a + b, 0))
      },
    )([1, 2, 3])
    assert.equal(result, 6)
    assert.deepStrictEqual(received, [1, 2, 3])
  })
})

describe('aop.interceptor：稳定 Proxy 与形态陷阱', () => {
  it('对象形态：get 陷阱包装命中方法；未命中属性直接透传；同一方法缓存同一 runner', () => {
    const raw = {
      value: 10,
      add(this: { value: number }, x: number) {
        return this.value + x
      },
      plain: 42,
    }
    const handlers: ActiveHandler[] = [
      { method: 'add', handler: handler(async (ctx, next) => (await next()) as number + ctx.args.length) },
    ]
    const proxy = createServiceProxy(raw, {
      modName: 'm',
      serviceTag: 's',
      getHandlers: () => handlers,
    }) as any

    const first = proxy.add
    assert.equal(typeof first, 'function')
    assert.equal(proxy.add, first, '按方法名缓存同构链路')
    assert.equal(proxy.plain, 42)

    // receiver 规则：方法内 this 指向物理实例
    return first.call(proxy, 5).then((r: number) => assert.equal(r, 10 + 5 + 1))
  })

  it('栈变更即时生效（可变栈 + 稳定 Proxy）', async () => {
    let active: ActiveHandler[] = []
    const proxy = createServiceProxy(
      { ping: () => 'pong' } as object,
      { modName: 'm', serviceTag: 's', getHandlers: () => active },
    ) as any

    assert.equal(await proxy.ping(), 'pong')
    active = [{ method: null, handler: handler(async () => 'wrapped') }]
    assert.equal(await proxy.ping(), 'wrapped')
    active = []
    assert.equal(await proxy.ping(), 'pong')
  })

  it('函数形态：缺省拦「调用本身」且 ctx.method 为空串；指定 method 拦属性', async () => {
    const seen: Array<{ method: string; args: unknown[] }> = []
    const fn = function (x: string) {
      return `fn:${x}`
    }
    ;(fn as any).helper = (y: string) => `helper:${y}`

    const handlers: ActiveHandler[] = [
      {
        method: null,
        handler: handler(async (ctx, next) => {
          seen.push({ method: ctx.method, args: ctx.args })
          const r = await next()
          return `[${r}]`
        }),
      },
      {
        method: 'helper',
        handler: handler(async (_ctx, next) => `H(${await next()})`),
      },
    ]
    const proxy = createServiceProxy(fn as unknown as object, {
      modName: 'm',
      serviceTag: 's',
      getHandlers: () => handlers,
    }) as any

    assert.equal(await proxy('a', 'b'), '[fn:a]')
    assert.deepStrictEqual(seen, [{ method: '', args: ['a', 'b'] }])

    // 函数形态：null-method 表示拦「调用本身」，只作用于 apply 陷阱；
    // 属性调用仅受指定 method 的链影响（见《service代理设计（wrap 模式）》「函数形态服务的处理」）
    assert.equal(await proxy.helper('z'), 'H(helper:z)')
  })

  it('parseInterceptorTarget：仅接受 interface: / mod: 两种显式形式', () => {
    assert.deepStrictEqual(parseInterceptorTarget('interface:IOrderService'), {
      kind: 'interface',
      interfaceTag: 'IOrderService',
    })
    assert.deepStrictEqual(parseInterceptorTarget('mod:order.order'), {
      kind: 'mod',
      modName: 'order',
      serviceTag: 'order',
    })
    for (const bad of ['order', 'interface:order', 'mod:order', 'mod:.x', 'mod:a.b.c']) {
      assert.throws(() => parseInterceptorTarget(bad), /invalid interceptor target/, `应拒绝: ${bad}`)
    }
  })
})
