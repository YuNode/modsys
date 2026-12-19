# service代理设计（replace 模式）

> 状态：**已实现**（types / aop / registry / store / engine / 测试均已落地，188 个用例全绿）。本文件合并两件事：① `replaceMods` 移除后的替换现状；② 用统一的 **`IMod.proxies` 家族**（`wrap` / `replace` 两种模式）承接原「实例级热替换 swapService」场景。本文聚焦 **replace 分支**；wrap 分支（原拦截器）见《service代理设计（wrap 模式）》。
> 关联：[外部接口和基本使用设计](./外部接口和基本使用设计.md) · [service代理设计（wrap 模式）（wrap）](./service代理设计（wrap 模式）.md) · [使用细节设计](./使用细节设计.md)

## 1. 背景

### 1.1 replaceMods 已移除

早期设计过单任务 API `ISysService.replaceMods(old, new, opts)`（先卸后载、两阶段之间不插 settle、可选 `rollbackOnFailure`），评估后移除，原因：

- **语义过重**：承诺"一个任务内完成身份替换"，但失败回滚只是按定义重建旧批，并非状态恢复，易被误认为事务语义；
- **与既有能力重叠**：`unload` + `load` 两步本身合法，宿主可自行编排并精确感知中间状态（事件、Pending 窗口）；
- **约束面大**：`sys` 仅作用新批、`aborted` 名单、回滚路径等额外边界契约，收益有限。

当前显式替换方式（存在依赖方 `Pending` 窗口与完整事件流）：

```ts
await sys.unloadMods([old])   // 依赖方转 Pending
await sys.loadMods([fresh])   // 依赖方经 settle 自动激活
```

### 1.2 决策：收拢为 proxies 家族，而非独立 swapService API

原候选方案把 `swapService` 挂在 `ISysService` 上——但该服务 public 常驻、任何 Mod 都可注入，等于给所有模块「替换任意服务」的权限，日后引入模块权限范围时会成为绕过点。

改为**声明式**：能力随 Mod 走（宿主通过「加载哪些 Mod」掌控），并且与既有拦截器统一为同一原语家族：

| | wrap（原拦截器） | replace（本设计） |
| --- | --- | --- |
| 本质 | 包装对目标**方法调用**的行为 | 替换**依赖解析的结果**（消费方拿到代理实例） |
| 注入身份 | 不变 | 变为代理实例（标签 / 契约不变） |
| 粒度 | 方法级（或全方法） | 整个服务实例 |
| 叠加 | 多切面嵌套（洋葱链） | 多声明嵌套（外层后加载） |
| 典型用途 | 日志 / 缓存 / 改写调用 | 原位换实现、无 Pending 窗口 |

正交关系：**replace 决定「是谁」，wrap 决定「怎么调」**。同一目标可同时被二者作用，互不影响。

## 2. 对外契约增量

```ts
/** 代理模式 */
export type ProxyMode = 'wrap' | 'replace'

export type IProxyDef<TTarget extends object = IService, Opts = any> =
  | {
      /** 缺省 'wrap'：与原 interceptors 语义完全一致 */
      mode?: 'wrap'
      /**
       * 目标服务。只接受两种显式形式：
       * - 接口标签：'interface:IOrderService'
       * - 跨 Mod 引用：'mod:order.order'
       * 不接受裸 tag（无定位能力）；格式非法在加载期报错。
       */
      target: string
      /** 目标方法名；省略表示全部方法 */
      method?: string
      /** 依赖声明，语义与 IServiceDef.dependencies 完全一致 */
      dependencies?: DependencyDesc[]
      /** 中间件工厂：绑定时按 dependencies 组装 options 并调用一次（可 await） */
      handler: InterceptorHandlerFactory<TTarget, Opts>
    }
  | {
      mode: 'replace'
      /** 同 wrap 的两种显式形式；不接受裸 tag */
      target: string
      /** 代理实现自身的依赖（组装 options 注入 serviceImpl），不是对被替换者的依赖 */
      dependencies?: DependencyDesc[]
      /** 代理实现：类或工厂，形态与同档 IServiceDef.serviceImpl；返回值即替代实现 */
      serviceImpl: ServiceImpl<TTarget>
    }

// IMod（其余字段不变）
export interface IMod {
  name: string
  serviceDefs: IServiceDef[]
  lifecycle?: IModLifecycle
  /** 本 Mod 声明的代理（wrap / replace）；启用 / 停用 = loadMods / unloadMods */
  proxies?: IProxyDef[]
  /** @deprecated 过渡期字段：内部归一化为 mode:'wrap'（IInterceptorDef 即 wrap 分支），与 proxies 按声明序合并（proxies 在前） */
  interceptors?: IInterceptorDef[]
  metadata?: Record<string, any>
}
```

