import type { IMod, ModErrorEntry, SysErrorPayload } from '../types.js'
import { now } from './clock.js'

/** 组装单个 Mod 的失败条目（sys:error / reject 值使用） */
export function makeErrorEntry(modName: string, mod: IMod, error: unknown): ModErrorEntry {
  return { modName, mod, error }
}

/** 组装 SysErrorPayload（与 'sys:error' 事件同款） */
export function makeSysErrorPayload(errors: ModErrorEntry[], aborted?: string[]): SysErrorPayload {
  return {
    errors,
    ...(aborted && aborted.length ? { aborted } : {}),
    timestamp: now(),
  }
}
