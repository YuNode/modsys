# service代理设计（wrap 模式）

本文档为《外部接口和基本使用设计》的增量设计：在不修改目标 Mod 源码的前提下，改变其服务方法的执行逻辑（日志、缓存、事务、改写入参 / 返回值、短路等）。
机制上**只做方法级代理包装，不引入第二套生命周期**——切面本身即 Mod，启停复用既有的加载 / 卸载时序与串行队列。

> 命名已收拢到 **`IMod.proxies`** 家族（`wrap` / `replace`）：本文描述其中的 **wrap 模式**（原「拦截器」）；实现层替换（`replace`）见[《service代理设计（replace 模式）》](./service代理设计（replace 模式）.md)。为兼容存量代码，旧字段 `IMod.interceptors` 仍可用，内部归一化为 `mode: 'wrap'`；类型名 `IInterceptorDef` / `InterceptorHandler` / `InterceptorContext` 保留为 wrap 分支别名。建议先读《外部接口和基本使用设计》与《使用细节设计》。

## 定位与分工

拦截器解决的是「方法级行为扩展」，与既有的「实例级替换」互补：

| | replace（实现级替换） | wrap（本文，原拦截器） |
| --- | --- | --- |
| 粒度 | 整个服务实例 | 单个 / 多个方法（或全方法） |
| 窗口期 | 无（稳定 proxy 背后切换，即时生效） | 无（压栈 / 弹栈即时生效） |
| 叠加 | 多声明按激活序嵌套（外层后加载） | 多切面嵌套（洋葱链） |
| 代价 | 写一个完整实现 | 只写差异逻辑 |
| 适用 | 原位换实现、不换身份契约 | 改调用行为 |

正交关系：**replace 决定「是谁」，wrap 决定「怎么调」**（详见《service代理设计（replace 模式）》§1.2）。

三条设计原则：

1. **不占标签、不进 DI 解析**：拦截器不注册 `serviceInterfaceTag`，不影响接口标签唯一性与依赖图；只作用于「已解析实例的调用路径」。
2. **切面即 Mod**：wrap 声明在 `IMod.proxies`（`mode: 'wrap'`；兼容旧字段 `IMod.interceptors`）上；启用 / 停用 = `loadMods([aspectMod])` / `unloadMods([aspectMod])`，完全复用现有串行队列、失败回滚、事件体系。
3. **概念最小**：只引入一种原语——中间件链（`ctx` + `next`）。before / after / onError 不再单列，均可由中间件表达。
4. **切面可依赖**：拦截器声明自己的 `dependencies`，与 service 共用同一套 DI 组装与校验规则——切面逻辑所需的服务经容器注入 `options`，不得靠闭包捕获绕过容器。

## 对外契约增量

```ts
/** 单次拦截调用的上下文 */
export interface InterceptorContext<TTarget extends object = IService> {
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
 * 拦截器中间件。
 * - await next()：继续后续链路（含目标方法），可改写其结果；
 * - 不调用 next：短路，直接返回 handler 的返回值；
 * - next(args)：以给定入参继续链路，实现入参改写。
 */
export type InterceptorHandler<TTarget extends object = IService> = (
  ctx: InterceptorContext<TTarget>,
  next: (args?: unknown[]) => Promise<unknown>,
) => Promise<unknown>

/**
 * 中间件工厂。options 由容器按 dependencies 组装（字段名 = 别名或引用末段 serviceTag）；
 * 允许异步：容器在绑定时 await 工厂结果。
 */
export type InterceptorHandlerFactory<TTarget extends object = IService, Opts = any> =
  (options: Opts) => InterceptorHandler<TTarget> | Promise<InterceptorHandler<TTarget>>

/**
 * @deprecated 过渡期名称（wrap 分支）。新代码请用 IProxyDef + IMod.proxies。
 * 语义与下方 wrap 分支完全一致（mode 缺省 'wrap'）。
 */
export interface IInterceptorDef<TTarget extends object = IService, Opts = any> {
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
  /** 中间件工厂：容器在绑定时按 dependencies 组装 options 并调用一次，得到实际执行的 handler */
  handler: InterceptorHandlerFactory<TTarget, Opts>
}
```

`IMod` 增量（其余字段不变）：

