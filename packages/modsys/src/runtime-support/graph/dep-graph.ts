/**
 * graph：以「服务」为节点的依赖图（纯函数）。
 *
 * - topoSortLocal：单个 Mod 内按 Mod 内引用（裸 tag）拓扑排序，并列者保持声明序；发现环即抛错并列出环节点。
 * - dependentsClosure：沿「被依赖边」递归收集全部直接 / 间接依赖者（含接口引用反查），供级联 Pending 扫描。
 */

import type { DependencyDesc, InterfaceTag } from '../../types.js'
import { parseDependency } from '../di/dependency.js'

export interface GraphServiceNode {
  /** 稳定键 `${modName}.${serviceTag}` */
  key: string
  modName: string
  serviceTag: string
  depDescs: DependencyDesc[]
  interfaceTag?: InterfaceTag
}

/** 对一组节点（通常同一 Mod 的 serviceDefs）做拓扑排序；仅 Mod 内引用构成边 */
export function topoSortLocal(nodes: GraphServiceNode[]): string[] {
  if (nodes.length === 0) return []

  const index = new Map<string, number>()
  for (let i = 0; i < nodes.length; i++) index.set(nodes[i].key, i)

  const indeg = new Map<string, number>()
  const adj = new Map<string, string[]>() // depKey -> dependentKeys
  for (const n of nodes) {
    indeg.set(n.key, 0)
    adj.set(n.key, [])
  }

  for (const n of nodes) {
    for (const desc of n.depDescs) {
      const parsed = parseDependency(desc)
      if (parsed.kind !== 'local') continue // 外部供给不参与本 Mod 拓扑
      const targetKey = `${n.modName}.${parsed.serviceTag}`
      if (!index.has(targetKey)) {
        throw new Error(
          `[modsys] mod "${n.modName}" service "${n.serviceTag}" depends on unknown local service "${parsed.serviceTag}" (descriptor: "${desc}")`,
        )
      }
      indeg.set(n.key, (indeg.get(n.key) ?? 0) + 1)
      adj.get(targetKey)!.push(n.key)
    }
  }

  // Kahn，ready 队列按声明序取用，保证并列节点顺序稳定
  const ready = nodes.filter((n) => (indeg.get(n.key) ?? 0) === 0).map((n) => n.key)
  const order: string[] = []
  while (ready.length > 0) {
    const current = ready.shift()!
    order.push(current)
    for (const next of adj.get(current) ?? []) {
      const d = (indeg.get(next) ?? 0) - 1
      indeg.set(next, d)
      if (d === 0) insertOrdered(ready, next, index)
    }
  }

  if (order.length !== nodes.length) {
    const cycleNodes = nodes.filter((n) => !order.includes(n.key)).map((n) => n.key)
    throw new Error(
      `[modsys] circular dependency detected among services of mod "${nodes[0].modName}": ${cycleNodes.join(' -> ')}`,
    )
  }
  return order
}

function insertOrdered(queue: string[], key: string, index: Map<string, number>): void {
  const at = queue.findIndex((k) => (index.get(k) ?? 0) > (index.get(key) ?? 0))
  if (at === -1) queue.push(key)
  else queue.splice(at, 0, key)
}

/**
 * 被依赖闭包：从种子 key 集合出发，沿被依赖边（Mod 内 / 跨 Mod / 接口引用反查）
 * 递归收集全部直接与间接依赖者，结果不含种子自身、自动去重。
 */
export function dependentsClosure(seedKeys: ReadonlySet<string>, nodes: GraphServiceNode[]): Set<string> {
  const referencedBy = new Map<string, string[]>() // targetKey -> dependentKeys
  const byInterface = new Map<InterfaceTag, string[]>()

  for (const n of nodes) {
    if (n.interfaceTag) {
      const arr = byInterface.get(n.interfaceTag) ?? []
      arr.push(n.key)
      byInterface.set(n.interfaceTag, arr)
    }
  }

  for (const n of nodes) {
    const targets = new Set<string>()
    for (const desc of n.depDescs) {
      const parsed = parseDependency(desc)
      if (parsed.kind === 'local') {
        targets.add(`${n.modName}.${parsed.serviceTag}`)
      } else if (parsed.kind === 'mod') {
        targets.add(`${parsed.modName}.${parsed.serviceTag}`)
      } else if (parsed.kind === 'interface') {
        for (const k of byInterface.get(parsed.interfaceTag!) ?? []) targets.add(k)
      }
      // sys: 引用不构成服务间依赖边
    }
    for (const t of targets) {
      const arr = referencedBy.get(t) ?? []
      arr.push(n.key)
      referencedBy.set(t, arr)
    }
  }

  const result = new Set<string>()
  const visited = new Set(seedKeys)
  const queue = [...seedKeys]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const dependent of referencedBy.get(current) ?? []) {
      if (visited.has(dependent)) continue
      visited.add(dependent)
      result.add(dependent)
      queue.push(dependent)
    }
  }
  return result
}
