/**
 * utils.env：运行时环境探测（只读）。
 *
 * 按《配置设计》的优先级依次探测：Node（globalThis.process.env）→ Deno → Bun → 空对象。
 * 结果仅用于与宿主全局默认表合并（探测环境同名键优先），调用方不得修改返回值以外的进程状态。
 */

type GlobalLike = typeof globalThis & {
  process?: { env?: Record<string, string | undefined> }
  Deno?: { env?: { toObject?: () => Record<string, string> } }
  Bun?: { env?: Record<string, string | undefined> }
}

function copyStringRecord(src: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!src) return out
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

/** 探测当前运行时暴露的环境变量；无法探测时返回空对象 */
export function probeEnv(): Record<string, string> {
  const g = globalThis as GlobalLike
  if (g.process?.env && typeof g.process.env === 'object') {
    return copyStringRecord(g.process.env)
  }
  if (g.Deno?.env && typeof g.Deno.env.toObject === 'function') {
    try {
      return copyStringRecord(g.Deno.env.toObject())
    } catch {
      return {}
    }
  }
  if (g.Bun?.env && typeof g.Bun.env === 'object') {
    return copyStringRecord(g.Bun.env)
  }
  return {}
}
