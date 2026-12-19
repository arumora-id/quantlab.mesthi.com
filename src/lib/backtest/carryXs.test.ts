import { describe, expect, it } from 'vitest'
import { CARRY_CRASH_FIXED, carryCrashWeights, FUNDING_CARRY_FIXED, fundingCarryWeights, runFundingCarryBacktest } from './carry'
import type { FundingEvent } from './funding'
import { percentile, rollingFundingMean } from './fundingSignal'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { computeXsMomentum, xsMomTargets, type XsCoin } from './xsMomentum'

const DAY = 86_400
const H8 = 28_800

function lcg(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a * 1664525 + 1013904223) >>> 0
    return a / 4294967296 - 0.5
  }
}

function daily(n: number, seed = 1, drift = 0, vol = 0.03, start = 0): Candle[] {
  const r = lcg(seed)
  let p = 100
  return Array.from({ length: n }, (_, i) => {
    const open = p
    p *= Math.exp(drift + vol * r())
    return { time: (start + i) * DAY, open, high: Math.max(open, p) * 1.01, low: Math.min(open, p) * 0.99, close: p, volume: 1 }
  })
}

/** Three prints a day (00:00, 08:00, 16:00) for `days` days from day `start`. */
function prints(days: number, rate: (k: number) => number, start = 0): FundingEvent[] {
  return Array.from({ length: days * 3 }, (_, k) => ({ time: start * DAY + k * H8, rate: rate(k) }))
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 0, slippageBps: 0, allowShort: true, leverage: 3, stopLossPct: 0, takeProfitPct: 0 }

describe('funding signal helpers', () => {
  it('averages the last 21 prints known before the close; a print stamped at the close belongs to the next bar', () => {
    const c = daily(10)
    const f = rollingFundingMean(c, prints(10, (k) => k), 21)
    // bar t's close is (t + 1) days; prints before it: k = 0 … 3t + 2
    expect(f.slice(0, 6).every(Number.isNaN)).toBe(true)
    expect(f[6]).toBeCloseTo((0 + 20) / 2) // k 0..20
    expect(f[7]).toBeCloseTo((3 + 23) / 2) // k 3..23
  })

  it('percentile uses linear interpolation', () => {
    expect(percentile([1, 2, 3, 4, 5], 90)).toBeCloseTo(4.6)
    expect(percentile([5, 1, 3], 50)).toBe(3)
  })
})

