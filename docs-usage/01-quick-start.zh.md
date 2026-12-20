# 快速开始

> English version: [Quick Start](./01-quick-start.md)

## 安装

```bash
npm install modsys
```

要求 Node.js >= 26、ESM 项目（`"type": "module"`）。在 monorepo 内开发时，先 `npm run build` 构建包，再从 `"modsys"` 导入。

## 30 秒跑通第一个例子

下面是一个完整可运行的最小示例：定义一个 Logger 服务，组装成 Mod，然后用 `runSys` 启动。

```ts
// main.ts
import { runSys } from "modsys"
import type { IEventService, IMod, IServiceDef, ISysService } from "modsys"

// 1) 服务实现：依赖经构造器 options 注入，字段名 = dependencies 中的别名
class LoggerService {
  private readonly event: IEventService

  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    this.event = options.eventService
    // ✅ 事件回调中调用 loadMods 是安全的（会作为新任务排队）
    this.event.once("sys:ready", () => {
      console.log("[logger] all mods ready")
    })
  }

  log(message: string): void {
    console.log(`[logger] ${message}`)
  }
}

// 2) 服务定义：声明实现与依赖
const loggerServiceDef: IServiceDef<
  LoggerService,
  { sysService: ISysService; eventService: IEventService }
> = {
  serviceTag: "logger",
  serviceInterfaceTag: "ILoggerService", // 声明接口契约，别的 Mod 可经接口引用注入
  serviceImpl: LoggerService,
  dependencies: ["mod:runtime.sysService", "mod:runtime.eventService"],
}

// 3) 组装 Mod
export const loggerMod: IMod = {
  name: "logger",
  serviceDefs: [loggerServiceDef],
}

// 4) 启动：runtime 由框架自动前置加载，无需传入；返回 void，成败经事件感知
runSys([loggerMod])
```

运行后控制台输出 `[logger] all mods ready`。注意：**成败对宿主不静默**——如果你删掉 Logger 里的事件监听，整批加载无论成败都不会有任何提示（见[启动与感知成败](./03-startup-and-observing-outcomes.zh.md)的「观测前提」）。

## 核心概念速览

| 概念 | 一句话解释 |
| --- | --- |
| **Mod** | 功能的装配单位，`IMod` 是纯数据：名字 + 若干服务定义（+ 可选生命周期 / 代理） |
| **服务（service）** | Mod 对内对外的能力单元，由类或工厂函数实现，经依赖注入组合 |
| **依赖注入（DI）** | 在 `dependencies` 里用字符串声明依赖（`'logger'` / `'token=mod:auth.token'` / `'t=interface:ITokenService'`），容器组装成强类型 `options` 注入构造器 |
| **runtime Mod** | 内置保留 Mod，自动最先加载、不可卸载，提供 `ISysService`（运行时加载 / 卸载）与 `IEventService`（事件总线） |
| **终态事件** | `runSys` 一批必然 emit `sys:ready`（全部成功）或 `sys:error`（存在失败）之一，恰好一次 |
| **Pending** | 依赖暂未满足时的正常等待状态，依赖被满足后自动激活，**不算失败** |
| **proxies** | 可选扩展：不改目标 Mod 源码的前提下扩展其方法行为（`wrap`）或原位替换其实现（`replace`） |
| **env / args** | 可选配置：运行时环境快照与 per-Mod 入参，经 `sys:env` / `sys:args` 注入 |

## 一个更贴近真实业务的例子

两个 Mod 通过**接口引用**解耦：`auth` 提供 `ITokenService`，`order` 只面向接口编程，不知道也不关心谁在提供。

```ts
import { runSys } from "modsys"
import type { IEventService, IMod, IServiceDef } from "modsys"

// ---- auth Mod：提供 token 服务 ----
interface ITokenService {
  sign(payload: unknown): string
}

class TokenService implements ITokenService {
  sign(payload: unknown): string {
    return `token(${JSON.stringify(payload)})`
  }
}

const tokenServiceDef: IServiceDef<TokenService> = {
  serviceTag: "token",
  serviceInterfaceTag: "ITokenService",
  serviceImpl: TokenService,
}

export const authMod: IMod = {
  name: "auth",
  serviceDefs: [tokenServiceDef],
}

// ---- order Mod：经接口引用消费 token ----
interface IOrderService {
  create(payload: unknown): string
}

class OrderService {
  constructor(private readonly token: ITokenService) {}
  create(payload: unknown): string {
    return `order:${this.token.sign(payload)}`
  }
}

const orderServiceDef: IServiceDef<OrderService, { token: ITokenService }> = {
  serviceTag: "order",
  serviceInterfaceTag: "IOrderService",
  serviceImpl: OrderService,
  dependencies: ["token=interface:ITokenService"], // 必须带别名
}

export const orderMod: IMod = {
  name: "order",
  serviceDefs: [orderServiceDef],
}

// ---- 启动 ----
runSys([authMod, orderMod])
```

之后替换 `auth` 的实现只需「先卸后载」，`order` 侧代码零改动：

```ts
// 在已加载 Mod 的事件回调里（示例，省略取得 ISysService 的样板）
await sys.unloadMods([authMod])   // order 的 token 依赖转 Pending（等待窗口）
await sys.loadMods([authModV2])   // settle 扫描自动激活 order
```

> 依赖引用的三种形式、可见性规则、函数形态服务等细节见 [定义 Mod 与服务](./02-defining-mods-and-services.zh.md)；动态加载 / 卸载的完整语义见 [动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md)。

## 下一步

- 想让服务在加载 / 卸载时执行资源初始化与清理 → [生命周期与事件](./04-lifecycle-and-events.zh.md)
- 想在不改目标 Mod 的前提下加日志 / 缓存 → [代理进阶 · wrap](./06-advanced-proxies.zh.md)
- 想无窗口期地热替换某个实现 → [代理进阶 · replace](./06-advanced-proxies.zh.md)
- 需要注入运行环境或部署参数 → [配置](./07-configuration.zh.md)
