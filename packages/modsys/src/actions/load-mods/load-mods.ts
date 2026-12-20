/**
 * actions.load-mods：ISysService.loadMods 用例。
 *
 * - 入队（完全串行）；禁止在 service 实例化期间调用（重入防护）；
 * - 驱动 shared 引擎，任务结束后统一执行一次 settle；
 * - fail-fast：本批首个失败即中止；死锁（本批内部闭环、无外部供给）按普通加载失败 reject；
 * - strict：残留 Pending 即 reject；默认允许结果中存在 Pending 并 resolve。
 */

import type { DependencyDesc, IEventService, ILoadModsOptions, IMod, IServiceDef, ModErrorEntry } from '../../types.js'
import { ModStatus } from '../../types.js'
import { Registry } from '../../runtime-support/di/registry.js'
import { parseDependency } from '../../runtime-support/di/dependency.js'
import type { GraphServiceNode } from '../../runtime-support/graph/dep-graph.js'
import { SysStateStore } from '../../sys-state/store.js'
import { SharedEngine, settle, type BatchResult, type SharedContext } from '../shared/index.js'
import { createQueue } from '../../utils/queue.js'
import { makeErrorEntry, makeSysErrorPayload } from '../../utils/errors.js'
import { now } from '../../utils/clock.js'

export interface LoadBatchOutcome extends BatchResult {
  /** settle 阶段（自动激活 / 拦截器绑定）产生的失败条目 */
  autoErrors: ModErrorEntry[]
}

export type LoadModsUseCase = (mods: IMod[], opts?: ILoadModsOptions) => Promise<LoadBatchOutcome>

export function createLoadModsUseCase(ctx: SharedContext): LoadModsUseCase {
  const engine = new SharedEngine(ctx)
  // 与 unload / replace 用例共用同一串行链，保证跨 API 完全串行
  const queue = ctx.queue ?? createQueue()

  return (mods: IMod[], opts?: ILoadModsOptions): Promise<LoadBatchOutcome> => {
    assertCallableContext(engine)
    rejectReservedNames(mods)
    return queue.enqueue(async () => {
      const result = await engine.loadBatch(mods, opts?.sys)
      const settled = await settle(engine)

      if (result.errors.length > 0) {
        throw makeSysErrorPayload(result.errors, result.aborted)
      }

      // 死锁：仍 Pending 且「本批内部闭环、无外部供给」→ 按普通加载失败处理
      const deadlock = await detectDeadlock(engine)
      if (deadlock) {
        throw makeSysErrorPayload([deadlock])
      }

      // settle 可能已激活（或失败）部分 Pending：以 store 现状重算「结束时仍 Pending」
      const remainingPending = [
        ...new Set(engine.store.listMods().filter((m) => m.state === ModStatus.Pending).map((m) => m.name)),
      ]

      if (opts?.strict && remainingPending.length > 0) {
        throw makeSysErrorPayload(makePendingEntries(engine, remainingPending))
      }

      return { ...result, pending: remainingPending, autoErrors: settled.autoErrors }
    })
  }
}

/** 重入防护：service 实例化（构造器 / 工厂同步执行）期间禁止 load / unload（per-container 窗口） */
function assertCallableContext(engine: SharedEngine): void {
  if (engine.isInsideInstantiation()) {
    throw new Error(
      '[modsys] reentrant call: loadMods / unloadMods must not be invoked during service instantiation; use event callbacks instead',
    )
  }
}

export function rejectReservedNames(mods: IMod[]): void {
  for (const mod of mods) {
    if (mod.name === 'runtime') {
      throw new Error('[modsys] "runtime" is a reserved mod name and cannot be loaded by the host')
    }
  }
}

function makePendingEntries(engine: SharedEngine, pending: string[]): ModErrorEntry[] {
  return pending.map((name) => {
    const rec = engine.store.getMod(name)
    const def = rec?.def ?? ({ name, serviceDefs: [] } as IMod)
    const missing = rec ? summarizeMissing(rec.services ? [...rec.services.values()] : []) : []
    return makeErrorEntry(
      name,
      def,
      new Error(`[modsys] mod "${name}" remains pending (missing: ${missing.length ? missing.join(', ') : 'unknown'})`),
    )
  })
}

