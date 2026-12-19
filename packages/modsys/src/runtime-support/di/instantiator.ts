/**
 * di.instantiator：类 / 工厂判定、options 组装、实例化。
 *
 * - 类判定：函数体以 class 语法开头为主判定（Node 原生支持 class，无需降级编译）；
 * - options 组装：按 dependencies 的别名映射注入（字段名 = 别名或引用末段 serviceTag）；
 * - 实例化：构造器同步执行；工厂结果若为 Promise 则被 await（由上层异步编排）。
 */

import type { DependencyDesc, IServiceImpl, IService } from '../../types.js'
import { parseDependency, type ParsedDependency } from './dependency.js'

/**
 * resolver 由上层注入：把解析后的引用解析为真实实例（含可见性等校验）。
 * 返回值允许为非服务值——`sys:` 引用解析为运行时上下文对象（env / args）。
 */
export type DependencyResolver = (parsed: ParsedDependency, desc: DependencyDesc) => unknown

export function isClassConstructor(fn: Function): boolean {
  const src = Function.prototype.toString.call(fn)
  // 去掉前导空白与注释
  const cleaned = src.replace(/^(?:\s|\/\*[\s\S]*?\*\/|(?:\/\/[^\n]*\n))*/, '')
  return /^class[\s{]/.test(cleaned)
}

export function instantiateService(impl: IServiceImpl<IService, any>, options: any): IService | Promise<IService> {
  if (typeof impl !== 'function') {
    throw new Error('[modsys] invalid serviceImpl: must be a class constructor or a factory function')
  }
  if (isClassConstructor(impl as unknown as Function)) {
    return new (impl as unknown as new (options: any) => IService)(options)
  }
  return (impl as unknown as (options: any) => IService | Promise<IService>)(options)
}

/**
 * 按 dependencies 组装强类型 options：字段名 = 别名（显式 alias 或引用末段）。
 * 值为服务实例；`sys:` 引用则为容器组装的只读上下文值（env / args）。
 */
export function buildOptions(
  deps: DependencyDesc[] | undefined,
  resolver: DependencyResolver,
): Record<string, unknown> {
  const options: Record<string, unknown> = {}
  for (const desc of deps ?? []) {
    const parsed = parseDependency(desc)
    options[parsed.alias] = resolver(parsed, desc)
  }
  return options
}
