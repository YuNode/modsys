/**
 * 契约测试（类型级，type-only）：ModEventMap 各事件 payload 的必填字段与类型约束。
 *
 * 本文件不产生运行时用例（不被 node --test 发现），仅由 `tsc --noEmit`
 * （见 package.json 的 typecheck 脚本，覆盖 tsconfig.test.json 全部测试文件）做编译期检查。
 *
 * 说明：IInterceptorDef.target / IServiceDef.dependencies 的**字符串格式**（裸 tag 不接受等）
 * 属运行期校验，编译期不校验——此处不作为断言。
 */
import type { IInstanceService, IMod, ModErrorEntry, ModEventMap } from '../../src/types.js'

type Expect<T extends true> = T
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/* ------------------------------ sys:* ------------------------------ */

type _SysReadyTimestamp = Expect<Equal<ModEventMap['sys:ready']['timestamp'], number>>

type _SysErrorErrors = Expect<Equal<ModEventMap['sys:error']['errors'], ModErrorEntry[]>>
type _SysErrorAborted = Expect<Equal<ModEventMap['sys:error']['aborted'], string[] | undefined>>
type _SysErrorTimestamp = Expect<Equal<ModEventMap['sys:error']['timestamp'], number>>

/* ------------------------------ mod:* ------------------------------ */

type _ModPendingModName = Expect<Equal<ModEventMap['mod:pending']['modName'], string>>
type _ModPendingMissing = Expect<Equal<ModEventMap['mod:pending']['missing'], string[]>>
type _ModPendingTimestamp = Expect<Equal<ModEventMap['mod:pending']['timestamp'], number>>

type _ModLoadingModName = Expect<Equal<ModEventMap['mod:loading']['modName'], string>>
type _ModLoadingMod = Expect<Equal<ModEventMap['mod:loading']['mod'], IMod>>
type _ModLoadingTimestamp = Expect<Equal<ModEventMap['mod:loading']['timestamp'], number>>

type _ModLoadedMod = Expect<Equal<ModEventMap['mod:loaded']['mod'], IMod>>
type _ModLoadedInstanced = Expect<
  Equal<ModEventMap['mod:loaded']['instancedServices'], Record<string, IInstanceService>>
>
type _ModLoadedTimestamp = Expect<Equal<ModEventMap['mod:loaded']['timestamp'], number>>

type _ModErrorModName = Expect<Equal<ModEventMap['mod:error']['modName'], string>>
type _ModErrorMod = Expect<Equal<ModEventMap['mod:error']['mod'], IMod>>
type _ModErrorError = Expect<Equal<ModEventMap['mod:error']['error'], any>>

type _ModUnloadingModName = Expect<Equal<ModEventMap['mod:unloading']['modName'], string>>
type _ModUnloadingMod = Expect<Equal<ModEventMap['mod:unloading']['mod'], IMod>>

type _ModUnloadedModName = Expect<Equal<ModEventMap['mod:unloaded']['modName'], string>>
type _ModUnloadedTimestamp = Expect<Equal<ModEventMap['mod:unloaded']['timestamp'], number>>

/* ------------------------------ service:* ------------------------------ */

type _ServiceLoadedModName = Expect<Equal<ModEventMap['service:loaded']['modName'], string>>
type _ServiceLoadedTag = Expect<Equal<ModEventMap['service:loaded']['serviceTag'], string>>
type _ServiceLoadedService = Expect<Equal<ModEventMap['service:loaded']['service'], object>>
type _ServiceLoadedTimestamp = Expect<Equal<ModEventMap['service:loaded']['timestamp'], number>>

type _ServiceUnloadedModName = Expect<Equal<ModEventMap['service:unloaded']['modName'], string>>
type _ServiceUnloadedTag = Expect<Equal<ModEventMap['service:unloaded']['serviceTag'], string>>
type _ServiceUnloadedTimestamp = Expect<Equal<ModEventMap['service:unloaded']['timestamp'], number>>

/* ------------------------------ interceptor:* ------------------------------ */

/** method 为 null 表示全方法模式（见《拦截器设计》） */
type _InterceptorBoundMethod = Expect<Equal<ModEventMap['interceptor:bound']['method'], string | null>>
type _InterceptorBoundTarget = Expect<Equal<ModEventMap['interceptor:bound']['target'], string>>
type _InterceptorBoundModName = Expect<Equal<ModEventMap['interceptor:bound']['modName'], string>>

type _InterceptorUnboundMethod = Expect<Equal<ModEventMap['interceptor:unbound']['method'], string | null>>
type _InterceptorUnboundTarget = Expect<Equal<ModEventMap['interceptor:unbound']['target'], string>>

/* ------------------------------ mod:replaced ------------------------------ */

type _ModReplacedList = Expect<
  Equal<ModEventMap['mod:replaced']['replaced'], Array<{ from: IMod; to: IMod }>>
>
type _ModReplacedTimestamp = Expect<Equal<ModEventMap['mod:replaced']['timestamp'], number>>
