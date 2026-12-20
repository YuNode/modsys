/**
 * 对外类型的唯一事实来源。
 *
 * 包入口（src/index.ts）只以 `export type` 形式再导出本文件的全部类型，
 * 运行期唯一值导出为 runSys。本文件零运行时依赖（仅 ModStatus 枚举与少量类型）。
 */

/* ============================== 服务与 Mod 定义 ============================== */

/**
 * 所有服务实例的基础类型。
 *
 * 服务实现可以是类实例化后的 object，也可以是一个函数（函数在 TS 中同样满足 object 约束），
 * 因此统一以 object 作为基础类型，对两种形态不做区分。
 */
export type IService = object

/** 类形式的服务构造器：options 由容器按 dependencies 组装，字段名 = 别名或 serviceTag */
export type IServiceConstructor<S extends IService, Opts = any> = new (options: Opts) => S

/**
 * 工厂形式的服务实现。
 *
 * 允许异步返回：容器在实例化时会 await 工厂结果，因此连接数据库、
 * 读取远程配置等异步初始化可以直接放在工厂中进行。
 */
export type IServiceFactoryFn<S extends IService, Opts = any> = (options: Opts) => S | Promise<S>

/** 服务实现：类或工厂函数 */
export type IServiceImpl<S extends IService, Opts = any> =
  | IServiceConstructor<S, Opts>
  | IServiceFactoryFn<S, Opts>

/**
 * 接口契约标签，约定以 'I' 开头（如 'IEmailService'）。
 * 作为依赖引用时写作 `<alias>=interface:${InterfaceTag}`（必须带别名）。
 */
export type InterfaceTag = `I${string}`

/** 服务标识；裸用表示 Mod 内引用（见 IServiceDef.dependencies） */
export type ServiceTag = string

/**
 * 依赖引用描述：`<alias>=<ref>`，ref 为接口引用（interface:）/ 跨 Mod 引用（mod:）/
 * 系统命名空间引用（sys:env / sys:args，别名可省略）/ Mod 内 tag（无前缀）。
 * 合法形式与解析顺序见 IServiceDef.dependencies 及《使用细节设计》的「DI机制」。
 */
export type DependencyDesc = string

/** 服务定义：标识、实现、依赖、接口契约与可见性 */
export interface IServiceDef<S extends IService = IService, Opts = any> {
  /** 服务唯一标识（Mod 内唯一） */
  serviceTag: ServiceTag
  /** 服务实现：类或工厂函数；Opts 决定其 options 入参的形状 */
  serviceImpl: IServiceImpl<S, Opts>
  /**
   * 依赖的其他服务列表，三种服务引用格式（显式前缀，无歧义）：
   * - 接口引用：'<alias>=interface:IXxxService'（**必须带别名**，从接口注册表查找实现）
   * - 跨 Mod 引用：'mod:<modName>.<serviceTag>'（默认字段名为 <serviceTag>，可 '<alias>=' 覆盖）
   * - Mod 内引用：'<serviceTag>'（默认字段名为 <serviceTag>，可 '<alias>=' 覆盖；不得含 '.'）
   * - 系统命名空间引用：'sys:env' / 'sys:args'（别名可省略，缺省取目标名；注入运行时上下文值而非服务）
   * `<alias>=` 指定的字段名即注入到 options 的键名；未写别名时取引用末段（sys: 取目标名）。
   */
  dependencies?: DependencyDesc[]
  /**
   * 服务实现的接口契约标签。
   * 填写后可被任意 Mod 通过接口引用注入，并隐含 serviceScope: 'public'。
   * 标签的唯一性、占用 / 释放与冲突预检时序见《使用细节设计》的「DI机制」。
   */
  serviceInterfaceTag?: InterfaceTag
  /**
   * 可见性，默认 'private'。
   * - private：仅本 Mod 内可被引用（裸 tag / 同 Mod）
   * - public：可被跨 Mod 引用（mod:xxx）与接口引用
   * 声明 serviceInterfaceTag 即隐含 public；跨 Mod / 接口引用指向 private 服务时加载期报错。
   * 同时显式声明 `serviceScope: 'private'` 与 `serviceInterfaceTag` 视为冲突，加载期报错（不设静默覆盖）。
   */
  serviceScope?: 'private' | 'public'
}

