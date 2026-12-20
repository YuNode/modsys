/**
 * actions.shared.lifecycle：Mod 生命周期服务的事件分发与抛错语义。
 *
 * - 生命周期服务**独立于 serviceDefs**：由引擎在加载早期（早于任何服务实例化）创建，
 *   因此 `onModLoading` 有实例可用；失败回滚只作用于 serviceDefs 服务，生命周期实例始终存活，
 *   因此 `onModError` 也可用。
 * - 非 error 钩子抛错 = 该 Mod 失败（向上传播，由调用方走既有回滚 / 失败路径）；
 *   `onModError` 抛错被容器忽略，不改变已判定的成败。
 */

import type { IModLifecycleEvent, IModLifecycleService } from '../../types.js'

/** 按事件分发到生命周期服务实例；未实现的方法跳过，抛错向上传播 */
export async function dispatchLifecycle(
  inst: IModLifecycleService | undefined,
  evt: IModLifecycleEvent,
): Promise<void> {
  if (!inst) return
  switch (evt.event) {
    case 'mod:loading':
      await inst.onModLoading?.(evt)
      break
    case 'mod:loaded':
      await inst.onModLoaded?.(evt)
      break
    case 'mod:error':
      await inst.onModError?.(evt)
      break
    case 'mod:unloading':
      await inst.onModUnloading?.(evt)
      break
    case 'mod:unloaded':
      await inst.onModUnloaded?.(evt)
      break
  }
}

/** 吞错版：仅用于 `onModError`（其抛错不改变已判定的成败） */
export async function dispatchLifecycleSwallow(
  inst: IModLifecycleService | undefined,
  evt: IModLifecycleEvent,
): Promise<void> {
  try {
    await dispatchLifecycle(inst, evt)
  } catch {
    // 忽略：不改变已判定的成败
  }
}
