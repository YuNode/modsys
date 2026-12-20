/**
 * lifecycle-observe.owner：「当前正代表某 Mod 执行」的窗口标记。
 *
 * 引擎在以下窗口写入标记，供 `registerLifecycleObserveDef` 捕获注册归属：
 * - service / lifecycle.service / wrap handler 工厂执行期间（复用 enterInstantiation 成对点）；
 * - 生命周期方法（onMod*）调用期间。
 *
 * 窗口外（事件回调、定时器等）标记为 null：注册仍被允许，但不归属任何 Mod，
 * 需调用方自行使用返回的注销函数（见《生命周期观察》）。
 *
 * 全框架串行执行（load / unload 互斥且完全串行），模块级变量足够，无需代际机制。
 */

let currentOwner: string | null = null

/** 进入 / 离开注册归属窗口；引擎成对调用 */
export function setLifecycleOwner(name: string | null): void {
  currentOwner = name
}

/** 当前注册归属窗口对应的 Mod 名；null 表示窗口外 */
export function currentLifecycleOwner(): string | null {
  return currentOwner
}
