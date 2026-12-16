
# sys-state 设计

> 归属：[实现设计](./README.md) · 上游：[模块划分方案](./模块划分方案.md)（§3 模块清单、§5 分层）、[使用细节设计](../接口设计/使用细节设计.md)
> 范围：细化 `src/sys-state/` 的两个文件——`store.ts`（运行时状态的唯一事实源）与 `state-machine.ts`（状态迁移与聚合的纯计算）。不涉及时序编排、事件与 DI（分别在 `actions/shared` 与 `runtime-support`）。

## 1. 职责与边界

- **`store.ts`**：保存所有 Mod / 服务的运行时状态与实例引用，是状态的唯一事实源（single source of truth）。只被上层（`actions.shared` 及用例）单向读写，**不反向依赖** `actions`、`events`、`runtime-support`。
- **`state-machine.ts`**：无状态的纯函数模块——校验状态迁移合法性、计算服务状态到 Mod 状态的聚合。不含 I/O、不触碰 store。
- **与 `runtime-support/di/registry` 的分工**：接口标签的占用 / 释放 / 冲突预检由 `registry` 独立负责；`store` **不复制**标签占用映射，只提供服务 / 实例查询。二者不产生双头真相。

## 2. 状态模型

### 2.1 状态取值

服务级状态**复用 `ModStatus` 的值域**（`unloaded` / `pending` / `loading` / `loaded` / `error` / `unloading`），语义一一对应；服务级状态不对外暴露，属于实现内部概念。

### 2.2 记录结构

```ts
interface ServiceRecord {
  modName: string
  serviceTag: string
  state: ModStatus
  /** 仅在 loaded 或级联 pending（保留旧实例）时存在 */
  instance?: IService
  /** 是否在对外供给：级联 pending 时为 false（保留实例但停止供给） */
  active: boolean
  /** state === 'error' 时的失败原因 */
  error?: any
  /** state === 'pending' 时最近一次的缺失项，供 mod:pending 使用 */
  missing?: string[]
}

interface ModRecord {
  name: string
  def: IMod
  state: ModStatus
  services: Map<string, ServiceRecord>   // key = serviceTag
}
```

- 不保存依赖解析结果：依赖关系由 `graph` 按需解析，避免缓存与真实绑定不一致；如确需诊断快照，可另存只读副本，不参与判定。
- `def` 必须保存，供 `Error` 重试与 `Pending` 自动激活时重建实例。

## 3. store.ts

### 3.1 对外接口（示意）

```ts
export interface SysStateStore {
  // 查询
  hasMod(name: string): boolean
  getMod(name: string): ModRecord | undefined
  listMods(): ModRecord[]
  getService(modName: string, tag: string): ServiceRecord | undefined
  listServices(modName: string): ServiceRecord[]
  /** settle 扫描用：所有仍处 pending 的服务 */
  findPending(): ServiceRecord[]

  // 写入（每次调用都是一次完整提交）
  registerMod(def: IMod): ModRecord                       // 建立 Unloaded 空壳
  unregisterMod(name: string): void                        // 彻底移除（Unloaded）
  beginServiceLoad(modName: string, tag: string): void    // -> loading
  markServiceLoaded(modName: string, tag: string, instance: IService): void
  markServiceError(modName: string, tag: string, error: unknown): void
  beginServiceUnload(modName: string, tag: string): void   // -> unloading
  markServiceUnloaded(modName: string, tag: string): void
  markServiceCascaded(modName: string, tag: string, missing: string[]): void // Loaded -> pending（保留实例、active=false）
  dropServiceInstance(modName: string, tag: string): void  // 销毁 / 重建前清理实例引用
}
```

### 3.2 不变量

每次写入后由 store 强制校验，违反即抛错且**不留下半态**：

1. `state === 'loaded'` ⇒ 必有 `instance` 且 `active === true`。
2. `state === 'error' | 'pending'` ⇒ 不占用接口标签（标签由 registry 独立保证，store 不提供反向查询）。
3. `state === 'unloaded'` ⇒ 无 `instance`。
4. Mod 状态恒等于其全部服务状态的聚合（由 store 在写入时重算写回，外部不得直接写 `ModRecord.state`）。
5. 服务集合为空 ⇒ Mod 状态为 `unloaded`。

### 3.3 事务性与串行假设

- 单次写入 = 迁移校验 → 应用变更 → 重算所属 Mod 聚合；任一步失败则整体不落状态。
- 基于单线程 + `utils/queue` 完全串行的前提，**不加锁**；不存在两个任务同时进入 store 的场景。

## 4. state-machine.ts

