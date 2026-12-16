/**
 * actions.shared.lifecycle：IModLifecycle 钩子的统一调度与抛错语义。
 *
 * - onModLoading / onModLoaded / onModUnloading / onModUnloaded：抛错一律**触发失败判定**
 *   （视为该 Mod 失败，由调用方走失败回滚路径）；异步钩子同样被等待并同等对待。
 * - onModError：统一在失败判定之后、mod:error 之前触发；其自身抛错被容器忽略，
 *   不改变已判定的成败。
 */

import type { IMod, IInstanceService } from '../../types.js'

type HookName = 'onModLoading' | 'onModLoaded' | 'onModUnloading' | 'onModUnloaded'

function isThenable(v: unknown): v is Promise<unknown> {
  return typeof v === 'object' && v !== null && typeof (v as any).then === 'function'
}

/** 调用非 error 钩子；抛错（含异步 reject）向上传播 = 该 Mod 失败 */
export async function callModHook(
  mod: IMod,
  hook: HookName,
  ...args: unknown[]
): Promise<void> {
  const fn = mod.lifecycle?.[hook] as ((...a: unknown[]) => unknown) | undefined
  if (!fn) return
  const result = (fn as (...a: unknown[]) => unknown)(...args)
  if (isThenable(result)) await result
}

/** 调用 onModError；其自身抛错被忽略，不改变失败结论 */
export async function callModErrorHook(mod: IMod, error: unknown): Promise<void> {
  const fn = mod.lifecycle?.onModError
  if (!fn) return
  try {
    const result = (fn as (mod: IMod, error: unknown) => unknown)(mod, error)
    if (isThenable(result)) await result
  } catch {
    // 忽略：不改变已判定的成败
  }
}

/** onModLoaded / onModUnloaded 的 payload 形态 */
export type InstancedServices = Record<string, IInstanceService>
