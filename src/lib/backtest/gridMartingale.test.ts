import { describe, expect, it } from 'vitest'
import type { FundingEvent } from './funding'
import { GRID_FIXED, runGridMartingaleBacktest, type GridMartingaleParams } from './gridMartingale'
import { computeMulti } from './multi'
import { PRESETS } from './presets'
import { INTRADAY_COINS, isIntradayPreset } from './rules'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { requiredData } from '../simple'

const M30 = 1_800
const T0 = 20_000 * 86_400
const A: GridMartingaleParams = { stopLoss: true, ...GRID_FIXED }
const B: GridMartingaleParams = { stopLoss: false, ...GRID_FIXED }
const CAPITAL = 31_000
const UNIT = CAPITAL / 31

/** 30m bars from [open, high, low, close] rows. */
const bars = (rows: [number, number, number, number][]): Candle[] =>
  rows.map(([open, high, low, close], k) => ({ time: T0 + k * M30, open, high, low, close, volume: 1 }))

const limit = (k: number, p1 = 100) => p1 * 0.98 ** k
const stopOf = (p1 = 100) => limit(4, p1) * 0.98
/** Average buy price per coin: Σ notional / Σ (notional / price). */
const breakEven = (fills: [number, number][]) => fills.reduce((a, [s]) => a + s, 0) / fills.reduce((a, [s, price]) => a + s / price, 0)
const fullGrid = (): [number, number][] => [1, 2, 4, 8, 16].map((s, k) => [s, limit(k)])

/** Down 2 levels, then a recovery bar. */
const dipAndRecover = () =>
  bars([
    [100, 100, 100, 100],
    [100, 100, 97, 97.5],
    [97.5, 97.5, 96, 96.5],
    [96.5, 99, 96.5, 98.5],
    [98.5, 98.5, 98.5, 98.5],
  ])

/** All five levels fill and the stop is broken in bar 1, then the price comes back above the take profit. */
const crashThenRecover = () =>
  bars([
    [100, 100, 100, 100],
    [100, 100, 85, 86],
    [86, 86, 80, 82],
    [82, 100, 82, 99],
    [99, 99, 99, 99],
  ])

describe('grid martingale: take profit after a dip', () => {
  it('fills levels 2 and 3 on the way down and sells everything at BE (average price per coin) × 1.01', () => {
    const r = runGridMartingaleBacktest(dipAndRecover(), A, CAPITAL, 0, undefined, true)
    const be = breakEven([[1, limit(0)], [2, limit(1)], [4, limit(2)]])
    const qty = UNIT * (1 / limit(0) + 2 / limit(1) + 4 / limit(2))
    expect(r.trades[0]).toMatchObject({ exitReason: 'target', exitTime: T0 + 3 * M30, bars: 4 })
    expect(r.trades[0].exitPrice).toBeCloseTo(be * 1.01, 9)
    expect(r.trades[0].pnl).toBeCloseTo(qty * be * 1.01 - 7 * UNIT, 6)
    expect(qty * be).toBeCloseTo(7 * UNIT, 6)
    expect(r.trades[0].returnPct).toBeCloseTo((7 * UNIT * 0.01) / CAPITAL, 9)
    expect(r.trades[0].pnl).toBeGreaterThan(0)
    expect(r.grid.levelCounts[2]).toBe(1)
    expect(r.grid).toMatchObject({ targets: 1, stops: 0 })
  })

  it('starts the next cycle with a market buy at the open of the following bar', () => {
    const r = runGridMartingaleBacktest(dipAndRecover(), A, CAPITAL, 0, undefined, true)
    expect(r.trades[1]).toMatchObject({ entryTime: T0 + 4 * M30, entryPrice: 98.5, exitReason: 'end' })
    expect(r.grid).toMatchObject({ cycles: 1, openCycle: true })
  })

  it('fills limits at the open when the bar gaps below them', () => {
    const c = bars([
      [100, 100, 100, 100],
      [95, 95, 95, 95],
      [96, 97, 96, 96.5],
    ])
    const r = runGridMartingaleBacktest(c, A, CAPITAL, 0, undefined, true)
    const be = breakEven([[1, 100], [2, 95], [4, 95]])
    expect(r.trades[0].exitReason).toBe('target')
    expect(r.trades[0].exitPrice).toBeCloseTo(be * 1.01, 9)
  })

  it('takes profit at the open when the bar gaps above the target', () => {
    const c = bars([
      [100, 100, 97, 97.5],
      [102, 103, 101, 102],
    ])
    const r = runGridMartingaleBacktest(c, A, CAPITAL, 0, undefined, true)
    expect(r.trades[0]).toMatchObject({ exitReason: 'target', exitPrice: 102, exitTime: T0 + M30 })
  })
})

