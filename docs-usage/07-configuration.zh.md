# 配置：env 与 args

> English version: [Configuration: env and args](./07-configuration.md)

除服务外，宿主可在加载入口提供两类**运行时上下文值**。二者**不是服务**：不注册实例、不进事件、不可被拦截、不参与 Mod 状态聚合，也没有独立生命周期。`IMod` 保持纯净——配置不进 `IMod`，全部经加载入口传入。

| 引用 | 注入对象 | 作用域 | 类型 |
| --- | --- | --- | --- |
| `sys:env` | 运行时环境快照（探测环境 + 宿主全局默认，探测优先） | 全局共享 | `Record<string, string>` |
| `sys:args` | 本 Mod 的显式入参（原始字面量） | per-Mod 私有 | `Record<string, unknown>` |

## 注入语法

```ts
dependencies: [
  "env=sys:env",     // 运行时环境快照（全局）
  "cfg=sys:args",    // 本 Mod 的显式入参（原始值，未与环境合并）
]
```

- 别名**可省略**，缺省取目标名（`sys:env` → 字段 `env`，`sys:args` → 字段 `args`）；显式别名如 `cfg=sys:args` 亦可。
- `sys:` 为系统命名空间前缀，目标仅允许 `env` / `args`；大小写错误等未知目标在**加载期报错**。
- 二者都视为「本地满足」，**永不缺失**，不会导致 Pending。
- 与内置 `runtime` Mod 无关：系统服务请用 `'mod:runtime.sysService'` / `'mod:runtime.eventService'` 注入。

## 经入口传入：`ISysOptions`

```ts
export interface ISysOptions {
  /** 宿主全局默认（字符串层）；与探测环境合并时同名键以探测环境为准 */
  env?: Record<string, string>
  /** per-Mod 显式入参（任意字面量）；按 Mod name 匹配 */
  modArgs?: Record<string, Record<string, unknown>>
}
```

```ts
runSys([orderMod], {
  env: { ORDER_TIMEOUT: "3000" },                              // 宿主全局默认（可被探测环境覆盖）
  modArgs: { order: { apiUrl: "http://localhost:8080", timeout: 1000 } },
})

// 动态入口同样支持（未提供的项沿用最近一次生效值）：
await sys.loadMods([orderModV2], { sys: { modArgs: { order: { apiUrl: "https://staging.example.com" } } } })
```

规则：

- **探测环境**：`globalThis.process?.env`（Node）→ `globalThis.Deno?.env.toObject()`（Deno）→ `globalThis.Bun?.env`（Bun）→ 空对象（浏览器），只读；合并顺序 `{ ...opts.env, ...probeEnv }`，即**部署环境优先**。
- **不做类型转换**：`env` 恒为字符串；`args` 保持字面量类型（数字 / 布尔 / 对象原样）。组合与转换由消费方负责。
- **定稿时机**：两个对象在该 Mod 的加载期组装为一次性只读快照，已加载实例不受后续入口变化影响。
- **重建**：Pending 激活、卸载后重载都会重走加载，按 Mod 存入 store 的 `sysOpts` 重新组装；入口显式传入则覆盖，未传沿用旧值。
- **换配置**：随「先卸后载」的新批入口传入即可，不支持改写已加载实例。

## 推荐模式：Mod 内封装 ConfigService

组合逻辑收敛到一处，业务服务只依赖它，不直接接触 env / args：

```ts
import type { IMod, IServiceDef } from "modsys"

interface OrderConfig {
  apiUrl: string
  timeout: number
}

// 约定（移交消费方）：args 是显式意图、优先；env 是环境事实、兜底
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

// 业务服务只依赖 Mod 内的 orderConfig
const orderServiceDef: IServiceDef<OrderService, { config: OrderConfigService }> = {
  serviceTag: "order",
  serviceImpl: OrderService,
  dependencies: ["config"],           // 普通 Mod 内引用
}

export const orderMod: IMod = {
  name: "order",
  serviceDefs: [orderConfigDef, orderServiceDef],
}
```

## 跨环境测试

配置不进 `IMod`，每套环境换 `opts` 即可，无需复制 Mod 定义：

```ts
runSys([orderMod], { modArgs: { order: { apiUrl: "http://test.local", timeout: 100 } } })
```

## 与其它引用的关系速查

| 引用 | 目标 | 缺失后果 |
| --- | --- | --- |
| `'<tag>'`（Mod 内） | 本 Mod `serviceDefs` 中的服务 | 拓扑序保证顺序，不会缺失 |
| `'mod:a.b'` | 目标 Mod 的服务（受可见性约束） | 未加载则 Pending |
| `'x=interface:IX'` | 接口的存活实现 | 无提供者则 Pending |
| `'env=sys:env'` | 全局环境快照（容器组装） | 永不缺失 |
| `'cfg=sys:args'` | 本 Mod 的显式入参（容器组装） | 永不缺失 |
