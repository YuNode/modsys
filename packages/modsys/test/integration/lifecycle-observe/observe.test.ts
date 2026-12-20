import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { IEventService, IMod, IModLifecycleEvent, IService, ISysService } from '../../../src/types.js'
import { createHarness } from '../../helpers/harness.js'
import { installSequenceClock, uninstallClock } from '../../helpers/clock.js'
import { makeMod, makeServiceDef } from '../../helpers/mods.js'

installSequenceClock()
after(() => uninstallClock())

class EchoService implements IService {}

function provider(): IMod {
  return makeMod({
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
}

describe('integration/lifecycle-observe：生命周期观察（registerLifecycleObserveDef）', () => {
  it('注册后生效：目标可先于注册上线；仅订阅的事件子集触发', async () => {
    const h = createHarness()
    const seen: string[] = []
    const named = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loading', 'mod:loaded', 'mod:unloaded'],
            handler: () => (evt) => {
              seen.push(evt.event)
            },
          })
          return {}
        },
      },
    })

    await h.loadMods([named]) // 注册时 auth 尚未上线
    await h.loadMods([provider()])
    await h.unloadMods([provider()])
    assert.deepEqual(seen, ['mod:loading', 'mod:loaded', 'mod:unloaded'])
  })

  it('不补发历史：目标已 Loaded 后再注册，不再收到 loaded', async () => {
    const h = createHarness()
    await h.loadMods([provider()])

    const seen: string[] = []
    const observer = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded', 'mod:unloaded'],
            handler: () => (evt) => {
              seen.push(evt.event)
            },
          })
          return {}
        },
      },
    })
    await h.loadMods([observer])
    assert.deepEqual(seen, [], '注册前已发生的时机不补发')
    await h.unloadMods([provider()])
    assert.deepEqual(seen, ['mod:unloaded'], '注册后的时机正常触发')
  })

  it('失败隔离（运行期）：handler 抛错不影响目标 Mod 与注册方', async () => {
    const h = createHarness()
    const observer = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded', 'mod:unloaded'],
            handler: () => async () => {
              throw new Error('observe boom')
            },
          })
          return {}
        },
      },
    })
    await h.loadMods([observer])

    const loaded = await h.loadMods([provider()])
    assert.deepEqual(loaded.succeeded, ['auth'], '目标正常加载')
    const unloaded = await h.unloadMods([provider()])
    assert.deepEqual(unloaded.succeeded, ['auth'], '目标正常卸载')
  })

  it('失败隔离（注册期）：handler 工厂 / 依赖解析抛错被忽略，注册方照常加载', async () => {
    const h = createHarness()

    const badFactory = makeMod({
      name: 'bad-factory',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            handler: () => {
              throw new Error('factory boom')
            },
          })
          return {}
        },
      },
    })
    const r1 = await h.loadMods([badFactory])
    assert.deepEqual(r1.succeeded, ['bad-factory'])
    assert.equal(h.observe.size, 0, '工厂抛错 → 注册被忽略')

    const badDeps = makeMod({
      name: 'bad-deps',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            dependencies: ['x=interface:INope'],
            handler: () => () => {},
          })
          return {}
        },
      },
    })
    const r2 = await h.loadMods([badDeps])
    assert.deepEqual(r2.succeeded, ['bad-deps'])
    assert.equal(h.observe.size, 0, '依赖未满足 → 注册被忽略')
  })

  it('窗口外注册不归属：需手动注销，卸载注册方后仍存活', async () => {
    const h = createHarness()
    const seen: string[] = []
    let off: (() => void) | undefined

    const registrar = makeMod({
      name: 'registrar',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 's',
          serviceImpl: class {
            constructor(options: { sys: ISysService; bus: IEventService }) {
              // 在任意事件回调中注册：此时不在任何 Mod 的执行窗口内
              options.bus.once('mod:loaded', () => {
                off = options.sys.registerLifecycleObserveDef({
                  target: 'mod:auth',
                  events: ['mod:loaded'],
                  handler: () => (evt) => {
                    seen.push(evt.event)
                  },
                })
              })
            }
          },
          dependencies: ['sys=mod:runtime.sysService', 'bus=mod:runtime.eventService'],
        }),
      ],
    })

    await h.loadMods([registrar]) // registrar 自身 mod:loaded 触发 once → 完成注册
    assert.equal(h.observe.size, 1)

    await h.loadMods([provider()])
    assert.deepEqual(seen, ['mod:loaded'])

    await h.unloadMods([registrar])
    assert.equal(h.observe.size, 1, '窗口外注册不随注册方卸载注销')

    await h.unloadMods([provider()])
    await h.loadMods([provider()])
    assert.deepEqual(seen, ['mod:loaded', 'mod:loaded'], '仍然存活并继续触发')

    off?.()
    assert.equal(h.observe.size, 0, '手动注销后失效')
  })

  it('自动注销：窗口内注册随注册方卸载 / 失败收尾而注销', async () => {
    const h = createHarness()
    const seen: string[] = []
    const observer = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            handler: () => (evt) => {
              seen.push(evt.event)
            },
          })
          return {}
        },
      },
    })

    await h.loadMods([observer])
    assert.equal(h.observe.size, 1)

    await h.unloadMods([observer])
    assert.equal(h.observe.size, 0, '卸载后自动注销')

    await h.loadMods([provider()])
    assert.deepEqual(seen, [], '目标后续生命周期不再触发')

    // 失败收尾同样注销：注册后服务实例化失败
    const failing = makeMod({
      name: 'failing-observer',
      serviceDefs: [
        makeServiceDef({
          serviceTag: 'bad',
          serviceImpl: class {
            constructor() {
              throw new Error('svc boom')
            }
          },
        }),
      ],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            handler: () => () => {},
          })
          return {}
        },
      },
    })
    await h.loadMods([failing]).then(
      () => null,
      () => null,
    )
    assert.equal(h.observe.size, 0, '加载失败收尾时自动注销')
  })

  it('重复加载注册方不累积：旧注册随上次卸载注销，不会双份触发', async () => {
    const h = createHarness()
    const seen: string[] = []
    const observer = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            handler: () => (evt) => {
              seen.push(evt.event)
            },
          })
          return {}
        },
      },
    })

    await h.loadMods([observer])
    await h.unloadMods([observer])
    await h.loadMods([observer])
    assert.equal(h.observe.size, 1, '每次加载仅一份有效注册')

    await h.loadMods([provider()])
    assert.deepEqual(seen, ['mod:loaded'], '只触发一次')
  })

  it('evt 为只读副本：handler 改写不影响原始 payload 与其他监听者', async () => {
    const h = createHarness()
    const rawModNames: unknown[] = []
    // mod:loaded 的 payload 无 modName，取 mod.name
    h.bus.on('mod:loaded', (p) => {
      rawModNames.push((p as { mod: IMod }).mod.name)
    })

    const hacker = makeMod({
      name: 'hacker',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            handler: () => (evt) => {
              ;(evt as { modName?: string }).modName = 'hacked'
              if ('mod' in evt) (evt.mod as IMod).name = 'hacked'
            },
          })
          return {}
        },
      },
    })

    await h.loadMods([hacker, provider()])
    assert.deepEqual(rawModNames, ['hacker', 'auth'], '总线 payload 未被改写')
  })

  it('handler 工厂支持依赖注入：options 按 dependencies 组装', async () => {
    const h = createHarness()
    await h.loadMods([provider()])

    const seen: string[] = []
    const observer = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:unloading'],
            dependencies: ['t=interface:ITokenService'],
            handler: ({ t }: { t: { who(): string } }) => () => {
              seen.push(t.who())
            },
          })
          return {}
        },
      },
    })
    await h.loadMods([observer])
    await h.unloadMods([provider()])
    assert.deepEqual(seen, ['v1'], '观察期间仍可经 DI 使用目标服务')
  })

  it('非法输入被忽略：target / events / handler 结构错误不产生注册', async () => {
    const h = createHarness()
    const observer = makeMod({
      name: 'observer',
      serviceDefs: [makeServiceDef({ serviceTag: 's', serviceImpl: EchoService })],
      lifecycle: {
        dependencies: ['sys=mod:runtime.sysService'],
        service: ({ sys }: { sys: ISysService }) => {
          sys.registerLifecycleObserveDef({
            target: 'auth', // 缺少 mod: 前缀
            events: ['mod:loaded'],
            handler: () => () => {},
          })
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:pending' as 'mod:loaded'], // 非可观察事件
            handler: () => () => {},
          })
          sys.registerLifecycleObserveDef({
            target: 'mod:auth',
            events: ['mod:loaded'],
            handler: {} as unknown as () => () => void, // 非函数
          })
          return {}
        },
      },
    })
    const r = await h.loadMods([observer])
    assert.deepEqual(r.succeeded, ['observer'])
    assert.equal(h.observe.size, 0, '全部非法注册被忽略')
  })
})
