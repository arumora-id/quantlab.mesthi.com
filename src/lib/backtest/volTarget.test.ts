import { describe, expect, it } from 'vitest'
import type { FundingEvent } from './funding'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { runVolTargetBacktest, VOL_TARGET_FIXED, volTargetWeights } from './volTarget'

const DAY = 86_400
function path(n: number, vol: (i: number) => number, seed = 1): Candle[] {
  let s = seed
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * Math.sqrt(12)
  let p = 100
  return Array.from({ length: n }, (_, i) => {
    const open = p
    if (i > 0) p *= Math.exp(vol(i) * rnd())
    return { time: i * DAY, open: i === 0 ? p : open, high: Math.max(open, p), low: Math.min(open, p), close: p, volume: 1 }
  })
}
const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 5, slippageBps: 2, allowShort: true, leverage: 3, stopLossPct: 0, takeProfitPct: 0, includeFunding: false }

describe('Vol targeting 12% long-only', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'volTarget')!

  it('is a fixed daily preset', () => {
    expect(preset.name).toBe('Vol targeting 12% long-only (Moreira & Muir 2017; Harvey et al. 2018)')
    expect(preset.model).toEqual({ kind: 'volTarget', ...VOL_TARGET_FIXED })
    expect(VOL_TARGET_FIXED).toEqual({ target: 0.12, window: 30, costBps: 10, annualization: 365 })
  })

  it('weight = min(0.12 / σ, 1), σ = sample stdev of the last 30 log returns × √365', () => {
    const c = path(100, () => 0.03)
    const w = volTargetWeights(c)
    expect(w.slice(0, 30).every(Number.isNaN)).toBe(true)
    const r = c.slice(41, 71).map((x, i) => Math.log(x.close / c[40 + i].close)) // returns of bars 41..70
    const mu = r.reduce((a, b) => a + b, 0) / 30
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - mu) ** 2, 0) / 29) * Math.sqrt(365)
    expect(w[70]).toBeCloseTo(Math.min(0.12 / sd, 1), 12)
    expect(w[70]).toBeLessThan(1) // 3% daily ≈ 57% a year
    const calm = volTargetWeights(path(100, () => 0.001))
    expect(calm[60]).toBe(1) // capped at 100%, no leverage
  })

  it('trades the weight at the next open, rebalances every bar, pays 10 bps × |weight change|', () => {
    const c = path(120, (i) => (i < 60 ? 0.01 : 0.05))
    const r = runVolTargetBacktest(c, VOL_TARGET_FIXED, 10_000)
    expect(r.trades[0].entryTime).toBe(c[31].time) // first weight at close 30
    expect(r.trades.every((t) => t.side === 1)).toBe(true)
    const free = runVolTargetBacktest(c, VOL_TARGET_FIXED, 10_000, 0, undefined, true)
    expect(free.metrics.finalEquity).toBeGreaterThan(r.metrics.finalEquity)
    // the whole cost is 10 bps of traded notional: a flat price path makes it exact
    const flat = c.map((x) => ({ ...x, open: 100, high: 100, low: 100, close: 100 }))
    const f = runVolTargetBacktest(flat, VOL_TARGET_FIXED, 10_000)
    expect(f.metrics.finalEquity).toBeCloseTo(10_000 * (1 - 0.001), 6) // flat → σ 0 → weight 1, bought once
  })

  it('charges funding on the weight held', () => {
    const c = path(80, () => 0.03)
    const ev: FundingEvent[] = Array.from({ length: 80 * 3 }, (_, k) => ({ time: k * 28_800, rate: 0.001 }))
    const r = runVolTargetBacktest(c, VOL_TARGET_FIXED, 10_000, 0, ev)
    const none = runVolTargetBacktest(c, VOL_TARGET_FIXED, 10_000, 0, undefined)
    expect(r.metrics.fundingPaid).toBeGreaterThan(0)
    expect(r.metrics.finalEquity).toBeLessThan(none.metrics.finalEquity)
    // a full position over the same bars would pay more: funding scales with the weight
    expect(r.metrics.fundingPaid).toBeLessThan(10_000 * 0.001 * 3 * 50)
  })

  it('ignores the global costs and leverage; flat off the daily timeframe', () => {
    const c = path(90, () => 0.03)
    const a = runSetup(c, preset, cfg)
    const b = runSetup(c, preset, { ...cfg, feeBps: 50, leverage: 10 })
    expect(a.metrics.finalEquity).toBeCloseTo(b.metrics.finalEquity, 9)
    const hourly = c.map((x, i) => ({ ...x, time: i * 3600 }))
    expect(runSetup(hourly, preset, cfg).trades).toHaveLength(0)
  })

  it('has no look-ahead: changing prices after bar t leaves equity up to t unchanged', () => {
    const c = path(300, (i) => 0.01 + 0.04 * Math.abs(Math.sin(i / 23)), 9)
    const full = runVolTargetBacktest(c, VOL_TARGET_FIXED, 10_000).equity.map((x) => x.equity)
    for (const t of [0, 29, 30, 31, 100, 250, 298]) {
      const c2 = c.map((x, i) => (i > t ? { ...x, open: x.open * 2.5, close: x.close * 0.3, high: x.high * 3, low: x.low * 0.2 } : x))
      expect(runVolTargetBacktest(c2, VOL_TARGET_FIXED, 10_000).equity.slice(0, t + 1).map((x) => x.equity)).toEqual(full.slice(0, t + 1))
      expect(runVolTargetBacktest(c.slice(0, t + 1), VOL_TARGET_FIXED, 10_000).equity.map((x) => x.equity)).toEqual(full.slice(0, t + 1))
    }
  })
})
