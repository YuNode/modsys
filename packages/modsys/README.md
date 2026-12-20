# modsys

> 中文版本：[modsys](./README.zh.md)

A modular + dependency injection framework (TypeScript / ESM / Node.js >= 26).

Every capability of the application is composed of individual **Mods** — no exceptions. The system's own capabilities (`ISysService` for dynamic load/unload, `IEventService` event bus) are likewise provided as services by the built-in `runtime` Mod. Load whichever Mod you need; to replace something, unload it and swap in a declarative implementation.

## Features

- **Everything is a Mod**: `IMod` is pure data (name + service definitions + optional lifecycle / proxies) — serializable, reusable, and testable.
- **Dependency injection**: declare interface / cross-mod / within-mod references in `dependencies`, and the container assembles strongly typed `options` injected into constructors or factories; interface tags, visibility, and conflict pre-checks are supported.
- **Dynamic load / unload**: `runSys` bootstrap batch plus runtime `loadMods` / `unloadMods`; fully serialized, fail-fast, rollback on partial success, cascading `Pending`, and automatic activation.
- **Success/failure observed via events**: a terminal-state contract of `sys:ready` / `sys:error` (mutually exclusive, exactly once); progress events are dispatched before the terminal state; awaiting-style `emit` makes listener completion visible to the container.
- **Lifecycle extensions**: `IMod.lifecycle` hooks plus the optional `registerLifecycleObserveDef` for read-only observation.
- **Optional proxies**: the `proxies` family — `wrap` (method-level aspect) and `replace` (in-place replacement at the resolution layer).
- **Config injection**: `env` / `args` are injected via the `sys:` namespace; they don't enter events and can't be intercepted.
- **Zero runtime dependencies**: only type-side dependence on TypeScript; the output is pure ESM.

## Installation

```bash
npm install modsys
```

Requires an ESM project (`"type": "module"`), Node.js >= 26, and TypeScript >= 5.6 (type-side only).

## Quick Start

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

Note: the entry layer doesn't hold the event bus. Batch-wide success/failure is learned through the `sys:ready` / `sys:error` events, which requires at least one already-loaded Mod to inject `IEventService` and listen (a dedicated observation Mod placed first is recommended).

## Public API

The package entry point is a deliberately narrow contract:

- The only value export is `runSys(mods: IMod[], opts?: ISysOptions): void`;
- everything else is type-only: `IMod` / `IServiceDef` / `ILifecycleDef` / `IModLifecycleService` / `IEventService` / `ModEventMap` / `ISysService` / `IProxyDef` / `ModStatus`, etc. (hover in your IDE to see the full doc comments).

Core mental models:

1. **Everything is a Mod**: functionality is assembled unit-by-unit as Mods; the system's capabilities are also two services of the built-in `runtime` Mod, obtained via dependency injection.
2. **Dependency injection**: Mods never import each other's implementations directly; dependencies are assembled and injected by the container.
3. **Success/failure via events**: `runSys` returns `void`; batch-wide success/failure is expressed through `sys:ready` / `sys:error`.

## Documentation

The source repository provides fuller documentation (currently in Chinese):

- `docs-usage/`: usage docs (quick start, defining Mods and services, startup & success/failure observation, lifecycle & events, dynamic load/unload/replacement, advanced proxies, configuration, best practices & FAQ);
- `docs-design/`: design docs (interface design, implementation design, test design).

## License

MIT
