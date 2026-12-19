import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseDependency } from '../../../src/runtime-support/di/dependency.js'

describe('di.dependency：依赖描述符解析', () => {
  it('Mod 内引用：裸 tag 与别名两种形式', () => {
    assert.deepStrictEqual(parseDependency('token'), {
      desc: 'token',
      alias: 'token',
      kind: 'local',
      serviceTag: 'token',
    })
    const aliased = parseDependency('tk=token')
    assert.equal(aliased.alias, 'tk')
    assert.equal(aliased.kind, 'local')
    assert.equal(aliased.serviceTag, 'token')
  })

  it('接口引用：必须带别名，字段名为别名', () => {
    const parsed = parseDependency('logger=interface:ILoggerService')
    assert.equal(parsed.kind, 'interface')
    assert.equal(parsed.interfaceTag, 'ILoggerService')
    assert.equal(parsed.alias, 'logger')
  })

  it('跨 Mod 引用：默认字段名取 serviceTag，可显式别名', () => {
    const bare = parseDependency('mod:auth.token')
    assert.equal(bare.kind, 'mod')
    assert.equal(bare.modName, 'auth')
    assert.equal(bare.serviceTag, 'token')
    assert.equal(bare.alias, 'token')

    const aliased = parseDependency('t=mod:auth.token')
    assert.equal(aliased.alias, 't')
  })

  it('系统命名空间引用：sys:env / sys:args，别名可省略（缺省取目标名）', () => {
    const env = parseDependency('sys:env')
    assert.equal(env.kind, 'sys')
    assert.equal(env.sysTarget, 'env')
    assert.equal(env.alias, 'env')

    const args = parseDependency('sys:args')
    assert.equal(args.kind, 'sys')
    assert.equal(args.sysTarget, 'args')
    assert.equal(args.alias, 'args')

    const aliased = parseDependency('cfg=sys:args')
    assert.equal(aliased.kind, 'sys')
    assert.equal(aliased.sysTarget, 'args')
    assert.equal(aliased.alias, 'cfg')
  })

  it('系统命名空间引用：未知目标 / 大小写错误一律抛错且信息含原始串', () => {
    for (const desc of ['sys:foo', 'x=sys:', 'sys:ENV', 'sys:config']) {
      assert.throws(() => parseDependency(desc), (e: unknown) => {
        assert.ok(e instanceof Error)
        assert.ok((e as Error).message.includes(desc))
        return true
      }, `应拒绝: "${desc}"`)
    }
  })

  it('两端空白被裁剪', () => {
    const parsed = parseDependency('  logger = interface:ILoggerService  ')
    assert.equal(parsed.alias, 'logger')
    assert.equal(parsed.interfaceTag, 'ILoggerService')
  })

  it('非法格式同步抛错且错误信息含原始串', () => {
    const bad = [
      'interface:ILoggerService', // 缺别名
      'x=interface:LoggerService', // 标签不以 I 开头
      'x=interface:',
      'mod:auth', // 缺 serviceTag
      'mod:.token', // 缺 modName
      'mod:auth.', // 缺 serviceTag
      'mod:auth.a.b', // serviceTag 侧含 .
      'a.b', // 裸 tag 含 .
      'a=b=c', // = 多次
      '=interface:IXxx', // 空别名
      'x=', // 引用为空
      '', // 空串
    ]
    for (const desc of bad) {
      assert.throws(() => parseDependency(desc), (e: unknown) => {
        assert.ok(e instanceof Error)
        if (desc.length > 0) assert.ok((e as Error).message.includes(desc))
        return true
      }, `应拒绝: "${desc}"`)
    }
  })
})
