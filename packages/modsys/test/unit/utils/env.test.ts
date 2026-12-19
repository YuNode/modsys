/**
 * unit/utils：env 探测（《测试设计》§6.8）。
 *
 * Node 为默认运行环境，直接验证 process.env 读取与副本语义；
 * Deno / Bun / 无运行时分支通过临时替换 globalThis 上的全局对象验证（try/finally 恢复）。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { probeEnv } from '../../../src/utils/env.js'

interface FakeGlobal {
  process?: unknown
  Deno?: unknown
  Bun?: unknown
}

describe('utils.env：运行时环境探测', () => {
  it('Node 环境：读取 process.env，返回副本（修改不影响后续探测）', () => {
    const KEY = 'MODSYS_TEST_ENV_PROBE'
    process.env[KEY] = 'abc'
    try {
      const env = probeEnv() as Record<string, string>
      assert.equal(env[KEY], 'abc')

      env[KEY] = 'mutated'
      assert.equal((probeEnv() as Record<string, string>)[KEY], 'abc')
    } finally {
      delete process.env[KEY]
    }
  })

  it('不存在的键为 undefined（结果是普通字符串映射）', () => {
    const env = probeEnv() as Record<string, string | undefined>
    assert.equal(env['MODSYS_TEST_ENV_NOT_EXIST'], undefined)
  })

  it('回退链：Deno → Bun → 空对象（process 缺失时）', () => {
    const g = globalThis as unknown as FakeGlobal
    const orig = { process: g.process, Deno: g.Deno, Bun: g.Bun }
    try {
      g.process = undefined
      g.Deno = undefined
      g.Bun = undefined
      assert.deepEqual(probeEnv(), {})

      g.Deno = { env: { toObject: () => ({ FROM_DENO: '1' }) } }
      assert.deepEqual(probeEnv(), { FROM_DENO: '1' })

      g.Deno = undefined
      g.Bun = { env: { FROM_BUN: '2' } }
      assert.deepEqual(probeEnv(), { FROM_BUN: '2' })

      // process 优先于 Deno / Bun
      g.process = { env: { FROM_NODE: '3' } }
      assert.deepEqual(probeEnv(), { FROM_NODE: '3' })
    } finally {
      g.process = orig.process
      g.Deno = orig.Deno
      g.Bun = orig.Bun
    }
  })
})
