import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

/**
 * 契约测试：包入口导出面快照。
 *
 * 《模块划分方案》§8：运行期**有且仅有 runSys 一个值导出**，其余标识符均为 type-only
 * （编译期存在、运行时不存在），防止内部实现泄漏。
 * 该数组即导出面快照，任何变更须经评审。
 */
const EXPECTED_VALUE_EXPORTS = ['runSys']

describe('contract/exports：包入口导出面快照', () => {
  it('运行时值导出有且仅有 runSys', async () => {
    const entry = await import('../../src/index.js')
    assert.deepEqual(
      Object.keys(entry).sort(),
      [...EXPECTED_VALUE_EXPORTS].sort(),
      '导出面快照变化须经评审：不得泄漏内部实现',
    )
  })

  it('runSys 为可调用的引导入口函数', async () => {
    const entry = await import('../../src/index.js')
    assert.equal(typeof entry.runSys, 'function')
  })
})
