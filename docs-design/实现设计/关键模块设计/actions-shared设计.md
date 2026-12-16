# actions/shared 设计

> 归属：[实现设计](../README.md) · 上游：[模块划分方案](../模块划分方案.md)（§3 模块清单、§6 关键协作流程）、[使用细节设计](../../接口设计/使用细节设计.md)
> 范围：细化 `src/actions/shared/`——加载 / 卸载的共享时序引擎（`engine.ts`）、settle 扫描（`pending.ts`）、生命周期钩子调度（`lifecycle.ts`）。不涉及用例入队与 Promise 语义（`actions/load-mods` 等）、事件总线实现（`events`）、DI 解析与实例化（`runtime-support/di`）。

## 1. 职责与边界

- **`engine.ts`**：一次 load / unload 的完整时序骨架——入口判定、校验、实例化 / 销毁、回滚、状态落库、事件时序；由 `actions/load-mods` / `actions/unload-mods` 用例驱动，也被 `actions/replace-mods` 复用（两阶段）。
- **`pending.ts`**：每次任务彻底结束后的 **settle 扫描**——服务自动激活 + waiting 拦截器绑定。
- **`lifecycle.ts`**：`IModLifecycle` 钩子的统一调度与抛错语义（抛错 = 该 Mod 失败）。
- **边界**：不做入队 / 排队（`utils/queue` 由用例使用）；不直接触碰 registry 的拦截栈三元结构（经 `di.registry` 提供的方法）；一切状态写入经 `sys-state` 的 store 接口；一切广播经 `events` 的等待型 `emit`。

## 2. 文件与导出

| 文件 | 主要导出 | 职责 |
| --- | --- | --- |
| `engine.ts` | `loadBatch(mods, opts)` / `unloadBatch(mods)` | 加载 / 卸载时序骨架；内部含 `rollbackLoad` / `rollbackUnload` / `bindInterceptors` |
| `pending.ts` | `settle(ctx)` | settle 扫描（服务激活 + 拦截器绑定） |
| `lifecycle.ts` | `callHook(mod, name, ...args)` | 钩子调用与抛错语义 |
| `index.ts` | 聚合 | 仅供 `actions/*` 包内引用 |

均为包内相对引用，不经 `src/index.ts` 导出。

批次结果（引擎返回，用例据此决定 resolve / reject）：

```ts
interface BatchResult {
  succeeded: string[]        // 完成加载（Loaded）或卸载（Unloaded）的 mod 名
  pending: string[]          // 结束时仍 Pending 的 mod 名（strict 时构成失败）
  errors: ModErrorEntry[]    // fail-fast：至多 1 条
  aborted: string[]          // 因 fail-fast 未尝试的 mod 名
}
```

## 3. 加载引擎 loadBatch

编号沿用[使用细节设计](../../接口设计/使用细节设计.md)的「一次加载的时序契约」（①-⑩）：

| # | 动作 | 实现要点 |
| --- | --- | --- |
| ① | 入口判定 | `graph` 逐依赖判定目标是否存活 / 可解析；**任一未满足**：对每个 `serviceDef` 调 `store.markServicePending(mod, tag, missing)` → emit `mod:pending`（`missing` 形如 `<mod>.<tag>` 或接口标签）→ 本 Mod 结束（不算失败） |
| ② | 置 `Loading` + 校验 | `store.beginServiceLoad`（逐服务 `loading`）；`di.dependency` 解析三种引用并组装 options 描述；`graph` 拓扑排序 + 环检测；`registry.checkConflict` 预检标签冲突（先于实例化） |
| ③ | emit `mod:loading` | 等待型，listener 执行完毕才继续 |
| ④ | `onModLoading(mod)` | 抛错 → 失败路径 |
| ⑤ | 逐服务实例化 | 按拓扑序（并列者按 `serviceDefs` 声明序）：`di.instantiator` 组装并实例化（构造器同步 / 工厂 await）；成功后**立即** `registry.tryOccupy(tag, owner)` + `store.markServiceLoaded(mod, tag, instance)` |
| ⑥ | 汇总实例记录 | 供 ⑦⑧ payload 使用 |
| ⑦ | 逐个 emit `service:loaded` | 每实例一次 |
| ⑧ | `onModLoaded(mod, instancedServices)` | 抛错 → 失败路径 |
| ⑧′ | **拦截器绑定** | `bindInterceptors(def)`：目标已就绪的 waiting 拦截器逐个绑定（见 §7）；任一步失败 → 失败路径 |
| ⑨ | 写 `Loaded` + emit `mod:loaded` | store 聚合并写回（服务全 `Loaded` 且拦截器 `active`/`waiting`） |
| ⑩ | — | settle 扫描不在引擎内；由用例在本任务结束后统一调用一次（见 §6） |

