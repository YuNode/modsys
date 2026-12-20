# 动态加载、卸载与替换

> English version: [Dynamic Loading, Unloading, and Replacement](./05-dynamic-loading-unloading-and-replacement.md)

## 状态机

每个 Mod（准确说是其服务集合）遵循固定状态机：

```
Unloaded → Loading → Loaded
Loading 失败 → Error ；Error → Loading（可重新 load）
Loaded → Unloading → Unloaded
Loaded → Pending（自身依赖被卸 / 被级联下线，停止供给）
Pending → Loading（依赖被满足后自动重新激活，重建实例）
```

Mod 级状态是服务状态与代理状态的聚合，优先级 `Error > Pending > Loading / Unloading > Loaded > Unloaded`。

`ModStatus` 枚举值：`unloaded` / `pending` / `loading` / `loaded` / `error` / `unloading`。

## Pending：正常的等待，不是失败

进入 `Pending` 的常见原因：

- 目标 Mod 尚未加载（跨批次依赖）；
- 依赖被卸载 / 级联下线；
- 延迟绑定（如 wrap 代理的目标未上线）。

行为要点：

- 进入时广播一次 `mod:pending`，`missing` 列出缺失项；
- **不触发任何生命周期方法、不占用接口标签**；
- 每次 load / unload 完成时的 **settle 扫描**会自动检查并激活依赖已满足者——完整重走加载时序（含 `mod:loading` → `service:loaded` → `onModLoaded` → `mod:loaded`）；
- 激活时**先销毁旧实例再重建**，不复用 Pending 期保留的实例。

**终态差异**：

| 入口 | 残留 Pending 的结果 |
| --- | --- |
| `runSys` | 以 `sys:error` 汇总（承诺全部 Loaded）；`errors` 中该条 error 文案为 `remains pending (missing: ...)`，不算 fail-fast 中止（无 `aborted`） |
| `loadMods()` | 默认 resolve；`{ strict: true }` 时 reject `SysErrorPayload` |

## 级联下线：卸载的连带影响

卸载一个 Mod 时，**所有直接与间接依赖它的服务（依赖闭包）转入 Pending**：

```
auth Mod 提供 token 服务（serviceInterfaceTag: 'ITokenService'）
order Mod 的 OrderService 声明 dependencies: ["token=interface:ITokenService"]

unloadMods([authMod]) 时：
  从 auth 的服务反向扫描依赖边（接口引用反查）→ 命中 OrderService
    → OrderService 转 Pending → order Mod 聚合为 Pending
  auth 实例销毁、释放标签；order 侧服务保留实例但停止供给
之后 load 新 auth 实现 → settle 扫描激活 OrderService（先销毁旧实例、重走加载时序重建）
```

> 注意：依赖必须声明在 `dependencies` 中才能被扫到；经 setter / 全局 / 事件闭包等**图外途径**获得的引用不在闭包内。

Pending 期的引用约定：容器**不清空**调用方已注入的字段引用，只保证不再发放新引用；对 Pending 服务的旧引用调用不做拦截也不保证结果（下游可能已销毁）。需要强一致时，避免长期缓存服务实例，改为用时重新解析。

## 显式替换：「先卸后载」

除内置 `runtime` 外，任何已加载的 Mod 都可卸载。替换 = **显式串行两步**：

```ts
const sys: ISysService = /* 注入取得 */

// IMod 是纯数据：服务级替换即「复制定义 + 换 serviceImpl」
const orderModV2: IMod = {
  ...orderMod,
  serviceDefs: orderMod.serviceDefs.map((sd) =>
    sd.serviceTag === "order" ? { ...sd, serviceImpl: PatchedOrderService } : sd
  ),
}

await sys.unloadMods([orderMod])   // 依赖方转 Pending（窗口）
await sys.loadMods([orderModV2])   // 依赖方经 settle 自动激活
```

特点与代价：

- 中间存在依赖方 **Pending 窗口**，事件流为完整的卸载 + 加载时序；
- 反向顺序（先载后卸）会触发**接口冲突抛错**，属预期行为——接口标签在当前存活实例范围内唯一；
- 推荐可替换 Mod 导出定义常量或工厂函数 `createXxxMod(): IMod`，便于重组。

> 如需**原位换实现**（无 Pending 窗口、已注入引用即时生效），用 `proxies` 的 `replace` 模式，见[代理进阶](./06-advanced-proxies.zh.md)。

## 串行执行与并发调用

- `loadMods` / `unloadMods` 互斥且**完全串行**，按调用顺序排队；前一次彻底结束（含工厂 `await` 与全部事件派发）后才执行下一次。
- 同一 Mod 处于 `Loading` / `Unloading` 期间，二次 load / unload 由队列天然保证不并行（无「报错」分支）。
- **重复调用幂等**：对已处 `Loaded` / `Loading` / `Unloading` 的 Mod 再次 `loadMods` 不产生状态迁移与重复事件；仅 `Error` / `Pending` / `Unloaded` 会真正进入加载。
- 卸载流程完成前，不扫描、不恢复与该 Mod 相关的 Pending 绑定（避免「复活」）。

## 失败回滚

- **加载失败**：失败点 → 回滚本 Mod 已登记服务（销毁、释放标签、各广播一次 `service:unloaded`）→ `onModError` → 转 `Error` → 广播 `mod:error`。不允许残留「半个 Mod」。
- **卸载失败**：回滚本次已完成动作（含级联 Pending 的逆操作——按原绑定恢复依赖者）→ `onModError` → 转 `Error` → `mod:error`；恢复失败则相关 Mod 转 `Error` 并计入 `errors`。
- **settle 自动激活失败**：归属被激活方（转 `Error`、发 `mod:error`）；`loadMods` 场景不计入本次调用结果（本批已成功仍 resolve），`runSys` 场景计入并以 `sys:error` 终态。

## 校验失败的归属

依赖解析阶段（可见性 / 接口冲突 / 环检测）的失败一律归属**发起引用的 Mod**（而非被引用方）；被引用目标尚未加载时，依赖方先 Pending，待目标加载后再判定。

## 下一步

- 不改目标 Mod 源码的扩展手段 → [代理进阶](./06-advanced-proxies.zh.md)
- 写真实代码前的检查清单 → [最佳实践与 FAQ](./08-best-practices-and-faq.zh.md)
