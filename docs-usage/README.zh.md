# modsys 使用文档

> English version: [modsys Usage Documentation](./README.md)

modsys 是一个**模块化 + 依赖注入**框架：应用的所有功能都由一个个 **Mod** 组成，系统自身能力（`ISysService` / `IEventService`）也由内置 `runtime` Mod 以服务形式提供。需要什么功能就加载什么 Mod，需要替换就卸载后换一个声明式实现。

本目录面向使用者，只讲「怎么用」；机制原理与设计取舍见 [设计文档](../docs-design/readme.md)。

## 阅读顺序

| # | 文档 | 内容 |
| --- | --- | --- |
| 1 | [快速开始](./01-quick-start.zh.md) | 安装、最小可运行示例、核心概念速览 |
| 2 | [定义 Mod 与服务](./02-defining-mods-and-services.zh.md) | `IMod` / `IServiceDef`、三种依赖引用、可见性、函数形态服务、命名与文件组织 |
| 3 | [启动与感知成败](./03-startup-and-observing-outcomes.zh.md) | `runSys`、终态事件契约、观测 Mod、`loadMods` / `unloadMods` |
| 4 | [生命周期与事件](./04-lifecycle-and-events.zh.md) | `lifecycle` 钩子、生命周期观察、`IEventService` 与事件契约表、自定义事件 |
| 5 | [动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md) | `Pending` 语义、级联下线、状态机、显式「先卸后载」替换 |
| 6 | [代理进阶](./06-advanced-proxies.zh.md) | `proxies` 家族：`wrap`（方法级切面）与 `replace`（解析层替换） |
| 7 | [配置](./07-configuration.zh.md) | `env` / `args` 双对象注入与 ConfigService 推荐模式 |
| 8 | [最佳实践与 FAQ](./08-best-practices-and-faq.zh.md) | 代码风格、常见坑、常见问题 |

**建议路径**：从第 1 篇顺序读到第 3 篇即可上手日常开发；第 4~7 篇按需要查阅；第 8 篇在写真实代码前扫一遍。

## 一分钟了解 modsys

```ts
import { runSys } from "modsys"
import type { IMod, IServiceDef, ISysService, IEventService } from "modsys"

class LoggerService {
  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    const { sysService, eventService } = options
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

runSys([loggerMod]) // runtime 由框架自动前置加载；返回 void，成败经事件感知
```

三条核心心智模型：

- **一切皆 Mod**：功能以 Mod 为单位装配；系统能力（加载 / 卸载、事件总线）也是内置 `runtime` Mod 提供的两个服务，经依赖注入取得。
- **依赖注入**：Mod 之间不直接 import 彼此的实现，而是在 `dependencies` 中声明引用（接口 / 跨 Mod / Mod 内），由容器组装注入。
- **事件感知成败**：`runSys` 返回 `void`，整批成败通过 `sys:ready` / `sys:error` 事件获知；要监听事件必须有已加载的 Mod 注入 `IEventService`。

## 环境要求

- Node.js >= 26（也适配 Deno / Bun 的运行环境探测，见[配置](./07-configuration.zh.md)）
- TypeScript >= 5.6（仅在宿主侧需要类型时）
- ESM（`"type": "module"`）