约定与校验：

- `mode` 与字段必须匹配（`wrap` 必须有 `handler`、不得有 `serviceImpl`；`replace` 相反），加载期校验；
- `TTarget` 由作者标注，编译期不与实际接口交叉校验（与 `DependencyDesc` 同档）；
- `target` 格式非法、`dependencies` 解析失败、工厂抛错 / 异步 reject → 一律归属**声明方 Mod**，走既有失败路径；
- `replace` 代理宜实现 target 的 `serviceInterfaceTag` 契约；纯数据无法编译期保证，MVP 只做最小形状检查（对象 / 函数），契约风险文档化。

## 3. replace 的解析与生效规则

核心原则：**不动 registry 的标签归属**（原服务照常加载、正常参与 settle、先到先赢不受影响），只在 **DI 解析层**改写结果。

1. `makeResolver` 解析出存活服务键后，查「active replace 声明表」；对外返回的仍是 registry 的**稳定 proxy**（与 wrap 共用同一对象，注入物不变）：
   - 命中 0 条 → proxy 背后为目标的 `raw` 实例；
   - 命中 n 条 → 按**声明方 Mod 的激活顺序**嵌套包装（后加载者在最外层）；代理实例缓存在声明方；
   - 声明方卸载 → 其代理从声明表移除，**proxy 回落 raw，即时生效**（与拦截器弹栈对称）。
2. **动态生效语义**：消费方持有的是稳定 proxy 而非快照实例，因此 replace 的上线 / 回落对**已注入与后续解析的引用一视同仁**——下一次调用即走新实现，无需重新注入；同一 target 的所有消费者始终拿到同一个 proxy（`===` 成立，identity 稳定）。
3. `wrap` 栈保留在调用路径上，与 `replace` 正交：replace 决定「当前是谁」，wrap 在其上决定「怎么调」。
4. 实现约束：`this` 绑定须指向「当前实现」（随 replace 切换），与 handler 链的 receiver 规则保持一致；命中 replace 的调用多一层目标分派（与拦截器开销同级）。
5. 目标缺失（未加载）时：replace 进入 `waiting`，随 settle 绑定（同拦截器 waiting 规则），`proxy:bound` 时才开始生效。

## 4. 生命周期

- **创建**：随声明方 Mod 加载、且 target 存活（或已在）时创建代理实例；`serviceImpl` 允许异步工厂，语义同 `InterceptorHandlerFactory`；
- **存活**：代理实例归声明方所有；target 后续被卸载**不影响**已创建的代理（它是完整实现，不是对 target 的转发）；若代理的 `dependencies` 里又引用了 target，按自身依赖规则 pending / 失败；
- **失效**：声明方卸载即从声明表移除（proxy 回落 raw，已注入者同效）；不产生 `service:*` 事件（不占标签）；
- **失败归属**：代理工厂失败 / `method` 校验失败 → 声明方 Mod 失败。

## 5. 事件

- `proxy:bound`：`{ modName, target, mode, method: string | null, timestamp }`；`wrap` 且 `method: null` 表示全方法模式，`replace` 恒为 `null`
- `proxy:unbound`：同上（声明方卸载 / wrap 目标下线；replace 不随目标下线失效）
- **命名一次性收拢**：本次实现直接以 `proxy:*` 为唯一事件名，未保留 `interceptor:*` 别名事件（旧字段 `interceptors` 保留过渡，归一化为 wrap 后照常触发 `proxy:*`）。

