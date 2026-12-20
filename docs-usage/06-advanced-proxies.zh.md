# 代理进阶：wrap 与 replace

> English version: [Advanced Proxies: wrap and replace](./06-advanced-proxies.md)

`IMod.proxies` 提供两种**不改目标 Mod 源码**的扩展手段，声明在切面 Mod 上，启用 / 停用就是 `loadMods([aspect])` / `unloadMods([aspect])`。

| | wrap（方法级切面） | replace（实现级替换） |
| --- | --- | --- |
| 本质 | 包装对目标**方法调用**的行为 | 替换**依赖解析的结果**（消费方拿到代理实例） |
| 注入身份 | 不变 | 变为代理实例（标签 / 契约不变） |
| 粒度 | 单个 / 多个方法（或全方法） | 整个服务实例 |
| 叠加 | 多切面嵌套（洋葱链） | 多声明嵌套（外层后加载） |
| 窗口期 | 无（压栈 / 弹栈即时生效） | 无（稳定 proxy 背后切换，即时生效） |
| 代价 | 只写差异逻辑 | 写一个完整实现 |
| 典型用途 | 日志 / 缓存 / 事务 / 改写入参返回值 / 短路 | 原位换实现、热替换 |

正交关系：**replace 决定「是谁」，wrap 决定「怎么调」**。同一目标可同时被二者作用。

共同约定：

- `target` 只接受两种显式形式：`'interface:IOrderService'` 或 `'mod:order.order'`；**不接受裸 tag**（无定位能力），格式非法加载期报错。
- 切面自身可声明 `dependencies`，语义与服务完全一致（同一套 DI）。
- 代理不注册 `serviceInterfaceTag`、不改 registry 标签归属；不发 `service:*` 事件。
- 绑定失败（格式 / 方法校验 / 工厂抛错 / 依赖解析失败）一律归属**声明方 Mod**，走既有失败路径（解绑本次已绑定项 → `onModError` → 转 `Error` → `mod:error`）。

---

## wrap：方法级切面

```ts
type IProxyDef =
  | {
      mode?: 'wrap'            // 可省略，缺省即 wrap
      target: string           // 'interface:IXxx' 或 'mod:<mod>.<tag>'
      method?: string          // 省略 = 拦截该服务的全部方法
      dependencies?: DependencyDesc[]
      handler: ProxyHandlerFactory<TTarget, Opts>
    }
  | { /* replace 分支，见下文 */ }
```

中间件形态：`handler` 是**工厂**，绑定时按 `dependencies` 组装 options 并调用一次（可 `await`），得到实际执行的中间件：

```ts
export interface ProxyContext<TTarget extends object = IService> {
  modName: string        // 目标所属 Mod 名
  serviceTag: string     // 目标服务标识
  method: string         // 被调用的方法名
  args: unknown[]        // 本次调用入参（只读语义，改写请通过 next(args)）
  target: TTarget        // 目标物理实例；禁止缓存（目标可能被替换）
  timestamp: number
}

export type ProxyHandler<TTarget extends object = IService> = (
  ctx: ProxyContext<TTarget>,
  next: (args?: unknown[]) => Promise<unknown>, // await next() 继续链路；next(args) 改写入参
) => Promise<unknown>
```

### 语义

- **洋葱模型**：同一方法多个切面按**激活顺序**嵌套，先激活者在最外层；`await next()` 之前正序执行、之后逆序执行；同一切面内按 `proxies` 声明序。
- **改写入参**：`await next(newArgs)`；不传参沿用当前入参。
- **短路**：不调用 `next` 即返回，目标方法与内层切面均不执行。
- **改写返回**：`return` 任意值覆盖结果。
- **错误传播**：沿链反向传播，任一环可 `try/catch` 改写或吞掉；无人处理则抛给调用方。切面异常**不影响容器成败**。
- **执行顺序口径**：先后 = 各切面 Mod 的**加载顺序**；当前没有显式 `order/priority`，顺序敏感场景（如鉴权须在缓存之外）以加载顺序约定覆盖。

### 示例：给 `create` 加缓存

```ts
import type { IMod, IProxyDef } from "modsys"

const cacheProxy: IProxyDef = {
  mode: "wrap",                          // 可省略
  target: "interface:IOrderService",
  method: "create",
  dependencies: ["logger=interface:ILoggerService"],
  handler: ({ logger }) => async (ctx, next) => {
    const key = JSON.stringify(ctx.args)
    logger.log(`order.create cache key: ${key}`)
    const hit = cache.get(key)
    if (hit) return hit                  // 短路：不调用原方法
    const result = await next()
    cache.set(key, result)
    return result                        // 透传返回值
  },
}

/** 纯切面 Mod：只声明代理，无自己的服务 */
export const orderCacheAspect: IMod = {
  name: "order-cache-aspect",
  serviceDefs: [],
  proxies: [cacheProxy],
}

runSys([orderMod, orderCacheAspect])
// 停用：await sys.unloadMods([orderCacheAspect])（已注入引用立即不再经过该拦截器）
```