describe('Funding carry delta-neutral', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'fundingCarry')!

  it('is a fixed daily preset', () => {
    expect(preset.model).toEqual({ kind: 'fundingCarry', ...FUNDING_CARRY_FIXED })
    expect(FUNDING_CARRY_FIXED.prints).toBe(21)
    expect(preset.preferredInterval).toBe('1d')
  })

  it('on when the 7-day mean > 0, off when <= 0', () => {
    const c = daily(30)
    const w = fundingCarryWeights(c, prints(30, (k) => (k < 45 ? 0.0001 : k < 60 ? 0 : -0.0001)))
    expect(w[6]).toBe(1)
    // by bar 20 the window holds prints 42..62: mean of three positive and many 0/negative values
    expect(w[25]).toBe(0)
  })

  it('earns the funding on the short leg and cancels price moves when spot = perp', () => {
    const perp = daily(40, 3, 0.01)
    const spot = perp.map((x) => ({ ...x }))
    const ev = prints(40, () => 0.0001)
    const r = runFundingCarryBacktest(perp, spot, ev, fundingCarryWeights(perp, ev), { initialCapital: 10_000, feeBps: 0, slippageBps: 0 })
    expect(r.trades).toHaveLength(1)
    // half of equity on the perp; price drift cancels, so the result is only funding
    expect(r.metrics.fundingReceived).toBeGreaterThan(0)
    expect(r.metrics.finalEquity - 10_000).toBeCloseTo(r.metrics.fundingNet, 6)
    expect(r.trades[0].entryTime).toBe(perp[7].time) // signal at bar 6's close, both legs at bar 7's open
  })

  it('pays fee and slippage on both legs, on entry and exit', () => {
    const perp = daily(12, 4, 0, 0)
    const flat = perp.map((x) => ({ ...x, open: 100, high: 100, low: 100, close: 100 }))
    const ev = prints(12, (k) => (k < 27 ? 1e-12 : -1)) // on at bar 6, off at bar 8's close
    const w = fundingCarryWeights(flat, ev)
    const r = runFundingCarryBacktest(flat, flat, ev.map((e) => ({ ...e, rate: 0 })), w, { initialCapital: 10_000, feeBps: 10, slippageBps: 0 })
    // two legs of 5 000 each, 10 bps in and out: 4 × 5 = 20 (minus a hair on the smaller exit notional)
    expect(10_000 - r.metrics.finalEquity).toBeCloseTo(20, 1)
  })

  it('stays flat without a spot market or off the daily timeframe', () => {
    const perp = daily(60)
    const ev = prints(60, () => 0.0001)
    expect(runSetup(perp, preset, cfg, 0, undefined, ev, undefined).trades).toHaveLength(0)
    const hourly = perp.map((x, i) => ({ ...x, time: i * 3600 }))
    expect(runSetup(hourly, preset, cfg, 0, undefined, ev, hourly).trades).toHaveLength(0)
  })

  it('has no look-ahead: changing prices or funding after bar t leaves signals up to t unchanged', () => {
    const c = daily(200, 5)
    const ev = prints(200, (k) => Math.sin(k / 9) * 0.0002)
    const full = fundingCarryWeights(c, ev)
    for (const t of [6, 7, 50, 120, 198]) {
      const cut = (t + 1) * DAY // close of bar t
      const evAlt = ev.map((e) => (e.time >= cut ? { ...e, rate: -e.rate * 5 } : e))
      const cAlt = c.map((x, i) => (i > t ? { ...x, close: x.close * 3, open: x.open * 3 } : x))
      expect(same(fundingCarryWeights(cAlt, evAlt).slice(0, t + 1), full.slice(0, t + 1))).toBe(true)
      expect(same(fundingCarryWeights(c.slice(0, t + 1), ev.filter((e) => e.time < cut)), full.slice(0, t + 1))).toBe(true)
    }
  })
})

describe('Carry crash filter', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'carryCrash')!

  it('is a fixed, daily, delta-neutral preset', () => {
    expect(preset.name).toBe('Carry crash filter delta-neutral (Schmeling, Schrimpf & Todorov 2023)')
    expect(preset.model).toEqual({ kind: 'carryCrash', ...CARRY_CRASH_FIXED })
    expect(CARRY_CRASH_FIXED).toEqual({ prints: 21, lookback: 365, minHistory: 90, pct: 90 })
  })

  it('no signal before 90 days of 7-day means; flat above the trailing 90th percentile, long at or below it', () => {
    const c = daily(400, 6)
    const ev = prints(400, (k) => (k >= 3 * 300 && k < 3 * 310 ? 0.01 : 0.0001 * (1 + Math.sin(k / 30))))
    const w = carryCrashWeights(c, ev)
    const firstMean = 6
    expect(w.slice(0, firstMean + 90).every(Number.isNaN)).toBe(true)
    expect(Number.isNaN(w[firstMean + 90])).toBe(false)
    // the funding spike (days 300-310) is far above the percentile: flat
    expect(w[305]).toBe(0)
    expect(w.slice(100).every((x) => x === 0 || x === 1)).toBe(true)
  })

  it('holds the delta-neutral carry position: with spot = perp only funding (and costs) move equity', () => {
    const c = daily(400, 6, 0.004)
    const ev = prints(400, (k) => (k >= 3 * 300 && k < 3 * 310 ? 0.01 : 0.0001 * (1 + Math.sin(k / 30))))
    const r = runSetup(c, preset, cfg, 0, undefined, ev, c.map((x) => ({ ...x })))
    expect(r.trades.length).toBeGreaterThan(0)
    expect(r.metrics.finalEquity - 10_000).toBeCloseTo(r.metrics.fundingNet, 6)
    // flat during the funding spike: no settlement of those days is collected
    const w = carryCrashWeights(c, ev)
    expect(w[305]).toBe(0)
    // without a spot market it cannot be tested
    expect(runSetup(c, preset, cfg, 0, undefined, ev).trades).toHaveLength(0)
  })

  it('has no look-ahead', () => {
    const c = daily(500, 8)
    const ev = prints(500, (k) => 0.0001 * Math.cos(k / 17) + 0.00005)
    const full = carryCrashWeights(c, ev)
    for (const t of [96, 97, 200, 371, 499]) {
      const cut = (t + 1) * DAY
      const evAlt = ev.map((e) => (e.time >= cut ? { ...e, rate: 0.05 } : e))
      expect(same(carryCrashWeights(c, evAlt).slice(0, t + 1), full.slice(0, t + 1))).toBe(true)
      expect(same(carryCrashWeights(c.slice(0, t + 1), ev).slice(0, t + 1), full.slice(0, t + 1))).toBe(true)
    }
  })
})