## 6. 授权与安全

- **信任边界**：全局 `replace` 会影响所有指向该 target 的消费者。MVP 不做额外授权层，边界 = 「宿主决定加载哪些 Mod」；在文档与示例中明确警示；
- **预留扩展**（不在 MVP）：宿主白名单（`runSys` / 加载选项声明允许 replace 的目标集合）、目标方声明可替换（`swappable` / 允许名单）；
- **明确非目标**：不防御已获加载权的恶意 / 粗心 Mod——这与现有 DI 可见性模型同级。

## 7. 实施记录（已落地）

1. `types.ts`：新增 `ProxyMode` / `IProxyDef`（判别联合）与 `IMod.proxies`；`IInterceptorDef` 保留为 wrap 分支并标 `@deprecated`；`ModEventMap` 增加 `proxy:bound` / `proxy:unbound`；
2. `runtime-support/aop`：新增 `proxy.ts`（`normalizeProxies` 归一化 + 判别守卫）；`interceptor.ts` 的 `createServiceProxy` 增加可选 `getImpl()`（缺省恒为 raw，无行为变化），调用 receiver / 属性透传 / `ctx.target` 均取当前实现；
3. `di.registry`：新增 replace 声明表（`targetKey -> ReplaceRecord[]`，激活序，末尾最外层），`currentImplOf(key)` 供稳定 Proxy 实时分派；`registerInstance` 注入 `getImpl`；
4. `sys-state/store`：`InterceptorRecord` 增加 `mode` 字段；`ModRecord.proxies` 保存归一化声明；记录键仍由 `interceptorKeyOf(target, method, seq)` 生成（seq = 归一化下标）；
5. `actions/shared/engine.ts`：`bindInterceptors` → `bindProxies` / `bindOneProxy`（wrap / replace 分派）+ `bindReplace`；卸载 ③′ 按 mode 弹栈或移除声明；settle 按 mode 重绑；校验覆盖 `proxies`（含字段匹配）；`runtime` 不得声明 `proxies`；
6. 测试：`test/integration/proxy/replace.test.ts` 新增 9 例（动态生效 / 引用稳定 / 属性透传 / 回落 / 嵌套 / waiting-settle / 失败归属 / options 组装 / `mod:` target / wrap 共存）；既有 `interceptor` 集成测试仅迁移事件名，行为断言不变。

**命名说明**：内部结构（`InterceptorRecord` / `interceptorKeyOf` / `findWaitingInterceptors` 等）暂保留原名，仅对外契约收拢到 proxies 家族；后续可另行清理内部命名。

## 8. MVP 边界与非目标

- **必须**：`wrap` 归一化到新接口；`replace` 全局解析替换（含嵌套、waiting、回落）；`proxy:*` 事件；测试与文档同步。**（已全部完成）**
- **延后**：权限白名单；`serviceInterfaceTag` 契约形状校验；`scope` 局部模式（首版只做全局）。
- **非目标**：事务语义 / 失败回滚；防止已加载 Mod 的滥用。

## 9. 关键取舍记录

| 取舍 | 理由 |
| --- | --- |
| 解析层替换，而非 registry 重新登记 | 保住标签唯一性与 settle / 先到先赢语义；避免「换实现」被当成「换服务」 |
| 动态生效（稳定 proxy + 可变目标），而非快照式替换 | DI 注入物本就是稳定 proxy（wrap 已依赖）；「新解析才生效」的双标语义会让生效时机依赖加载时序、难以调试；同时保证 identity 稳定 |
| 全局作用域 | 局部替换退化为「换个实现注入给我」，无法覆盖 swap 主场景；安全边界交给加载集合与后续白名单 |
| 多声明嵌套而非冲突拒绝 | 复用拦截器栈的既有心智模型；嵌套顺序 = 声明方激活顺序，行为可预期 |
| 代理归声明方、不随 target 消亡 | 代理是完整实现；让 target 生命周期耦合进来只会制造级联 pending |
