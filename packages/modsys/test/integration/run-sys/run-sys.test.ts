import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IMod, IService, ModEventMap } from '../../../src/types.js'
import { runSys } from '../../../src/actions/run-sys/index.js'
import { createRecorder, type Recorder } from '../../helpers/timeline.js'
import { createSysObserverMod, type SysObserverOptions } from '../../helpers/observe.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef, ThrowingService } from '../../helpers/mods.js'
import { deferred, flushMicrotasks, type Deferred } from '../../helpers/deferred.js'

installSequenceClock()
after(() => uninstallClock())

class EchoService implements IService {}

/** 提供者：暴露接口，供消费者跨 Mod 引用。 */
function provider(): IMod {
  return makeMod({
    name: 'provider',
    serviceDefs: [
      makeServiceDef({ serviceTag: 'token', serviceImpl: EchoService, serviceInterfaceTag: 'ITokenService' }),
    ],
  })
}

/** 消费者：经接口引用依赖 provider。 */
function consumer(): IMod {
  return makeMod({
    name: 'consumer',
    serviceDefs: [
      makeServiceDef({ serviceTag: 'svc', serviceImpl: EchoService, dependencies: ['t=interface:ITokenService'] }),
    ],
  })
}

/** 以观测 Mod 打头执行 runSys 批次（观测前提：必须排在可能失败的 Mod 之前）。 */
function runBatch(mods: IMod[], opts: SysObserverOptions = {}) {
  const recorder: Recorder = createRecorder()
  const observer = createSysObserverMod(recorder, 'observer', opts)
  runSys([observer.mod, ...mods])
  return { recorder, terminal: observer.terminal }
}

/** §5.2 终态契约：sys:ready / sys:error 恰好一个、过程事件全部先行。 */
function assertTerminalContract(recorder: Recorder) {
  const names = recorder.names()
  const terminal = names.filter((n) => n === 'sys:ready' || n === 'sys:error')
  assert.equal(terminal.length, 1, `终态事件恰好一个：${names.join(',')}`)
  assert.equal(names.lastIndexOf(terminal[0]), names.length - 1, '过程事件全部派发完毕后才终态')
}