```ts
export interface IMod {
  name: string
  /** 允许为空数组：纯切面 Mod 只声明 proxies */
  serviceDefs: IServiceDef[]
  lifecycle?: IModLifecycle
  /** 本 Mod 声明的代理（wrap / replace；可选） */
  proxies?: IProxyDef[]
  /** @deprecated 过渡期字段：归一化为 mode:'wrap'，与 proxies 按声明序合并（proxies 在前） */
  interceptors?: IInterceptorDef[]
  metadata?: Record<string, any>
}
```

约定与校验：

- `TTarget` 由作者标注，编译期不与实际接口交叉校验（与 `DependencyDesc` 同档，文中如实标注）；
- `handler` 为**工厂函数**：容器在绑定时按其 `dependencies` 组装 `options` 并调用一次（可 `await` 异步工厂），得到实际执行的中间件；无依赖时忽略 `options` 入参即可；
- `handler` 非函数、`target` 格式非法、`dependencies` 解析失败或工厂抛错 → 归属切面 Mod，走失败路径；
- `method` 指定后，绑定时检查目标属性存在且为函数，否则视为绑定失败（归属切面 Mod，走失败路径）；
- 拦截器**不随目标替换迁移**：目标实例销毁时其栈随之失效，目标重载后由仍存活的拦截器重新绑定（见下）。

## 中间件链语义

- **嵌套顺序（洋葱模型）**：同一方法上多个拦截器按**激活顺序**嵌套，先激活者在最外层；`await next()` 之前的逻辑正序执行，之后的逻辑逆序执行。同一切面内按归一化 `proxies`（含过渡字段）的声明序。
- **改写入参**：`await next(newArgs)`；不传参则沿用当前入参。
- **短路**：不调用 `next` 即返回，目标方法与其他内层拦截器均不执行。
- **改写返回**：`return` 任意值覆盖结果（含短路返回）。
- **异步**：handler 一律 `await`；链上任何一段返回 Promise 都会被等待（与等待型 `emit` 的哲学一致）。
- **错误传播**：handler 抛错或目标方法抛错，均沿链**反向**传播；任一环可用 `try { ... } catch (e) { ... }` 改写或吞掉错误；无人处理则抛给调用方。拦截器的异常不影响容器的加载 / 卸载成败判定。
- **receiver 规则**：容器以**物理实例**为 receiver 转发方法（`Reflect.get(target, prop, target)`），保证 ES 私有字段、`super` 调用等在目标方法内部正常工作。代价见「已知限制」。
- **全方法模式**：`method` 省略时，对目标服务上被实际调用的每个方法生成同构链路（按方法名缓存）；绑定检查退化为「不检查」，仅在调用时透传。

### 可叠加性与顺序

- **三层叠加**：同一方法多环嵌套、跨切面 Mod 共栈（切面之间不感知，仅经 `next` 串联）、运行期动态压栈 / 弹栈即时生效——叠加是内在属性，无需额外声明。
- **叠加不变量**：① 目标重绑时叠加次序保持稳定（handler 复用，仅更换包装对象）；② 切面重复 `loadMods` 幂等，不会重复入栈；③ 任一环抛错沿链反向传播，由各环自行改写 / 吞掉，不影响容器成败。
- **顺序口径**：执行先后 = 激活（加载）顺序；同一切面内为 `interceptors` 声明序。当前无显式 `order/priority`（见 MVP 可延后），顺序敏感场景（如鉴权须位于缓存之外）以「切面加载顺序约定」覆盖。

## 函数形态服务的处理

`IService` 允许服务实例本身是函数（见《外部接口和基本使用设计》的「函数形态的 IService」），拦截器必须覆盖两类形态。形态判定在**实例登记时**做一次：`typeof raw === 'function'`。规则收敛为一句：

> **`method` 缺省时，形态决定语义（函数 → 拦调用本身；对象 → 全方法）；`method` 指定时，一律拦该属性。**

- **可调用实例（函数形态服务）**：拦截目标是**调用**，而非某个方法：
  - `method` 省略：每次调用都经过链路，`ctx.method` 取空字符串（约定：表示「主调用」）；
  - `await next()` / `next(args)` 转发为 `Reflect.apply(target, thisArg, args)`，`this` 按调用现场透传；
  - 短路、改写入参、改写返回值的语义与对象形态一致。
- **指定 `method`**：即使目标可调用，也按属性拦截处理（如拦其挂载的静态方法），绑定期校验同规则。
- **对象形态**：沿用上一节的属性 / 方法拦截，无变化。

