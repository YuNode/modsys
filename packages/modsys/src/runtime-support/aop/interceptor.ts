/**
 * aop.interceptor：拦截链 chain builder（纯函数）+ 稳定 Proxy 产出。
 *
 * - 只做方法级代理包装：把「当前生效的拦截器列表 + 方法名」编译为调用链（洋葱模型，先激活者在最外层）；
 * - 稳定 Proxy：proxy 本身不变，拦截栈可变——压栈 / 弹栈即时生效；
 * - 按目标形态选择陷阱：函数形态走 `apply`（拦「调用本身」），对象形态走 `get`（拦方法属性）。
 */

import type { InterceptorContext, InterceptorHandler, InterfaceTag, IService } from '../../types.js'
import { now } from '../../utils/clock.js'

/** 拦截器目标引用：'interface:IXxx' 或 'mod:<modName>.<serviceTag>'（不接受裸 tag） */
export type InterceptorTargetRef =
  | { kind: 'interface'; interfaceTag: InterfaceTag }
  | { kind: 'mod'; modName: string; serviceTag: string }

/** 解析拦截器 target；格式非法同步抛错（加载期报错） */
export function parseInterceptorTarget(target: string): InterceptorTargetRef {
  if (target.startsWith('interface:')) {
    const tag = target.slice('interface:'.length)
    if (!/^I\S+$/.test(tag)) {
      throw new Error(
        `[modsys] invalid interceptor target "${target}": interface tag must start with "I" (got "${tag}")`,
      )
    }
    return { kind: 'interface', interfaceTag: tag as InterfaceTag }
  }
  if (target.startsWith('mod:')) {
    const rest = target.slice('mod:'.length)
    const dot = rest.indexOf('.')
    if (dot <= 0) {
      throw new Error(`[modsys] invalid interceptor target "${target}": expected "mod:<modName>.<serviceTag>"`)
    }
    const modName = rest.slice(0, dot)
    const serviceTag = rest.slice(dot + 1)
    if (modName.length === 0 || serviceTag.length === 0 || serviceTag.includes('.')) {
      throw new Error(`[modsys] invalid interceptor target "${target}": malformed "<modName>.<serviceTag>"`)
    }
    return { kind: 'mod', modName, serviceTag }
  }
  throw new Error(
    `[modsys] invalid interceptor target "${target}": bare tag is not accepted; use "interface:IXxx" or "mod:<modName>.<serviceTag>"`,
  )
}

/** 栈中一个已激活拦截器的描述 */
export interface ActiveHandler {
  /** null 表示全方法模式 */
  method: string | null
  handler: InterceptorHandler<any>
}

type ChainInvoke = (args: unknown[]) => unknown

/**
 * 把 handler 列表编译为调用链。
 * - list[0] 在最外层（先激活者先执行其 `next()` 之前的逻辑）；
 * - 每层以其「到达时的入参」构造 ctx；`next(args)` 向下改写传入；
 * - 不调用 next 即短路；返回值任意，覆盖最终结果；
 * - handler / 目标抛错沿链反向传播（各环可自行 try/catch 改写或吞掉）。
 */
export function composeChain(
  base: Omit<InterceptorContext, 'args'>,
  handlers: ActiveHandler[],
  invoke: ChainInvoke,
): (args: unknown[]) => Promise<unknown> {
  const dispatch = (index: number, args: unknown[]): Promise<unknown> => {
    if (index >= handlers.length) {
      return Promise.resolve(invoke(args))
    }
    const ctx: InterceptorContext = { ...base, args }
    const { handler } = handlers[index]
    return Promise.resolve(handler(ctx, (nextArgs?: unknown[]) => dispatch(index + 1, nextArgs ?? args)))
  }
  return (args: unknown[]) => dispatch(0, args)
}

export interface ServiceProxyOptions {
  modName: string
  serviceTag: string
  /** 实时读取当前生效的拦截器栈（顺序 = 激活顺序） */
  getHandlers: () => ActiveHandler[]
}

/**
 * 为服务物理实例创建稳定 Proxy。
 * - 对象形态：`get` 陷阱——被调用方法命中「全方法 / 指定 method」拦截时返回链路函数（按方法名缓存）；
 * - 函数形态：`apply` 陷阱——主调用经「method 缺省」的链路（`ctx.method` 为空串约定）；
 *   `get` 陷阱仅包装「指定 method」命中的属性（挂载属性的裸访问直接透传）。
 * - receiver 规则：一律以物理实例为 receiver 转发（`Reflect.get(target, prop, target)` /
 *   `Reflect.apply(target, thisArg, args)`），保证 ES 私有字段、super 调用正常工作。
 */
export function createServiceProxy(raw: IService, opts: ServiceProxyOptions): IService {
  const { modName, serviceTag, getHandlers } = opts
  const isCallable = typeof raw === 'function'
  const cache = new Map<string, (args: unknown[]) => Promise<unknown>>()

  const base = () => ({ modName, serviceTag, target: raw, timestamp: now() })

  /**
   * 构造「以属性调用」的链路。
   * - 对象形态：全方法（method=null）与指定 method 的拦截器都参与；
   * - 函数形态：null-method 表示拦「调用本身」，只作用于 apply 陷阱，不参与属性调用
   *   （挂载属性的裸访问 / 调用只经指定 method 的拦截器，见《拦截器设计》）。
   */
  const buildMethodRunner = (method: string, includeFullMethod: boolean) => {
    let runner = cache.get(method)
    if (!runner) {
      // 以方法属性被调用：实参需先聚合为数组（否则首个实参会被误当 args 数组）
      runner = (...args: unknown[]) =>
        composeChain(
          { ...base(), method },
          getHandlers().filter((h) => (includeFullMethod ? h.method === null || h.method === method : h.method === method)),
          (finalArgs) => Reflect.apply(Reflect.get(raw, method, raw) as (...a: unknown[]) => unknown, raw, finalArgs),
        )(args)
      cache.set(method, runner)
    }
    return runner
  }

  if (isCallable) {
    const fnTarget = raw as (...args: unknown[]) => unknown
    return new Proxy(fnTarget, {
      apply(_target, thisArg, args) {
        const handlers = getHandlers().filter((h) => h.method === null)
        if (handlers.length === 0) return Reflect.apply(fnTarget, thisArg, args)
        return composeChain(
          { ...base(), method: '' },
          handlers,
          (finalArgs) => Reflect.apply(fnTarget, thisArg, finalArgs),
        )(args)
      },
      get(_target, prop, _receiver) {
        if (typeof prop !== 'string') return Reflect.get(fnTarget, prop, fnTarget)
        const handlers = getHandlers().filter((h) => h.method === prop)
        if (handlers.length === 0) return Reflect.get(fnTarget, prop, fnTarget)
        return buildMethodRunner(prop, false)
      },
    }) as unknown as IService
  }

  return new Proxy(raw, {
    get(_target, prop, _receiver) {
      if (typeof prop !== 'string') return Reflect.get(raw, prop, raw)
      const hit = getHandlers().some((h) => h.method === null || h.method === prop)
      if (!hit) return Reflect.get(raw, prop, raw)
      return buildMethodRunner(prop, true)
    },
  })
}
