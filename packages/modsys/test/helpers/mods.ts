/** 通用夹具：服务定义 / Mod / 切面 / 失败注入 / 钩子记录。 */
import type {
  IInterceptorDef,
  IInstanceService,
  IMod,
  IModLifecycle,
  IService,
  IServiceDef,
} from '../../src/types.js'

export function makeServiceDef(init: Partial<IServiceDef> & { serviceTag: string }): IServiceDef {
  return {
    serviceImpl: class implements IService {},
    dependencies: [],
    ...init,
  } as IServiceDef
}

export function makeMod(init: Partial<IMod> & { name: string }): IMod {
  return { serviceDefs: [], ...init }
}

export function makeAspect(
  name: string,
  interceptor: Partial<IInterceptorDef> & { target: string },
): IMod {
  return makeMod({
    name,
    serviceDefs: [],
    interceptors: [{ method: null, handler: () => async () => undefined, ...interceptor } as IInterceptorDef],
  })
}

/** 构造即抛错的服务实现（失败注入标准件） */
export class ThrowingService implements IService {
  constructor() {
    throw new Error('boom')
  }
}

/** 工厂抛错（可异步） */
export function throwingFactory(): IService {
  throw new Error('factory boom')
}

/** 异步工厂：等待 gate 后由 gate 决定 resolve / reject */
export function makeAsyncFactory<T extends IService>(
  gate: { promise: Promise<T> },
): (options: unknown) => Promise<T> {
  return async () => gate.promise
}

/** 把生命周期钩子调用记入时间线（与事件交错断言必需） */
export function recordingLifecycle(recorder: (name: string) => void): IModLifecycle {
  return {
    onModLoading: () => recorder('onModLoading'),
    onModLoaded: (_mod: IMod, _instanced: Record<string, IInstanceService>) => recorder('onModLoaded'),
    onModError: () => recorder('onModError'),
    onModUnloading: () => recorder('onModUnloading'),
    onModUnloaded: () => recorder('onModUnloaded'),
  }
}