### 4.1 迁移表

以 `ModStatus` 值域表示，来源于[使用细节设计](../接口设计/使用细节设计.md)的「状态机合法路径」，并补充服务级实现所需的失败回滚边：

| from | to | 说明 |
| --- | --- | --- |
| `unloaded` | `loading` | 首次加载 / 重新激活 |
| `loading` | `loaded` | 全部服务实例化成功 |
| `loading` | `error` | 失败（工厂 / 钩子 / 校验） |
| `error` | `loading` | 失败后重试 / 自动激活补偿 |
| `loaded` | `unloading` | 开始卸载 |
| `loaded` | `pending` | 依赖被卸 / 被级联下线（停止供给） |
| `pending` | `loading` | 依赖满足后自动激活 |
| `unloading` | `unloaded` | 卸载完成 |
| `unloading` | `error` | 卸载失败且回滚失败（接口规则：回滚失败则转 Error） |

```ts
export function canTransition(from: ModStatus, to: ModStatus): boolean
export function assertTransition(from: ModStatus, to: ModStatus): void  // 非法即 throw
```

- `loading` / `unloading` 期间不接受二次迁移：这由串行队列与用例层幂等判断保证，迁移表不再单列。
- 服务级与 Mod 级共用本表；迁移的**对象**由调用方指定（某服务或整个 Mod），语义一致。

### 4.2 聚合

按接口设计：`Error > Pending > Loading / Unloading > Loaded > Unloaded`。

```ts
const RANK: Record<ModStatus, number> = {
  unloaded: 1,
  loaded: 2,
  loading: 3,
  unloading: 3,
  pending: 4,
  error: 5,
}

export function aggregate(states: ModStatus[], liveCount: number): ModStatus {
  if (liveCount === 0) return 'unloaded'
  return states.reduce((a, b) => (RANK[b] > RANK[a] ? b : a))
}
```

- 「全部服务 `Loaded` 才是 `Loaded`」等价于取最大值：只要有一个服务处于更高优先级状态，聚合即为该状态。
- `liveCount` 表示当前存活（曾登记）的服务数；为 0 时返回 `unloaded`。

## 5. 协作流程示例（store 视角）

1. **加载成功**：`registerMod(def)`（Mod=`unloaded`）→ 逐服务 `beginServiceLoad` → 每个实例化成功后 `markServiceLoaded(rec, instance)`（内部重算 Mod 聚合）→ 全部完成后 Mod 聚合为 `loaded`。
2. **失败回滚**：第 k 个服务失败 → 对前 k−1 个已登记服务执行 `dropServiceInstance` + `markServiceUnloaded`（触发各自的 `service:unloaded` 由引擎广播）→ `markServiceError` → Mod 聚合为 `error`。
3. **级联 Pending**：`markServiceCascaded(rec, missing)`：状态转 `pending`、`active=false`、**保留 instance**；同时由 registry 释放标签、引擎广播 `mod:pending`（按 Mod 去重）。
4. **自动激活**：`findPending()` 筛出候选 → 引擎先 `dropServiceInstance`（销毁旧实例、广播 `service:unloaded`）→ `beginServiceLoad` 重走加载时序。
5. **幂等**：用例层在入队后先查状态——`loaded` / `loading` / `unloading` 直接返回，不调用任何写入；`error` / `pending` / `unloaded` 才进入加载。

## 6. 边界决策

| 决策点 | 结论 |
| --- | --- |
| 服务级状态是否新增枚举 | 否，复用 `ModStatus` 值域（内部概念） |
| Mod 状态的权威 | 由 store 在服务状态变更后自动重算写回，禁止外部直写 |
| Pending 是否保留实例 | 区分初始 Pending（无实例）与级联 Pending（保留实例、`active=false`） |
| 标签占用的权威 | 归 `runtime-support/di/registry`；store 只提供查询，不维护标签映射 |
| 幂等判断的位置 | 用例层（`actions/load-mods` / `actions/unload-mods`）；store 只保证写入合法 |
| 写入原子性 | 校验 + 应用 + 聚合一次完成，失败不落半态 |
| 并发控制 | 单线程串行，无锁、无 generation |

## 7. 测试要点

- 迁移表全覆盖：合法边可迁移、非法边被拒。
- 聚合优先级：单服务、多服务混合、空服务集合。
- 不变量校验：构造违规状态应抛错（如 `loaded` 无实例）。
- 级联 Pending：保留实例且 `active=false`；恢复时先清理实例再重加载。
- 幂等：`loaded` / `loading` / `unloading` 状态下重复 load 不产生写入。