限制：

- generator / async generator 形态的函数服务不可拦截——经调用链包装后返回值被替换，迭代协议被破坏（MVP 边界外，必要时后续专门支持迭代器透传）；
- 函数形态下挂载属性的裸访问（非调用、且未通过 `method` 指定）不被拦截，直接透传。

## 生命周期与交互规则

以下规则与《使用细节设计》的既有契约对齐，编号续用其风格：

1. **绑定时机（加载侧）**：切面 Mod 的拦截器绑定位于 `onModLoaded` 之后、广播 `mod:loaded` 之前——保证外部观察到 `mod:loaded` 时，切面影响已全部生效（终态即契约）。绑定失败（格式 / 方法校验）按「钩子抛错 = 该 Mod 失败」处理：解绑本次已绑定项 → `onModError` → 转 `Error` → `mod:error`，不留半个切面。
2. **解绑时机（卸载侧）**：位于广播 `mod:unloading` 之后、`onModUnloading` 之前——先公告，再让行为失效，最后走既有卸载时序。与加载侧对偶：`bound ↔ unbound`。
3. **waiting 与自动绑定**：目标尚未加载、**或该拦截器的 `dependencies` 尚未全部满足**时，拦截器进入 `waiting`（对齐 `Pending` 哲学，**不算失败**）；每次 load / unload 完成时的 settle 扫描顺带检查 waiting 代理，条件满足即绑定并广播 `proxy:bound`。绑定时依次执行：解析 `dependencies` → 组装 `options` → 调用 `handler` 工厂（可 `await`）；任一步失败归属声明方 Mod，走失败路径。目标被卸而重绑时，已实例化的 handler 复用，仅更换包装对象。
4. **Mod 状态聚合扩展**：Mod 的 `Loaded` 要求「全部 service `Loaded`（或无可加载服务）**且**全部拦截器 `active` / `waiting`」。纯切面 Mod（`serviceDefs: []`）据此判定，避免无服务 Mod 永远停在 `Unloaded`。
5. **目标被卸载**：目标实例销毁时，其拦截栈随之失效；目标重载后，**仍存活**的拦截器由 settle 重新绑定到新实例（重发 `proxy:bound`）。若目标被 `replace` 代理接管，wrap 仍作用于**当前实现**（replace 决定「是谁」，wrap 决定「怎么调」），无需重绑。
6. **切面卸载即失效**：所有切面共享同一个稳定 Proxy，拦截栈是可变的——弹栈后已注入的引用立即不再经过该拦截器，无需更换 Proxy，也无需依赖方 Pending。这是「可变栈 + 稳定 Proxy」设计的核心收益。
7. **重入约束沿用**：handler 执行期间不视为 load / unload 重入；在 handler 中调用 `sys.loadMods` / `unloadMods` 与在事件 listener 中一样，作为新任务排队执行，安全。

## 事件增量（ModEventMap）

```
/** 代理绑定成功；mode='wrap' 时 method 为 null 表示全方法模式 */
'proxy:bound':   { modName: string; target: string; mode: 'wrap' | 'replace'; method: string | null; timestamp: number }
/** 代理解绑（声明方卸载 / wrap 目标下线）；字段同上 */
'proxy:unbound': { modName: string; target: string; mode: 'wrap' | 'replace'; method: string | null; timestamp: number }
```

wrap 模式即触发 `mode: 'wrap'` 的两条事件（不再有独立的 `interceptor:*` 事件名）。

单次调用级的拦截过程**不进**事件总线（频度过高），需要观测时在 handler 内自行记录。

## 实现映射（模块划分增量）

