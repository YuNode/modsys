# Lifecycle and Events

> 中文版本：[生命周期与事件](./04-lifecycle-and-events.zh.md)

modsys offers two sets of "timing" capabilities:

1. **A Mod's own lifecycle hooks** (`IMod.lifecycle`): what to do when I'm loaded / unloaded;
2. **Lifecycle observation** (`ISysService.registerLifecycleObserveDef`): I care about when others are loaded / unloaded.

Both are built on the same event bus; a separate **event system** (`IEventService`) carries business events.

## 1. A Mod's Own Lifecycle: `lifecycle`

```ts
export interface ILifecycleDef<Opts = any> {
  dependencies?: DependencyDesc[]   // may only reference other Mods' services; must not point at this Mod
  service: IModLifecycleFactory<Opts> // called once per load; creates an instance dedicated to this load
}

export interface IModLifecycleService {
  onModLoading?(evt): void | Promise<void>
  onModLoaded?(evt): void | Promise<void>
  onModError?(evt): void | Promise<void>
  onModUnloading?(evt): void | Promise<void>
  onModUnloaded?(evt): void | Promise<void>
}
```

### Characteristics

- `lifecycle` is **independent of `serviceDefs`**: not registered as a regular service, occupies no interface tag, can't be depended on by other services, and doesn't enter the dependency graph.
- Each load creates a **new instance**, discarded on unload / failure.
- Because it's independent of serviceDefs: the instance exists by `onModLoading`; failure rollback only touches serviceDefs services, and the lifecycle instance always stays alive, so **`onModError` is reliably available** (safe to clean up resources here).
- `dependencies` are resolved once early in loading and injected into the `service` factory's options (snapshot semantics); if missing, it counts as this Mod's external dependency missing → `Pending`.

### Throw Semantics (important)

| Method | Consequence of throwing |
| --- | --- |
| `onModLoading` / `onModLoaded` / `onModUnloading` / `onModUnloaded` | **always treated as this Mod failing**, rolled back along the failure path |
| `onModError` | **recorded then ignored** by the container; doesn't change the already-decided outcome |

So: initialization that must be "trusted once successful" goes in `onModLoading` / `onModLoaded`; best-effort cleanup goes in `onModUnloading` / `onModUnloaded` / `onModError` — but don't expect its throw to prevent anything.

### Timing (loading side)

```
① Mod goes Loading
② dependency resolution & validation, options assembly
③ broadcast mod:loading
③′ create lifecycle instance (resolve dependencies → call service factory, may await)
④ trigger onModLoading
⑤ instantiate services one by one (topological order; each registers upon success)
⑦ broadcast service:loaded one by one
⑧ trigger onModLoaded
⑨ Mod goes Loaded, broadcast mod:loaded
⑩ settle scan: activate Pending ones whose dependencies are satisfied
```

The unload side is dual: `mod:unloading` → `onModUnloading` → (destroy) → `onModUnloaded` → `mod:unloaded`.

Mnemonic: **service-level events → Mod-level hook → Mod-level event** (`service:loaded` → `onModLoaded` → `mod:loaded`).

### Example: database connection init and cleanup

```ts
import type { ILifecycleDef, IMod } from "modsys"

class DbLifecycle {
  private conn?: Connection

  async onModLoading(): Promise<void> {
    this.conn = await connect(process.env.DATABASE_URL!)
  }

  async onModUnloaded(): Promise<void> {
    await this.conn?.close()
    this.conn = undefined
  }
}

const dbLifecycle: ILifecycleDef = {
  service: () => new DbLifecycle(),
}

export const dbMod: IMod = {
  name: "db",
  serviceDefs: [/* ... */],
  lifecycle: dbLifecycle,
}
```

> Tip: the runtime-preload scenario requires `lifecycle.service` to be synchronous (built-in Mods do no I/O); user Mod factories may be async.

## 2. Lifecycle Observation (optional): watching others' timings

Third-party Mods can register read-only observations in their own lifecycle service / service factory, observing **other Mods** (including ones not yet online):

```ts
import type { ILifecycleDef, IMod } from "modsys"

const auditLifecycle: ILifecycleDef = {
  dependencies: ["sys=mod:runtime.sysService"],
  service: ({ sys }) => {
    const off = sys.registerLifecycleObserveDef({
      target: "mod:order",                    // exact match 'mod:<name>'; wildcards not supported yet
      events: ["mod:loaded", "mod:unloaded"], // subscribe only to the subset you care about
      handler: () => (evt) => report("order", evt.event),
    })
    return {
      onModUnloading: () => off(),            // explicit deregistration; even without it, auto-deregistered when this Mod unloads
    }
  },
}

export const orderAuditMod: IMod = {
  name: "order-audit",
  serviceDefs: [],                           // pure observer: no services
  lifecycle: auditLifecycle,
}
```

Semantic contract:

- **Effective upon registration, no history replay**: only timings occurring after registration are received; a target already loaded won't be re-emitted; every future reload of the target triggers again.
- **Read-only bypass**: `evt` is a shallow copy of the payload plus a discriminating `event` field; it must not be modified or short-circuited; the observer's behavior doesn't affect the target's outcome.
- **Failure isolation**: errors during registration (format validation / dependency resolution / handler factory) and handler throws at runtime are recorded and ignored — attributed to neither the target Mod nor the registrar's outcome.
- **Attribution and auto-deregistration**: when called during the registrar Mod's service factory / lifecycle factory / lifecycle method / wrap handler factory, it's attributed to that Mod and **auto-deregistered** when that Mod unloads / ends in Error; registrations outside that window (event callbacks, timers) are unattributed and require using the returned deregistration function yourself.
- When `handler` returns a Promise, the bus's awaiting emit waits for it too.

## 3. Event System: `IEventService`

How to obtain it: inject `'mod:runtime.eventService'` in any service.

```ts
export interface IEventService {
  on<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void
  once<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): () => void
  off<K extends keyof ModEventMap>(event: K, listener: (payload: ModEventMap[K]) => void | Promise<void>): void
  emit<K extends keyof ModEventMap>(event: K, payload: ModEventMap[K]): void | Promise<void>
  clear(event?: keyof ModEventMap): void
  listenerCount(event: keyof ModEventMap): number
}
```

Key points:

- **Strongly typed**: the event-name ↔ payload mapping is defined solely by `ModEventMap` — a misspelled event name or a missing/misspelled payload field is a **compile-time** error, and listener payload types are inferred automatically.
- **`emit` is awaiting**: fires all listeners in registration order and awaits all async listeners; completes synchronously returning `void` when there are no async listeners, otherwise returns a `Promise`. Terminal events `sys:ready` / `sys:error` are dispatched this way too.
- **Listener throws don't affect the container**: recorded then ignored, so business listeners can't change a Mod's outcome.
- `on` returns a deregistration function; `once` auto-deregisters after firing once; `clear` removes listeners for one event (or all).

### Event Contract Table (`ModEventMap`)

| Event | Payload | Description |
| --- | --- | --- |
| `mod:pending` | `{ modName, missing: string[], timestamp }` | dependency unsatisfied / cascaded offline; `missing` elements look like `'<modName>.<serviceTag>'` or an interface tag |
| `mod:loading` | `{ modName, mod, timestamp }` | broadcast after passing entry checks, before instantiation starts (dual of `mod:unloading`) |
| `mod:loaded` | `{ mod, instancedServices: Record<string, IInstanceService>, timestamp }` | all services ready |
| `mod:error` | `{ modName, mod, error, timestamp }` | a single Mod failed (notified immediately per item; at most one under fail-fast) |
| `mod:unloading` | `{ modName, mod, timestamp }` | unload announcement (earlier than any instance destruction) |
| `mod:unloaded` | `{ modName, timestamp }` | unload complete (later than all instance destruction) |
| `service:loaded` | `{ modName, serviceTag, service, timestamp }` | a single service instance is ready |
| `service:unloaded` | `{ modName, serviceTag, service, timestamp }` | a single service instance was destroyed |
| `proxy:bound` | `{ modName, target, mode, method, timestamp }` | proxy bound successfully; with `mode='wrap'`, `method=null` means all-methods mode; `replace` is always `null` |
| `proxy:unbound` | `{ modName, target, mode, method, timestamp }` | proxy unbound (declarer unloaded / wrap target went offline) |
| `sys:ready` | `{ timestamp }` | the whole batch succeeded (including runtime) |
| `sys:error` | `{ errors: ModErrorEntry[], aborted?: string[], timestamp }` | the batch had failures; mutually exclusive with `sys:ready`, exactly once |

`IInstanceService = { serviceTag, service }`; `ModErrorEntry = { modName, mod, error }`.

### Custom Events (declaration merging)

Beyond framework events, Mods can define their own event types. **Don't widen event names / payloads to `string` / `any` at call sites** — extend the contract table instead:

```ts
// src/events.d.ts (inside the host project)
declare module "modsys" {
  interface ModEventMap {
    "order:created": { orderId: string; amount: number; timestamp: number }
    "order:cancelled": { orderId: string; reason: string; timestamp: number }
  }
}
```

Then you can send/receive with full typing:

```ts
event.emit("order:created", { orderId: "o-1", amount: 99, timestamp: Date.now() })
event.on("order:created", ({ orderId, amount }) => { /* types inferred automatically */ })
```

> Per-call interception processes (wrap handler execution) do **not** enter the event bus (too high frequency); to observe them inside wrap, record in the handler yourself.

## Next Steps

- Dynamic load, unload, replacement → [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md)
- Extension techniques without touching the target Mod's source → [Advanced Proxies](./06-advanced-proxies.md)