/**
 * 生命周期钩子 ↔ 生命周期事件的契约表：与 `ModEventMap` 的 `mod:*` 事件一一对应。
 * 供容器调度、文档与工具对齐使用（每个钩子只实现自己关心的行）。
 */
export interface IModLifecycleEventMap {
  onModLoading: { event: 'mod:loading'; mod: IMod }
  onModLoaded: { event: 'mod:loaded'; mod: IMod; instancedServices: Record<string, IInstanceService> }
  onModError: { event: 'mod:error'; mod: IMod; error: unknown }
  onModUnloading: { event: 'mod:unloading'; mod: IMod }
  onModUnloaded: { event: 'mod:unloaded'; mod: IMod; instancedServices: Record<string, IInstanceService> }
}

/** 生命周期事件联合（按 event 判别） */
export type IModLifecycleEvent = IModLifecycleEventMap[keyof IModLifecycleEventMap]

/**
 * Mod 生命周期服务：由 `IMod.lifecycle` 指定，**独立于 `serviceDefs` 之外**，
 * 由容器在加载早期（早于任何服务实例化）创建、在固定时序调用。
 *
 * - 每次加载创建一个新实例（卸载 / 失败后即弃）；不注册为普通服务、不占用接口标签、不进依赖图；
 * - 因独立于 serviceDefs：`onModLoading` 有实例可用；失败回滚只作用于 serviceDefs 服务，
 *   生命周期实例始终存活，故 `onModError` 也可用；
 * - 除 `onModError` 外，方法抛错一律**视为该 Mod 失败**，走既有回滚 / 失败路径；
 *   `onModError` 抛错被容器忽略，不改变已判定的成败；
 * - 允许异步（返回 Promise），容器会 await；runtime 前置加载场景要求同步；
 * - 资源释放请在 `onModUnloading` / `onModUnloaded` / `onModError` 中自行完成。
 */
export interface IModLifecycleService {
  /** 实例化前调用（原 onModLoading） */
  onModLoading?(evt: IModLifecycleEventMap['onModLoading']): void | Promise<void>
  /** 全部服务就绪后、宣告 Loaded 前调用（原 onModLoaded） */
  onModLoaded?(evt: IModLifecycleEventMap['onModLoaded']): void | Promise<void>
  /** 失败收尾（吞错）；实例此时仍存活（独立于 serviceDefs，不受回滚影响） */
  onModError?(evt: IModLifecycleEventMap['onModError']): void | Promise<void>
  /** 销毁服务实例前调用（原 onModUnloading） */
  onModUnloading?(evt: IModLifecycleEventMap['onModUnloading']): void | Promise<void>
  /** 全部服务销毁后、宣告 Unloaded 前调用（原 onModUnloaded） */
  onModUnloaded?(evt: IModLifecycleEventMap['onModUnloaded']): void | Promise<void>
}

/** 生命周期服务工厂：options 由 `ILifecycleDef.dependencies` 组装；形态对齐 wrap 代理的 handler */
export type IModLifecycleFactory<Opts = any> =
  (options: Opts) => IModLifecycleService | Promise<IModLifecycleService>

/**
 * Mod 生命周期定义（`IMod.lifecycle`）。
 * - `dependencies` 仅可引用**其他 Mod**的服务（interface: / mod: / sys:），不得指向本 Mod，加载期校验；
 *   在加载早期解析一次并注入 factory 的 options，此后持有该引用（快照语义）；
 * - `service` 每次加载时调用一次，创建本次加载专属的生命周期服务实例。
 */
export interface ILifecycleDef<Opts = any> {
  dependencies?: DependencyDesc[]
  service: IModLifecycleFactory<Opts>
}

/** 生命周期观察目标事件（与 `IModLifecycleEventMap` 一一对应；不含 `mod:pending`） */
export type LifecycleEventType =
  | 'mod:loading'
  | 'mod:loaded'
  | 'mod:error'
  | 'mod:unloading'
  | 'mod:unloaded'

