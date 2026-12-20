# 生命周期与事件

> English version: [Lifecycle and Events](./04-lifecycle-and-events.md)

modsys 提供两套「时机」能力：

1. **Mod 自己的生命周期钩子**（`IMod.lifecycle`）：我加载 / 卸载时要做什么；
2. **生命周期观察**（`ISysService.registerLifecycleObserveDef`）：我在意别人什么时候加载 / 卸载。

两者都构建在同一条事件总线之上；另有独立的**事件系统**（`IEventService`）承载业务事件。

## 一、Mod 自己的生命周期：`lifecycle`

```ts
export interface ILifecycleDef<Opts = any> {
  dependencies?: DependencyDesc[]   // 仅可引用其他 Mod 的服务，不得指向本 Mod
  service: IModLifecycleFactory<Opts> // 每次加载调用一次，创建本次加载专属实例
}

export interface IModLifecycleService {
  onModLoading?(evt): void | Promise<void>
  onModLoaded?(evt): void | Promise<void>
  onModError?(evt): void | Promise<void>
  onModUnloading?(evt): void | Promise<void>
  onModUnloaded?(evt): void | Promise<void>
}
```

### 特点

- `lifecycle` **独立于 `serviceDefs`**：不注册为普通服务、不占用接口标签、不可被其他服务依赖、不进依赖图。
- 每次加载创建一个**新实例**，卸载 / 失败后即弃。
- 因独立于 serviceDefs：`onModLoading` 时实例已存在；失败回滚只作用于 serviceDefs 服务，生命周期实例始终存活，故 **`onModError` 稳定可用**（在这里做资源清理是安全的）。
- `dependencies` 在加载早期解析一次并注入 `service` 工厂的 options（快照语义）；其缺失视同本 Mod 的外部依赖缺失 → `Pending`。

### 抛错语义（重要）

| 方法 | 抛错后果 |
| --- | --- |
| `onModLoading` / `onModLoaded` / `onModUnloading` / `onModUnloaded` | **一律视为该 Mod 失败**，按失败路径回滚 |
| `onModError` | 容器**记录后忽略**，不改变已判定的成败 |

所以：需要「成功才可信」的初始化放 `onModLoading` / `onModLoaded`；尽力而为的清理放 `onModUnloading` / `onModUnloaded` / `onModError`，但别指望它的抛错能阻止什么。

### 时序（加载侧）

```
① Mod 转 Loading
② 依赖解析与校验、组装 options
③ 广播 mod:loading
③′ 创建 lifecycle 实例（解析 dependencies → 调 service 工厂，可 await）
④ 触发 onModLoading
⑤ 逐服务实例化（按拓扑序；每个成功即登记）
⑦ 逐个广播 service:loaded
⑧ 触发 onModLoaded
⑨ Mod 转 Loaded，广播 mod:loaded
⑩ settle 扫描：激活等待中的 Pending
```

卸载侧对偶：`mod:unloading` → `onModUnloading` → （销毁） → `onModUnloaded` → `mod:unloaded`。

记忆口径：**服务级事件 → Mod 级钩子 → Mod 级事件**（`service:loaded` → `onModLoaded` → `mod:loaded`）。

### 示例：数据库连接的初始化和清理

```ts
import type { ILifecycleDef, IMod } from "modsys"

class DbLifecycle {
  private conn?: Connection

  async onModLoading(): Promise<void> {
    this.conn = await connect(process.env.DATABASE_URL!)
  }

  async onModUnloaded(): Promise<void> {
    await this.conn?.close()
    this.conn = undefined
  }
}

const dbLifecycle: ILifecycleDef = {
  service: () => new DbLifecycle(),
}

export const dbMod: IMod = {
  name: "db",
  serviceDefs: [/* ... */],
  lifecycle: dbLifecycle,
}
```

> 提示：`runtime` 前置加载场景要求 `lifecycle.service` 同步（内置 Mod 无 I/O）；用户 Mod 的工厂允许异步。

## 二、生命周期观察（可选）：看别人的时机

第三方 Mod 可以在自己的生命周期服务 / 服务工厂中注册只读观察，旁路观察**其他 Mod**（可以是尚未上线的 Mod）的生命周期时机：

```ts
import type { ILifecycleDef, IMod } from "modsys"

const auditLifecycle: ILifecycleDef = {
  dependencies: ["sys=mod:runtime.sysService"],
  service: ({ sys }) => {
    const off = sys.registerLifecycleObserveDef({
      target: "mod:order",                    // 精确匹配 'mod:<name>'；当前不支持通配
      events: ["mod:loaded", "mod:unloaded"], // 只订阅关心的子集
      handler: () => (evt) => report("order", evt.event),
    })
    return {
      onModUnloading: () => off(),            // 显式注销；不写也会随本 Mod 卸载自动注销
    }
  },
}

export const orderAuditMod: IMod = {
  name: "order-audit",
  serviceDefs: [],                           // 纯观察者：无服务
  lifecycle: auditLifecycle,
}
```

