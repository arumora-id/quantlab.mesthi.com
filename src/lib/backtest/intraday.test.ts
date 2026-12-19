import { describe, expect, it } from 'vitest'
import type { FundingEvent } from './funding'
import { intradayPlans, runIntradayBacktest, type IntradayParams } from './intraday'
import { computeMulti } from './multi'
import { PRESETS } from './presets'
import { INTRADAY_COINS } from './rules'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { requiredData } from '../simple'

const M30 = 1_800
const DAY = 86_400
const H22: IntradayParams = { variant: 'h22', barSeconds: M30 }
const HH: IntradayParams = { variant: 'hhmom', barSeconds: M30 }

/** Flat 30m bars for `days` UTC days starting at day `start`. */
function days(n: number, start = 20_000, price = 100): Candle[] {
  const out: Candle[] = []
  for (let t = start * DAY; t < (start + n) * DAY; t += M30) out.push({ time: t, open: price, high: price, low: price, close: price, volume: 1 })
  return out
}
const idx = (c: Candle[], day: number, hh: number, mm = 0) => c.findIndex((x) => x.time === day * DAY + hh * 3600 + mm * 60)
const set = (c: Candle[], i: number, o: number, cl: number) => (c[i] = { ...c[i], open: o, close: cl, high: Math.max(o, cl), low: Math.min(o, cl) })

describe('22–24 UTC long', () => {
  it('long from the 22:00 open to the 23:30 close, every day, no shorts', () => {
    const c = days(3)
    set(c, idx(c, 20_000, 22), 100, 101)
    set(c, idx(c, 20_000, 23, 30), 102, 103)
    const r = runIntradayBacktest(c, H22, 10_000, 0, undefined, true)
    expect(r.trades).toHaveLength(3)
    expect(r.trades.every((t) => t.side === 1)).toBe(true)
    expect(r.trades[0]).toMatchObject({ entryTime: (20_000 * DAY) + 22 * 3600, entryPrice: 100, exitTime: 20_000 * DAY + 23.5 * 3600, exitPrice: 103, exitReason: 'session' })
    expect(r.trades[0].returnPct).toBeCloseTo(0.03, 9) // 1x notional
  })

  it('needs the 22:00–23:30 bars without gaps', () => {
    const c = days(2).filter((x) => x.time !== 20_000 * DAY + 23 * 3600)
    expect(intradayPlans(c, H22).map((p) => c[p.entryIndex].time)).toEqual([20_001 * DAY + 22 * 3600])
  })
})

describe('half-hour momentum', () => {
  it('the 00:00–00:30 sign sets the 23:30–24:00 position; flat first bar → no trade', () => {
    const c = days(3)
    set(c, idx(c, 20_000, 0), 100, 101) // up → long
    set(c, idx(c, 20_001, 0), 100, 99) // down → short
    // day 20 002: flat first bar → nothing
    const i0 = idx(c, 20_000, 23, 30)
    const i1 = idx(c, 20_001, 23, 30)
    set(c, i0, 100, 102)
    set(c, i1, 100, 98)
    const r = runIntradayBacktest(c, HH, 10_000, 0, undefined, true)
    expect(r.trades.map((t) => [t.side, t.entryTime, t.exitTime])).toEqual([
      [1, c[i0].time, c[i0].time],
      [-1, c[i1].time, c[i1].time],
    ])
    expect(r.trades[0].returnPct).toBeCloseTo(0.02, 9)
    expect(r.trades[1].returnPct).toBeCloseTo(0.02, 9) // short gains on the drop, at 1x notional
  })
})