/**
 * 生命周期观察定义（经 `ISysService.registerLifecycleObserveDef` 注册）。
 *
 * 只读旁路：观察**其他 Mod**（也可以是尚未上线的 Mod）的生命周期时机，不介入、不改写、
 * 不影响目标成败。语义要点：
 * - **注册后生效**：仅收到注册之后发生的时机；不补发历史（目标此前已 loaded 不再补 `mod:loaded`）；
 *   目标此后每次重新加载都会再次触发；
 * - **失败隔离**：handler / handler 工厂抛错一律记录后忽略，既不归属目标 Mod，也不影响注册方成败；
 * - **evt 只读**：payload 以浅拷贝传入，不得改写、不得短路；
 * - **自动注销**：在注册方 Mod 的工厂 / 生命周期方法内调用时归属该 Mod，随其卸载 / Error 收尾自动注销；
 *   窗口外调用不归属，需自行使用返回的注销函数。
 */
export interface ILifecycleObserveDef<Opts = any> {
  /** 目标 Mod；精确 `mod:<name>`（当前不支持通配），注册期校验 */
  target: string
  /** 关心的事件子集（`LifecycleEventType`） */
  events: LifecycleEventType[]
  /** handler 自身的依赖（组装 options 注入工厂，语义同 `IServiceDef.dependencies`） */
  dependencies?: DependencyDesc[]
  /**
   * 处理函数工厂：返回真正处理事件的函数。options 由容器按 `dependencies` 组装（允许异步准备）；
   * 运行期抛错被容器记录后忽略。
   */
  handler: (options: Opts) => (evt: IModLifecycleEvent) => void | Promise<void>
}

/**
 * 单次拦截调用的上下文。target 为物理实例，禁止缓存（目标可能被替换）。
 */
export interface ProxyContext<TTarget extends object = IService> {
  /** 目标所属 Mod 名 */
  modName: string
  /** 目标服务标识 */
  serviceTag: string
  /** 被调用的方法名 */
  method: string
  /** 本次调用入参（只读语义，改写请通过 next(args)） */
  args: unknown[]
  /** 目标物理实例；禁止缓存（目标可能被替换） */
  target: TTarget
  timestamp: number
}

/**
 * 拦截器中间件：await next() 继续链路（可改写结果）；不调用 next 即短路；next(args) 改写入参。
 */
export type ProxyHandler<TTarget extends object = IService> = (
  ctx: ProxyContext<TTarget>,
  next: (args?: unknown[]) => Promise<unknown>,
) => Promise<unknown>

/**
 * 中间件工厂。options 由容器按 dependencies 组装；允许异步（绑定时 await 工厂结果）。
 */
export type ProxyHandlerFactory<TTarget extends object = IService, Opts = any> =
  (options: Opts) => ProxyHandler<TTarget> | Promise<ProxyHandler<TTarget>>

/** 代理模式：wrap=只包装调用行为（原拦截器）；replace=替换依赖解析的结果（稳定 proxy 背后可变目标） */
export type ProxyMode = 'wrap' | 'replace'

/**
 * 代理定义，声明在 IMod.proxies 上（《service代理设计（wrap 模式）》/《service代理设计（replace 模式）》）。
 * 判别联合：mode 决定字段集，加载期校验匹配；wrap 的 mode 可缺省。
 */
export type IProxyDef<TTarget extends object = IService, Opts = any> =
  | {
      /** 显式声明 'wrap'；缺省亦按 wrap 处理 */
      mode?: 'wrap'
      /**
       * 目标服务。只接受两种显式形式：
       * - 接口标签：'interface:IOrderService'
       * - 跨 Mod 引用：'mod:order.order'
       * 不接受裸 tag（无定位能力）；格式非法在加载期报错。
       */
      target: string
      /** 目标方法名；省略表示拦截该服务的全部方法 */
      method?: string
      /** 依赖声明，语义与 IServiceDef.dependencies 完全一致（三种引用、别名规则、加载期校验） */
      dependencies?: DependencyDesc[]
      /** 中间件工厂：容器在绑定时按 dependencies 组装 options 并调用一次，得到实际执行的中间件 */
      handler: ProxyHandlerFactory<TTarget, Opts>
    }
  | {
      mode: 'replace'
      /** 目标服务；仅 'interface:IXxx' / 'mod:<mod>.<tag>' 两种显式形式（不接受裸 tag） */
      target: string
      /** 代理实现自身的依赖（组装 options 注入 serviceImpl），不是对被替换者的依赖 */
      dependencies?: DependencyDesc[]
      /** 代理实现：类或工厂，形态同 IServiceDef.serviceImpl */
      serviceImpl: IServiceImpl<TTarget>
    }

/**
 * Mod 定义。
 */
