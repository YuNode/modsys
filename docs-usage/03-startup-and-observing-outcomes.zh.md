# 启动与感知成败

> English version: [Starting Up and Observing Success/Failure](./03-startup-and-observing-outcomes.md)

## `runSys`：引导入口

```ts
runSys(mods: IMod[], opts?: ISysOptions): void
```

- 框架**自动前置加载内置 `runtime` Mod**（提供 `ISysService` / `IEventService`），调用方不需要也不应该传入它；传入名为 `runtime` 的 Mod 会直接报错。
- **返回 `void`**：本批加载的完成 / 失败不通过返回值表达，一律通过**事件**感知。
- 第二参数 `opts` 为可选的系统级输入（`env` / `modArgs`），见[配置](./07-configuration.zh.md)。

### 终态契约（互斥且恰好一次）

在 runtime 前置加载成功的前提下，每个 `runSys` 批次：

- 全部加载完成 → emit **`sys:ready`**；
- 本批存在失败 → emit **`sys:error`**（汇总事件）。

二者必有且只有一个；所有 `mod:*` / `service:*` / `proxy:*` 过程事件先于终态事件**派发完毕**。

### 加载策略：fail-fast

本批**首个失败即中止**：

- 失败 Mod 进入 `Error`；
- 其后未尝试的 Mod 保持 `Unloaded`、不广播任何事件（`aborted` 名单列出它们的名字）；
- 最终以 `sys:error` 汇总，`errors` 至多一条，另附 `aborted`。

失败 Mod 内已成功实例化的服务会被回滚（按销毁时序清理并释放接口标签）。

> runtime 的工厂必须同步（内置、无 I/O）；其失败直接 `throw`，不纳入 `sys:error` 体系。

## 观测前提：必须有一个 Mod 帮你监听

**入口层不持有 `IEventService`，无法直接监听上述事件。** 要感知整批成败：

1. 至少要有一个已加载 Mod 注入 `IEventService` 并监听（载体为 service 构造器 / 工厂，或 `IMod.lifecycle` 工厂，见下文「更轻的写法」）——否则成败对宿主完全静默；
2. 观测 Mod 必须排在任何可能失败的 Mod **之前**，否则它会先被 fail-fast 中止，来不及注册监听。

### 标准做法：一个观测 Mod（service 版）

把下面这个模式作为项目的「基础设施 Mod」，放在批次最前面。所有事件处理都写在 Mod 自己的服务里，不依赖外部传入的回调：

```ts
import type { IEventService, IMod, IServiceDef } from "modsys"

/** 过程事件清单：调试时统一转发打印，可按需删减 */
const PROCESS_EVENTS = [
  "mod:pending", "mod:loading", "mod:loaded", "mod:error",
  "mod:unloading", "mod:unloaded", "service:loaded", "service:unloaded",
  "proxy:bound", "proxy:unbound",
] as const

class ObserverService {
  constructor(options: { eventService: IEventService }) {
    const { eventService } = options

    eventService.on("sys:ready", () => {
      console.log("[observer] all mods ready")
    })

    eventService.on("sys:error", (payload) => {
      // fail-fast：errors 至多一条；aborted 为被中止跳过、未尝试加载的 mod 名
      for (const e of payload.errors) {
        console.error(`mod "${e.modName}" failed:`, e.error)
      }
      if (payload.aborted?.length) {
        console.warn("skipped by fail-fast:", payload.aborted)
      }
    })

    for (const name of PROCESS_EVENTS) {
      eventService.on(name, (payload) => console.debug(`[observer] ${name}`, payload))
    }
  }
}

const observerServiceDef: IServiceDef<ObserverService, { eventService: IEventService }> = {
  serviceTag: "observer",
  serviceImpl: ObserverService,
  dependencies: ["mod:runtime.eventService"],
}

/** 基础设施 Mod：观测整批成败；启动时排在批次最前 */
export const observerMod: IMod = {
  name: "observer",
  serviceDefs: [observerServiceDef],
}
```

> 需要在 `sys:error` 里做恢复（重新 `loadMods`）时，给 `dependencies` 再加 `'mod:runtime.sysService'`；注意只能在事件回调中调用，不能放在构造器里。

启动时排在最前：

```ts
runSys([observerMod, authMod, orderMod])
```

宿主侧需要等待批次结束（例如 CLI 收尾、测试断言）时，可在观测 Mod 内导出一个模块级 Promise，在 `sys:ready` / `sys:error` 的 listener 中 resolve / reject——这两个终态事件都是**等待型 emit**，listener 返回 Promise 会被等待，因此「批次彻底结束」的时机对宿主可见。

### 更轻的写法：用 `IMod.lifecycle` 承载监听

`sys:ready` / `sys:error` 是**系统级终态事件**：既不属于任何 Mod 自身的生命周期钩子（`onModLoaded` 等只管本 Mod），也不被 `registerLifecycleObserveDef` 覆盖（它只观察 `mod:*` 单 Mod 时机），因此只能直接订阅事件总线。纯观测 Mod 也可以不建 service，全部逻辑收在 `lifecycle` 内：

