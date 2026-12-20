# Defining Mods and Services

> 中文版本：[定义 Mod 与服务](./02-defining-mods-and-services.zh.md)

## `IMod`: Mod Definition

```ts
export interface IMod {
  name: string                     // Mod name, globally unique; 'runtime' is a built-in reserved name
  serviceDefs: IServiceDef[]       // list of service definitions (may be empty for a pure-aspect Mod)
  lifecycle?: ILifecycleDef       // optional: Mod-level lifecycle hooks (see "Lifecycle and Events")
  proxies?: IProxyDef[]            // optional: wrap / replace proxies (see "Advanced Proxies")
  metadata?: Record<string, any>   // reserved metadata; the framework doesn't interpret it, hosts/tools may read it
}
```

`IMod` is **pure data** with no behavioral methods. Dynamic replacement means "copy the definition, swap the target field" (e.g. `serviceImpl`), then go through the normal load/unload flow.

## `IServiceDef`: Service Definition

```ts
export interface IServiceDef<S extends IService = IService, Opts = any> {
  serviceTag: ServiceTag                  // service identifier, unique within the Mod
  serviceImpl: IServiceImpl<S, Opts>      // class constructor or factory function (may be async)
  dependencies?: DependencyDesc[]         // dependency declarations (string form; see below)
  serviceInterfaceTag?: InterfaceTag      // interface contract tag (leading I); implies public
  serviceScope?: 'private' | 'public'     // visibility; defaults to private
}
```

The two generic parameters are compile-time annotations for the host: `S` is the instance type and `Opts` is the shape of the injected options. They only affect type inference; there is no runtime validation; **consistency between aliases and `Opts` field names is the developer's responsibility** — mistakes surface at load time.

### Two Forms of Service Implementation

**Class form**: the container `new`s the constructor and passes the assembled `options`.

```ts
class OrderService {
  constructor(options: { token: ITokenService; config: OrderConfigService }) { ... }
}
```

**Factory form**: `async` allowed; put async initialization like DB connections or remote config reads right in.

```ts
const dbServiceDef: IServiceDef<DbService> = {
  serviceTag: "db",
  serviceImpl: async () => {
    const conn = await connect("postgres://...")
    return new DbService(conn)
  },
}
```

**Function-shaped services**: the service instance itself can be a function (`IService = object`, and functions satisfy it too). Just have the factory return it; DI usage is identical to the other forms:

```ts
type GreetFn = (name: string) => string

function greet(logger: ILoggerService, name: string): string {
  logger.log(`greet: ${name}`)
  return `hello, ${name}`
}

const greetServiceDef: IServiceDef<GreetFn, { logger: ILoggerService }> = {
  serviceTag: "greet",
  serviceInterfaceTag: "IGreetService",
  serviceImpl: ({ logger }) => (name) => greet(logger, name), // inline factory
  dependencies: ["logger=interface:ILoggerService"],
}
```

> Note: generator / async-generator shaped function services **cannot be intercepted by wrap proxies** (the iteration protocol would break) — outside the MVP boundary.

## Writing Dependency References (`dependencies`)

`DependencyDesc` is a string of the form `<alias>=<ref>`; the alias is optional. Four kinds of references:

| Form | Example | Injected field name | Notes |
| --- | --- | --- | --- |
| Within-Mod reference | `"logger"` | `logger` | bare tag; must not contain `.`; the container instantiates the depended-on party first, guaranteed by topological order |
| Cross-Mod reference | `"mod:runtime.eventService"` | `eventService` | fetches a service from the target Mod; subject to visibility; if the target isn't loaded this Mod goes Pending |
| Cross-Mod reference (aliased) | `"token=mod:auth.token"` | `token` | the alias is the options key |
| Interface reference | `"t=interface:ITokenService"` | `t` | **alias required**; looks up a live implementation in the interface registry; Pending when no provider exists |
| System namespace | `"env=sys:env"` / `"cfg=sys:args"` | `env` / `cfg` | injects runtime context values rather than services; never missing; see [Configuration](./07-configuration.md) |

Key rules:

