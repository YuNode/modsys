# modsys

> English version: [modsys](./README.md)

模块化 + 依赖注入框架（TypeScript / ESM / Node.js >= 26）。

应用的所有功能都由一个个 **Mod** 组成，没有例外；系统自身能力（`ISysService` 动态加载卸载、`IEventService` 事件总线）也由内置 `runtime` Mod 以服务形式提供。需要什么功能就加载什么 Mod，需要替换就卸载后换一个声明式实现。

## 特性

- **一切皆 Mod**：功能以 Mod 为单位装配；`IMod` 是纯数据（名字 + 服务定义 + 可选生命周期 / 代理），可序列化、可复用、可测试。
- **依赖注入**：Mod 之间不直接 import 彼此实现，在 `dependencies` 中声明三种引用（接口 / 跨 Mod / Mod 内），由容器组装强类型 `options` 注入构造器或工厂；支持接口标签、可见性与冲突预检。
- **动态加载 / 卸载**：`runSys` 引导批次 + 运行时 `loadMods` / `unloadMods`；完全串行、fail-fast、部分成功回滚、级联 `Pending` 与自动激活。
- **事件感知成败**：`sys:ready` / `sys:error` 终态契约（互斥且恰好一次），全部 `mod:*` / `service:*` / `proxy:*` 过程事件先于终态派发完毕；等待型 `emit` 使 listener 完成时机对容器可见。
- **生命周期扩展**：`IMod.lifecycle` 钩子 + 可选的 `registerLifecycleObserveDef` 只读观察他人生命周期。
- **可选代理**：`proxies` 家族——`wrap`（方法级切面）与 `replace`（解析层原位替换实现）。
- **配置注入**：`env` / `args` 双对象经 `sys:` 命名空间注入，不进事件、不可拦截。
- **零运行时依赖**：仅 `devDependencies`（TypeScript / @types/node），产物为纯 ESM。

## 快速开始

```bash
npm install modsys
```

要求 ESM 项目（`"type": "module"`）、Node.js >= 26。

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

注意：入口层不持有事件总线，整批成败通过 `sys:ready` / `sys:error` 事件获知，需要至少一个已加载 Mod 注入 `IEventService` 监听（建议做一个排在最前的观测 Mod）。完整示例见[快速开始](./docs-usage/01-quick-start.zh.md)。

## 文档

**使用文档**（面向使用者，按顺序阅读）：

- [使用文档总览](./docs-usage/README.zh.md)
- [01 快速开始](./docs-usage/01-quick-start.zh.md) · [02 定义 Mod 与服务](./docs-usage/02-defining-mods-and-services.zh.md) · [03 启动与感知成败](./docs-usage/03-startup-and-observing-outcomes.zh.md) · [04 生命周期与事件](./docs-usage/04-lifecycle-and-events.zh.md)
- [05 动态加载、卸载与替换](./docs-usage/05-dynamic-loading-unloading-and-replacement.zh.md) · [06 代理进阶](./docs-usage/06-advanced-proxies.zh.md) · [07 配置](./docs-usage/07-configuration.zh.md) · [08 最佳实践与 FAQ](./docs-usage/08-best-practices-and-faq.zh.md)

**设计文档**（机制原理与取舍）：

- [设计总览](./docs-design/readme.md)
- [接口设计](./docs-design/接口设计/README.md)（外部接口、使用细节、wrap / replace 代理、配置）
- [实现设计](./docs-design/实现设计/README.md)（模块划分、状态与共享时序引擎）
- [测试设计](./docs-design/测试设计/README.md)

## 开发

环境要求：Node.js >= 26、npm >= 9、TypeScript >= 5.6（仅类型侧）。仓库是 npm workspaces 单包形态，发布包为 [`packages/modsys`](./packages/modsys)。

```bash
npm install          # 安装依赖
npm run build        # 构建全部工作区（tsc）
npm run typecheck    # 包内：源码 + 测试源码类型检查
npm test             # 包内：编译测试并运行 node:test
npm run lint         # 预留
```

## License

MIT（见 [`packages/modsys/package.json`](./packages/modsys/package.json)）。
