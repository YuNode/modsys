import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildOptions,
  instantiateService,
  isClassConstructor,
} from '../../../src/runtime-support/di/instantiator.js'

describe('di.instantiator：类 / 工厂判定与实例化', () => {
  it('类判定：class 语法判定为类，普通函数 / 箭头函数不是', () => {
    class Foo {}
    assert.equal(isClassConstructor(Foo), true)
    assert.equal(isClassConstructor(function foo() {}), false)
    assert.equal(isClassConstructor(() => {}), false)
  })

  it('类实现按 new(options) 构造，options 原样传入', () => {
    let received: unknown
    class S {
      constructor(opts: unknown) {
        received = opts
      }
    }
    const options = { a: 1 }
    const instance = instantiateService(S as any, options)
    assert.ok(instance instanceof S)
    assert.equal(received, options)
  })

  it('工厂函数按 options(...) 调用；返回 Promise 时被保留由上层 await', async () => {
    const factory = (opts: { x: number }) => ({ value: opts.x })
    const instance = instantiateService(factory as any, { x: 42 }) as { value: number }
    assert.equal(instance.value, 42)

    const asyncFactory = async () => ({ ok: true })
    const pending = instantiateService(asyncFactory as any, {}) as Promise<unknown>
    assert.ok(pending instanceof Promise)
    assert.deepStrictEqual(await pending, { ok: true })
  })

  it('非法 serviceImpl（非函数）抛错', () => {
    assert.throws(() => instantiateService({} as any, {}), /invalid serviceImpl/)
  })

  it('buildOptions：按别名映射注入；接口 / 跨 Mod / 本地三种引用均可解析', () => {
    const deps = ['logger=interface:ILoggerService', 'mod:auth.token', 'cache']
    const seen: string[] = []
    const options = buildOptions(deps, (parsed) => {
      seen.push(`${parsed.kind}:${parsed.alias}`)
      return { alias: parsed.alias } as object
    })
    assert.deepEqual(seen, ['interface:logger', 'mod:token', 'local:cache'])
    assert.deepEqual(Object.keys(options).sort(), ['cache', 'logger', 'token'])
    assert.equal((options.logger as any).alias, 'logger')
  })

  it('失败注入：构造器抛错 / 工厂 reject 均向上传播原 error', async () => {
    class Boom {
      constructor() {
        throw new Error('ctor boom')
      }
    }
    assert.throws(() => instantiateService(Boom as any, {}), /ctor boom/)

    const rejectFactory = async () => {
      throw new Error('factory reject')
    }
    await assert.rejects(
      () => Promise.resolve(instantiateService(rejectFactory as any, {}) as Promise<unknown>),
      /factory reject/,
    )
  })
})
