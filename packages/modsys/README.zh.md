# modsys

> English version: [modsys](./README.md)

模块化 + 依赖注入框架（TypeScript / ESM / Node.js >= 26）。

应用的所有功能都由一个个 **Mod** 组成，没有例外；系统自身能力（`ISysService` 动态加载卸载、`IEventService` 事件总线）也由内置 `runtime` Mod 以服务形式提供。需要什么功能就加载什么 Mod，需要替换就卸载后换一个声明式实现。

## 特性

- **一切皆 Mod**：`IMod` 为纯数据（名字 + 服务定义 + 可选生命周期 / 代理），可序列化、可复用、可测试。
- **依赖注入**：在 `dependencies` 中声明接口 / 跨 Mod / Mod 内三种引用，容器组装强类型 `options` 注入构造器或工厂；支持接口标签、可见性与冲突预检。
- **动态加载 / 卸载**：`runSys` 引导批次 + 运行时 `loadMods` / `unloadMods`；完全串行、fail-fast、部分成功回滚、级联 `Pending` 与自动激活。
- **事件感知成败**：`sys:ready` / `sys:error` 终态契约（互斥且恰好一次），过程事件先于终态派发完毕；等待型 `emit` 让 listener 完成时机对容器可见。
- **生命周期扩展**：`IMod.lifecycle` 钩子 + 可选的 `registerLifecycleObserveDef` 只读观察。
- **可选代理**：`proxies` 家族——`wrap`（方法级切面）与 `replace`（解析层原位替换实现）。
- **配置注入**：`env` / `args` 经 `sys:` 命名空间注入，不进事件、不可拦截。
- **零运行时依赖**：仅类型侧依赖 TypeScript，产物为纯 ESM。

## 安装

```bash
npm install modsys
```

要求 ESM 项目（`"type": "module"`）、Node.js >= 26；TypeScript >= 5.6（仅类型侧需要）。

## 快速开始

```ts
import { runSys } from "modsys"
import type { IEventService, IMod, IServiceDef, ISysService } from "modsys"

class LoggerService {
  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    const { sysService, eventService } = options
    // ✅ 事件回调中调用 loadMods 是安全的（会作为新任务排队）
    eventService.once("sys:ready", () => {
      console.log("all mods ready")
      sysService.loadMods([/* 后续按需加载的 Mod */])
    })
  }
}

const loggerServiceDef: IServiceDef<LoggerService, { sysService: ISysService; eventService: IEventService }> = {
  serviceTag: "logger",
  serviceInterfaceTag: "ILoggerService",
  serviceImpl: LoggerService,
  dependencies: ["mod:runtime.sysService", "mod:runtime.eventService"],
}

export const loggerMod: IMod = {
  name: "logger",
  serviceDefs: [loggerServiceDef],
}

// runtime 由框架自动前置加载，无需传入；返回 void，成败经事件感知
runSys([loggerMod])
```

注意：入口层不持有事件总线，整批成败通过 `sys:ready` / `sys:error` 事件获知，需要至少一个已加载 Mod 注入 `IEventService` 监听（建议做一个排在最前的观测 Mod）。

## 对外 API

包入口为极窄契约：

- 值导出仅 `runSys(mods: IMod[], opts?: ISysOptions): void`；
- 其余全部为 type-only 导出：`IMod` / `IServiceDef` / `ILifecycleDef` / `IModLifecycleService` / `IEventService` / `ModEventMap` / `ISysService` / `IProxyDef` / `ModStatus` 等（IDE 悬停即可查看完整注释）。

核心心智模型：

1. **一切皆 Mod**：功能以 Mod 为单位装配；系统能力也是内置 `runtime` Mod 的两个服务，经依赖注入取得。
2. **依赖注入**：Mod 之间不直接 import 彼此实现，依赖由容器组装注入。
3. **事件感知成败**：`runSys` 返回 `void`，整批成败经 `sys:ready` / `sys:error` 表达。

## 文档

源码仓库提供更完整的文档：

- `docs-usage/`：使用文档（快速开始、定义 Mod 与服务、启动与感知成败、生命周期与事件、动态加载卸载与替换、代理进阶、配置、最佳实践与 FAQ）；
- `docs-design/`：设计文档（接口设计、实现设计、测试设计）。

## License

MIT
