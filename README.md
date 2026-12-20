# modsys

> 中文版本：[modsys](./README.zh.md)

A modular + dependency injection framework (TypeScript / ESM / Node.js >= 26).

Every capability of the application is composed of individual **Mods** — no exceptions. The system's own capabilities (`ISysService` for dynamic load/unload, `IEventService` event bus) are likewise provided as services by the built-in `runtime` Mod. Load whichever Mod you need; to replace something, unload it and swap in a declarative implementation.

## Features

- **Everything is a Mod**: functionality is assembled unit-by-unit as Mods; `IMod` is pure data (name + service definitions + optional lifecycle / proxies) — serializable, reusable, and testable.
- **Dependency injection**: Mods never import each other's implementations directly. They declare three kinds of references in `dependencies` (interface / cross-mod / within-mod), and the container assembles strongly typed `options` injected into constructors or factories; interface tags, visibility, and conflict pre-checks are supported.
- **Dynamic load / unload**: `runSys` bootstrap batch plus runtime `loadMods` / `unloadMods`; fully serialized, fail-fast, rollback on partial success, cascading `Pending`, and automatic activation.
- **Success/failure observed via events**: a terminal-state contract of `sys:ready` / `sys:error` (mutually exclusive, exactly once); all `mod:*` / `service:*` / `proxy:*` progress events are dispatched before the terminal state; awaiting-style `emit` makes listener completion visible to the container.
- **Lifecycle extensions**: `IMod.lifecycle` hooks plus the optional `registerLifecycleObserveDef` for read-only observation of others' lifecycles.
- **Optional proxies**: the `proxies` family — `wrap` (method-level aspect) and `replace` (in-place replacement at the resolution layer).
- **Config injection**: the `env` / `args` objects are injected via the `sys:` namespace; they don't enter events and can't be intercepted.
- **Zero runtime dependencies**: only `devDependencies` (TypeScript / @types/node); the output is pure ESM.

## Quick Start

```bash
npm install modsys
```

Requires an ESM project (`"type": "module"`) and Node.js >= 26.

```ts
import { runSys } from "modsys"
import type { IEventService, IMod, IServiceDef, ISysService } from "modsys"

class LoggerService {
  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    const { sysService, eventService } = options
    // ✅ Calling loadMods inside an event callback is safe (queued as a new task)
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

// runtime is auto-loaded first by the framework — no need to pass it; returns void; success/failure is observed via events
runSys([loggerMod])
```

Note: the entry layer doesn't hold the event bus. Batch-wide success/failure is learned through the `sys:ready` / `sys:error` events, which requires at least one already-loaded Mod to inject `IEventService` and listen (a dedicated observation Mod placed first is recommended). A complete example is in [Quick Start](./docs-usage/01-quick-start.md).

## Documentation

**Usage documentation** (for users, read in order):

- [Usage Docs Overview](./docs-usage/README.md)
- [01 Quick Start](./docs-usage/01-quick-start.md) · [02 Defining Mods and Services](./docs-usage/02-defining-mods-and-services.md) · [03 Starting Up and Observing Success/Failure](./docs-usage/03-startup-and-observing-outcomes.md) · [04 Lifecycle and Events](./docs-usage/04-lifecycle-and-events.md)
- [05 Dynamic Loading, Unloading, and Replacement](./docs-usage/05-dynamic-loading-unloading-and-replacement.md) · [06 Advanced Proxies](./docs-usage/06-advanced-proxies.md) · [07 Configuration](./docs-usage/07-configuration.md) · [08 Best Practices and FAQ](./docs-usage/08-best-practices-and-faq.md)

**Design documentation** (mechanisms and trade-offs, in Chinese):

- [Design Overview](./docs-design/readme.md)
- [Interface Design](./docs-design/接口设计/README.md) (external interfaces, usage details, wrap / replace proxies, configuration)
- [Implementation Design](./docs-design/实现设计/README.md) (module breakdown, state & shared timing engine)
- [Test Design](./docs-design/测试设计/README.md)

## Development

Requirements: Node.js >= 26, npm >= 9, TypeScript >= 5.6 (type-side only). The repo is an npm workspaces single-package setup; the published package is [`packages/modsys`](./packages/modsys).

```bash
npm install          # install dependencies
npm run build        # build all workspaces (tsc)
npm run typecheck    # in-package: type-check sources + tests
npm test             # in-package: compile tests and run node:test
npm run lint         # reserved
```

## License

MIT (see [`packages/modsys/package.json`](./packages/modsys/package.json)).
