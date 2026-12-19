import { describe, expect, it } from 'vitest'
import { binMatrix, predictMargin, trainGbdt, XGB_FIXED } from './gbdt'
import type { Candle } from './types'
import { computeXgbXs, labels, percentileFeatures, walkForwardScores, XGBXS_FIXED, xgbTargets } from './xgbXs'
import { timeline, type XsCoin } from './xsMomentum'

const DAY = 86_400
function rng(seed: number) {
  let a = seed >>> 0
  return () => (a = (a * 1664525 + 1013904223) >>> 0) / 4294967296
}

/** n coins with persistent but noisy drifts, so ranks carry some information. */
function universe(nCoins: number, days: number, seed = 1): XsCoin[] {
  const r = rng(seed)
  return Array.from({ length: nCoins }, (_, k) => {
    let p = 100
    const start = k === nCoins - 1 ? 200 : 0 // one coin lists late
    const candles: Candle[] = []
    for (let i = start; i < days; i++) {
      const drift = 0.002 * Math.sin(i / 40 + k)
      const open = p
      p *= Math.exp(drift + 0.03 * (r() - 0.5))
      candles.push({ time: i * DAY, open, high: Math.max(open, p), low: Math.min(open, p), close: p, volume: 1000 * (1 + r()) })
    }
    return { symbol: `C${String(k).padStart(2, '0')}USDT`, candles }
  })
}

describe('XGBoost-style booster', () => {
  it('uses the fixed hyper-parameters', () => {
    expect(XGB_FIXED).toMatchObject({ nEstimators: 300, maxDepth: 3, learningRate: 0.05, subsample: 0.8, colsampleBytree: 0.8, minChildWeight: 10, seed: 0 })
  })

  it('learns a simple rule, is deterministic, and handles missing values', () => {
    const r = rng(3)
    const n = 2000
    const nf = 4
    const X = new Float64Array(n * nf)
    const y = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      for (let f = 0; f < nf; f++) X[i * nf + f] = r()
      if (i % 10 === 0) X[i * nf + 2] = NaN
      y[i] = X[i * nf] + 0.3 * (r() - 0.5) > 0.5 ? 1 : 0
    }
    const Xb = binMatrix(X, n, nf, 256)
    const a = trainGbdt(Xb, y, n, nf)
    const b = trainGbdt(Xb, y, n, nf)
    const pa = predictMargin(a, Xb, n)
    expect(Array.from(pa)).toEqual(Array.from(predictMargin(b, Xb, n)))
    let right = 0
    for (let i = 0; i < n; i++) if ((pa[i] > 0 ? 1 : 0) === y[i]) right++
    expect(right / n).toBeGreaterThan(0.85)
    expect(a.trees).toHaveLength(300)
  })
})

describe('features and labels', () => {
  it('cross-sectional percentiles use the average rank / n and keep NaN', () => {
    const raw = [Float64Array.from([3, ...Array(12).fill(NaN)]), Float64Array.from([1, ...Array(12).fill(NaN)]), Float64Array.from([3, ...Array(12).fill(NaN)]), Float64Array.from([NaN, ...Array(12).fill(NaN)])]
    const p = percentileFeatures(raw, 1)
    expect(p[1][0]).toBeCloseTo(1 / 3)
    expect(p[0][0]).toBeCloseTo(2.5 / 3)
    expect(p[2][0]).toBeCloseTo(2.5 / 3)
    expect(Number.isNaN(p[3][0])).toBe(true)
  })

  it('label = open(t+1) → open(t+2) return above the day’s cross-sectional median; coins need 60 bars', () => {
    const coins = universe(5, 120)
    const tl = timeline(coins)
    const y = labels(coins, tl)
    const t = 80
    const rets = coins.slice(0, 4).map((c) => c.candles[t + 2].open / c.candles[t + 1].open - 1)
    const sorted = [...rets].sort((a, b) => a - b)
    const med = (sorted[1] + sorted[2]) / 2
    rets.forEach((r, k) => expect(y[k][t]).toBe(r > med ? 1 : 0))
    expect(Number.isNaN(y[0][XGBXS_FIXED.minBars - 1])).toBe(true)
    expect(Number.isNaN(y[4][t])).toBe(true) // the late coin has no bars yet
  })
})