export interface IMod {
  /** Mod 名称（全局唯一；'runtime' 为内置保留名，由框架自动前置加载且不可卸载，承载 ISysService / IEventService） */
  name: string
  /** 服务定义列表 */
  serviceDefs: IServiceDef[]
  /**
   * 生命周期定义（可选）：见 `ILifecycleDef`。
   * Mod 级行为扩展，非普通 service：由容器在固定时序调用，
   * 不参与依赖图、不可被其他服务依赖、不随 service 替换而迁移。
   */
  lifecycle?: ILifecycleDef
  /**
   * 本 Mod 声明的代理（可选）：wrap=调用链包装（原拦截器）；replace=解析层替换实现。
   * 不注册 serviceInterfaceTag、不改 registry 标签归属；启停复用 loadMods / unloadMods。
   * 详见《service代理设计（replace 模式）》。
   */
  proxies?: IProxyDef[]
  /** 预留：Mod 级附加元数据，框架当前不解释，供宿主 / 工具读取 */
  metadata?: Record<string, any>
}

/** 服务实例包装：随 'mod:loaded' 等事件广播 */
export interface IInstanceService {
  serviceTag: string
  service: IService
}

/** Mod 状态枚举 */
export enum ModStatus {
  Unloaded = 'unloaded',
  /** defer 模式或依赖被卸 / 级联下线，依赖未满足、等待激活 */
  Pending = 'pending',
  Loading = 'loading',
  Loaded = 'loaded',
  Error = 'error',
  Unloading = 'unloading',
}

/* ============================== 运行时服务契约 ============================== */

/**
 * 宿主经加载入口提供的系统级输入（《配置设计》）。
 *
 * - `env`：宿主全局默认表（字符串映射）；组装时与探测环境合并，**同名键以探测环境为准**（部署权威）；
 * - `modArgs`：per-Mod 显式入参（具名映射，任意字面量），按 Mod name 匹配。
 *
 * 二者互不合并，分别经 `sys:env` / `sys:args` 专用引用注入服务：不注册为服务、不进事件、不可被拦截。
 */
export interface ISysOptions {
  /** 宿主全局默认（字符串层）；探测环境同名键优先 */
  env?: Record<string, string>
  /** per-Mod 显式入参（具名映射，任意字面量）；按 Mod name 匹配 */
  modArgs?: Record<string, Record<string, unknown>>
}

/** `loadMods` 选项 */
export interface ILoadModsOptions {
  /**
   * 默认 false：允许结果中存在 Pending（依赖暂未满足，稍后自动激活），Promise 仍 resolve。
   * true：不允许残留 Pending（缺失 / 环均视为失败），否则 reject `SysErrorPayload`。
   */
  strict?: boolean
  /**
   * 系统级输入（可选）：本次入口生效的环境默认表与 per-Mod 入参。
   * 已显式提供的项覆盖旧值，未提供的项沿用 store 中最近一次生效值。
   */
  sys?: ISysOptions
}

/** `sys:error` 的 payload；`ISysService.loadMods` 失败时 reject 的也是它 */
export type SysErrorPayload = ModEventMap['sys:error']

/** 单个 Mod 的失败条目，用于 sys:error 汇总 */
export interface ModErrorEntry {
  modName: string
  mod: IMod
  error: any
}

export interface ISysService {
  /**
   * 动态加载 Mod。禁止在 service 实例化（工厂执行）期间调用，请在事件回调中使用。
   * 全部成功时 resolve；存在失败时 reject，reject 值为 `SysErrorPayload`（与 `sys:error` 同款）。
   * 循环依赖检测与 Pending 处理见 `ILoadModsOptions.strict`；重复调用的状态语义见《使用细节设计》的「串行执行与并发调用」。
   */
  loadMods(mods: IMod[], opts?: ILoadModsOptions): Promise<void>
  /**
   * 动态卸载 Mod。禁止在 service 实例化（工厂执行）期间调用，请在事件回调中使用。
   * 全部成功时 resolve；存在失败时 reject，reject 值为 `SysErrorPayload`（与 `sys:error` 同款）。
   * 卸载 `runtime` 属非法请求，按失败处理。
   * 多 Mod 卸载按传入顺序处理，调用方需自行保证顺序（建议先卸依赖方）。
   */
  unloadMods(mods: IMod[]): Promise<void>
  /**
   * 注册生命周期观察（只读旁路）：观察目标 Mod 的若干生命周期时机，见 `ILifecycleObserveDef`。
   * 返回注销函数。
   *
   * 归属与自动注销：在调用方 Mod 的 service 工厂 / lifecycle.service 工厂 / 生命周期方法 /
   * wrap handler 工厂执行期间调用时，注册记录归属该 Mod，随其卸载 / 失败收尾自动注销；
   * 上述窗口外（如事件回调、定时器）调用不归属，需调用方自行注销。
   *
   * 失败隔离：注册过程（格式校验 / 依赖解析 / handler 工厂）与 handler 运行期抛错均被记录后忽略，
   * 不影响目标 Mod，也不影响注册方成败。
   */
  registerLifecycleObserveDef(def: ILifecycleObserveDef): () => void
}