- When the alias is omitted, the field name is the **last segment's serviceTag of the reference** (for `sys:`, the target name).
- Resolution decides by prefix, in a fixed order: `interface:` → `mod:` → `sys:` → no prefix. Unknown prefixes and unknown `sys:` targets are **load-time errors**.
- For a `mod:` reference, the remainder is split at the first `.` into `modName.serviceTag`; missing either side, or further dots on the serviceTag side, are errors.
- The declaration order in the `dependencies` array does not determine instantiation order (topological order, ties broken by declaration order); it only affects options assembly.

### One Service Using All Three Reference Kinds

```ts
import type { IEventService, IMod, IServiceDef } from "modsys"
import type { ILoggerService, ITokenService } from "./contracts" // service contracts: declared locally or in a shared file

class OrderService {
  constructor(options: {
    logger: ILoggerService   // service of the same Mod
    token: ITokenService     // service of another Mod (auth)
    eventService: IEventService
  }) {}
}

const orderServiceDef: IServiceDef<OrderService, {
  logger: ILoggerService
  token: ITokenService
  eventService: IEventService
}> = {
  serviceTag: "order",
  serviceImpl: OrderService,
  dependencies: [
    "logger",                        // within-Mod reference
    "token=mod:auth.token",          // cross-Mod reference (alias token)
    "mod:runtime.eventService",      // built-in runtime event bus; field name eventService
  ],
}
```

> Common practice: when injecting system services, prefer `'mod:runtime.sysService'` / `'mod:runtime.eventService'` (alias omitted); the field names become `sysService` / `eventService`.

## Visibility and Interface Contracts

- `serviceScope` defaults to `'private'`: can only be referenced within its own Mod.
- `'public'`: can be referenced across Mods (`mod:xxx`) and via interface references.
- Declaring `serviceInterfaceTag` **implies public**; explicitly writing `serviceScope: 'private'` alongside is a conflict and a **load-time error**.
- Interface tags (an `InterfaceTag` starting with `I`) are **unique among currently live instances**:
  - Conflict pre-check happens before instantiation; conflicts fail immediately with no orphan instances;
  - A tag is occupied when its instance is created and released when destroyed; `Pending` / `Error` states don't occupy it;
  - Therefore old and new implementations of the same interface can't coexist — replacement must be serial (unload first, then load, or use a `replace` proxy for in-place swapping).

Error messages include both sides' `modName.serviceTag` for easy locating.

## Constraints and Red Lines

- **Never call `loadMods` / `unloadMods` during service constructor / factory execution** (reentrancy corrupts the state machine). For dynamic loading, do it in event callbacks — calls from listeners are **queued as new tasks**, which is safe.
- `runtime` cannot be unloaded; unload requests against it are treated as failures.
- Circular dependencies (a cycle internal to the batch with no external supply) are treated as ordinary load failures; the error lists the participating mod names.
- Interface references pointing at private services, and cross-mod references pointing at private services, are load-time errors.

## Naming Conventions and File Organization

- Mod `name`: globally unique, semantic; don't use the reserved name `runtime`.
- `serviceTag`: unique within the Mod, semantic.
- `serviceInterfaceTag`: `I` + noun, semantically unique.
- Recommended structure: **service implementation and its service definition in the same file**; the Mod only aggregates:

```
mods/logger/
  logger.service.ts   # export class LoggerService; export const loggerServiceDef
  index.ts            # export const loggerMod: IMod = { name: "logger", serviceDefs: [loggerServiceDef] }
```

- For Mods expected to be replaced, export a definition constant or a factory `createXxxMod(): IMod` for easy recomposition.

### Recommended: named implementation + field-by-field expansion

```ts
export const loggerMod: IMod = {
  name: "logger",
  serviceDefs: [loggerServiceDef],
}
```

### Not recommended: fully inline

```ts
runSys([{
  name: "logger",
  serviceDefs: [{
    serviceTag: "logger",
    serviceImpl: class { /* anonymous inline */ },
  }],
}])
```

Problem: poor readability, hard to reuse and test; when a conflict or exception occurs you can't trace it to a specific declaration. The core principle: **expansion over inlining**.

## Next Steps

- Startup batches, observing success/failure → [Starting Up and Observing Success/Failure](./03-startup-and-observing-outcomes.md)
- Services need initialization/cleanup hooks → [Lifecycle and Events](./04-lifecycle-and-events.md)
