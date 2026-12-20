# Advanced Proxies: wrap and replace

> 中文版本：[代理进阶：wrap 与 replace](./06-advanced-proxies.zh.md)

`IMod.proxies` offers two extension techniques that **don't modify the target Mod's source**; they're declared on an aspect Mod, and enabling/disabling is just `loadMods([aspect])` / `unloadMods([aspect])`.

| | wrap (method-level aspect) | replace (implementation-level replacement) |
| --- | --- | --- |
| Essence | wraps behavior around calls to the target's **methods** | replaces the **result of dependency resolution** (consumers receive the proxy instance) |
| Injection identity | unchanged | becomes the proxy instance (tag / contract unchanged) |
| Granularity | single / multiple methods (or all methods) | the entire service instance |
| Stacking | multiple aspects nest (onion chain) | multiple declarations nest (outermost loaded last) |
| Window | none (stack push/pop takes effect immediately) | none (switches behind a stable proxy, effective immediately) |
| Cost | only write the difference logic | write a complete implementation |
| Typical uses | logging / caching / transactions / rewriting args & returns / short-circuiting | in-place implementation swap, hot replacement |

Orthogonal relationship: **replace decides "who it is", wrap decides "how it's called"**. Both can act on the same target simultaneously.

Shared conventions:

- `target` accepts only two explicit forms: `'interface:IOrderService'` or `'mod:order.order'`; **bare tags are rejected** (no locating ability); invalid format is a load-time error.
- The aspect itself may declare `dependencies`, with semantics identical to services (the same DI).
- Proxies don't register `serviceInterfaceTag`, don't change registry tag attribution, and emit no `service:*` events.
- Binding failures (format / method validation / factory throw / dependency resolution failure) are always attributed to the **declaring Mod** and follow the existing failure path (unbind what was bound this time → `onModError` → go `Error` → `mod:error`).

---

## wrap: method-level aspect

```ts
type IProxyDef =
  | {
      mode?: 'wrap'            // may be omitted; defaults to wrap
      target: string           // 'interface:IXxx' or 'mod:<mod>.<tag>'
      method?: string          // omitted = intercept all methods of the service
      dependencies?: DependencyDesc[]
      handler: ProxyHandlerFactory<TTarget, Opts>
    }
  | { /* the replace branch; see below */ }
```

Middleware shape: `handler` is a **factory**; at binding time options are assembled from `dependencies` and the factory is invoked once (may `await`), producing the middleware that actually executes:

```ts
export interface ProxyContext<TTarget extends object = IService> {
  modName: string        // name of the Mod owning the target
  serviceTag: string     // identifier of the target service
  method: string         // name of the called method
  args: unknown[]        // arguments of this call (read-only semantics; rewrite via next(args))
  target: TTarget        // the target's physical instance; do not cache (the target may be replaced)
  timestamp: number
}

export type ProxyHandler<TTarget extends object = IService> = (
  ctx: ProxyContext<TTarget>,
  next: (args?: unknown[]) => Promise<unknown>, // await next() continues the chain; next(args) rewrites the arguments
) => Promise<unknown>
```

### Semantics

- **Onion model**: multiple aspects on the same method nest in **activation order**, earliest-activated outermost; code before `await next()` runs in forward order, after it in reverse; within one aspect, in `proxies` declaration order.
- **Modify arguments**: `await next(newArgs)`; omitting the argument keeps the current args.
- **Short-circuit**: returning without calling `next` means neither the target method nor inner aspects execute.
- **Override return**: `return` any value to overwrite the result.
- **Error propagation**: propagates backward along the chain; any link can `try/catch` to rewrite or swallow; unhandled, it throws to the caller. Aspect exceptions **don't affect the container's outcome**.
- **Execution-order convention**: before/after = each aspect Mod's **load order**; there's no explicit `order/priority` today; order-sensitive scenarios (e.g. auth must sit outside cache) are covered by load-order conventions.

### Example: add caching to `create`

```ts
import type { IMod, IProxyDef } from "modsys"

const cacheProxy: IProxyDef = {
  mode: "wrap",                          // may be omitted
  target: "interface:IOrderService",
  method: "create",
  dependencies: ["logger=interface:ILoggerService"],
  handler: ({ logger }) => async (ctx, next) => {
    const key = JSON.stringify(ctx.args)
    logger.log(`order.create cache key: ${key}`)
    const hit = cache.get(key)
    if (hit) return hit                  // short-circuit: don't call the original method
    const result = await next()
    cache.set(key, result)
    return result                        // pass through the return value
  },
}

/** Pure aspect Mod: declares proxies only, has no services of its own */
export const orderCacheAspect: IMod = {
  name: "order-cache-aspect",
  serviceDefs: [],
  proxies: [cacheProxy],
}

runSys([orderMod, orderCacheAspect])
// disable: await sys.unloadMods([orderCacheAspect]) (already-injected references stop passing through this interceptor immediately)
```

