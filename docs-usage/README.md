# modsys Usage Documentation

> 中文版本：[modsys 使用文档](./README.zh.md)

modsys is a **modular + dependency injection** framework: every feature of an application is composed of individual **Mods**, and the system's own capabilities (`ISysService` / `IEventService`) are also provided as services by the built-in `runtime` Mod. Load whichever Mod you need; to replace something, unload it and swap in a declarative implementation.

This directory is for users and covers "how to use it"; mechanisms and design trade-offs live in the [design documentation](../docs-design/readme.md) (Chinese).

## Reading Order

| # | Document | Contents |
| --- | --- | --- |
| 1 | [Quick Start](./01-quick-start.md) | installation, minimal runnable example, core concepts at a glance |
| 2 | [Defining Mods and Services](./02-defining-mods-and-services.md) | `IMod` / `IServiceDef`, the three dependency reference forms, visibility, function-shaped services, naming and file organization |
| 3 | [Starting Up and Observing Success/Failure](./03-startup-and-observing-outcomes.md) | `runSys`, the terminal-state event contract, observation Mods, `loadMods` / `unloadMods` |
| 4 | [Lifecycle and Events](./04-lifecycle-and-events.md) | `lifecycle` hooks, lifecycle observation, `IEventService` and the event contract table, custom events |
| 5 | [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md) | `Pending` semantics, cascading offline, state machine, explicit unload-then-load replacement |
| 6 | [Advanced Proxies](./06-advanced-proxies.md) | the `proxies` family: `wrap` (method-level aspect) and `replace` (resolution-layer replacement) |
| 7 | [Configuration](./07-configuration.md) | injecting the `env` / `args` objects and the recommended ConfigService pattern |
| 8 | [Best Practices and FAQ](./08-best-practices-and-faq.md) | code style, common pitfalls, FAQ |

**Suggested path**: read 1 through 3 in order to get productive in everyday development; consult 4–7 as needed; skim 8 before writing real code.

## Understand modsys in One Minute

```ts
import { runSys } from "modsys"
import type { IMod, IServiceDef, ISysService, IEventService } from "modsys"

class LoggerService {
  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    const { sysService, eventService } = options
    eventService.once("sys:ready", () => {
      console.log("all mods ready")
      sysService.loadMods([/* Mods to load later, on demand */])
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

runSys([loggerMod]) // runtime is auto-loaded first by the framework; returns void; success/failure is observed via events
```

Three core mental models:

- **Everything is a Mod**: functionality is assembled unit-by-unit as Mods; the system's capabilities (load/unload, event bus) are also two services of the built-in `runtime` Mod, obtained via dependency injection.
- **Dependency injection**: Mods never import each other's implementations directly; instead they declare references (interface / cross-mod / within-mod) in `dependencies`, and the container assembles and injects them.
- **Success/failure via events**: `runSys` returns `void`; batch-wide success/failure is learned through the `sys:ready` / `sys:error` events; listening to events requires an already-loaded Mod that injects `IEventService`.

## Requirements

- Node.js >= 26 (runtime detection also adapts to Deno / Bun; see [Configuration](./07-configuration.md))
- TypeScript >= 5.6 (only when types are needed on the host side)
- ESM (`"type": "module"`)