/**
 * 事件总线。
 *
 * **事件契约**：事件名与 payload 的对应关系由 `ModEventMap` 唯一定义，接口据此做强类型约束——
 * 事件名拼写错误、payload 缺字段 / 字段拼错都会在编译期报错；listener 的 `payload` 自动推断为对应类型。
 * 需要自定义事件时，通过 declaration merging 向 `ModEventMap` 追加条目（见该接口注释），
 * 不要在调用侧把事件名 / payload 放宽为 `string` / `any`。
 *
 * `emit` 为**等待型**：按注册顺序触发全部 listener，并等待所有异步 listener 执行完毕
 * （无异步 listener 时同步完成、返回 void；否则返回 Promise）。
 * listener 抛错 / reject **不影响容器运行**（容器记录后忽略），因此业务监听不会改变 Mod 的成败。
 */
export interface IEventService {
  on<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void
  once<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void
  off<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): void
  /** 等待型：见上方接口注释；已知事件的 payload 一律必填 */
  emit<K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): void | Promise<void>
  clear(event?: keyof ModEventMap): void
  listenerCount(event: keyof ModEventMap): number
}

/* ============================== 事件契约表 ============================== */

/**
 * 事件契约表：事件名 → payload 类型的唯一事实来源，供 `IEventService` 做强类型约束。
 *
 * 自定义事件（可选）：通过 declaration merging 追加条目，不要在调用侧把 payload 写成 `any`：
 * ```ts
 * declare module "modsys" {
 *   interface ModEventMap {
 *     'custom:tick': { value: number; timestamp: number }
 *   }
 * }
 * ```
 */
export interface ModEventMap {
  /** missing：未满足项 / 级联下线致因，元素形如 '<modName>.<serviceTag>' 或接口标签 */
  'mod:pending': { modName: string; missing: string[]; timestamp: number }
  /** 某 Mod 通过入口判定、开始实例化前广播（与 mod:unloading 对偶） */
  'mod:loading': { modName: string; mod: IMod; timestamp: number }
  'mod:loaded': { mod: IMod; instancedServices: Record<string, IInstanceService>; timestamp: number }
  'mod:error': { modName: string; mod: IMod; error: any; timestamp: number }
  'mod:unloading': { modName: string; mod: IMod; timestamp: number }
  'mod:unloaded': { modName: string; timestamp: number }
  'service:loaded': { modName: string; serviceTag: string; service: IService; timestamp: number }
  'service:unloaded': { modName: string; serviceTag: string; service: IService; timestamp: number }
  /** 代理绑定成功；mode='wrap' 时 method 为 null 表示全方法模式。详见《service代理设计（replace 模式）》 */
  'proxy:bound': { modName: string; target: string; mode: ProxyMode; method: string | null; timestamp: number }
  /** 代理解绑（声明方卸载 / 目标下线）；字段同上。详见《service代理设计（replace 模式）》 */
  'proxy:unbound': { modName: string; target: string; mode: ProxyMode; method: string | null; timestamp: number }
  /** runSys(mods) 执行完成且全部 Mod（含 `runtime`）加载成功 */
  'sys:ready': { timestamp: number }
  /**
   * runSys(mods) 本批存在失败时 emit（与 sys:ready 互斥，恰好一次）。
   * fail-fast：errors 长度 ≤ 1；aborted 列出因中止而未尝试加载的 mod 名。
   */
  'sys:error': { errors: ModErrorEntry[]; aborted?: string[]; timestamp: number }
}
