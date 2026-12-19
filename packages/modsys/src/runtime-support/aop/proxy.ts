/**
 * aop.proxy：IMod.proxies 的归一化（纯函数）。
 *
 * - 归一化结果按下标生成记录键，保证校验 / 绑定 / 卸载 / settle 全程同序；
 * - replace 模式补 method: null，使两种模式共享同一记录结构（waiting/active）。
 */

import type {
  DependencyDesc,
  IMod,
  IProxyDef,
  IServiceImpl,
  InterceptorHandlerFactory,
} from '../../types.js'

/** 归一化后的代理声明：seq 为合并数组下标 */
export type NormalizedProxyDef<TTarget extends object = any, Opts = any> =
  | {
      mode: 'wrap'
      target: string
      method: string | null
      dependencies: DependencyDesc[]
      handler: InterceptorHandlerFactory<TTarget, Opts>
    }
  | {
      mode: 'replace'
      target: string
      /** replace 无方法维度，记录结构统一用 null */
      method: null
      dependencies: DependencyDesc[]
      serviceImpl: IServiceImpl<TTarget>
    }

/** 归一化代理声明：按 IMod.proxies 声明序输出 */
export function normalizeProxies(def: IMod): NormalizedProxyDef[] {
  const out: NormalizedProxyDef[] = []
  for (const p of def.proxies ?? []) out.push(normalizeOne(p))
  return out
}

function normalizeOne(p: IProxyDef): NormalizedProxyDef {
  if ((p as { mode?: string }).mode === 'replace') {
    const r = p as Extract<IProxyDef, { mode: 'replace' }>
    return { mode: 'replace', target: r.target, method: null, dependencies: r.dependencies ?? [], serviceImpl: r.serviceImpl }
  }
  const w = p as Exclude<IProxyDef, { mode: 'replace' }>
  return { mode: 'wrap', target: w.target, method: w.method ?? null, dependencies: w.dependencies ?? [], handler: w.handler }
}

/** 判别守卫 */
export function isReplaceProxy(p: NormalizedProxyDef): boolean {
  return p.mode === 'replace'
}