**strict 语义**：全部处理完后，若 `result.pending` 非空且 `opts.strict`，引擎把它作为失败条目返回（无具体失败服务的 `error`，归属发起调用），用例据此 reject。默认 `strict:false` 时正常返回。

```ts
async function loadBatch(mods, opts): Promise<BatchResult> {
  const res: BatchResult = { succeeded: [], pending: [], errors: [], aborted: [] }
  for (let i = 0; i < mods.length; i++) {
    const def = mods[i]
    if (isIdle(def.name)) continue                       // 幂等兜底（用例层已判）
    store.registerMod(def)                               // 空壳；def.interceptors 一并登记 waiting
    try {
      const missing = checkEntryDeps(def)
      if (missing.length) { /* ① markServicePending + emit mod:pending */ continue }
      const plan = planServices(def)                     // ②
      emitSync('mod:loading', { modName: def.name, mod: def, timestamp: now() })
      await callHook(def, 'onModLoading', def)
      for (const step of plan.order) { /* ⑤ */ }
      const instanced = collectInstances(def.name)
      emitEach('service:loaded', ...)
      await callHook(def, 'onModLoaded', def, instanced)
      await bindInterceptors(def)                        // ⑧′
      store.markModLoaded(def.name)                      // ⑨（聚合由 store 重算）
      emitSync('mod:loaded', { mod: def, instancedServices: instanced, timestamp: now() })
      res.succeeded.push(def.name)
    } catch (e) {
      await rollbackLoad(def, e)
      res.errors.push({ modName: def.name, mod: def, error: e })
      res.aborted = mods.slice(i + 1).map(m => m.name)   // fail-fast
      return res
    }
  }
  res.pending = store.listMods().filter(isPendingMod).map(m => m.name)
  return res
}
```

## 4. 失败与回滚 rollbackLoad

任一环节失败（校验 / 钩子 / 实例化 / 拦截器绑定）后按固定顺序收尾，**不留半个 Mod**：

1. 逆序遍历本 Mod 已登记服务：`registry.release(tag)` → `store.markServiceUnloaded(mod, tag)` → emit `service:unloaded`（每实例一次）；
2. 失败服务（`loading` 中失败的那个）→ `store.markServiceError(mod, tag, error)`；
3. `callHook(def, 'onModError', def, error)`——其自身抛错被忽略，不改变结论；
4. Mod 聚合写回 `Error`（store 自动重算）；
5. emit `mod:error`；
6. fail-fast：`res.aborted` 记录未尝试的 Mod（它们保持 `Unloaded`、无任何事件），终态汇总由用例 / `runSys` 负责。

回滚中的写入复用 §3 同一组 store 接口，同样受 §10 不变量约束。

## 5. 卸载引擎 unloadBatch

编号沿用「一次卸载的时序契约」（①-⑧）：