### 绑定 / 等待 / 重绑时机

- **绑定**：位于加载侧 `onModLoaded` 之后、`mod:loaded` 之前——外部观察到 `mod:loaded` 时切面影响已全部生效。
- **waiting**：目标未加载、或切面的 `dependencies` 未满足时进入 waiting（对齐 Pending 哲学，**不算失败**）；每次 load / unload 完成时的 settle 扫描顺带检查，条件满足即绑定并广播 `proxy:bound`。
- **重绑**：目标被卸载时其拦截栈失效；目标重载后由仍存活的切面重新绑定到新实例（重发 `proxy:bound`），已实例化的 handler 复用。
- **弹栈即时生效**：所有切面共享同一个稳定 Proxy，切面卸载后已注入的引用**立即**不再经过它——无需更换 Proxy，也无需依赖方 Pending。

### 函数形态服务的特例

- `method` 省略时：函数形态服务拦的是**调用本身**（`ctx.method` 为空字符串），对象形态服务拦全部方法。
- `method` 指定时：一律按属性拦截处理。
- generator / async generator 形态的函数服务不可拦截。

---

## replace：解析层替换

```ts
{
  mode: 'replace'
  target: string            // 'interface:IXxx' 或 'mod:<mod>.<tag>'
  dependencies?: DependencyDesc[]   // 代理实现自身的依赖（注入 serviceImpl）
  serviceImpl: IServiceImpl<TTarget> // 类或工厂（可异步），返回值即替代实现
}
```

### 语义

- **不动 registry 标签归属**：原服务照常加载、正常参与 settle；只在 **DI 解析层**改写结果。消费方持有的仍是稳定 proxy（与 wrap 共用同一对象），因此**已注入与后续解析的引用一视同仁——下一次调用即走新实现**，identity 稳定。
- **嵌套**：同一 target 多条 replace 按声明方 Mod 的**激活顺序**嵌套，后加载者在最外层。
- **回落**：声明方卸载即从声明表移除，proxy 回落 raw，**即时生效**；代理是完整实现，不随 target 下线而失效。
- **waiting**：target 未加载时进入 waiting，随 settle 绑定（`proxy:bound` 时才开始生效）。
- `serviceImpl` 宜实现 target 的接口契约，但编译期不做交叉校验（与 `DependencyDesc` 同档）。

### 示例：无窗口热替换

```ts
import type { IMod, IService, IProxyDef } from "modsys"

class ReplacedEcho implements IService {
  constructor(private readonly prefix = "R") {}
  hello(name: string): string {
    return `${this.prefix}:${name}`   // this 绑定指向当前实现
  }
}

const replaceProxy: IProxyDef = {
  mode: "replace",
  target: "interface:IEchoService",
  serviceImpl: () => new ReplacedEcho(),
}

export const echoReplaceAspect: IMod = {
  name: "echo-replace-aspect",
  serviceDefs: [],
  proxies: [replaceProxy],
}

// 上线替换（消费者零感知，下一次调用即走新实现）：
await sys.loadMods([echoReplaceAspect])
// 下线回落到原实现：
await sys.unloadMods([echoReplaceAspect])
```

> **授权警示**：全局 replace 会影响所有指向该 target 的消费者。框架不做额外授权层，信任边界 = 「宿主决定加载哪些 Mod」。与现有 DI 可见性模型同级：不防御已获加载权的恶意 / 粗心 Mod。

---

## 事件：`proxy:*`

两条事件字段相同：`{ modName, target, mode, method, timestamp }`。

- `mode: 'wrap'` 且 `method: null` → 全方法模式；
- `replace` 的 `method` 恒为 `null`；
- `proxy:bound`：绑定成功（含 settle 自动绑定）；`proxy:unbound`：声明方卸载 / wrap 目标下线（replace 不随目标下线失效）。

单次调用级的拦截过程不进事件总线，需要在切面里观测就在 handler 内自行记录。

## 如何选择

| 需求 | 选择 |
| --- | --- |
| 加日志 / 缓存 / 事务 / 校验，不改目标实现 | **wrap** |
| 需要短路或改写某几个方法的入参 / 返回值 | **wrap** |
| 原位换掉整个实现，无 Pending 窗口 | **replace** |
| 想要完整生命周期事件 + 依赖方 Pending 窗口的替换 | 显式「先卸后载」（见[动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md)） |
| 只是服务级定义替换 | 复制 `IMod` 定义、换 `serviceImpl`，先卸后载即可（不需要 proxies） |

## 已知限制

- 目标方法内 `return this` 的链式调用拿到的是物理实例，后续调用绕过拦截（receiver 规则的代价）；
- 目标被 replace 后，wrap 仍作用于**当前实现**（无需重绑）；
- Proxy 转发有运行时开销，极热点路径慎用；
- wrap handler 工厂没有显式 `dispose` 契约，需要清理资源可借切面 Mod 的 `onModUnloaded`。