describe('Cross-sectional momentum', () => {
  // 10 coins with different trends; one listed late
  const coins: XsCoin[] = Array.from({ length: 10 }, (_, k) => ({
    symbol: `C${k}USDT`,
    candles: daily(k === 9 ? 150 : 300, 10 + k, (k - 4.5) * 0.002, 0.02, k === 9 ? 150 : 0),
  }))

  it('ranks by 21-bar return every 7 bars: top 30% long at equal weight', () => {
    const targets = xsMomTargets(coins, 'longOnly')
    expect([...targets.keys()].slice(0, 3)).toEqual([21, 28, 35])
    const w = targets.get(21)!
    // 9 eligible coins at bar 21 (C9 starts later) → round(2.7) = 3 longs
    expect(w.size).toBe(3)
    for (const v of w.values()) expect(v).toBeCloseTo(1 / 3)
    const ret = (k: number) => coins[k].candles[21].close / coins[k].candles[0].close - 1
    const chosen = [...w.keys()]
    const others = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((k) => !chosen.includes(k))
    expect(Math.min(...chosen.map(ret))).toBeGreaterThan(Math.max(...others.map(ret)))
  })

  it('long-short: +0.5 on the top 30%, -0.5 on the bottom 30%, 1x gross', () => {
    const w = xsMomTargets(coins, 'longShort').get(203)!
    const vals = [...w.values()]
    expect(vals.filter((v) => v > 0).reduce((a, b) => a + b, 0)).toBeCloseTo(0.5)
    expect(vals.filter((v) => v < 0).reduce((a, b) => a + b, 0)).toBeCloseTo(-0.5)
    expect(vals.filter((v) => v > 0)).toHaveLength(3) // 10 eligible → 3 per side
  })

  it('has no look-ahead: changing closes after bar t leaves every decision up to t unchanged', () => {
    const full = xsMomTargets(coins, 'longShort')
    for (const t of [21, 28, 100, 203]) {
      const altered = coins.map((c, k) => ({
        ...c,
        candles: c.candles.map((x) => (x.time > t * DAY ? { ...x, close: x.close * (1 + k), open: x.open * (5 - k * 0.3) } : x)),
      }))
      const alt = xsMomTargets(altered, 'longShort')
      for (const [bar, w] of full) {
        if (bar > t) continue
        expect([...alt.get(bar)!.entries()]).toEqual([...w.entries()])
      }
    }
  })

  it('fills at the next open and charges costs on weight changes; reports both versions and the benchmark', () => {
    const free = computeXsMomentum({ coins, config: { ...cfg, feeBps: 0 }, oosPct: 30, trials: 1 })
    const paid = computeXsMomentum({ coins, config: { ...cfg, feeBps: 10, slippageBps: 5 }, oosPct: 30, trials: 1 })
    expect(paid.longOnly.metrics.finalEquity).toBeLessThan(free.longOnly.metrics.finalEquity)
    expect(paid.longShort.metrics.finalEquity).toBeLessThan(free.longShort.metrics.finalEquity)
    expect(free.longOnly.equity[21].equity).toBe(10_000) // decided at close 21, nothing held yet
    expect(free.longOnly.equity[22].equity).not.toBe(10_000)
    expect(free.benchmark.metrics.totalReturn).not.toBe(0)
    expect(free.longShort.oos).not.toBeNull()
    expect(free.rebalances).toBe(Math.floor((300 - 1 - 21) / 7) + 1)
    // today's Top 50 is a survivor list: always flagged, never "robust"
    expect(free.longOnly.robustness.flags[0].code).toBe('survivorship')
    expect(free.longOnly.robustness.verdict).not.toBe('robust')
  })
})
