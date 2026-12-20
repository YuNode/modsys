# 定义 Mod 与服务

> English version: [Defining Mods and Services](./02-defining-mods-and-services.md)

## `IMod`：Mod 定义

```ts
export interface IMod {
  name: string                     // Mod 名称，全局唯一；'runtime' 为内置保留名
  serviceDefs: IServiceDef[]       // 服务定义列表（纯切面 Mod 可为空数组）
  lifecycle?: ILifecycleDef       // 可选：Mod 级生命周期钩子（见《生命周期与事件》）
  proxies?: IProxyDef[]            // 可选：wrap / replace 代理（见《代理进阶》）
  metadata?: Record<string, any>   // 预留元数据，框架不解释，供宿主 / 工具读取
}
```

`IMod` 是**纯数据**，没有任何行为方法。动态替换就是「复制一份定义、换掉目标字段」（如 `serviceImpl`），再走正常的加载 / 卸载流程。

## `IServiceDef`：服务定义

```ts
export interface IServiceDef<S extends IService = IService, Opts = any> {
  serviceTag: ServiceTag                  // 服务标识，Mod 内唯一
  serviceImpl: IServiceImpl<S, Opts>      // 类构造器或工厂函数（可异步）
  dependencies?: DependencyDesc[]         // 依赖声明（字符串形式，见下）
  serviceInterfaceTag?: InterfaceTag      // 接口契约标签（I 开头）；隐含 public
  serviceScope?: 'private' | 'public'     // 可见性，默认 private
}
```

两个泛型参数是给宿主用的编译期标注：`S` 是实例类型，`Opts` 是注入 options 的形状。二者仅影响类型推导，运行时不做校验；**别名与 `Opts` 字段名的一致性由开发者保证**，写错会在加载期暴露。

### 服务实现的两种形态

**类形态**：容器 `new` 构造器并传入组装好的 `options`。

```ts
class OrderService {
  constructor(options: { token: ITokenService; config: OrderConfigService }) { ... }
}
```

**工厂形态**：允许 `async`，连接数据库、读远程配置等异步初始化直接放进去。

```ts
const dbServiceDef: IServiceDef<DbService> = {
  serviceTag: "db",
  serviceImpl: async () => {
    const conn = await connect("postgres://...")
    return new DbService(conn)
  },
}
```

**函数形态服务**：服务实例本身可以就是一个函数（`IService = object`，函数也满足）。工厂返回它即可，DI 用法与其他形态一致：

```ts
type GreetFn = (name: string) => string

function greet(logger: ILoggerService, name: string): string {
  logger.log(`greet: ${name}`)
  return `hello, ${name}`
}

const greetServiceDef: IServiceDef<GreetFn, { logger: ILoggerService }> = {
  serviceTag: "greet",
  serviceInterfaceTag: "IGreetService",
  serviceImpl: ({ logger }) => (name) => greet(logger, name), // 工厂内联
  dependencies: ["logger=interface:ILoggerService"],
}
```

> 注意：generator / async generator 形态的函数服务**不可被 wrap 代理拦截**（迭代协议会被破坏），MVP 边界之外。

## 依赖引用的写法（dependencies）

`DependencyDesc` 是字符串，格式 `<alias>=<ref>`，别名可选。四种引用：

| 形式 | 示例 | 注入字段名 | 说明 |
| --- | --- | --- | --- |
| Mod 内引用 | `"logger"` | `logger` | 裸 tag，不得含 `.`；容器按拓扑序保证先实例化被依赖方 |
| 跨 Mod 引用 | `"mod:runtime.eventService"` | `eventService` | 取目标 Mod 的服务；受可见性约束；目标未加载则本 Mod 转 Pending |
| 跨 Mod 引用（带别名） | `"token=mod:auth.token"` | `token` | 别名即 options 键名 |
| 接口引用 | `"t=interface:ITokenService"` | `t` | **必须带别名**；从接口注册表查找存活实现；无提供者则 Pending |
| 系统命名空间 | `"env=sys:env"` / `"cfg=sys:args"` | `env` / `cfg` | 注入运行时上下文值而非服务，永不缺失；详见[配置](./07-configuration.zh.md) |

规则要点：

