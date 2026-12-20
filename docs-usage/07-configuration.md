# Configuration: env and args

> 中文版本：[配置：env 与 args](./07-configuration.zh.md)

Besides services, the host can provide two kinds of **runtime context values** at the loading entry. Neither is a **service**: no instance registration, no events, no interception, no participation in Mod status aggregation, and no independent lifecycle. `IMod` stays pure — configuration doesn't enter `IMod` and is passed entirely through the loading entry.

| Reference | Injected object | Scope | Type |
| --- | --- | --- | --- |
| `sys:env` | runtime environment snapshot (probed environment + host global defaults; probe wins) | globally shared | `Record<string, string>` |
| `sys:args` | this Mod's explicit inputs (raw literals) | per-Mod private | `Record<string, unknown>` |

## Injection Syntax

```ts
dependencies: [
  "env=sys:env",     // runtime environment snapshot (global)
  "cfg=sys:args",    // this Mod's explicit inputs (raw values, not merged with the environment)
]
```

- The alias **may be omitted**, defaulting to the target name (`sys:env` → field `env`, `sys:args` → field `args`); an explicit alias like `cfg=sys:args` also works.
- `sys:` is the system namespace prefix; only `env` / `args` are valid targets; unknown targets (wrong casing, etc.) are **load-time errors**.
- Both are considered "locally satisfied" and **never missing** — they can't cause Pending.
- Unrelated to the built-in `runtime` Mod: to inject system services use `'mod:runtime.sysService'` / `'mod:runtime.eventService'`.

## Passing Through the Entry: `ISysOptions`

```ts
export interface ISysOptions {
  /** host-wide defaults (string layer); when merged with the probed environment, same-name keys take the probed value */
  env?: Record<string, string>
  /** per-Mod explicit inputs (any literals); matched by Mod name */
  modArgs?: Record<string, Record<string, unknown>>
}
```

```ts
runSys([orderMod], {
  env: { ORDER_TIMEOUT: "3000" },                              // host-wide default (overridable by the probed environment)
  modArgs: { order: { apiUrl: "http://localhost:8080", timeout: 1000 } },
})

// the dynamic entry supports it too (omitted items reuse the latest effective values):
await sys.loadMods([orderModV2], { sys: { modArgs: { order: { apiUrl: "https://staging.example.com" } } } })
```

Rules:

- **Probed environment**: `globalThis.process?.env` (Node) → `globalThis.Deno?.env.toObject()` (Deno) → `globalThis.Bun?.env` (Bun) → empty object (browser); read-only; merge order `{ ...opts.env, ...probeEnv }`, i.e. **deployment environment wins**.
- **No type coercion**: `env` is always strings; `args` keeps literal types (numbers / booleans / objects as-is). Composition and conversion are the consumer's job.
- **Finalization timing**: both objects are assembled into a one-shot read-only snapshot during that Mod's loading; already-loaded instances are unaffected by later entry changes.
- **Rebuild**: Pending activation and reload-after-unload re-run loading, reassembling from the Mod's stored `sysOpts`; explicit entry input overrides; omission reuses the old value.
- **Changing config**: pass it with the new batch's entry during "unload first, then load"; mutating an already-loaded instance isn't supported.

## Recommended Pattern: Encapsulate a ConfigService Inside the Mod

Converge composition logic in one place; business services depend only on it, never touching env / args directly:

```ts
import type { IMod, IServiceDef } from "modsys"

interface OrderConfig {
  apiUrl: string
  timeout: number
}

// Convention (handed to consumers): args are explicit intent and win; env is environmental fact and serves as fallback
class OrderConfigService {
  constructor(private readonly env: Record<string, string>, private readonly cfg: OrderConfig) {}

  get apiUrl(): string {
    return this.cfg.apiUrl ?? this.env.ORDER_API_URL!
  }
  get timeout(): number {
    return this.cfg.timeout ?? Number(this.env.ORDER_TIMEOUT ?? 3000)
  }
}

const orderConfigDef: IServiceDef<OrderConfigService, { env: Record<string, string>; cfg: OrderConfig }> = {
  serviceTag: "orderConfig",
  serviceImpl: OrderConfigService,
  dependencies: ["env=sys:env", "cfg=sys:args"],
}

// business services depend only on orderConfig inside the Mod
const orderServiceDef: IServiceDef<OrderService, { config: OrderConfigService }> = {
  serviceTag: "order",
  serviceImpl: OrderService,
  dependencies: ["config"],           // plain within-Mod reference
}

export const orderMod: IMod = {
  name: "order",
  serviceDefs: [orderConfigDef, orderServiceDef],
}
```

## Cross-Environment Testing

Configuration doesn't enter `IMod`; each environment just swaps `opts` — no need to copy Mod definitions:

```ts
runSys([orderMod], { modArgs: { order: { apiUrl: "http://test.local", timeout: 100 } } })
```

## Quick Reference: Relationship to Other References

| Reference | Target | Consequence if missing |
| --- | --- | --- |
| `'<tag>'` (within Mod) | a service in this Mod's `serviceDefs` | topological order guarantees sequencing; never missing |
| `'mod:a.b'` | a service of the target Mod (subject to visibility) | Pending if not loaded |
| `'x=interface:IX'` | the live implementation of the interface | Pending when no provider |
| `'env=sys:env'` | global environment snapshot (assembled by the container) | never missing |
| `'cfg=sys:args'` | this Mod's explicit inputs (assembled by the container) | never missing |