describe('grid martingale: crash', () => {
  it('variant A stops at P5 × 0.98 once level 5 is filled', () => {
    const r = runGridMartingaleBacktest(crashThenRecover(), A, CAPITAL, 0, undefined, true)
    expect(r.trades[0]).toMatchObject({ exitReason: 'stop', exitTime: T0 + M30 })
    expect(r.trades[0].exitPrice).toBeCloseTo(stopOf(), 9)
    expect(r.trades[0].pnl).toBeLessThan(0)
    expect(r.grid.stops).toBeGreaterThanOrEqual(1)
    expect(r.grid.deepestLevel).toBe(5)
  })

  it('variant B has no stop and holds until the take profit', () => {
    const r = runGridMartingaleBacktest(crashThenRecover(), B, CAPITAL, 0, undefined, true)
    const be = breakEven(fullGrid())
    expect(r.grid.stops).toBe(0)
    expect(r.trades[0]).toMatchObject({ exitReason: 'target', exitTime: T0 + 3 * M30 })
    expect(r.trades[0].exitPrice).toBeCloseTo(be * 1.01, 9)
    expect(r.trades[0].pnl).toBeGreaterThan(0)
  })

  it('variant A stops at the open when the bar gaps below the stop', () => {
    const c = bars([
      [100, 100, 100, 100],
      [100, 100, 92.2, 92.5],
      [88, 95, 87, 94],
    ])
    const r = runGridMartingaleBacktest(c, A, CAPITAL, 0, undefined, true)
    expect(r.trades[0]).toMatchObject({ exitReason: 'stop', exitPrice: 88, exitTime: T0 + 2 * M30 })
  })

  it('variant A counts the stop first when stop and take profit are both touched in one bar', () => {
    const c = bars([
      [100, 100, 100, 100],
      [100, 100, 92.2, 92.5],
      [92.5, 96, 90, 95],
    ])
    const tp = breakEven(fullGrid()) * 1.01
    expect(c[2].high).toBeGreaterThan(tp)
    expect(c[2].low).toBeLessThan(stopOf())
    const a = runGridMartingaleBacktest(c, A, CAPITAL, 0, undefined, true)
    expect(a.trades[0]).toMatchObject({ exitReason: 'stop', exitTime: T0 + 2 * M30 })
    const b = runGridMartingaleBacktest(c, B, CAPITAL, 0, undefined, true)
    expect(b.trades[0]).toMatchObject({ exitReason: 'target', exitTime: T0 + 2 * M30 })
  })

  it('a level filled inside a bar allows a same-bar take profit only from the close', () => {
    const c = bars([
      [100, 100, 100, 100],
      [100, 100, 97.9, 98.1],
      [98.1, 98.1, 98.1, 98.1],
    ])
    const r = runGridMartingaleBacktest(c, B, CAPITAL, 0, undefined, true)
    expect(r.trades[0].exitReason).toBe('end')
  })
})

describe('grid martingale: exposure and costs', () => {
  it('never holds more than 1x the cycle-start equity in entry notional', () => {
    for (const p of [A, B]) {
      for (const costFree of [true, false]) {
        const r = runGridMartingaleBacktest(crashThenRecover(), p, CAPITAL, 0, undefined, costFree)
        expect(r.grid.maxExposure).toBeLessThanOrEqual(1 + 1e-12)
        expect(r.grid.maxExposure).toBeGreaterThan(1 - 1e-12)
      }
    }
  })

  it('charges 5 bps + 2 bps per fill and funding on the position notional', () => {
    const c = bars([
      [100, 100, 100, 100],
      [100, 100, 100, 100],
    ])
    const ev: FundingEvent[] = [{ time: T0 + M30, rate: 0.0001 }]
    const r = runGridMartingaleBacktest(c, A, CAPITAL, 0, ev)
    const fill = 100 * 1.0002
    const qty = UNIT / fill
    expect(r.trades[0].entryPrice).toBeCloseTo(fill, 9)
    expect(r.trades[0].funding).toBeCloseTo(-qty * 100 * 0.0001, 9)
    const exit = 100 * 0.9998
    expect(r.trades[0].pnl).toBeCloseTo(qty * exit * 0.9995 - UNIT * 1.0005 - qty * 100 * 0.0001, 6)
  })
})

