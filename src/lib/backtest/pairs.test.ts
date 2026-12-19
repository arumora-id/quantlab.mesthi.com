import { describe, expect, it } from 'vitest'
import { engleGrangerP, halfLife, ols2 } from './cointegration'
import { intervalMismatch } from './fit'
import type { FundingEvent } from './funding'
import { PAIRS_1D, PAIRS_1H, pairsDecisions, pairsParamsFor, runPairsBacktest } from './pairs'
import { PAIR_LIST } from './pairsPortfolio'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { barsFor, isCapped } from '../simple'

const DAY = 86_400

function rng(seed: number) {
  let a = seed >>> 0
  return () => ((a = (a * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * Math.sqrt(12)
}

/** log B: random walk; log A = 0.2 + 1.1·log B + AR(1) spread (cointegrated). `shock` adds to the spread. */
function pair(n: number, seed = 1, step = DAY, shock: (i: number) => number = () => 0, phi = 0.8) {
  const r = rng(seed)
  let lb = Math.log(100)
  let e = 0
  const A: Candle[] = []
  const B: Candle[] = []
  for (let i = 0; i < n; i++) {
    lb += 0.02 * r()
    e = phi * e + 0.01 * r()
    const la = 0.2 + 1.1 * lb + e + shock(i)
    const pa = Math.exp(la)
    const pb = Math.exp(lb)
    A.push({ time: i * step, open: pa, high: pa, low: pa, close: pa, volume: 1 })
    B.push({ time: i * step, open: pb, high: pb, low: pb, close: pb, volume: 1 })
  }
  // opens = previous close (so a next-open fill is well defined and differs from the signal close)
  for (let i = 1; i < n; i++) {
    A[i].open = A[i - 1].close
    B[i].open = B[i - 1].close
  }
  return { A, B }
}

const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 5, slippageBps: 2, allowShort: true, leverage: 4, stopLossPct: 0, takeProfitPct: 0, includeFunding: true }

describe('pairs preset', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'pairs')!

  it('has the fixed defaults for 1d and 1h, and only runs on those timeframes', () => {
    expect(preset.name).toBe('Pairs trading kointegrasi (Gatev et al. 2006; Fil & Kristoufek 2020)')
    expect(PAIRS_1D).toEqual({ lookback: 90, hlMax: 30, maxHold: 30 })
    expect(PAIRS_1H).toEqual({ lookback: 720, hlMax: 72, maxHold: 168 })
    expect(intervalMismatch(preset, '1d')).toBeNull()
    expect(intervalMismatch(preset, '1h')).toBeNull()
    expect(intervalMismatch(preset, '4h')).not.toBeNull()
    const { A } = pair(100)
    expect(pairsParamsFor(A)).toEqual(PAIRS_1D)
    expect(pairsParamsFor(A.map((x, i) => ({ ...x, time: i * 3600 })))).toEqual(PAIRS_1H)
    expect(pairsParamsFor(A.map((x, i) => ({ ...x, time: i * 14_400 })))).toBeNull()
  })

  it('the Multi-coin pair list is the requested one', () => {
    expect(PAIR_LIST.map(([a, b]) => `${a.replace('USDT', '')}/${b.replace('USDT', '')}`)).toEqual([
      'ETH/BTC', 'BCH/LTC', 'ETC/ETH', 'SOL/AVAX', 'ADA/DOT', 'LINK/UNI', '1000SHIB/DOGE',
    ])
  })

  it('1h can load two years (17 520 bars) without hitting the cap', () => {
    expect(barsFor('1h', 730)).toBe(17_520)
    expect(isCapped('1h', 730)).toBe(false)
  })
})

