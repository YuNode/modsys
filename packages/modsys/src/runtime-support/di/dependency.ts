/**
 * di.dependency：把 DependencyDesc 字符串解析为结构化引用。
 *
 * 四种引用（显式前缀，无歧义）：
 * - 接口引用：'<alias>=interface:IXxxService'（必须带别名，剩余须为 I 开头的 InterfaceTag）
 * - 跨 Mod 引用：'mod:<modName>.<serviceTag>'（按第一个 '.' 切分；可带别名）
 * - 系统命名空间引用：'sys:env' / 'sys:args'（别名可省略，缺省取目标名；白名单外报错）
 * - Mod 内引用：'<serviceTag>'（不得含 '.'；可带别名）
 *
 * 字段名（别名）规则：显式 `<alias>=` 优先，否则取引用末段的 serviceTag。
 * 非法格式一律同步抛错，错误信息含原始串。
 */

import type { DependencyDesc, InterfaceTag } from '../../types.js'

export type DependencyKind = 'interface' | 'mod' | 'sys' | 'local'

/** 系统命名空间引用目标（当前封闭白名单） */
export type SysTarget = 'env' | 'args'

export interface ParsedDependency {
  /** 原始描述串（诊断用） */
  desc: DependencyDesc
  /** 注入到 options 的字段名 */
  alias: string
  kind: DependencyKind
  /** kind === 'interface' */
  interfaceTag?: InterfaceTag
  /** kind === 'mod' | 'local' */
  modName?: string
  /** kind === 'mod' | 'local' */
  serviceTag?: string
  /** kind === 'sys'：目标名（'env' | 'args'） */
  sysTarget?: SysTarget
}

export function parseDependency(desc: DependencyDesc): ParsedDependency {
  const text = desc.trim()
  if (text.length === 0) {
    throw new Error(`[modsys] invalid dependency descriptor "${desc}": empty string`)
  }

  const eqCount = countOccurrences(text, '=')
  if (eqCount > 1) {
    throw new Error(`[modsys] invalid dependency descriptor "${desc}": "=" appears more than once`)
  }

  let alias: string | undefined
  let ref = text
  if (eqCount === 1) {
    const idx = text.indexOf('=')
    alias = text.slice(0, idx).trim()
    ref = text.slice(idx + 1).trim()
    if (alias.length === 0) {
      throw new Error(`[modsys] invalid dependency descriptor "${desc}": empty alias before "="`)
    }
    if (ref.length === 0) {
      throw new Error(`[modsys] invalid dependency descriptor "${desc}": empty reference after "="`)
    }
  }

  if (ref.startsWith('interface:')) {
    const tag = ref.slice('interface:'.length).trim()
    if (!/^I\S+$/.test(tag)) {
      throw new Error(
        `[modsys] invalid interface reference "${desc}": interface tag must start with "I" (got "${tag}")`,
      )
    }
    if (alias === undefined) {
      throw new Error(`[modsys] invalid interface reference "${desc}": interface reference requires an explicit alias`)
    }
    return { desc, alias, kind: 'interface', interfaceTag: tag as InterfaceTag }
  }

  if (ref.startsWith('mod:')) {
    const rest = ref.slice('mod:'.length)
    const dot = rest.indexOf('.')
    if (dot <= 0) {
      throw new Error(`[modsys] invalid cross-mod reference "${desc}": missing "<modName>.<serviceTag>"`)
    }
    const modName = rest.slice(0, dot)
    const serviceTag = rest.slice(dot + 1)
    if (modName.length === 0 || serviceTag.length === 0) {
      throw new Error(`[modsys] invalid cross-mod reference "${desc}": missing mod name or service tag`)
    }
    if (serviceTag.includes('.')) {
      throw new Error(`[modsys] invalid cross-mod reference "${desc}": service tag side must not contain "."`)
    }
    return { desc, alias: alias ?? serviceTag, kind: 'mod', modName, serviceTag }
  }

  if (ref.startsWith('sys:')) {
    const target = ref.slice('sys:'.length).trim()
    if (target !== 'env' && target !== 'args') {
      throw new Error(
        `[modsys] invalid system reference "${desc}": target must be "env" or "args" (got "${target}")`,
      )
    }
    return { desc, alias: alias ?? target, kind: 'sys', sysTarget: target }
  }

  // Mod 内引用：整串作为 serviceTag，不得含 '.'；归属 Mod 由调用方（同 Mod）确定
  if (ref.includes('.')) {
    throw new Error(`[modsys] invalid local reference "${desc}": bare service tag must not contain "."`)
  }
  return { desc, alias: alias ?? ref, kind: 'local', serviceTag: ref }
}

function countOccurrences(text: string, ch: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) if (text[i] === ch) count++
  return count
}