语义契约：

- **注册后生效，不补发历史**：仅收到注册之后发生的时机；目标此前已 loaded 不会补发；目标此后每次重新加载都会再触发。
- **只读旁路**：`evt` 为 payload 浅拷贝并附 `event` 判别字段；不得改写、不得短路；观察者行为不影响目标成败。
- **失败隔离**：注册过程（格式校验 / 依赖解析 / handler 工厂）与运行期 handler 抛错一律记录后忽略——既不归属目标 Mod，也不影响注册方成败。
- **归属与自动注销**：在注册方 Mod 的 service 工厂 / lifecycle 工厂 / 生命周期方法 / wrap handler 工厂执行期间调用时，归属该 Mod，随其卸载 / Error 收尾**自动注销**；窗口外（事件回调、定时器）注册不归属，需自行使用返回的注销函数。
- `handler` 返回 Promise 时，总线的等待型 emit 一并等待。

## 三、事件系统：`IEventService`

取得方式：任意服务注入 `'mod:runtime.eventService'`。

```ts
export interface IEventService {
  on<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void
  once<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void
  off<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): void
  emit<K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): void | Promise<void>
  clear(event?: keyof ModEventMap): void
  listenerCount(event: keyof ModEventMap): number
}
```

要点：

- **强类型**：事件名与 payload 的对应关系由 `ModEventMap` 唯一定义——事件名拼错、payload 缺字段 / 拼错都会在**编译期**报错，listener 的 payload 自动推断类型。
- **`emit` 是等待型**：按注册顺序触发全部 listener，并等待所有异步 listener 完成；无异步 listener 时同步完成返回 `void`，否则返回 `Promise`。终态事件 `sys:ready` / `sys:error` 也经此派发。
- **listener 抛错不影响容器**：记录后忽略，因此业务监听不会改变 Mod 的成败。
- `on` 返回注销函数；`once` 触发一次后自动注销；`clear` 清空某类事件（或全部）的 listener。

### 事件契约表（`ModEventMap`）

| 事件 | payload | 说明 |
| --- | --- | --- |
| `mod:pending` | `{ modName, missing: string[], timestamp }` | 依赖未满足 / 级联下线；`missing` 元素形如 `'<modName>.<serviceTag>'` 或接口标签 |
| `mod:loading` | `{ modName, mod, timestamp }` | 通过入口判定、开始实例化前广播（与 `mod:unloading` 对偶） |
| `mod:loaded` | `{ mod, instancedServices: Record<string, IInstanceService>, timestamp }` | 全部服务就绪 |
| `mod:error` | `{ modName, mod, error, timestamp }` | 单个 Mod 失败（逐条即时通知；fail-fast 下至多一条） |
| `mod:unloading` | `{ modName, mod, timestamp }` | 卸载公告（早于任何实例销毁） |
| `mod:unloaded` | `{ modName, timestamp }` | 卸载完成（晚于所有实例销毁） |
| `service:loaded` | `{ modName, serviceTag, service, timestamp }` | 单服务实例就绪 |
| `service:unloaded` | `{ modName, serviceTag, service, timestamp }` | 单服务实例销毁 |
| `proxy:bound` | `{ modName, target, mode, method, timestamp }` | 代理绑定成功；`mode='wrap'` 时 `method=null` 表示全方法模式，`replace` 恒为 `null` |
| `proxy:unbound` | `{ modName, target, mode, method, timestamp }` | 代理解绑（声明方卸载 / wrap 目标下线） |
| `sys:ready` | `{ timestamp }` | 批次全部成功（含 runtime） |
| `sys:error` | `{ errors: ModErrorEntry[], aborted?: string[], timestamp }` | 批次存在失败；与 `sys:ready` 互斥、恰好一次 |

`IInstanceService = { serviceTag, service }`；`ModErrorEntry = { modName, mod, error }`。

### 自定义事件（declaration merging）

框架事件之外，Mod 可以定义自己的事件类型。**不要在调用侧把事件名 / payload 放宽为 `string` / `any`**，而是扩展契约表：

```ts
// src/events.d.ts（宿主工程内）
declare module "modsys" {
  interface ModEventMap {
    "order:created": { orderId: string; amount: number; timestamp: number }
    "order:cancelled": { orderId: string; reason: string; timestamp: number }
  }
}
```

之后即可强类型地收发：

```ts
event.emit("order:created", { orderId: "o-1", amount: 99, timestamp: Date.now() })
event.on("order:created", ({ orderId, amount }) => { /* 类型自动推断 */ })
```

> 单次调用级的拦截过程（wrap handler 执行）**不进**事件总线（频度过高）；需要在 wrap 里观测就在 handler 内自行记录。

## 下一步

- 动态加载、卸载、替换 → [动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md)
- 不改目标 Mod 源码的扩展手段 → [代理进阶](./06-advanced-proxies.zh.md)