function summarizeMissing(services: Array<{ missing?: string[] }>): string[] {
  const all: string[] = []
  for (const s of services) all.push(...(s.missing ?? []))
  return [...new Set(all)]
}

/* ------------------------------ 死锁检测 ------------------------------ */

/**
 * 对待定 Pending 的服务构图（边 = 指向「同样 Pending」节点的依赖引用），DFS 找环。
 * 命中环说明本批内部闭环且无外部供给——永远不会被满足，属死锁。
 */
async function detectDeadlock(engine: SharedEngine): Promise<ModErrorEntry | null> {
  const store: SysStateStore = engine.store
  const registry: Registry = engine.registry
  const pending = store.findPending()
  if (pending.length === 0) return null

  const nodes: GraphServiceNode[] = pending.map((s) => {
    const def = store.getMod(s.modName)?.def
    const sd = def?.serviceDefs.find((d) => d.serviceTag === s.serviceTag)
    return {
      key: `${s.modName}.${s.serviceTag}`,
      modName: s.modName,
      serviceTag: s.serviceTag,
      depDescs: (sd?.dependencies ?? []) as DependencyDesc[],
      interfaceTag: sd?.serviceInterfaceTag,
    }
  })
  const nodeByKey = new Map(nodes.map((n) => [n.key, n]))
  const adj = new Map<string, string[]>()
  for (const n of nodes) {
    const edges: string[] = []
    for (const desc of n.depDescs) {
      let targetKey: string | undefined
      try {
        const p = parseDependency(desc)
        if (p.kind === 'local') targetKey = `${n.modName}.${p.serviceTag}`
        else if (p.kind === 'mod') targetKey = `${p.modName}.${p.serviceTag}`
        else if (p.kind === 'interface') {
          const provider = nodes.find((x) => x.interfaceTag === p.interfaceTag)
          targetKey = provider?.key
        }
        // sys: 引用不构成 Pending 节点间的依赖边
      } catch {
        continue
      }
      if (targetKey && targetKey !== n.key && nodeByKey.has(targetKey)) edges.push(targetKey)
    }
    adj.set(n.key, edges)
  }

  // DFS 三色标记找环
  const color = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const cycle: string[] = []

  const dfs = (key: string): boolean => {
    color.set(key, 'visiting')
    stack.push(key)
    for (const next of adj.get(key) ?? []) {
      const c = color.get(next)
      if (c === 'visiting') {
        const at = stack.indexOf(next)
        cycle.push(...stack.slice(at), next)
        return true
      }
      if (c === undefined && dfs(next)) return true
    }
    stack.pop()
    color.set(key, 'done')
    return false
  }

  for (const n of nodes) {
    if (!color.has(n.key) && dfs(n.key)) break
  }
  if (cycle.length === 0) return null

  const modNames: string[] = []
  for (const key of cycle) {
    const modName = key.slice(0, key.lastIndexOf('.'))
    if (!modNames.includes(modName)) modNames.push(modName)
  }
  const error = new Error(`[modsys] circular dependency detected: ${[...new Set(cycle)].join(' -> ')}`)

  // 归属：环上各 Mod 全部转 Error 并各自广播 mod:error；汇总条目取环上首个 Mod
  for (const modName of modNames) {
    const rec = store.getMod(modName)
    store.markModError(modName, error)
    const def = rec?.def ?? ({ name: modName, serviceDefs: [] } as IMod)
    // 等待型 emit：保证 mod:error 的 listener 完成后才进入终态事件（契约一致性）
    await engine.bus.emit('mod:error', { modName, mod: def, error, timestamp: now() })
  }
  const first = modNames[0]
  const firstRec = store.getMod(first)
  return makeErrorEntry(first, firstRec?.def ?? ({ name: first, serviceDefs: [] } as IMod), error)
}
