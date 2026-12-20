# Dynamic Loading, Unloading, and Replacement

> 中文版本：[动态加载、卸载与替换](./05-dynamic-loading-unloading-and-replacement.zh.md)

## State Machine

Each Mod (more precisely, its set of services) follows a fixed state machine:

```
Unloaded → Loading → Loaded
Loading fails → Error ; Error → Loading (can load again)
Loaded → Unloading → Unloaded
Loaded → Pending (its dependency was unloaded / cascaded offline; stops supplying)
Pending → Loading (auto-reactivated once the dependency is satisfied; instances rebuilt)
```

Mod-level status aggregates service status and proxy status, with priority `Error > Pending > Loading / Unloading > Loaded > Unloaded`.

`ModStatus` enum values: `unloaded` / `pending` / `loading` / `loaded` / `error` / `unloading`.

## Pending: Normal Waiting, Not Failure

Common reasons to enter `Pending`:

- the target Mod isn't loaded yet (cross-batch dependency);
- a dependency was unloaded / cascaded offline;
- deferred binding (e.g. a wrap proxy's target isn't online).

Behavioral notes:

- On entry, broadcast `mod:pending` once, with `missing` listing the missing items;
- **no lifecycle methods fire and no interface tag is occupied**;
- every settle scan after a load/unload completes automatically checks and activates those whose dependencies are now satisfied — replaying the full loading sequence (including `mod:loading` → `service:loaded` → `onModLoaded` → `mod:loaded`);
- on activation, **old instances are destroyed first and rebuilt**, not reused from what Pending retained.

**Terminal-state differences**:

| Entry point | Outcome of residual Pending |
| --- | --- |
| `runSys` | aggregated as `sys:error` (promises all Loaded); that entry's error message is `remains pending (missing: ...)`, not counted as fail-fast abort (no `aborted`) |
| `loadMods()` | resolves by default; rejects with `SysErrorPayload` when `{ strict: true }` |

## Cascading Offline: the knock-on effects of unloading

When a Mod is unloaded, **all services that directly or indirectly depend on it (the dependency closure) go `Pending`**:

```
auth Mod provides the token service (serviceInterfaceTag: 'ITokenService')
order Mod's OrderService declares dependencies: ["token=interface:ITokenService"]

On unloadMods([authMod]):
  scan dependency edges backward from auth's services (interface reference reverse lookup) → hit OrderService
    → OrderService goes Pending → order Mod aggregates to Pending
  auth instance destroyed, tags released; order's services keep instances but stop supplying
Then load a new auth implementation → the settle scan activates OrderService (destroy old instances first, rebuild via the full loading sequence)
```

> Note: a dependency must be declared in `dependencies` to be found by the scan; references obtained through **out-of-graph channels** such as setters / globals / event closures are not in the closure.

Reference convention during Pending: the container **does not clear** field references already injected into callers; it only guarantees no new references are handed out; calls through stale references to a Pending service are neither intercepted nor guaranteed (the downstream may already be destroyed). When strong consistency is needed, avoid long-term caching of service instances — resolve again when used.

## Explicit Replacement: "Unload First, Then Load"

Apart from the built-in `runtime`, any loaded Mod can be unloaded. Replacement = **an explicit serial two-step**:

```ts
const sys: ISysService = /* obtained via injection */

// IMod is pure data: service-level replacement means "copy the definition + swap serviceImpl"
const orderModV2: IMod = {
  ...orderMod,
  serviceDefs: orderMod.serviceDefs.map((sd) =>
    sd.serviceTag === "order" ? { ...sd, serviceImpl: PatchedOrderService } : sd
  ),
}

await sys.unloadMods([orderMod])   // dependents go Pending (window)
await sys.loadMods([orderModV2])   // dependents auto-activated via settle
```

Characteristics and costs:

- There's a **Pending window** for dependents in between, and the event stream is the full unload + load sequence;
- The reverse order (load first, unload later) triggers an **interface conflict error** — expected behavior, since interface tags are unique among currently live instances;
- For replaceable Mods, export a definition constant or a factory `createXxxMod(): IMod` for easy recomposition.

> If you need **in-place implementation swap** (no Pending window, already-injected references take effect immediately), use the `replace` mode of `proxies` — see [Advanced Proxies](./06-advanced-proxies.md).

## Serial Execution and Concurrent Calls

- `loadMods` / `unloadMods` are mutually exclusive and **fully serialized**, queued in call order; the next runs only after the previous fully ends (including factory `await`s and all event dispatch).
- While a Mod is `Loading` / `Unloading`, a second load/unload can't run in parallel thanks to the queue (there's no "error" branch).
- **Repeated calls are idempotent**: calling `loadMods` again on a Mod in `Loaded` / `Loading` / `Unloading` causes no state transition or duplicate events; only `Error` / `Pending` / `Unloaded` actually enter loading.
- Before an unload flow finishes, Pending bindings related to that Mod are neither scanned nor restored (avoiding "resurrection").

## Failure Rollback

- **Load failure**: from the failure point → roll back this Mod's registered services (destroy, release tags, broadcast `service:unloaded` once each) → `onModError` → go `Error` → broadcast `mod:error`. A "half Mod" is not allowed to remain.
- **Unload failure**: roll back this attempt's completed actions (including inverse operations of the cascade Pending — restore dependents per original bindings) → `onModError` → go `Error` → `mod:error`; if restoration fails, the involved Mods go `Error` and are counted into `errors`.
- **settle auto-activation failure**: attributed to the activated party (goes `Error`, emits `mod:error`); in the `loadMods` scenario it isn't counted into the current call's result (the batch still resolves if it succeeded), in the `runSys` scenario it's counted and ends as `sys:error`.

## Attribution of Validation Failures

Failures in the dependency-resolution phase (visibility / interface conflict / cycle detection) are always attributed to the **Mod that initiated the reference** (not the referenced party); when the referenced target isn't loaded yet, the dependent goes Pending first and judgment happens once the target loads.

## Next Steps

- Extension techniques without touching the target Mod's source → [Advanced Proxies](./06-advanced-proxies.md)
- Checklist before writing real code → [Best Practices and FAQ](./08-best-practices-and-faq.md)