| # | 动作 | 实现要点 |
| --- | --- | --- |
| ① | 置 `Unloading` | `store.beginServiceUnload`（逐服务） |
| ② | 依赖闭包扫描 | `graph.dependentsClosure(tags)`（被依赖边）+ `registry` 接口引用反查，收集全部直接 / 间接依赖者 → 逐服务 `store.markServiceCascaded(mod, tag, missing)`（保留实例、`active=false`）+ `registry.release(tag)`；**按 Mod 去重** emit `mod:pending` |
| ③ | emit `mod:unloading` | 等待型 |
| ③′ | **拦截器解绑** | `store.clearInterceptors(def.name)`（本 Mod 声明的拦截器随卸载失效；作用于其它目标的拦截器由所属切面 Mod 各自清理） |
| ④ | `onModUnloading(mod)` | 抛错 → 失败路径 |
| ⑤ | 逆序销毁实例 | `store.dropServiceInstance(mod, tag)` + `registry.release(tag)` + emit `service:unloaded` |
| ⑥ | `onModUnloaded(mod, instancedServices)` | — |
| ⑦ | 写 `Unloaded` + emit `mod:unloaded` | store 聚合（服务全 `Unloaded`；无存活服务为 `Unloaded`） |
| ⑧ | — | settle 扫描由用例统一调用（同加载侧） |

**卸载失败回滚**：级联 `Pending` 属可回滚动作——按原绑定恢复依赖者（走 §6 settle 的激活路径重新绑定 / 重建）；回滚失败则相关 Mod 转 `Error` 并计入 `errors`。

## 6. settle 扫描 settle

每次 load / unload 任务**彻底结束后**执行一次（`replaceMods` 亦不例外：两阶段之间不执行）。

1. **服务激活**：遍历 `store.findPending()`，依赖已满足者——
   - 若为级联 Pending（保留旧实例）：先 `registry.release` + emit `service:unloaded` + `store.dropServiceInstance`（先销毁旧实例）；
   - `store.beginServiceLoad` → 重走单服务加载时序（`mod:loading` → … → `mod:loaded`）；
   - 激活失败归属**被激活方**（转 `Error`、发 `mod:error`）：`loadMods` 场景不计入本次调用结果（本批已成功仍 resolve），`runSys` 场景计入 `errors` 并以 `sys:error` 终态。
2. **拦截器绑定**：遍历 `store.findWaitingInterceptors()`，目标与自身 `dependencies` 均已满足者执行绑定（同 ⑧′），成功 `store.markInterceptorBound` + emit `interceptor:bound`。
3. **稳定性**：先到先赢；已进入 `Loaded` 的服务不因后续新实现上线而迁移。

## 7. 拦截器编排

仅规定插入点与错误归属（机制语义见[拦截器设计](../../接口设计/拦截器设计.md)）：

- **加载侧 ⑧′**：`bindInterceptors(def)`——目标（`interface:` / `mod:` 引用）当前有存活实例、且该拦截器 `dependencies` 全部满足才绑定；否则保持 `waiting`。依次：解析 `dependencies` → 组装 options → 调用 `handler` 工厂（可 `await`）→ `registry` 压栈（`{ raw, stack, proxy }` 归 registry）→ `markInterceptorBound` → emit `interceptor:bound`。任一步失败 → 该切面 Mod 走失败路径。
- **卸载侧 ③′**：先公告（`mod:unloading`）再让行为失效——清空本 Mod 的拦截器记录（弹栈即时生效，已注入引用不再经过该拦截器，无需换 Proxy）。
- **重绑**：目标被卸 / 替换后由 §6 第 2 步经 settle 重新绑定到新实例，`interceptor:bound` 重发。

## 8. replaceMods 编排（用例与引擎的分工）

`actions/replace-mods` 用例入队后顺序调用 `engine.unloadBatch(old)` 与 `engine.loadBatch(new, { strict })`：

- 阶段一严格等价 `unloadMods(old)`、阶段二严格等价 `loadMods(new, { strict })`；两阶段之间**不调用 settle**，任务彻底结束后统一调用一次；
- 阶段一失败：`newMods` 计入 `aborted`，直接 reject；
- 阶段二失败：默认 reject；`rollbackOnFailure:true` 时继续调用 `engine.loadBatch(old)` 重建旧批（旧实例已销毁，按定义重建）；
- 事件复用既有 `mod:*` / `service:*` 流（可选 `mod:replaced` 由用例层追加）。

## 9. 调用契约（对其它模块的依赖）