/** Deterministic random walk of 30m bars. */
function walk(n: number, seed = 7): Candle[] {
  let s = seed
  const rnd = () => ((s = (s * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31)
  const out: Candle[] = []
  let price = 100
  for (let k = 0; k < n; k++) {
    const open = price
    const close = open * (1 + (rnd() - 0.5) * 0.03)
    const high = Math.max(open, close) * (1 + rnd() * 0.01)
    const low = Math.min(open, close) * (1 - rnd() * 0.01)
    out.push({ time: T0 + k * M30, open, high, low, close, volume: 1 })
    price = close
  }
  return out
}

describe('grid martingale: no look-ahead', () => {
  it('results up to a bar do not change when later bars are removed or altered', () => {
    const c = walk(3_000)
    const cut = 2_000
    const changed = c.map((x, k) => (k >= cut ? { ...x, open: x.open * 0.5, high: x.high * 0.5, low: x.low * 0.5, close: x.close * 0.5 } : x))
    for (const p of [A, B]) {
      const full = runGridMartingaleBacktest(c, p, CAPITAL)
      const prefix = runGridMartingaleBacktest(c.slice(0, cut), p, CAPITAL)
      const other = runGridMartingaleBacktest(changed, p, CAPITAL)
      expect(prefix.equity.slice(0, cut - 1)).toEqual(full.equity.slice(0, cut - 1))
      expect(other.equity.slice(0, cut)).toEqual(full.equity.slice(0, cut))
      const before = (t: { exitTime: number }) => t.exitTime < c[cut - 1].time
      expect(prefix.trades.filter(before)).toEqual(full.trades.filter(before))
    }
  })
})

describe('grid martingale presets', () => {
  const presets = PRESETS.filter((s) => s.model?.kind === 'gridMartingale')
  const config: BacktestConfig = {
    initialCapital: 10_000,
    feeBps: 4,
    slippageBps: 1,
    allowShort: false,
    leverage: 1,
    stopLossPct: 0,
    takeProfitPct: 0,
    includeFunding: true,
  }

  it('has variant A with a stop and variant B without, both loading at least 35 040 closed 30m bars', () => {
    expect(presets.map((s) => s.model?.kind === 'gridMartingale' && s.model.stopLoss)).toEqual([true, false])
    for (const s of presets) {
      expect(s.research).toBe(true)
      expect(requiredData(s)).toEqual({ interval: '30m', bars: 35_088, days: 731 })
      expect(requiredData(s)!.bars - 1).toBeGreaterThanOrEqual(35_040)
      expect(isIntradayPreset(s)).toBe(true)
    }
    expect(INTRADAY_COINS).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'])
  })

  it('runs through runSetup and Multi-coin with per-coin grid stats, OOS and buy & hold', () => {
    const coins = INTRADAY_COINS.map((symbol, k) => ({ symbol, candles: walk(600, k + 1) }))
    for (const s of presets) {
      const one = runSetup(coins[0].candles, s, config)
      expect(one.grid).toBeDefined()
      const m = computeMulti({ coins, setup: s, config, oosPct: 30, weighting: 'equal', interval: '30m', trials: 1 })
      expect(m.rows).toHaveLength(6)
      for (const row of m.rows) {
        expect(row.grid).toBeDefined()
        expect(row.oos).not.toBeNull()
        expect(Number.isFinite(row.full.benchmarkReturn)).toBe(true)
        expect(row.grid!.deepestLevel).toBeGreaterThanOrEqual(1)
      }
    }
  })

  it('runs no cycles on another timeframe', () => {
    const daily = walk(100).map((x, k) => ({ ...x, time: T0 + k * 86_400 }))
    const r = runSetup(daily, presets[0], config)
    expect(r.trades).toHaveLength(0)
  })
})
