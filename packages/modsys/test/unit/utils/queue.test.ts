import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createQueue } from '../../../src/utils/queue.js'
import { deferred } from '../../helpers/deferred.js'

describe('utils.queue：严格串行', () => {
  it('前一个彻底结束才执行下一个；并发入队按调用顺序', async () => {
    const q = createQueue()
    const order: string[] = []
    const d1 = deferred()

    const pa = q.enqueue(async () => {
      order.push('a-start')
      await d1.promise
      order.push('a-end')
    })
    const pb = q.enqueue(async () => {
      order.push('b-start')
      order.push('b-end')
    })

    // A 未完成前，B 绝不开始（严格串行）
    await Promise.resolve()
    assert.deepStrictEqual(order, ['a-start'])

    d1.resolve()
    await pa
    assert.ok(
      order.indexOf('a-end') < order.indexOf('b-start'),
      'B 只有在 A 彻底结束后才开始',
    )
    assert.equal(q.isIdle(), false, '仍有排队任务时队列非空闲')
    await pb
    assert.deepStrictEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])
    assert.equal(q.isIdle(), true, '全部任务结束后队列空闲')
  })

  it('前一任务 reject 不阻塞后续任务', async () => {
    const q = createQueue()
    const order: string[] = []
    const bad = q.enqueue(async () => {
      order.push('bad')
      throw new Error('nope')
    })
    const good = q.enqueue(async () => {
      order.push('good')
    })

    await assert.rejects(() => bad, /nope/)
    await good
    assert.deepStrictEqual(order, ['bad', 'good'])
  })
})

describe('utils.logger：调试开关与告警通道', () => {
  it('setDebugEnabled 控制 debug 输出；warn 始终可用', async () => {
    const { logger, setDebugEnabled } = await import('../../../src/utils/logger.js')
    setDebugEnabled(true)
    assert.doesNotThrow(() => logger.debug('debug message'))
    setDebugEnabled(false)
    assert.doesNotThrow(() => logger.debug('silent message'))
    assert.doesNotThrow(() => logger.warn('warn message'))
  })
})

describe('utils.clock：可注入时钟', () => {
  it('setClock 生效，resetClock 恢复', async () => {
    const { now, resetClock, setClock } = await import('../../../src/utils/clock.js')
    const real = now()
    setClock(() => 42)
    assert.equal(now(), 42)
    setClock(() => 43)
    assert.equal(now(), 43)
    resetClock()
    assert.ok(Math.abs(now() - Date.now()) < 5000)
    void real
  })
})

describe('utils.errors：错误载荷组装', () => {
  it('makeErrorEntry / makeSysErrorPayload 字段完整', async () => {
    const { makeErrorEntry, makeSysErrorPayload } = await import('../../../src/utils/errors.js')
    const { setClock } = await import('../../../src/utils/clock.js')
    setClock(() => 7)

    const mod = { name: 'm', serviceDefs: [] } as any
    const error = new Error('x')
    const entry = makeErrorEntry('m', mod, error)
    assert.equal(entry.modName, 'm')
    assert.equal(entry.mod, mod)
    assert.equal(entry.error, error)

    const withAborted = makeSysErrorPayload([entry], ['pending-mod'])
    assert.deepEqual(withAborted.errors, [entry])
    assert.deepEqual(withAborted.aborted, ['pending-mod'])
    assert.equal(withAborted.timestamp, 7)

    // aborted 为空数组时不写入该字段（契约：可选）
    const withoutAborted = makeSysErrorPayload([entry], [])
    assert.ok(!('aborted' in withoutAborted))
  })
})