describe('pairs decisions', () => {
  it('enters only when p < 0.05, 1 <= half-life <= HL_MAX and |z| >= 2, with the right sides', () => {
    const { A, B } = pair(600, 3, DAY, (i) => (i >= 300 && i < 306 ? -0.06 : 0))
    const ds = pairsDecisions(A, B, PAIRS_1D)
    const entries = ds.filter((d) => d.kind === 'enter')
    expect(entries.length).toBeGreaterThan(3)
    for (const d of entries) {
      const t = d.index
      const ya = A.slice(t - 89, t + 1).map((x) => Math.log(x.close))
      const yb = B.slice(t - 89, t + 1).map((x) => Math.log(x.close))
      const fit = ols2(ya, yb)
      expect(engleGrangerP(ya, yb, fit)).toBeLessThan(0.05)
      const hl = halfLife(fit.resid)
      expect(hl).toBeGreaterThanOrEqual(1)
      expect(hl).toBeLessThanOrEqual(30)
      expect(Math.abs(d.z)).toBeGreaterThanOrEqual(2)
      expect(d.frozen!.side).toBe(d.z <= -2 ? 1 : -1)
      expect(d.frozen!.maxHold).toBe(Math.min(Math.ceil(2 * hl), 30))
    }
  })

  it('never enters on independent random walks that fail the cointegration test', () => {
    const r1 = rng(11)
    const r2 = rng(12)
    let a = 0
    let b = 0
    const A: Candle[] = []
    const B: Candle[] = []
    for (let i = 0; i < 400; i++) {
      a += 0.03 * r1()
      b += 0.03 * r2()
      A.push({ time: i * DAY, open: Math.exp(a), high: Math.exp(a), low: Math.exp(a), close: Math.exp(a), volume: 1 })
      B.push({ time: i * DAY, open: Math.exp(b), high: Math.exp(b), low: Math.exp(b), close: Math.exp(b), volume: 1 })
    }
    for (const d of pairsDecisions(A, B, PAIRS_1D).filter((x) => x.kind === 'enter')) {
      const ya = A.slice(d.index - 89, d.index + 1).map((x) => Math.log(x.close))
      const yb = B.slice(d.index - 89, d.index + 1).map((x) => Math.log(x.close))
      expect(engleGrangerP(ya, yb)).toBeLessThan(0.05) // any entry must still pass the test
    }
  })

  it('exits on the frozen z: crossing 0, |z| >= 4, or the holding limit', () => {
    // fast mean reversion (half-life ~1.5 bars): stops on a shock bar and time exits
    const { A, B } = pair(700, 5, DAY, (i) => (i % 97 === 0 ? -0.08 : 0))
    const ds = pairsDecisions(A, B, PAIRS_1D)
    const reasons = new Set(ds.filter((d) => d.kind === 'exit').map((d) => d.reason))
    expect(reasons).toEqual(new Set(['stop', 'time']))
    // slower mean reversion: the spread has time to cross back through 0
    const slow = pair(900, 6, DAY, (i) => (i % 120 === 0 ? -0.05 : 0), 0.95)
    const slowReasons = pairsDecisions(slow.A, slow.B, PAIRS_1D).filter((d) => d.kind === 'exit').map((d) => d.reason)
    expect(slowReasons).toContain('zero')
    // alternate enter / exit, each exit after its entry
    for (let k = 0; k + 1 < ds.length; k += 2) {
      expect(ds[k].kind).toBe('enter')
      expect(ds[k + 1].kind).toBe('exit')
      expect(ds[k + 1].index).toBeGreaterThan(ds[k].index)
      const f = ds[k].frozen!
      const t = ds[k + 1].index
      const z = (Math.log(A[t].close) - f.alpha - f.beta * Math.log(B[t].close) - f.mean) / f.std
      expect(z).toBeCloseTo(ds[k + 1].z, 9)
      if (ds[k + 1].reason === 'time') expect(t - ds[k].index).toBe(f.maxHold) // entry fills at index + 1
    }
  })
})