describe('integration/run-sys：引导入口与终态契约', () => {
  it('成功批次：sys:ready 恰一次、无 mod:error，全部过程事件先于终态', async () => {
    const { recorder, terminal } = runBatch([provider(), consumer()])

    assert.equal(await terminal, 'ready')
    assertTerminalContract(recorder)

    // 用户 Mod 事件序列：观测 Mod 的监听器在其服务实例化时才注册，
    // 早于此刻的 mod:loading(observer) 不可被其自身观测（文档化行为），
    // 故时间线自 observer 的 service:loaded 起。
    assert.deepEqual(recorder.names(), [
      'service:loaded',
      'mod:loaded',
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      'mod:loading',
      'service:loaded',
      'mod:loaded',
      'sys:ready',
    ])
    assert.equal(recorder.names().includes('mod:error'), false)
    assert.equal(recorder.names().includes('sys:error'), false)

    // 终态标记位于时间线末尾（等待型 emit 完成后）
    const all = recorder.all()
    assert.ok(all[all.length - 1].startsWith('sys:ready:'), '终态标记最后出现')

    // 首个可观测的 mod:loading 属于 provider（观测 Mod 排在批次最前且已被加载）
    const firstLoading = recorder.timeline.find((t) => t.type === 'event' && t.name === 'mod:loading')
    assert.ok(firstLoading && firstLoading.type === 'event')
    assert.equal((firstLoading.payload as { mod: IMod }).mod.name, 'provider')
  })

  it('失败批次：sys:error 恰一次、sys:ready 不出现，errors ≤ 1 且 aborted 为未尝试名单', async () => {
    const bad: IMod = makeMod({
      name: 'bad',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: ThrowingService })],
    })
    const never: IMod = makeMod({
      name: 'never',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })

    const { recorder, terminal } = runBatch([makeMod({
      name: 'good',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    }), bad, never])

    assert.equal(await terminal, 'error')
    assertTerminalContract(recorder)
    assert.equal(recorder.names().includes('sys:ready'), false)

    const errPayload = recorder.timeline.find((t) => t.type === 'event' && t.name === 'sys:error')
    assert.ok(errPayload && errPayload.type === 'event')
    const payload = errPayload.payload as ModEventMap['sys:error']
    assert.equal(payload.errors.length, 1, 'fail-fast：errors 至多一条')
    assert.equal(payload.errors[0].modName, 'bad')
    assert.deepEqual(payload.aborted, ['never'], 'aborted 列出因中止而未尝试的 mod 名')

    // 失败 Mod 有 mod:error；未尝试的 Mod 无任何事件
    const modError = recorder.timeline.find((t) => t.type === 'event' && t.name === 'mod:error')
    assert.ok(modError && modError.type === 'event')
    assert.equal((modError.payload as { modName: string }).modName, 'bad')
    const neverEvents = recorder.timeline.filter(
      (t) => t.type === 'event' && (t.payload as { modName?: string })?.modName === 'never',
    )
    assert.deepEqual(neverEvents, [], '未尝试的 Mod 零事件')
  })

  it('残留 Pending：终态为 sys:error，errors 汇总 pending 条目（missing 内容正确）', async () => {
    const pending: IMod = makeMod({
      name: 'pending',
      serviceDefs: [
        makeServiceDef({ serviceTag: 's', serviceImpl: EchoService, dependencies: ['x=interface:INever'] }),
      ],
    })

    const { recorder, terminal } = runBatch([pending])

    assert.equal(await terminal, 'error')
    assertTerminalContract(recorder)

    const pendingEvents = recorder.names().filter((n) => n === 'mod:pending')
    assert.equal(pendingEvents.length, 1, '依赖未满足恰一次 mod:pending')
    const errPayload = recorder.timeline.find((t) => t.type === 'event' && t.name === 'sys:error')
    assert.ok(errPayload && errPayload.type === 'event')
    const payload = errPayload.payload as ModEventMap['sys:error']
    assert.equal(payload.errors.length, 1)
    assert.equal(payload.errors[0].modName, 'pending')
    assert.match(String(payload.errors[0].error), /remains pending/)
    assert.equal(payload.aborted, undefined, 'Pending 不属于 fail-fast 中止')
  })

  it('事件等待型：listener 含异步时，终态晚于其完成', async () => {
    const gate: Deferred<void> = deferred()
    let sawLoaded = false

    const { recorder, terminal } = runBatch([provider()], {
      onEvent: (name) => {
        if (name === 'mod:loaded') {
          sawLoaded = true
          return gate.promise
        }
      },
    })

    await flushMicrotasks()
    assert.equal(sawLoaded, true, '观测 listener 已被触发')
    assert.equal(recorder.names().includes('sys:ready'), false, '异步 listener 未完成前不得发出终态')

    gate.resolve()
    assert.equal(await terminal, 'ready')

    const all = recorder.all()
    const readyMarkIdx = all.findIndex((n) => n.startsWith('sys:ready:'))
    assert.ok(readyMarkIdx >= 0, '终态标记存在')
    assert.ok(all.findIndex((n) => n === 'sys:ready') < readyMarkIdx, '终态事件先于其完成标记')
  })

  it('观测前提（文档化行为）：无观测 Mod 时成败静默——runSys 一律返回 void 且不抛错', () => {
    const good: IMod = makeMod({
      name: 'good',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
    })
    const bad: IMod = makeMod({
      name: 'bad',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: ThrowingService })],
    })

    assert.equal(runSys([good]), undefined, '成功批次静默完成')
    assert.equal(runSys([bad]), undefined, '失败批次同样只能经事件感知，不向调用方抛错')
  })

  it('观测前提（文档化行为）：观测 Mod 排在失败 Mod 之后则丢失终态观测（fail-fast 中止）', async () => {
    const bad: IMod = makeMod({
      name: 'bad',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: ThrowingService })],
    })
    const recorder: Recorder = createRecorder()
    const observer = createSysObserverMod(recorder, 'observer')
    runSys([bad, observer.mod]) // 故意把观测 Mod 放在失败者之后

    let resolved = false
    void observer.terminal.then(() => {
      resolved = true
    })
    await flushMicrotasks(32)
    assert.equal(resolved, false, '失败批次在观测 Mod 加载前已中止，终态无人观测')
    assert.deepEqual(recorder.names(), [], '观测 Mod 未被加载，无任何事件记录')
  })
})