describe('costs, funding, presets', () => {
  it('5 bps + 2 bps per side; funding only when a settlement falls inside the trade', () => {
    const c = days(1)
    const free = runIntradayBacktest(c, H22, 10_000, 0, undefined, true)
    const paid = runIntradayBacktest(c, H22, 10_000)
    expect(free.metrics.finalEquity).toBeCloseTo(10_000, 9)
    expect(paid.trades[0].entryPrice).toBeCloseTo(100 * 1.0002, 9)
    expect(paid.trades[0].exitPrice).toBeCloseTo(100 * 0.9998, 9)
    const inside: FundingEvent[] = [{ time: 20_000 * DAY + 23 * 3600, rate: 0.001 }]
    const atMidnight: FundingEvent[] = [{ time: 20_001 * DAY, rate: 0.001 }, { time: 20_000 * DAY + 16 * 3600, rate: 0.001 }]
    expect(runIntradayBacktest(c.concat(days(1, 20_001)), H22, 10_000, 0, inside).trades[0].funding).toBeLessThan(0)
    expect(runIntradayBacktest(c.concat(days(1, 20_001)), H22, 10_000, 0, atMidnight).trades[0].funding ?? 0).toBe(0)
  })

  it('two fixed 30m presets that load two years (35 040 bars); ORB loads 210 240 5m bars', () => {
    const h22 = PRESETS.find((p) => p.name === 'Jam 22–24 UTC long (Padyšák & Vojtko 2022)')!
    const hh = PRESETS.find((p) => p.name === 'Momentum setengah jam (Shen, Urquhart & Wang 2022)')!
    expect(h22.model).toEqual({ kind: 'intraday', variant: 'h22', barSeconds: 1800 })
    expect(hh.model).toEqual({ kind: 'intraday', variant: 'hhmom', barSeconds: 1800 })
    expect(requiredData(h22)).toEqual({ interval: '30m', bars: 35_040, days: 730 })
    expect(requiredData(hh)).toEqual({ interval: '30m', bars: 35_040, days: 730 })
    for (const orb of PRESETS.filter((p) => p.model?.kind === 'orb')) expect(requiredData(orb)).toEqual({ interval: '5m', bars: 210_240, days: 730 })
    expect(requiredData(PRESETS[0])).toBeNull()
    expect(INTRADAY_COINS).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'])
    const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 40, slippageBps: 9, allowShort: false, leverage: 5, stopLossPct: 0, takeProfitPct: 0 }
    const c = days(5)
    expect(runSetup(c, h22, cfg).trades).toHaveLength(5)
    expect(runSetup(c.filter((_, i) => i % 2 === 0), h22, cfg).trades).toHaveLength(0) // 1h bars: not run
  })

  it('Multi-coin reports the average net return per trade for each coin', () => {
    const h22 = PRESETS.find((p) => p.model?.kind === 'intraday')!
    const coins = INTRADAY_COINS.slice(0, 3).map((symbol, k) => {
      const c = days(40)
      for (let d = 0; d < 40; d++) set(c, idx(c, 20_000 + d, 23, 30), 100, 100 + k)
      return { symbol, candles: c }
    })
    const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 0, slippageBps: 0, allowShort: true, leverage: 1, stopLossPct: 0, takeProfitPct: 0 }
    const r = computeMulti({ coins, setup: h22, config: cfg, oosPct: 30, weighting: 'equal', interval: '30m', trials: 1 })
    expect(r.rows.map((x) => x.full.trades)).toEqual([40, 40, 40])
    expect(r.rows[2].full.avgTradeReturn).toBeGreaterThan(r.rows[0].full.avgTradeReturn)
    expect(r.rows.every((x) => x.oos !== null)).toBe(true)
  })
})

describe('no look-ahead', () => {
  function noisy(n: number) {
    let s = 9
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5)
    let p = 100
    const c: Candle[] = []
    for (let t = 20_000 * DAY; t < (20_000 + n) * DAY; t += M30) {
      const o = p
      p *= 1 + 0.01 * rnd()
      c.push({ time: t, open: o, high: Math.max(o, p), low: Math.min(o, p), close: p, volume: 1 })
    }
    return c
  }

  for (const params of [H22, HH])
    it(`${params.variant}: changing prices after bar t never changes plans decided or trades finished before t`, () => {
      const c = noisy(30)
      const full = runIntradayBacktest(c, params, 10_000)
      const plans = intradayPlans(c, params)
      expect(full.trades.length).toBeGreaterThan(10)
      for (const t of [47, 48, 500, 777, 1300]) {
        const altered = c.map((x, i) => (i > t ? { ...x, open: x.open * 1.4, high: x.high * 1.6, low: x.low * 0.6, close: x.close * 0.7 } : x))
        expect(intradayPlans(altered, params).filter((p) => p.entryIndex <= t)).toEqual(plans.filter((p) => p.entryIndex <= t))
        const r = runIntradayBacktest(altered, params, 10_000)
        const done = (tr: typeof full.trades) => tr.filter((x) => x.exitTime < c[t].time)
        expect(done(r.trades)).toEqual(done(full.trades))
        expect(r.equity.slice(0, t).map((x) => x.equity)).toEqual(full.equity.slice(0, t).map((x) => x.equity))
      }
    })
})
