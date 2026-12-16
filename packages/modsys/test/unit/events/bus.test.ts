import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EventBus } from '../../../src/events/bus.js'
import { deferred } from '../../helpers/deferred.js'

describe('events.bus：基本语义', () => {
  it('on / listenerCount / off / clear', () => {
    const bus = new EventBus()
    const a = () => {}
    const b = () => {}
    bus.on('mod:loading', a)
    bus.on('mod:loading', b)
    assert.equal(bus.listenerCount('mod:loading'), 2)

    bus.off('mod:loading', a)
    assert.equal(bus.listenerCount('mod:loading'), 1)

    bus.clear('mod:loading')
    assert.equal(bus.listenerCount('mod:loading'), 0)

    bus.on('mod:loaded', a)
    bus.on('sys:ready', b)
    bus.clear()
    assert.equal(bus.listenerCount('mod:loaded'), 0)
    assert.equal(bus.listenerCount('sys:ready'), 0)
  })

  it('on / once 返回的退订函数精确移除 listener', () => {
    const bus = new EventBus()
    const calls: string[] = []
    const offOn = bus.on('mod:loading', () => {
      calls.push('on')
    })
    const offOnce = bus.once('mod:loading', () => {
      calls.push('once')
    })

    offOn()
    assert.equal(bus.listenerCount('mod:loading'), 1)
    void bus.emit('mod:loading', { modName: 'm', mod: {} as any, timestamp: 1 })
    assert.deepStrictEqual(calls, ['once'], '退订后 on-listener 不再触发')

    offOnce()
    assert.equal(bus.listenerCount('mod:loading'), 0)
    void bus.emit('mod:loading', { modName: 'm', mod: {} as any, timestamp: 2 })
    assert.deepStrictEqual(calls, ['once'], '退订后的 once 不再触发')
  })

  it('once：仅触发一次且按注册顺序执行', () => {
    const bus = new EventBus()
    const calls: string[] = []
    bus.once('mod:unloaded', () => {
      calls.push('once')
    })
    bus.on('mod:unloaded', () => {
      calls.push('on')
    })
    void bus.emit('mod:unloaded', { modName: 'm', timestamp: 1 })
    void bus.emit('mod:unloaded', { modName: 'm', timestamp: 2 })
    // once 只在首次触发；普通 listener 每次触发
    assert.deepStrictEqual(calls, ['once', 'on', 'on'])
    assert.equal(bus.listenerCount('mod:unloaded'), 1)
  })
})

describe('events.bus：等待型 emit 与 listener 隔离', () => {
  it('无异步 listener 时同步完成（返回 void）', () => {
    const bus = new EventBus()
    let calls = 0
    bus.on('mod:loading', () => {
      calls++
    })
    const r = bus.emit('mod:loading', { modName: 'm', mod: {} as any, timestamp: 1 })
    assert.equal(r, undefined)
    assert.equal(calls, 1)
  })

  it('有异步 listener 时等待其全部完成后才 resolve，且保持注册顺序', async () => {
    const bus = new EventBus()
    const order: string[] = []
    const d1 = deferred()
    const d2 = deferred()
    bus.on('mod:loading', async () => {
      order.push('l1-start')
      await d1.promise
      order.push('l1-end')
    })
    bus.on('mod:loading', async () => {
      order.push('l2-start')
      await d2.promise
      order.push('l2-end')
    })

    let settled = false
    const p = Promise.resolve(bus.emit('mod:loading', { modName: 'm', mod: {} as any, timestamp: 1 })).then(() => {
      settled = true
    })
    assert.equal(settled, false, '存在异步 listener 时 emit 必须等待')
    // 串行语义：l1 未完成前 l2 不会开始
    assert.deepStrictEqual(order, ['l1-start'])

    const flush = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve()
    }

    d1.resolve()
    await flush()
    assert.deepStrictEqual(order, ['l1-start', 'l1-end', 'l2-start'], 'l2 在 l1 完成后串行开始')
    assert.equal(settled, false, 'l2 未完成，emit 仍不结束')

    d2.resolve()
    await p
    assert.equal(settled, true, '全部异步 listener 完成后才 resolve')
    assert.deepStrictEqual(order, ['l1-start', 'l1-end', 'l2-start', 'l2-end'])
  })

  it('首个 listener 同步完成后，后续 listener 抛错同样被隔离（串行链路径）', async () => {
    const bus = new EventBus()
    const order: string[] = []
    bus.on('mod:loading', () => {
      order.push('first')
    })
    bus.on('mod:loading', () => {
      order.push('second-throw')
      throw new Error('second boom')
    })
    bus.on('mod:loading', () => {
      order.push('third')
    })

    await assert.doesNotReject(() => Promise.resolve(bus.emit('mod:loading', { modName: 'm', mod: {} as any, timestamp: 1 })))
    assert.deepStrictEqual(order, ['first', 'second-throw', 'third'], '抛错的后续 listener 不影响其它 listener')
  })

  it('listener 抛错 / reject 被记录并忽略，emit 正常 resolve，容器不受影响', async () => {
    const bus = new EventBus()
    let after = 0
    bus.on('mod:error', () => {
      throw new Error('listener boom')
    })
    bus.on('mod:error', async () => {
      await Promise.reject(new Error('async boom'))
    })
    bus.on('mod:error', () => {
      after++
    })

    await assert.doesNotReject(() =>
      Promise.resolve(bus.emit('mod:error', { modName: 'm', mod: {} as any, error: new Error('x'), timestamp: 1 })),
    )
    assert.equal(after, 1, '后续 listener 仍被执行')
  })
})