### Binding / Waiting / Rebinding timings

- **Binding**: located after `onModLoaded` on the loading side, before `mod:loaded` — by the time outsiders observe `mod:loaded`, the aspect's effects are fully active.
- **Waiting**: enters waiting when the target isn't loaded or the aspect's `dependencies` aren't satisfied (aligned with Pending philosophy, **not a failure**); the settle scan after each load/unload checks incidentally, binding and broadcasting `proxy:bound` once conditions are met.
- **Rebinding**: when the target is unloaded its interception stack becomes invalid; after the target reloads, surviving aspects rebind to the new instance (re-emitting `proxy:bound`), reusing already-instantiated handlers.
- **Stack pop takes effect immediately**: all aspects share one stable Proxy; after an aspect unloads, already-injected references **immediately** stop passing through it — no Proxy swap and no dependent Pending needed.

### Special case of function-shaped services

- When `method` is omitted: for function-shaped services what's intercepted is **the call itself** (`ctx.method` is an empty string); for object-shaped services, all methods are intercepted.
- When `method` is specified: always handled as property interception.
- generator / async-generator shaped function services can't be intercepted.

---

## replace: resolution-layer replacement

```ts
{
  mode: 'replace'
  target: string            // 'interface:IXxx' or 'mod:<mod>.<tag>'
  dependencies?: DependencyDesc[]   // dependencies of the proxy implementation itself (injected into serviceImpl)
  serviceImpl: IServiceImpl<TTarget> // class or factory (may be async); its return value is the replacement implementation
}
```

### Semantics

- **Registry tag attribution untouched**: the original service loads as usual and participates in settle normally; only the **DI resolution layer** rewrites the result. Consumers hold the same stable proxy (shared object with wrap), so **already-injected and subsequently-resolved references are treated equally — the very next call goes to the new implementation**, identity stable.
- **Nesting**: multiple replaces on the same target nest in the declaring Mods' **activation order**, latest-loaded outermost.
- **Fallback**: when the declarer unloads it's removed from the declaration table and the proxy falls back to raw, **effective immediately**; the proxy is a full implementation and doesn't go invalid when the target goes offline.
- **Waiting**: when the target isn't loaded, enters waiting, bound as settle proceeds (only takes effect when `proxy:bound`).
- `serviceImpl` should implement the target's interface contract, but there's no compile-time cross-validation (same tier as `DependencyDesc`).

### Example: windowless hot replacement

```ts
import type { IMod, IService, IProxyDef } from "modsys"

class ReplacedEcho implements IService {
  constructor(private readonly prefix = "R") {}
  hello(name: string): string {
    return `${this.prefix}:${name}`   // `this` binds to the current implementation
  }
}

const replaceProxy: IProxyDef = {
  mode: "replace",
  target: "interface:IEchoService",
  serviceImpl: () => new ReplacedEcho(),
}

export const echoReplaceAspect: IMod = {
  name: "echo-replace-aspect",
  serviceDefs: [],
  proxies: [replaceProxy],
}

// bring the replacement online (consumers notice nothing; the next call goes to the new implementation):
await sys.loadMods([echoReplaceAspect])
// take it offline, falling back to the original implementation:
await sys.unloadMods([echoReplaceAspect])
```

> **Authorization warning**: global replace affects all consumers pointing at that target. The framework adds no extra authorization layer; the trust boundary is "the host decides which Mods to load". Same tier as the existing DI visibility model: it doesn't defend against malicious / careless Mods that already have load rights.

---

## Events: `proxy:*`

Both events have identical fields: `{ modName, target, mode, method, timestamp }`.

- `mode: 'wrap'` with `method: null` → all-methods mode;
- `replace`'s `method` is always `null`;
- `proxy:bound`: bound successfully (including settle auto-binding); `proxy:unbound`: declarer unloaded / wrap target went offline (replace doesn't go invalid when the target goes offline).

Per-call interception processes don't enter the event bus; to observe inside an aspect, record in the handler yourself.

## How to Choose

| Need | Choice |
| --- | --- |
| Add logging / caching / transactions / validation without changing the target implementation | **wrap** |
| Need short-circuiting or rewriting args/returns of a few methods | **wrap** |
| Swap the entire implementation in place, no Pending window | **replace** |
| Want a replacement with full lifecycle events + a dependent Pending window | explicit "unload first, then load" (see [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md)) |
| Just a service-level definition swap | copy the `IMod` definition, swap `serviceImpl`, unload first then load (no proxies needed) |

## Known Limitations

- Chained calls where the target method does `return this` get the physical instance, so subsequent calls bypass interception (the cost of the receiver rule);
- After the target is replaced, wrap still acts on the **current implementation** (no rebinding needed);
- Proxy forwarding has runtime overhead; use cautiously on extremely hot paths;
- The wrap handler factory has no explicit `dispose` contract; to clean up resources, borrow the aspect Mod's `onModUnloaded`.