- 省略别名时，字段名取**引用末段的 serviceTag**（`sys:` 取目标名）。
- 解析按前缀判定，顺序固定：`interface:` → `mod:` → `sys:` → 无前缀。未知前缀、未知 `sys:` 目标一律**加载期报错**。
- `mod:` 引用剩余部分按第一个 `.` 切分为 `modName.serviceTag`，缺任一侧或 serviceTag 侧再含 `.` 均报错。
- `dependencies` 数组中声明的顺序不决定实例化顺序（按依赖拓扑序，并列者按声明序），只影响 options 组装。

### 一个服务同时用三种引用

```ts
import type { IEventService, IMod, IServiceDef } from "modsys"
import type { ILoggerService, ITokenService } from "./contracts" // 服务契约：本地声明或共享文件

class OrderService {
  constructor(options: {
    logger: ILoggerService   // 同 Mod 内的服务
    token: ITokenService     // 别的 Mod（auth）的服务
    eventService: IEventService
  }) {}
}

const orderServiceDef: IServiceDef<OrderService, {
  logger: ILoggerService
  token: ITokenService
  eventService: IEventService
}> = {
  serviceTag: "order",
  serviceImpl: OrderService,
  dependencies: [
    "logger",                        // Mod 内引用
    "token=mod:auth.token",          // 跨 Mod 引用（别名 token）
    "mod:runtime.eventService",      // 内置 runtime 的事件总线，字段名 eventService
  ],
}
```

> 习惯写法：注入系统服务时推荐 `'mod:runtime.sysService'` / `'mod:runtime.eventService'`（省略别名），字段名即 `sysService` / `eventService`。

## 可见性与接口契约

- `serviceScope` 默认 `'private'`：只能在本 Mod 内被引用。
- `'public'`：可被跨 Mod 引用（`mod:xxx`）与接口引用。
- 声明 `serviceInterfaceTag` 即**隐含 public**；同时显式写 `serviceScope: 'private'` 视为冲突，**加载期报错**。
- 接口标签（`I` 开头的 `InterfaceTag`）在**当前存活实例范围内唯一**：
  - 冲突预检先于实例化，发现冲突立即失败，不会产生孤儿实例；
  - 标签随实例创建占用、随销毁释放；`Pending` / `Error` 状态不占用；
  - 因此同一接口的新旧实现不能并存，替换只能串行（先卸后载，或用 `replace` 代理原位替换）。

报错信息会包含冲突双方的 `modName.serviceTag`，便于定位。

## 约束与红线

- **禁止在 service 构造器 / 工厂执行期间调用 `loadMods` / `unloadMods`**（重入会导致状态机错乱）。需要动态加载时，请在事件回调中进行——listener 中调用会作为**新任务排队**，安全。
- `runtime` 不可卸载，对它的卸载请求按失败处理。
- 循环依赖（本批内部闭环且无外部供给）按普通加载失败处理，报错列出环节点 mod 名。
- 接口引用指向 private 服务、跨 Mod 引用指向 private 服务，均在加载期报错。

## 命名约定与文件组织

- Mod `name`：全局唯一、语义化；不要使用保留名 `runtime`。
- `serviceTag`：Mod 内唯一、语义化。
- `serviceInterfaceTag`：`I` + 名词，语义唯一。
- 推荐结构：**服务实现与其服务定义同文件**，Mod 只做聚合：

```
mods/logger/
  logger.service.ts   # export class LoggerService; export const loggerServiceDef
  index.ts            # export const loggerMod: IMod = { name: "logger", serviceDefs: [loggerServiceDef] }
```

- 预期会被替换的 Mod，建议导出定义常量或工厂函数 `createXxxMod(): IMod`，便于重组。

### 推荐：具名实现 + 逐字段展开

```ts
export const loggerMod: IMod = {
  name: "logger",
  serviceDefs: [loggerServiceDef],
}
```

### 不推荐：全内联

```ts
runSys([{
  name: "logger",
  serviceDefs: [{
    serviceTag: "logger",
    serviceImpl: class { /* 匿名内联 */ },
  }],
}])
```

问题：可读性差、难以复用与测试；出现冲突或异常时无从定位到具体声明。核心原则是**展开优于内联**。

## 下一步

- 启动批次、感知成败 → [启动与感知成败](./03-startup-and-observing-outcomes.zh.md)
- 服务需要初始化和清理时机 → [生命周期与事件](./04-lifecycle-and-events.zh.md)
