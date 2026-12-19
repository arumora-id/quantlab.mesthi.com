import { describe, expect, it } from 'vitest'
import { intervalMismatch } from './fit'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import type { Candle } from './types'
import { medianBarycenter, w1Sorted, WKMEANS_FIXED, wkMeansFit, wkMeansWeights } from './wassersteinKMeans'

const DAY = 86_400

/** Deterministic Gaussian-ish noise (sum of uniforms) so the tests do not depend on Math.random. */
function rng(seed: number) {
  let a = seed >>> 0
  const u = () => {
    a = (a * 1664525 + 1013904223) >>> 0
    return a / 4294967296
  }
  return () => (u() + u() + u() + u() + u() + u() - 3) / Math.SQRT2
}

/** Closes from alternating regimes: `calmLen` bars at 1% daily vol, then `wildLen` bars at 5%. */
function regimes(n: number, seed = 1, calmLen = 70, wildLen = 70) {
  const z = rng(seed)
  const calm: boolean[] = []
  const candles: Candle[] = []
  let price = 100
  for (let i = 0; i < n; i++) {
    const isCalm = i % (calmLen + wildLen) < calmLen
    calm.push(isCalm)
    if (i > 0) price *= Math.exp((isCalm ? 0.01 : 0.05) * z())
    candles.push({ time: i * DAY, open: price, high: price * 1.01, low: price * 0.99, close: price, volume: 1 })
  }
  return { candles, calm }
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))

describe('Wasserstein building blocks', () => {
  it('W1 of sorted windows is the mean absolute difference of order statistics', () => {
    expect(w1Sorted([1, 2, 3], [2, 3, 4])).toBe(1)
    expect(w1Sorted([0, 0, 0, 4], [0, 0, 0, 0])).toBe(1)
  })

  it('the p = 1 barycenter is the per-order-statistic median', () => {
    const m = [Float64Array.from([1, 5]), Float64Array.from([2, 6]), Float64Array.from([9, 10])]
    expect([...medianBarycenter(m, 2)]).toEqual([2, 6])
    expect([...medianBarycenter(m.slice(0, 2), 2)]).toEqual([1.5, 5.5])
  })

  it('k-means is deterministic (seed 0) and separates narrow from wide distributions', () => {
    const narrow = Array.from({ length: 20 }, (_, i) => Float64Array.from({ length: 35 }, (_, j) => (j - 17) * 0.001 * (1 + i * 0.01)))
    const wide = Array.from({ length: 20 }, (_, i) => Float64Array.from({ length: 35 }, (_, j) => (j - 17) * 0.01 * (1 + i * 0.01)))
    const all = [...narrow, ...wide]
    const a = wkMeansFit(all, WKMEANS_FIXED)
    const b = wkMeansFit(all, WKMEANS_FIXED)
    expect(a.map((c) => [...c])).toEqual(b.map((c) => [...c]))
    const spread = a.map((c) => c[34] - c[0]).sort((x, y) => x - y)
    expect(spread[0]).toBeLessThan(0.05)
    expect(spread[1]).toBeGreaterThan(0.2)
  })
})

describe('wkMeansWeights', () => {
  it('uses the fixed numbers: h1 35, h2 28, k 2, p 1, 365 bars, 100 iterations, 1e-8, seed 0', () => {
    expect(WKMEANS_FIXED).toEqual({ h1: 35, h2: 28, k: 2, p: 1, minHistory: 365, maxIter: 100, tol: 1e-8, seed: 0 })
  })

  it('gives no signal before 365 bars of history, then only 0 or 1 (long or flat)', () => {
    const { candles } = regimes(600)
    const w = wkMeansWeights(candles)
    expect(w.slice(0, 364).every(Number.isNaN)).toBe(true)
    expect(Number.isNaN(w[364])).toBe(false)
    expect(w.slice(364).every((x) => x === 0 || x === 1)).toBe(true)
    expect(wkMeansWeights(candles.slice(0, 364)).every(Number.isNaN)).toBe(true)
  })

  it('is long in calm regimes and flat in turbulent ones', () => {
    const { candles, calm } = regimes(1200)
    const w = wkMeansWeights(candles)
    // judge bars whose whole 35-return window lies inside one regime
    let right = 0
    let total = 0
    for (let t = 364; t < candles.length; t++) {
      const window = calm.slice(t - 34, t + 1)
      if (!window.every((x) => x === window[0])) continue
      total++
      if ((w[t] === 1) === calm[t]) right++
    }
    expect(total).toBeGreaterThan(200)
    expect(right / total).toBeGreaterThan(0.95)
  })

  it('has no look-ahead: changing or removing data after bar t never changes the signals up to t', () => {
    const { candles } = regimes(800, 7)
    const full = wkMeansWeights(candles)
    const z = rng(99)
    for (const t of [364, 365, 370, 398, 399, 420, 555, 700]) {
      // 1) truncate after t
      expect(same(wkMeansWeights(candles.slice(0, t + 1)), full.slice(0, t + 1))).toBe(true)
      // 2) replace everything after t with a different, much wilder path
      let price = candles[t].close
      const altered = candles.map((c, i) => {
        if (i <= t) return c
        price *= Math.exp(0.2 * z())
        return { ...c, open: price, high: price, low: price, close: price }
      })
      expect(same(wkMeansWeights(altered).slice(0, t + 1), full.slice(0, t + 1))).toBe(true)
    }
  })
})

describe('Wasserstein preset', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'wkmeans')!
  const cfg = { initialCapital: 10_000, feeBps: 0, slippageBps: 0, allowShort: true, leverage: 5, stopLossPct: 0, takeProfitPct: 0 }

  it('is a daily, long-only preset with the fixed numbers', () => {
    expect(preset.name).toBe('Wasserstein k-means regime (Horvath, Issa & Muguruza 2021)')
    expect(preset.preferredInterval).toBe('1d')
    expect(preset.model).toEqual({ kind: 'wkmeans', ...WKMEANS_FIXED })
  })

  it('trades long only, never above 100% of equity, filled at the next open', () => {
    const { candles } = regimes(900)
    const r = runSetup(candles, preset, cfg)
    expect(r.trades.length).toBeGreaterThan(0)
    expect(r.trades.every((t) => t.side === 1)).toBe(true)
    const w = wkMeansWeights(candles)
    const first = w.findIndex((x) => x === 1)
    expect(r.trades[0].entryTime).toBe(candles[first + 1].time)
    expect(r.trades[0].entryPrice).toBe(candles[first + 1].open)
  })

  it('is N/A and stays flat on any timeframe other than 1d', () => {
    expect(intervalMismatch(preset, '1d')).toBeNull()
    expect(intervalMismatch(preset, '4h')).toEqual({ needs: '1d', have: '4h' })
    expect(intervalMismatch(preset, '1m')).toEqual({ needs: '1d', have: '1m' })
    const hourly = regimes(900).candles.map((c, i) => ({ ...c, time: i * 3600 }))
    expect(runSetup(hourly, preset, cfg).trades).toHaveLength(0)
  })
})
