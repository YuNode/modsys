# Starting Up and Observing Success/Failure

> 中文版本：[启动与感知成败](./03-startup-and-observing-outcomes.zh.md)

## `runSys`: The Bootstrap Entry Point

```ts
runSys(mods: IMod[], opts?: ISysOptions): void
```

- The framework **automatically preloads the built-in `runtime` Mod** (providing `ISysService` / `IEventService`); callers should not and need not pass it; passing a Mod named `runtime` is an immediate error.
- **Returns `void`**: success/failure of the batch is not expressed via the return value — it is always observed through **events**.
- The second parameter `opts` holds optional system-level inputs (`env` / `modArgs`); see [Configuration](./07-configuration.md).

### Terminal-State Contract (Mutually Exclusive, Exactly Once)

Provided the runtime preload succeeds, every `runSys` batch:

- all loads complete → emit **`sys:ready`**;
- any failure in the batch → emit **`sys:error`** (aggregate event).

Exactly one of the two always happens; all `mod:*` / `service:*` / `proxy:*` progress events are **fully dispatched before** the terminal event.

### Loading Strategy: Fail-Fast

The batch **stops at the first failure**:

- The failed Mod enters `Error`;
- Mods after it that were never attempted stay `Unloaded` and broadcast nothing (their names are listed in `aborted`);
- Finally aggregated as `sys:error`, where `errors` has at most one entry, plus `aborted`.

Services of the failed Mod that had already been instantiated are rolled back (cleaned up in destruction order, releasing interface tags).

> runtime's factory must be synchronous (built-in, no I/O); its failure throws directly and is not part of the `sys:error` system.

## Observation Prerequisite: You Need a Mod Listening for You

**The entry layer doesn't hold `IEventService`, so it can't listen to those events directly.** To perceive batch-wide success/failure:

1. At least one already-loaded Mod must inject `IEventService` and listen (carrier: a service constructor / factory, or an `IMod.lifecycle` factory — see "A lighter approach" below) — otherwise success/failure is completely silent to the host;
2. The observation Mod must come **before** any Mod that might fail, otherwise fail-fast stops it before it can register listeners.

### Standard Approach: An Observation Mod (service version)

Use the following pattern as the project's "infrastructure Mod", placed first in the batch. All event handling lives in the Mod's own service; nothing depends on externally passed callbacks:

```ts
import type { IEventService, IMod, IServiceDef } from "modsys"

/** Progress event list: forward & print everything during debugging; trim as needed */
const PROCESS_EVENTS = [
  "mod:pending", "mod:loading", "mod:loaded", "mod:error",
  "mod:unloading", "mod:unloaded", "service:loaded", "service:unloaded",
  "proxy:bound", "proxy:unbound",
] as const

class ObserverService {
  constructor(options: { eventService: IEventService }) {
    const { eventService } = options

    eventService.on("sys:ready", () => {
      console.log("[observer] all mods ready")
    })

    eventService.on("sys:error", (payload) => {
      // fail-fast: at most one entry in errors; aborted lists mod names skipped by fail-fast, never attempted
      for (const e of payload.errors) {
        console.error(`mod "${e.modName}" failed:`, e.error)
      }
      if (payload.aborted?.length) {
        console.warn("skipped by fail-fast:", payload.aborted)
      }
    })

    for (const name of PROCESS_EVENTS) {
      eventService.on(name, (payload) => console.debug(`[observer] ${name}`, payload))
    }
  }
}

const observerServiceDef: IServiceDef<ObserverService, { eventService: IEventService }> = {
  serviceTag: "observer",
  serviceImpl: ObserverService,
  dependencies: ["mod:runtime.eventService"],
}

/** Infrastructure Mod: observes batch-wide success/failure; placed first in the batch at startup */
export const observerMod: IMod = {
  name: "observer",
  serviceDefs: [observerServiceDef],
}
```

> When you need recovery in `sys:error` (re-running `loadMods`), add `'mod:runtime.sysService'` to `dependencies`; note it can only be called inside event callbacks, never in the constructor.

Placed first at startup:

```ts
runSys([observerMod, authMod, orderMod])
```

When the host side needs to wait for the batch to end (e.g. CLI teardown, test assertions), the observation Mod can export a module-level Promise that resolves/rejects in the `sys:ready` / `sys:error` listeners — both terminal events use **awaiting emit**, so listener completion is awaited, making "batch fully finished" visible to the host.

### A Lighter Approach: Carrying Listeners via `IMod.lifecycle`

`sys:ready` / `sys:error` are **system-level terminal events**: they belong to no Mod's own lifecycle hooks (`onModLoaded` etc. only concern their own Mod) and aren't covered by `registerLifecycleObserveDef` (which only observes `mod:*` per-Mod timings) — so they must be subscribed on the event bus directly. A pure observation Mod can skip creating a service entirely and keep all logic inside `lifecycle`:

```ts
import type { IEventService, ILifecycleDef, IMod, IModLifecycleService } from "modsys"

class ObserverLifecycle implements IModLifecycleService {
  private readonly offs: Array<() => void> = []

  constructor(eventService: IEventService) {
    this.offs.push(
      eventService.on("sys:ready", () => console.log("[observer] all mods ready")),
      eventService.on("sys:error", (payload) => {
        // fail-fast: at most one entry in errors; aborted lists mod names skipped by fail-fast, never attempted
        for (const e of payload.errors) {
          console.error(`mod "${e.modName}" failed:`, e.error)
        }
        if (payload.aborted?.length) {
          console.warn("skipped by fail-fast:", payload.aborted)
        }
      }),
    )
  }

  /** Deregister all listeners to avoid leftovers when this Mod unloads / fails */
  onModUnloading(): void {
    this.offAll()
  }

  onModError(): void {
    this.offAll()
  }

  private offAll(): void {
    this.offs.splice(0).forEach((off) => off())
  }
}

const observerLifecycle: ILifecycleDef<{ eventService: IEventService }> = {
  dependencies: ["mod:runtime.eventService"],
  service: ({ eventService }) => new ObserverLifecycle(eventService),
}

/** Pure observation Mod: no serviceDefs, all logic inside lifecycle */
export const observerMod: IMod = {
  name: "observer",
  serviceDefs: [],
  lifecycle: observerLifecycle,
}
```

Key points:

- Creates no service and occupies no interface tag; registration happens early in loading ③′ (before this Mod's services are instantiated, and even earlier than subsequent Mods), satisfying the "first" requirement;
- For forwarding progress events, just `eventService.on(...)` one by one in the constructor, same as the service version;
- `lifecycle.dependencies` may only reference services of **other Mods**; referencing the built-in runtime is perfectly legal;
- Except for `onModError`, throwing from a lifecycle method fails the Mod — an error in listener registration fails the observer, equivalent to a service constructor throwing;
- When you need to expose observation results to the host / other Mods (e.g. an injectable Promise, or being depended on by other services), still choose the service version above.

## Runtime Load / Unload: `ISysService`

How to obtain it: inject `'mod:runtime.sysService'` in any service's constructor / factory.

```ts
export interface ISysService {
  loadMods(mods: IMod[], opts?: ILoadModsOptions): Promise<void>
  unloadMods(mods: IMod[]): Promise<void>
  registerLifecycleObserveDef(def: ILifecycleObserveDef): () => void  // see "Lifecycle and Events"
}
```

### `loadMods`

- Dynamically loads a batch of Mods; **calling it during service instantiation is forbidden** — use it in event callbacks.
- Resolves when everything succeeds; rejects on failure with a `SysErrorPayload` (same shape as `sys:error`: `{ errors, aborted?, timestamp }`). With Promises you need `await` + `try/catch`.
- By default, **residual `Pending` in the result is allowed** (dependency not yet satisfied, activated later) and resolves; passing `{ strict: true }` treats residual Pending as failure, aligned with `runSys`.
- Idempotency for repeated calls: loading again a Mod already in `Loaded` / `Loading` / `Unloading` is **idempotent** (no state transition, no duplicate events); only `Error` / `Pending` / `Unloaded` actually enter loading.

```ts
class BootstrapService {
  constructor(private readonly sys: ISysService, private readonly event: IEventService) {
    this.event.once("sys:ready", () => {
      // calling loadMods inside a listener is queued as a new task — safe
      void this.sys.loadMods([lazyMod]).catch((payload) => {
        console.error("lazy load failed:", payload.errors)
      })
    })
  }
}
```

### `unloadMods`

- Dynamically unloads a batch of Mods; semantics mirror `loadMods` (fail-fast; resolves when all succeed; otherwise rejects with `SysErrorPayload`, whose `errors` are entries that failed to unload and `aborted` lists mod names skipped as a result).
- **Unloading `runtime` is an illegal request and is treated as a failure.**
- Multi-Mod unload processes in the given order; the caller must ensure ordering (recommend unloading dependents first).
- Unloading is **cascading**: all services directly/indirectly depending on the unloaded Mod go `Pending` — details in [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md).

### `ILoadModsOptions`

```ts
export interface ILoadModsOptions {
  /** default false: allow residual Pending and resolve; true: residual Pending rejects */
  strict?: boolean
  /** system-level inputs (optional): omitted items reuse the latest effective values in the store */
  sys?: ISysOptions
}
```

## What to Do After a Failure

| Mod status | Meaning | Recovery |
| --- | --- | --- |
| `Error` | A load/unload failure was cleaned up | just `loadMods` again (interface tags already released; retryable) |
| `Pending` | Dependency unsatisfied, waiting for auto-activation | the settle scan rebuilds automatically once the dependency comes online; an explicit `loadMods` also triggers it |
| `Unloaded` | Aborted by fail-fast, never attempted | load it with `loadMods` |

Typical recovery flow (inside the listener that observed `sys:error`):

```ts
event.on("sys:error", async ({ errors, aborted }) => {
  const retry = [...errors.map((e) => e.mod), .../* Unloaded ones need their definitions held elsewhere */]
  if (retry.length) {
    await sys.loadMods(retry) // a queued new task, doesn't conflict with the current batch
  }
})
```

## Serial Execution Model (an important mental model)

- `loadMods` / `unloadMods` are mutually exclusive and **fully serialized**: queued in call order; the next one runs only after the previous one fully ends (including all `await` factories).
- So there is **no concurrency window**: when a factory's `await` returns, no concurrent load/unload for that Mod can change its state.
- Calls to `loadMods` / `unloadMods` inside event listeners are **queued as new tasks** and never reenter — this is why "keep loading inside `sys:ready` after startup" is safe.

## Next Steps

- Want resource init/cleanup on load/unload → [Lifecycle and Events](./04-lifecycle-and-events.md)
- Understanding Pending, cascading offline, and replacement → [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md)
