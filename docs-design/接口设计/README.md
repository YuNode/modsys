

# 接口设计

本目录是框架「外部接口」层面的设计说明：先讲清对外的契约与基本用法，再展开内部机制细节。

## 文档索引

### 1. [外部接口和基本使用设计](./外部接口和基本使用设计.md)

对外契约与上手指南，**建议先读**。内容包括：

- 导出实例 `runSys` 与终态事件契约
- 导出类型：`IMod`（含 `interceptors`）/ `IServiceDef` / `ModStatus` / `IInterceptorDef` / `IReplaceModsOptions` / `IEventService` / `ModEventMap` 等
- 基本使用：服务定义、依赖注入的三种引用形式、函数形态服务、失败感知
- 推荐代码风格、命名约定与文件组织
- 内置 `runtime` Mod：`ISysService` / `IEventService`
- 可选扩展用法：拦截器（切面 Mod）与 `replaceMods` 替换（详见下文 3 / 4）

### 2. [使用细节设计](./使用细节设计.md)

机制细节参考，**按需查阅**。内容包括：

- DI 机制：依赖解析规则、可见性、接口标签生命周期、循环依赖与终态差异
- 加载时序契约：入口判定、成功路径时序、部分成功回滚、失败归属、生命周期钩子时序
- 卸载与替换时序：级联 Pending、状态机、卸载时序、串行执行、替换语义

### 3. [拦截器设计](./拦截器设计.md)

方法级行为扩展（不改目标 Mod 源码改写其服务方法逻辑），**可选扩展**。内容包括：

- 切面即 Mod：`IMod.interceptors` 声明式拦截器，启停复用加载 / 卸载时序
- 中间件语义：`ctx` + `next`、洋葱序、短路与入参 / 返回值改写、错误传播
- 绑定 / waiting / 重绑规则、`interceptor:bound` / `interceptor:unbound` 事件
- 实现映射（`aop.interceptor` 模块）、MVP 边界与已知限制

### 4. [替换机制设计](./替换机制设计.md)

服务 / Mod 的替换机制（换实现身份与契约），**可选扩展**。内容包括：

- 先卸后载语义（幂等规则下「重载」≠ 重新 load）
- 重组式替换：`IMod` 为纯数据，复制定义 + 换 `serviceImpl` + 同名替换
- 单任务 API `ISysService.replaceMods`：窗口最小化、失败与可选回滚语义
- 事件复用与可选 `mod:replaced` 汇总、实现映射、MVP 边界与非目标

### 5. [配置设计](./配置设计.md)

配置的声明、解析与注入机制，**可选实践**。内容包括：

- 双对象模型：`env`（探测环境 + 宿主全局默认，不合并）与 `args`（per-Mod 显式入参）各自独立注入；不注册为服务、不进事件、不可拦截，`IMod` 不设 config 字段
- 引用语法：`env=sys:env` / `cfg=sys:args`（`sys:` 系统命名空间）；宿主经 `ISysOptions`（`runSys` / `loadMods` / `replaceMods`）设置并按 Mod 持久化；组合优先级移交消费方（推荐 Mod 内封装 ConfigService）
- 规则与落地：解析分支、`sysOpts` 重建语义、失败归属、MVP 边界与落地清单

## 相关文档

- [设计总览](../readme.md)
- [实现设计](../实现设计/README.md)

