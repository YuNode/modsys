# Best Practices and FAQ

> 中文版本：[最佳实践与 FAQ](./08-best-practices-and-faq.zh.md)

## Code Style Checklist

- `serviceImpl` uses **named classes / named factory functions**, never anonymous inline implementations;
- `IMod` / `IServiceDef` are **one field per line**; don't cram the whole structure into a single literal;
- each service definition in `serviceDefs` is first declared as a **named constant** and then referenced in the array; no inline object literals;
- callback logic is extracted into **named methods**; avoid piling all behavior into inline arrow functions;
- dependencies are injected in the constructor and saved as fields, not resolved ad hoc at use time;
- service implementation and service definition live in the **same file** (e.g. `logger.service.ts`); the Mod only aggregates;
- async initialization goes in an `async` factory; don't "placeholder first, patch later";
- Mods expected to be replaced export a definition constant or a factory `createXxxMod(): IMod`;
- configuration is injected via `sys:env` / `sys:args`, and a ConfigService inside the Mod converges the composition logic.

Core principle: **expansion over inlining** — make the Mod structure readable, reusable, testable, and traceable to a specific declaration when things go wrong.

## Common Pitfalls

### 1. Calling loadMods / unloadMods during instantiation

❌ Calling directly in a constructor / factory (reentrancy corrupts the state machine):

```ts
class Bad {
  constructor(options: { sysService: ISysService }) {
    options.sysService.loadMods([modC])   // forbidden!
  }
}
```

✅ Event-driven subsequent loading (calls in listeners are queued as new tasks, safe):

```ts
class Good {
  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    options.eventService.once("sys:ready", () => {
      void options.sysService.loadMods([modC])
    })
  }
}
```

### 2. No observation Mod, so success/failure is silent

`runSys` returns `void` and doesn't throw to the caller. Either some loaded Mod injects `IEventService` to listen for `sys:ready` / `sys:error` (service constructor / factory, or `IMod.lifecycle` factory), or batch-wide success/failure is completely invisible to the host. Also, the observation Mod must come **before** any Mod that might fail (fail-fast stops it first). See the standard observation Mod in [Starting Up and Observing Success/Failure](./03-startup-and-observing-outcomes.md).

### 3. Calling stale references to Pending services

Cascading Pending doesn't clear already-injected field references; the container only guarantees no new references are handed out. Calls through stale references to Pending services are neither intercepted nor result-guaranteed. When strong consistency is needed, don't long-term cache service instances — resolve again when used.

### 4. Interface tag conflicts

`serviceInterfaceTag` is unique among currently live instances; conflict pre-check precedes instantiation and fails immediately. Replacing an interface's implementation must be serial (unload first, then load) or use a replace proxy for in-place swapping; the reverse order (load first, unload later) triggering a conflict error is expected.

### 5. Trying to unload runtime

`runtime` carries `ISysService` / `IEventService` and can't be unloaded; unload requests against it are treated as failures.

### 6. Multiple aspects are order-sensitive

wrap's before/after = each aspect Mod's **load order**, and within one aspect the `proxies` declaration order; there's no explicit `order/priority` today. Order-sensitive scenarios like auth and caching are covered by load-order conventions.

### 7. Swallowing errors in lifecycle methods other than `onModError`

Throws from `onModLoading` / `onModLoaded` / `onModUnloading` / `onModUnloaded` are always treated as the Mod failing. Wanting "successful load even when initialization fails" is an anti-pattern — it makes "loaded successfully" untrustworthy.

### 8. Out-of-graph references break cascading scans

Only dependencies declared in `dependencies` are found by cascading scans. References obtained through setters / global variables / event closures aren't in the dependency closure; unload of the depended-on party won't be noticed.

## FAQ

**Q: Why doesn't `runSys` return a Promise?**
A: By design, the entry layer doesn't hold the event bus; success/failure is always expressed via events. When you need to wait for the batch to end, have the observation Mod resolve a Promise in the terminal-event listeners (terminal events use awaiting emit, so listener completion is visible to the host).

**Q: What happens if I call `unloadMods` without awaiting `loadMods`?**
A: They're fully serialized and queued in call order; the second call runs after the first fully ends, so no extra synchronization is needed. But don't rely on the illusion of "taking effect immediately" — logically it's still the next task.

**Q: Can I pass multiple unrelated Mods in one `loadMods` call?**
A: Yes. Within the batch, processing follows dependency topology; fail-fast only aborts un-attempted ones on the **first failure of this batch**; independent Mods don't affect each other.

**Q: When should I use `strict: true`?**
A: When you want "no dangling dependencies allowed" (e.g. a deploy script requiring everything ready); allowing Pending by default supports staged loading / dynamic activation.

**Q: Can `Pending` persist forever?**
A: It only lingers if the dependency is never satisfied. Still Pending at the end of `runSys` is aggregated as `sys:error` (with the missing list); `loadMods` resolves by default and rejects with `strict: true`. When the dependency comes online later, the settle scan auto-activates them.

**Q: Can wrap and replace act on the same service simultaneously?**
A: Yes, and they're orthogonal: replace decides "who it is" (resolution-layer implementation swap), wrap decides "how it's called" (call-chain wrapping). wrap doesn't need rebinding when replace swaps the implementation.

**Q: Can a service be a function?**
A: Yes. `IService = object`; a function shape is produced by having the factory return it, and DI usage is identical; but generator / async-generator shapes can't be intercepted by wrap.

**Q: Are `env` and `args` merged?**
A: No. They're injected independently and never merged; composition priority is left to the consumer (recommended: encapsulate a ConfigService inside the Mod — args are explicit intent and win, env is environmental fact and serves as fallback). For `env`, probed-environment keys override host defaults (deployment authority).

**Q: How do I write custom events?**
A: Extend `ModEventMap` via declaration merging (see [Lifecycle and Events](./04-lifecycle-and-events.md)); don't widen to `string` / `any` at call sites.

**Q: Where else can I look besides this document?**
A: Mechanisms and design trade-offs are in the [design documentation](../docs-design/readme.md) (Chinese); the package's type definitions (`packages/modsys/src/types.ts`) are the single source of truth for the contract — hover in your IDE to see full doc comments.

## Troubleshooting Cheat Sheet

| Symptom | Check first |
| --- | --- |
| Batch "fails silently" | Is there an observation Mod, placed before the failing one? |
| Load-time error points at some Mod | Are `dependencies` prefix / alias / visibility correct? Any interface tag conflict? |
| Mod stuck in Pending | Listen to `mod:pending` and inspect `missing`; confirm the dependency is loaded |
| Behavior unchanged after replacement | Did the replace aspect actually load successfully? Watch the `proxy:bound` event |
| Dependents misbehave after unload | A Pending window for dependents is expected; check when references are called |

> General debugging tip: forward and print all `mod:*` / `service:*` / `proxy:*` events from the observation Mod — it's the fastest way to understand loading timing.
