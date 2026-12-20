# Quick Start

> 中文版本：[快速开始](./01-quick-start.zh.md)

## Installation

```bash
npm install modsys
```

Requires Node.js >= 26 and an ESM project (`"type": "module"`). When developing inside the monorepo, run `npm run build` first, then import from `"modsys"`.

## Get Your First Example Running in 30 Seconds

Below is a complete, runnable minimal example: define a Logger service, assemble it into a Mod, and start it with `runSys`.

```ts
// main.ts
import { runSys } from "modsys"
import type { IEventService, IMod, IServiceDef, ISysService } from "modsys"

// 1) Service implementation: dependencies are injected via constructor options; field name = alias in dependencies
class LoggerService {
  private readonly event: IEventService

  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    this.event = options.eventService
    // ✅ Calling loadMods inside an event callback is safe (queued as a new task)
    this.event.once("sys:ready", () => {
      console.log("[logger] all mods ready")
    })
  }

  log(message: string): void {
    console.log(`[logger] ${message}`)
  }
}

// 2) Service definition: declare the implementation and its dependencies
const loggerServiceDef: IServiceDef<
  LoggerService,
  { sysService: ISysService; eventService: IEventService }
> = {
  serviceTag: "logger",
  serviceInterfaceTag: "ILoggerService", // declares the interface contract; other Mods can inject it via the interface reference
  serviceImpl: LoggerService,
  dependencies: ["mod:runtime.sysService", "mod:runtime.eventService"],
}

// 3) Assemble the Mod
export const loggerMod: IMod = {
  name: "logger",
  serviceDefs: [loggerServiceDef],
}

// 4) Start: runtime is auto-loaded first by the framework, no need to pass it; returns void; success/failure is observed via events
runSys([loggerMod])
```

After running, the console prints `[logger] all mods ready`. Note: **failure is not silent to the host** — if you remove the event listener in Logger, the whole batch produces no feedback regardless of success or failure (see "Observation Prerequisites" in [Starting Up and Observing Success/Failure](./03-startup-and-observing-outcomes.md)).

## Core Concepts at a Glance

| Concept | One-line explanation |
| --- | --- |
| **Mod** | The unit of functional assembly. `IMod` is pure data: a name + several service definitions (+ optional lifecycle / proxies) |
| **Service** | A Mod's unit of capability, inward and outward; implemented by a class or factory function, composed via dependency injection |
| **Dependency injection (DI)** | Declare dependencies as strings in `dependencies` (`'logger'` / `'token=mod:auth.token'` / `'t=interface:ITokenService'`); the container assembles them into strongly typed `options` injected into the constructor |
| **runtime Mod** | Built-in reserved Mod, always loaded first and unloadable; provides `ISysService` (runtime load / unload) and `IEventService` (event bus) |
| **Terminal-state events** | Each `runSys` batch emits exactly one of `sys:ready` (all succeeded) or `sys:error` (some failed) |
| **Pending** | The normal waiting state when a dependency is not yet satisfied; activates automatically once satisfied — **not a failure** |
| **proxies** | Optional extension: extend method behavior (`wrap`) or replace the implementation in place (`replace`) without changing the target Mod's source |
| **env / args** | Optional configuration: a runtime environment snapshot and per-Mod inputs, injected via `sys:env` / `sys:args` |

## An Example Closer to Real Business

Two Mods are decoupled through an **interface reference**: `auth` provides `ITokenService`, while `order` programs only against the interface — it neither knows nor cares who provides it.

```ts
import { runSys } from "modsys"
import type { IEventService, IMod, IServiceDef } from "modsys"

// ---- auth Mod: provides the token service ----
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

// ---- order Mod: consumes the token via an interface reference ----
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
  dependencies: ["token=interface:ITokenService"], // alias required
}

export const orderMod: IMod = {
  name: "order",
  serviceDefs: [orderServiceDef],
}

// ---- Start ----
runSys([authMod, orderMod])
```

Replacing the `auth` implementation afterwards is just "unload first, then load", with zero changes on the `order` side:

```ts
// Inside an event callback of a loaded Mod (example; boilerplate for obtaining ISysService omitted)
await sys.unloadMods([authMod])   // order's token dependency goes Pending (waiting window)
await sys.loadMods([authModV2])   // the settle scan auto-activates order
```

> Details on the three forms of dependency references, visibility rules, function-shaped services, etc. are in [Defining Mods and Services](./02-defining-mods-and-services.md); full semantics of dynamic load / unload are in [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md).

## Next Steps

- Want services to initialize and clean up resources on load / unload → [Lifecycle and Events](./04-lifecycle-and-events.md)
- Want to add logging / caching without touching the target Mod → [Advanced Proxies · wrap](./06-advanced-proxies.md)
- Want windowless hot replacement of an implementation → [Advanced Proxies · replace](./06-advanced-proxies.md)
- Need to inject runtime environment or deployment parameters → [Configuration](./07-configuration.md)