```ts
import type { IEventService, ILifecycleDef, IMod, IModLifecycleService } from "modsys"

class ObserverLifecycle implements IModLifecycleService {
  private readonly offs: Array<() => void> = []

  constructor(eventService: IEventService) {
    this.offs.push(
      eventService.on("sys:ready", () => console.log("[observer] all mods ready")),
      eventService.on("sys:error", (payload) => {
        // fail-fast：errors 至多一条；aborted 为被中止跳过、未尝试加载的 mod 名
        for (const e of payload.errors) {
          console.error(`mod "${e.modName}" failed:`, e.error)
        }
        if (payload.aborted?.length) {
          console.warn("skipped by fail-fast:", payload.aborted)
        }
      }),
    )
  }

  /** 注销全部 listener，避免本 Mod 卸载 / 失败后残留 */
  onModUnloading(): void {
    this.offAll()
  }

  onModError(): void {
    this.offAll()
  }

  private offAll(): void {
    this.offs.splice(0).forEach((off) => off())
  }
}

const observerLifecycle: ILifecycleDef<{ eventService: IEventService }> = {
  dependencies: ["mod:runtime.eventService"],
  service: ({ eventService }) => new ObserverLifecycle(eventService),
}

/** 纯观测 Mod：无 serviceDefs，逻辑全在 lifecycle 内 */
export const observerMod: IMod = {
  name: "observer",
  serviceDefs: [],
  lifecycle: observerLifecycle,
}
```

要点：

- 不创建任何 service、不占接口标签；注册发生在加载早期 ③′（早于本 Mod 的服务实例化，更早于后续 Mod），满足「排在最前」的要求；
- 过程事件如需转发，与 service 版一样在构造器里逐个 `eventService.on(...)` 即可；
- `lifecycle.dependencies` 只能引用**其他 Mod**的服务，引用内置 runtime 正好合法；
- 除 `onModError` 外，生命周期方法抛错会使该 Mod 失败——监听注册本身出错即 observer 失败，与服务构造器抛错等价；
- 需要把观测结果暴露给宿主 / 其他 Mod（如暴露可注入的 Promise、被别的服务依赖）时，仍应选用上面的 service 版本。

## 运行时加载 / 卸载：`ISysService`

取得方式：在任意服务的构造器 / 工厂里注入 `'mod:runtime.sysService'`。

```ts
export interface ISysService {
  loadMods(mods: IMod[], opts?: ILoadModsOptions): Promise<void>
  unloadMods(mods: IMod[]): Promise<void>
  registerLifecycleObserveDef(def: ILifecycleObserveDef): () => void  // 见《生命周期与事件》
}
```

### `loadMods`

- 动态加载一批 Mod；**禁止在 service 实例化期间调用**，请在事件回调中使用。
- 全部成功时 resolve；存在失败时 reject，reject 值为 `SysErrorPayload`（与 `sys:error` 同款：`{ errors, aborted?, timestamp }`）。使用 Promise 需 `await` + `try/catch`。
- 默认**允许结果中存在 Pending**（依赖暂未满足、稍后自动激活）并 resolve；传 `{ strict: true }` 则残留 Pending 视为失败，与 `runSys` 对齐。
- 重复调用的状态语义：对已处 `Loaded` / `Loading` / `Unloading` 的 Mod 再次 load **幂等**（不产生状态迁移与重复事件）；仅 `Error` / `Pending` / `Unloaded` 会真正进入加载。

```ts
class BootstrapService {
  constructor(private readonly sys: ISysService, private readonly event: IEventService) {
    this.event.once("sys:ready", () => {
      // listener 中调用 loadMods 会作为新任务排队执行，安全
      void this.sys.loadMods([lazyMod]).catch((payload) => {
        console.error("lazy load failed:", payload.errors)
      })
    })
  }
}
```

### `unloadMods`

- 动态卸载一批 Mod；语义与 `loadMods` 对称（fail-fast，全部成功 resolve，否则 reject `SysErrorPayload`，其中 `errors` 为该批卸载失败的条目、`aborted` 为因此未尝试卸载的 mod 名）。
- **卸载 `runtime` 属非法请求，按失败处理。**
- 多 Mod 卸载按传入顺序处理，调用方需自行保证顺序（建议先卸依赖方）。
- 卸载具有**级联性**：所有直接 / 间接依赖被卸 Mod 的服务转 `Pending`，详见[动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md)。

### `ILoadModsOptions`

```ts
export interface ILoadModsOptions {
  /** 默认 false：允许残留 Pending 并 resolve；true：残留 Pending 即 reject */
  strict?: boolean
  /** 系统级输入（可选）：未提供的项沿用 store 中最近一次生效值 */
  sys?: ISysOptions
}
```

## 失败之后怎么办

| Mod 状态 | 含义 | 恢复方式 |
| --- | --- | --- |
| `Error` | 加载 / 卸载失败收尾 | 重新 `loadMods` 即可（接口标签已释放，可重试） |
| `Pending` | 依赖未满足，等待自动激活 | 依赖方上线后 settle 扫描自动重建；也可显式 `loadMods` 触发 |
| `Unloaded` | 被 fail-fast 中止，未尝试加载 | `loadMods` 补载 |

典型恢复流程（在观测到 `sys:error` 的 listener 中）：

```ts
event.on("sys:error", async ({ errors, aborted }) => {
  const retry = [...errors.map((e) => e.mod), .../* Unloaded 的需另行持有定义 */]
  if (retry.length) {
    await sys.loadMods(retry) // 排队执行的新任务，不与当前批次冲突
  }
})
```

## 串行执行模型（重要心智模型）

- `loadMods` / `unloadMods` 互斥且**完全串行**：按调用顺序排队，前一次彻底结束（含所有 `await` 工厂）后才执行下一次。
- 因此**不存在并发窗口**：工厂 `await` 返回时，不会有针对该 Mod 的并发 load / unload 改变其状态。
- 事件 listener 中调用 `loadMods` / `unloadMods` 会作为**新任务排队**，不会重入——这就是「启动后在 `sys:ready` 里继续加载」安全的原因。

## 下一步

- 想在加载 / 卸载时做资源初始化与清理 → [生命周期与事件](./04-lifecycle-and-events.zh.md)
- 理解 Pending、级联下线与替换 → [动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md)