| 模块 | 位置 | 增量职责 | 依赖 |
| --- | --- | --- | --- |
| `types` | `src/types.ts` | `IProxyDef`（wrap 分支）/ `InterceptorHandler` / `InterceptorContext`；`IMod.proxies`；`ModEventMap` 加 `proxy:*` 两条 | 无 |
| `aop.proxy` | `src/runtime-support/aop/proxy.ts` | `normalizeProxies`：proxies 在前、过渡 interceptors 追加为 wrap，统一记录序 | `types` |
| `aop.interceptor` | `src/runtime-support/aop/interceptor.ts` | 纯函数：把「拦截器列表 + 方法名」编译为调用链（chain builder），产出稳定 Proxy 的处理器；按形态选 `apply` / `get` 陷阱；支持 `getImpl()` 以兼容 replace | `types` |
| `di.registry` | `src/runtime-support/di/registry.ts` | 登记处维护 `{ raw, stack, proxy }` 三元结构与全方法缓存；另持 replace 声明表（见《service代理设计（replace 模式）》） | `runtime-support/aop`, `types`, `utils` |
| `sys-state/state-machine` | `src/sys-state/state-machine.ts` | 聚合函数纳入代理记录状态（active / waiting，含 `mode` 字段） | `types` |
| `actions/shared` | `src/actions/shared/`（engine + pending） | 加载时序插入绑定、卸载时序插入解绑、settle 扫描扩展 waiting 代理与目标下线的重绑 | 上述全部 |

分层位置：`aop.interceptor`（`src/runtime-support/aop/interceptor.ts`）置于 L2，与 `runtime-support/di.*`、`runtime-support/graph` 同级；`types` 居 L0；对外导出面不变（仍只有 `runSys` 一个值导出 + 全量 type-only）。

## 示例

给 `IOrderService.create` 加缓存（短路 + 改写返回），并演示拦截器自身的依赖注入：

```ts
const cacheProxy: IProxyDef<IOrderService, { logger: ILoggerService }> = {
  mode: "wrap",                              // 可省略，缺省即 wrap
  target: "interface:IOrderService",
  method: "create",
  dependencies: ["logger=interface:ILoggerService"],   // 与 service 同款 DI
  handler: ({ logger }) => async (ctx, next) => {     // 工厂收到注入的 options
    const key = JSON.stringify(ctx.args)
    logger.log(`order.create cache key: ${key}`)
    const hit = cache.get(key)
    if (hit) return hit            // 短路：不调用原方法
    const result = await next()
    cache.set(key, result)
    return result                 // 改写（透传）返回值
  },
}

/** 纯切面 Mod：只声明代理，无自己的服务 */
export const orderCacheAspect: IMod = {
  name: "order-cache-aspect",
  serviceDefs: [],
  proxies: [cacheProxy],
}

// 启用：loadMods([orderCacheAspect])；停用：unloadMods([orderCacheAspect])
```

## MVP 边界

- **必须**：声明式 `IMod.proxies`（wrap 分支；兼容旧 `interceptors` 字段）；中间件语义与洋葱序；绑定 / waiting / 重绑规则；`proxy:*` 事件；状态聚合扩展；绑定失败按 Mod 失败处理。
- **可延后**：`ISysService` 上的动态注册 / 注销 API（先以 load / unload 切面 Mod 代替）；`InterfaceRegistry` declaration merging 做标签 → 类型的强校验；显式 `order/priority` 字段（当前顺序 = 激活顺序）；访问器 / Symbol 键 / 非函数属性的拦截；拦截器 `dependencies` 参与全局环检测（当前仅校验格式 / 可见性）；handler 工厂的资源释放契约（`dispose`，当前由闭包与 GC 承担，需要显式清理可借切面 Mod 的 `onModUnloaded`）。
- **已知限制**：
  - 目标方法内 `return this` 的链式调用拿到的是物理实例，后续调用绕过拦截（receiver 规则的代价）；
  - 目标被替换后，已注入的旧 Proxy 与新实例脱钩（见生命周期规则 5）；
  - 多切面作用于同一方法时，执行先后取决于各自 Mod 的激活（加载）顺序；
  - Proxy 转发有运行时开销，极热点路径慎用（必要时可后续提供静态织入）；
  - generator / async generator 形态的函数服务不可拦截（见「函数形态服务的处理」）。

## 同步状态

已并入正式设计：

- [《外部接口和基本使用设计》](./外部接口和基本使用设计.md)：`IMod.proxies` 与 `IProxyDef` / wrap 别名类型、切面 Mod 示例、`proxy:*` 事件、命名与推荐风格；
- [《使用细节设计》](./使用细节设计.md)：绑定 / 解绑时机、waiting / 重绑、状态聚合与替换契约；
- [《模块划分方案》](../实现设计/模块划分方案.md)：`aop.interceptor` 模块行与分层依赖。

## 相关文档

- [接口设计总览](./README.md) · [外部接口和基本使用设计](./外部接口和基本使用设计.md) · [使用细节设计](./使用细节设计.md)
- [设计总览](../readme.md)
