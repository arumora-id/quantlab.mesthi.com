import { describe, expect, it } from 'vitest'
import { computeMetrics } from './metrics'
import { analyzeRobustness, bootstrapMeanCI, deflatedSharpe, normCdf, normInv, type RobustnessInput } from './robustness'
import type { EquityPoint, Trade } from './types'

const DAY = 86_400

function curve(rets: number[], bench: number[]): EquityPoint[] {
  let e = 10_000
  let b = 10_000
  const out: EquityPoint[] = [{ time: 0, equity: e, benchmark: b }]
  rets.forEach((r, i) => {
    e *= 1 + r
    b *= 1 + bench[i]
    out.push({ time: (i + 1) * DAY, equity: e, benchmark: b })
  })
  return out
}
const trade = (r: number): Trade => ({ side: 1, entryTime: 0, entryPrice: 1, exitTime: 1, exitPrice: 1, pnl: r * 100, returnPct: r, bars: 1, exitReason: 'signal' })

function input(rets: number[], tradeRets: number[], extra: Partial<RobustnessInput> = {}): RobustnessInput {
  const bench = rets.map((_, i) => (i % 2 ? 0.02 : -0.019))
  const equity = curve(rets, bench)
  const trades = tradeRets.map(trade)
  const metrics = computeMetrics(equity, trades, rets.length, 10_000)
  return { tradeReturns: tradeRets, equity, metrics, gross: metrics, is: metrics, oos: metrics, trials: 1, ...extra }
}

describe('statistics helpers', () => {
  it('normal CDF and its inverse agree', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6)
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3)
    for (const p of [0.01, 0.2, 0.5, 0.9, 0.999]) expect(normCdf(normInv(p))).toBeCloseTo(p, 5)
  })

  it('bootstrap is reproducible and brackets the mean', () => {
    const x = [0.01, 0.02, -0.01, 0.03, 0.0, 0.015, 0.02, -0.005]
    const a = bootstrapMeanCI(x, 1000, 0.9)!
    expect(bootstrapMeanCI(x, 1000, 0.9)).toEqual(a)
    const mu = x.reduce((s, v) => s + v, 0) / x.length
    expect(a[0]).toBeLessThan(mu)
    expect(a[1]).toBeGreaterThan(mu)
    expect(bootstrapMeanCI([1, 2], 100, 0.9)).toBeNull()
  })

  it('more trials deflate the Sharpe ratio', () => {
    const r = Array.from({ length: 500 }, (_, i) => 0.001 + (i % 2 ? 0.01 : -0.01))
    const one = deflatedSharpe(r, 1, undefined, 365)!
    const many = deflatedSharpe(r, 200, undefined, 365)!
    expect(one).toBeGreaterThan(many)
  })
})

describe('analyzeRobustness', () => {
  it('no trades → untestable, with a timeframe flag when the setup needs another timeframe', () => {
    const rep = analyzeRobustness(input(Array(50).fill(0), [], { intervalMismatch: { needs: '1m', have: '1d' } }))
    expect(rep.verdict).toBe('untestable')
    expect(rep.flags.map((f) => f.code)).toEqual(expect.arrayContaining(['noTrades', 'tfMismatch']))
  })

  it('flags too few trades', () => {
    const rep = analyzeRobustness(input(Array(50).fill(0.001), [0.05, 0.04, 0.03]))
    expect(rep.flags.map((f) => f.code)).toContain('veryFewTrades')
    expect(rep.verdict).not.toBe('robust')
  })

  it('flags an out-of-sample collapse', () => {
    const good = input(Array(100).fill(0.002), Array(40).fill(0.01))
    const bad = { ...good.metrics, sharpe: -0.5, totalReturn: -0.1 }
    const rep = analyzeRobustness({ ...good, oos: bad, is: { ...good.metrics, sharpe: 2 } })
    expect(rep.flags.map((f) => f.code)).toContain('oosCollapse')
  })

  it('flags costs that eat a gross edge', () => {
    const base = input(Array(100).fill(-0.0005), Array(40).fill(-0.001))
    const rep = analyzeRobustness({ ...base, gross: { ...base.metrics, totalReturn: 0.05 } })
    expect(rep.flags.map((f) => f.code)).toContain('costsEat')
  })

  it('only one profitable coin is critical; never "robust" without a multi-coin test', () => {
    const rets = Array.from({ length: 400 }, (_, i) => 0.002 + (i % 2 ? 0.004 : -0.004))
    const base = input(rets, Array.from({ length: 120 }, (_, i) => (i % 3 ? 0.02 : -0.01)))
    expect(analyzeRobustness(base).verdict).not.toBe('robust')
    const one = analyzeRobustness({ ...base, coins: { total: 20, profitable: 1, medianReturn: -0.2, medianSharpe: -0.3, worstDrawdown: 0.6 } })
    expect(one.flags.map((f) => f.code)).toContain('oneCoin')
    expect(one.verdict).not.toBe('robust')
    const broad = analyzeRobustness({ ...base, coins: { total: 20, profitable: 17, medianReturn: 0.4, medianSharpe: 1.2, worstDrawdown: 0.3 } })
    expect(broad.verdict).toBe('robust')
  })
})