describe('pairs simulation', () => {
  it('fills both legs at the next open with |β| weights (1x), pays fee + slippage per leg per side', () => {
    const { A, B } = pair(600, 3, DAY, (i) => (i >= 300 && i < 306 ? -0.06 : 0))
    const r = runPairsBacktest(A, { candles: B }, undefined, PAIRS_1D, 10_000)
    const ds = pairsDecisions(A, B, PAIRS_1D)
    const first = ds.find((d) => d.kind === 'enter')!
    expect(r.trades[0].entryTime).toBe(A[first.index + 1].time)
    expect(r.trades[0].side).toBe(first.frozen!.side)
    expect(r.trades[0].entryPrice).toBeCloseTo(A[first.index + 1].open * (1 + first.frozen!.side * 0.0002), 9)
    const free = runPairsBacktest(A, { candles: B }, undefined, PAIRS_1D, 10_000, 0, true)
    expect(free.metrics.finalEquity).toBeGreaterThan(r.metrics.finalEquity)
    expect(r.pairs.trades).toBe(r.trades.length)
  })

  it('charges funding on both legs', () => {
    const { A, B } = pair(600, 3, DAY, (i) => (i >= 300 && i < 306 ? -0.06 : 0))
    const ev: FundingEvent[] = Array.from({ length: 600 * 3 }, (_, k) => ({ time: k * 28_800, rate: 0.001 }))
    const onlyA = runPairsBacktest(A, { candles: B }, ev, PAIRS_1D, 10_000)
    const both = runPairsBacktest(A, { candles: B, funding: ev }, ev, PAIRS_1D, 10_000)
    const none = runPairsBacktest(A, { candles: B }, undefined, PAIRS_1D, 10_000)
    expect(onlyA.metrics.fundingNet).not.toBe(0)
    expect(both.metrics.fundingNet).not.toBeCloseTo(onlyA.metrics.fundingNet, 6)
    expect(none.metrics.fundingNet).toBe(0)
  })

  it('runs through runSetup with coin B; no coin B or a 4h chart → no trades; global costs ignored', () => {
    const preset = PRESETS.find((p) => p.model?.kind === 'pairs')!
    const { A, B } = pair(600, 3, DAY, (i) => (i >= 300 && i < 306 ? -0.06 : 0))
    const a = runSetup(A, preset, cfg, 0, undefined, undefined, undefined, undefined, { candles: B })
    const b = runSetup(A, preset, { ...cfg, feeBps: 40, leverage: 9 }, 0, undefined, undefined, undefined, undefined, { candles: B })
    expect(a.trades.length).toBeGreaterThan(0)
    expect(a.metrics.finalEquity).toBeCloseTo(b.metrics.finalEquity, 9)
    expect(runSetup(A, preset, cfg).trades).toHaveLength(0)
    const h4 = (c: Candle[]) => c.map((x, i) => ({ ...x, time: i * 14_400 }))
    expect(runSetup(h4(A), preset, cfg, 0, undefined, undefined, undefined, undefined, { candles: h4(B) }).trades).toHaveLength(0)
  })

  it('has no look-ahead: changing prices after bar t leaves positions and equity up to t unchanged', () => {
    const { A, B } = pair(700, 8, DAY, (i) => (i % 61 === 0 ? -0.07 : i % 89 === 0 ? 0.07 : 0))
    const full = runPairsBacktest(A, { candles: B }, undefined, PAIRS_1D, 10_000)
    const fullDecisions = pairsDecisions(A, B, PAIRS_1D)
    expect(fullDecisions.length).toBeGreaterThan(4)
    const eq = full.equity.map((x) => x.equity)
    const z = rng(99)
    for (const t of [89, 90, 150, 300, 301, 450, 698]) {
      const bump = (c: Candle[]) => c.map((x, i) => (i > t ? { ...x, open: x.open * (1 + 0.3 * z()), close: x.close * (1 + 0.3 * z()) } : x))
      const A2 = bump(A)
      const B2 = bump(B)
      const d2 = pairsDecisions(A2, B2, PAIRS_1D).filter((d) => d.index <= t)
      expect(d2).toEqual(fullDecisions.filter((d) => d.index <= t))
      const r2 = runPairsBacktest(A2, { candles: B2 }, undefined, PAIRS_1D, 10_000)
      expect(r2.equity.slice(0, t + 1).map((x) => x.equity)).toEqual(eq.slice(0, t + 1))
      const cut = runPairsBacktest(A.slice(0, t + 1), { candles: B.slice(0, t + 1) }, undefined, PAIRS_1D, 10_000)
      // the truncated run closes an open position at its last close; every earlier bar matches
      expect(cut.equity.slice(0, t).map((x) => x.equity)).toEqual(eq.slice(0, t))
    }
  })

  it('hourly bars use the 1h defaults', () => {
    const { A, B } = pair(1600, 4, 3600, (i) => (i % 400 === 399 ? -0.05 : 0), 0.97)
    const ds = pairsDecisions(A, B, PAIRS_1H)
    for (const d of ds.filter((x) => x.kind === 'enter')) {
      expect(d.index).toBeGreaterThanOrEqual(719)
      expect(d.frozen!.halfLife).toBeLessThanOrEqual(72)
      expect(d.frozen!.maxHold).toBeLessThanOrEqual(168)
    }
  })
})
