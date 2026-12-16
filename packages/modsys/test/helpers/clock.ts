/** 确定性时钟：替换 utils/clock 为自增序列，使 timestamp 可精确断言且复跑稳定。 */
import { resetClock, setClock } from '../../src/utils/clock.js'

export interface SequenceClock {
  current: () => number
  advance: (n?: number) => number
}

export function installSequenceClock(start = 0, step = 1): SequenceClock {
  let t = start
  setClock(() => (t += step))
  return {
    current: () => t,
    advance: (n = 1) => (t += n * step),
  }
}

export function uninstallClock(): void {
  resetClock()
}
