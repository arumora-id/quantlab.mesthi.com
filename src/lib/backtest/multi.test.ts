import { describe, expect, it } from 'vitest'
import { computeMulti } from './multi'
import type { Setup } from './rules'
import type { BacktestConfig, Candle } from './types'

const DAY = 86_400
const trend = (n: number, step: number, start = 0): Candle[] =>
  Array.from({ length: n }, (_, i) => {
    const p = 100 * (1 + step) ** i
    return { time: (start + i) * DAY, open: p, high: p * 1.001, low: p * 0.999, close: p, volume: 1 }
  })

// always long once the close is above 0
const alwaysLong: Setup = {
  name: 'long',
  indicators: [],
  entryLong: { mode: 'all', conditions: [{ left: { kind: 'price', field: 'close' }, op: '>', right: { kind: 'number', value: 0 } }] },
  exitLong: { mode: 'all', conditions: [] },
  entryShort: { mode: 'all', conditions: [] },
  exitShort: { mode: 'all', conditions: [] },
}
const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 0, slippageBps: 0, allowShort: false, leverage: 1, stopLossPct: 0, takeProfitPct: 0 }

describe('computeMulti', () => {
  const coins = [
    { symbol: 'UPUSDT', candles: trend(200, 0.01) },
    { symbol: 'DOWNUSDT', candles: trend(200, -0.01) },
    { symbol: 'LATEUSDT', candles: trend(100, 0.01, 100) },
  ]

  it('summarises the spread across coins', () => {
    const r = computeMulti({ coins, setup: alwaysLong, config: cfg, oosPct: 30, weighting: 'equal', interval: '1d', trials: 1 })
    expect(r.rows.map((x) => x.symbol)).toEqual(['UPUSDT', 'DOWNUSDT', 'LATEUSDT'])
    expect(r.summary.total).toBe(3)
    expect(r.summary.profitable).toBe(2)
    expect(r.rows[0].oos).not.toBeNull()
    expect(r.portfolio!.equity).toHaveLength(200)
    expect(r.portfolio!.oos).not.toBeNull()
  })

  it('equal weight: an always-long portfolio tracks the same-weight buy & hold', () => {
    const r = computeMulti({ coins: coins.slice(0, 2), setup: alwaysLong, config: cfg, oosPct: 0, weighting: 'equal', interval: '1d', trials: 1 })
    const last = r.portfolio!.equity.at(-1)!
    // the strategy starts one bar later than buy & hold, otherwise identical
    expect(last.equity / last.benchmark).toBeGreaterThan(0.95)
    expect(last.equity / last.benchmark).toBeLessThan(1.05)
  })

  it('vol weighting runs and gives a finite result', () => {
    const r = computeMulti({ coins, setup: alwaysLong, config: cfg, oosPct: 30, weighting: 'vol', interval: '1d', trials: 1 })
    expect(Number.isFinite(r.portfolio!.metrics.totalReturn)).toBe(true)
    expect(r.robustness.stats.coins?.total).toBe(3)
  })
})
