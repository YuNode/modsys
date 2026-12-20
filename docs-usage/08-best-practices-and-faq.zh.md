# 最佳实践与 FAQ

> English version: [Best Practices and FAQ](./08-best-practices-and-faq.md)

## 代码风格清单

- `serviceImpl` 用**具名类 / 具名工厂函数**，不用匿名内联实现；
- `IMod` / `IServiceDef` **逐字段换行**，不把整个结构塞进单个字面量；
- `serviceDefs` 中每个服务定义先声明为**具名常量**再以数组引用，不内联对象字面量；
- 回调逻辑抽成**具名方法**，避免所有行为堆在内联箭头函数里；
- 依赖在构造器中注入并保存为字段，不在使用时临时解析；
- 服务实现与服务定义放**同一文件**（如 `logger.service.ts`），Mod 只做聚合；
- 异步初始化放在 `async` 工厂中，不要「先占位、后回填」；
- 预期会被替换的 Mod 导出定义常量或工厂函数 `createXxxMod(): IMod`；
- 配置经 `sys:env` / `sys:args` 注入并在 Mod 内封装 ConfigService 收敛组合逻辑。

核心原则：**展开优于内联**——让 Mod 结构可读、可复用、可测试，出错时能定位到具体声明。

## 常见坑

### 1. 实例化期间调用 loadMods / unloadMods

❌ 在构造器 / 工厂里直接调用（重入会导致状态机错乱）：

```ts
class Bad {
  constructor(options: { sysService: ISysService }) {
    options.sysService.loadMods([modC])   // 禁止！
  }
}
```

✅ 事件驱动后续加载（listener 中调用会作为新任务排队，安全）：

```ts
class Good {
  constructor(options: { sysService: ISysService; eventService: IEventService }) {
    options.eventService.once("sys:ready", () => {
      void options.sysService.loadMods([modC])
    })
  }
}
```

### 2. 没有观测 Mod，成败静默

`runSys` 返回 `void`、也不向调用方抛错。要么有已加载 Mod 注入 `IEventService` 监听 `sys:ready` / `sys:error`（service 构造器 / 工厂，或 `IMod.lifecycle` 工厂），要么整批成败对宿主完全不可见。且观测 Mod 必须排在可能失败的 Mod **之前**（fail-fast 会先中止它）。标准观测 Mod 见[启动与感知成败](./03-startup-and-observing-outcomes.zh.md)。

### 3. 对 Pending 服务的旧引用调用

级联 Pending 不清空已注入的字段引用，容器只保证不再发放新引用。对 Pending 服务的旧引用调用不做拦截、不保证结果。需要强一致就别长期缓存服务实例，改为用时重新解析。

### 4. 接口标签冲突

`serviceInterfaceTag` 在当前存活实例范围内唯一，冲突预检先于实例化、直接失败。替换同一接口的实现只能串行（先卸后载）或用 replace 代理原位替换；反向顺序（先载后卸）触发冲突抛错属预期行为。

### 5. 试图卸载 runtime

`runtime` 承载 `ISysService` / `IEventService`，不可卸载；对它的卸载请求按失败处理。

### 6. 多切面顺序敏感

wrap 的执行先后 = 切面 Mod 的**加载顺序**，同一切面内为 `proxies` 声明序；当前无显式 `order/priority`。鉴权、缓存等顺序敏感场景以加载顺序约定覆盖。

### 7. 在 `onModError` 之外的生命周期方法里吞掉错误

`onModLoading` / `onModLoaded` / `onModUnloading` / `onModUnloaded` 抛错一律视为该 Mod 失败。想「初始化失败也要成功加载」是反模式——那会让「加载成功」不可信。

### 8. 图外引用导致级联扫描失效

只有声明在 `dependencies` 里的依赖才会被级联扫描到。经 setter / 全局变量 / 事件闭包获得的引用不在依赖闭包内，卸载时被依赖方不会感知。

## FAQ

**Q：为什么 `runSys` 不返回 Promise？**
A：设计上入口层不持有事件总线，成败一律经事件表达。需要等待批次结束时，用观测 Mod 在终态事件里 resolve 一个 Promise（终态是等待型 emit，listener 完成时机对宿主可见）。

**Q：`loadMods` 后没有 await 就调用 `unloadMods` 会怎样？**
A：二者完全串行、按调用顺序排队，第二次调用会在第一次彻底结束后执行，不需要额外同步。但不要依赖「立即生效」的错觉——逻辑上它仍是后一个任务。

**Q：可以在 `loadMods` 里一次传多个互不相关的 Mod 吗？**
A：可以。批内按依赖拓扑处理，fail-fast 只在**本批首个失败**时中止未尝试者；无依赖关系的 Mod 互不影响。

**Q：`strict: true` 什么时候用？**
A：当你希望「不允许任何依赖悬空」时（如部署脚本要求全部就绪）；默认允许 Pending 是为了支持分批加载 / 动态激活。

**Q：`Pending` 会一直存在吗？**
A：只有依赖始终不被满足才会残留。`runSys` 结束仍 Pending 会以 `sys:error` 汇总（含 missing 清单）；`loadMods` 默认 resolve，`strict: true` reject。依赖方后续上线时，settle 扫描会自动激活它们。

**Q：wrap 和 replace 能同时作用于同一服务吗？**
A：可以，且正交：replace 决定「是谁」（解析层替换实现），wrap 决定「怎么调」（调用链包装）。replace 切换实现时 wrap 无需重绑。

**Q：服务可以是函数吗？**
A：可以。`IService = object`，函数形态由工厂返回即可，DI 用法一致；但 generator / async generator 形态不可被 wrap 拦截。

**Q：`env` 和 `args` 会合并吗？**
A：不会，二者独立注入、互不合并，组合优先级移交消费方（推荐 Mod 内封装 ConfigService：args 是显式意图优先，env 是环境事实兜底）。`env` 的探测环境同名键覆盖宿主默认值（部署权威）。

**Q：自定义事件怎么写？**
A：通过 declaration merging 向 `ModEventMap` 追加条目（见[生命周期与事件](./04-lifecycle-and-events.zh.md)），不要在调用侧放宽为 `string` / `any`。

**Q：除了本文档还有哪里可以参考？**
A：机制原理与设计取舍见 [设计文档](../docs-design/readme.md)；包内类型定义（`packages/modsys/src/types.ts`）是契约的唯一事实来源，IDE 悬停即可查看完整注释。

## 排查手段速查

| 现象 | 先查什么 |
| --- | --- |
| 批次「静默失败」 | 是否有观测 Mod 且排在失败者之前？ |
| 加载期报错指向某 Mod | `dependencies` 前缀 / 别名 / 可见性是否正确？接口标签是否冲突？ |
| Mod 停在 Pending | 监听 `mod:pending` 看 `missing`；确认依赖方是否已加载 |
| 替换后行为没变 | replace 切面是否真的加载成功？观察 `proxy:bound` 事件 |
| 卸载后依赖方异常 | 依赖方处于 Pending 窗口属预期；确认引用调用时机 |

> 通用调试技巧：给观测 Mod 转发全部 `mod:*` / `service:*` / `proxy:*` 事件并打印，是理解加载时序最快的方式。