| 动作 | 调用 |
| --- | --- |
| 状态读写 | `sys-state` store：`registerMod` / `beginServiceLoad` / `markServiceLoaded` / `markServiceError` / `markServicePending` / `beginServiceUnload` / `markServiceUnloaded` / `markServiceCascaded` / `dropServiceInstance` / `markModLoaded` / `findPending` / `findWaitingInterceptors` / `markInterceptorBound` / `clearInterceptors` |
| 依赖解析与组装 | `di.dependency`（三种引用 → `{ alias, kind, ref }`）、`di.instantiator`（类 / 工厂判定、组装 options、实例化） |
| 标签 | `registry.checkConflict` / `tryOccupy` / `release` / 按标签与接口反查存活实例 |
| 图 | `graph` 拓扑序、环检测、被依赖闭包 |
| 事件 | `events.emit`（等待型；listener 抛错隔离） |
| 时钟 | `utils/clock`（`timestamp`） |

## 10. 不变量与约束

1. **串行**：同一时刻只有一个任务进入引擎；`Loading` / `Unloading` 期间针对该 Mod 的二次请求由队列排队。
2. **禁重入**：实例化（工厂执行）期间不得调用 load / unload；由契约 + 队列共同保证。
3. **事件先行**：`mod:loading` / `mod:unloading` 先于任何实例变更；终态类事件晚于本任务所有事件。
4. **失败不留半态**：任何失败必须经回滚到达 `Error`（或按契约恢复）。
5. **原子性**：单次 store 写入 = 校验 + 应用 + 聚合；引擎的多步写入序列中任一步失败立即转回滚。
6. **listener 隔离**：`emit` 的 listener 异常不影响引擎成败。

## 11. 边界决策

| 决策点 | 结论 |
| --- | --- |
| 引擎是否入队 | 否；入队在用例层（`utils/queue`） |
| 引擎是否 read 事件 / 发终态 | 只发过程事件；终态（`sys:ready` / `sys:error`）由用例 / `runSys` 负责 |
| strict 判定位置 | 引擎返回 `pending` 名单，用例据 `opts.strict` 决定 resolve / reject |
| 初始 Pending 的落地 | `store.markServicePending`（无实例、记 `missing`），非服务逐个失败后回滚 |
| settle 调用点 | 用例在任务结束后统一调用一次；引擎内部不调 |
| 拦截器 handler 归属 | 由 `registry` 持有；引擎只触发绑定并写 store 状态 |
| 单服务激活 vs 整 Mod 重放 | settle 按服务粒度激活，事件与状态迁移与整 Mod 加载同构 |

## 12. 测试要点

- 加载时序逐步断言：状态迁移、事件顺序（`mod:loading` → `service:loaded`+ → `onModLoaded` → `mod:loaded`）。
- 部分成功回滚：第 k 个服务失败 → 前 k−1 个 `service:unloaded` + 释放标签 + `mod:error` + `aborted`。
- 入口 Pending：`mod:pending` 恰一次、`missing` 正确、依赖满足后经 settle 自动激活（含先销毁旧实例）。
- 卸载级联：第三方 Mod 转 Pending、`active=false`、标签释放；恢复路径；卸载失败回滚恢复依赖者。
- 拦截器：绑定插入点（`mod:loaded` 前生效）、waiting → settle 绑定、切面卸载即失效、绑定失败归属切面 Mod。
- replaceMods：两阶段、任务内无 settle、失败 / 回滚语义。
- 幂等：`Loaded` / `Loading` / `Unloading` 重复请求零写入。
- 串行：并发调用严格排队，无穿插。

## 13. 相关文档

- [sys-state 设计](./sys-state设计.md)（store 接口与聚合，本文 §9 直接引用）
- [模块划分方案](../模块划分方案.md) §3 / §6
- [使用细节设计](../../接口设计/使用细节设计.md)（时序契约与状态机来源）
- [拦截器设计](../../接口设计/拦截器设计.md) · [替换机制设计](../../接口设计/替换机制设计.md)
- [设计总览](../../readme.md)