describe('walk-forward and portfolios', () => {
  const coins = universe(12, 460)

  it('first model after 365 days, retrained every 30 days; top 10% weights', () => {
    const tl = timeline(coins)
    const { scores, models } = walkForwardScores(coins, tl)
    expect(Math.min(...scores.keys())).toBe(365)
    expect(models).toBe(Math.ceil((460 - 365) / 30))
    const lo = xgbTargets(coins, scores, 'longOnly').get(400)!
    const ls = xgbTargets(coins, scores, 'longShort').get(400)!
    expect([...lo.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1)
    expect([...ls.values()].filter((v) => v > 0).reduce((a, b) => a + b, 0)).toBeCloseTo(0.5)
    expect([...ls.values()].filter((v) => v < 0).reduce((a, b) => a + b, 0)).toBeCloseTo(-0.5)
    expect(lo.size).toBe(Math.round(0.1 * scores.get(400)!.size))
  }, 60_000)

  it('has no look-ahead: changing prices after bar t leaves every weight up to t unchanged', () => {
    const tl = timeline(coins)
    const base = walkForwardScores(coins, tl).scores
    const fullLO = xgbTargets(coins, base, 'longOnly')
    const fullLS = xgbTargets(coins, base, 'longShort')
    const z = rng(77)
    for (const t of [365, 366, 394, 395, 430]) {
      const altered = coins.map((c) => ({
        ...c,
        candles: c.candles.map((x) => (x.time > t * DAY ? { ...x, open: x.open * (0.5 + z()), close: x.close * (0.5 + z()), volume: x.volume * 9 } : x)),
      }))
      const s2 = walkForwardScores(altered, timeline(altered)).scores
      const lo2 = xgbTargets(altered, s2, 'longOnly')
      const ls2 = xgbTargets(altered, s2, 'longShort')
      for (const [day, w] of fullLO) if (day <= t) expect([...lo2.get(day)!.entries()]).toEqual([...w.entries()])
      for (const [day, w] of fullLS) if (day <= t) expect([...ls2.get(day)!.entries()]).toEqual([...w.entries()])
    }
  }, 120_000)

  it('charges 7 bps on weight changes, reports both variants, the benchmark, OOS and 6-month blocks', () => {
    const cfg = { initialCapital: 10_000, feeBps: 0, slippageBps: 0, allowShort: true, leverage: 1, stopLossPct: 0, takeProfitPct: 0 }
    const r = computeXgbXs({ coins, config: cfg, oosPct: 30, trials: 1 })
    expect(r.models).toBe(4)
    expect(r.longOnly.oos).not.toBeNull()
    expect(r.blocks.length).toBeGreaterThan(0)
    expect(new Set(r.blocks.map((b) => b.label)).size).toBe(r.blocks.length) // no duplicated blocks
    // blocks chain together: compounding them gives the return from the first model day to the end
    const firstT = 365
    const chained = r.blocks.reduce((acc, b) => acc * (1 + b.longOnly), 1) - 1
    const eq = r.longOnly.equity
    expect(chained).toBeCloseTo(eq[eq.length - 1].equity / eq[firstT].equity - 1, 9)
    // the global fee is ignored: the model's own 7 bps apply
    const r2 = computeXgbXs({ coins, config: { ...cfg, feeBps: 50 }, oosPct: 30, trials: 1 })
    expect(r2.longOnly.metrics.finalEquity).toBeCloseTo(r.longOnly.metrics.finalEquity, 9)
    expect(r.longOnly.robustness.flags[0].code).toBe('survivorship')
    // the universe's order (e.g. today's volume ranking) must not change anything
    const shuffled = [...coins].reverse()
    const r3 = computeXgbXs({ coins: shuffled, config: cfg, oosPct: 30, trials: 1 })
    expect(r3.longOnly.metrics.finalEquity).toBe(r.longOnly.metrics.finalEquity)
    expect(r3.longShort.metrics.finalEquity).toBe(r.longShort.metrics.finalEquity)
  }, 60_000)
})
