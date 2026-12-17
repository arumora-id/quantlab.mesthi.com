import { describe, expect, it } from 'vitest'
import { runBacktest } from './engine'
import { runExposureBacktest } from './exposureEngine'
import { fundingByBar, type FundingEvent } from './funding'
import { runPlannedTrades } from './plannedTrades'
import type { BacktestConfig, Candle, Position, Strategy } from './types'

const DAY = 86_400
const flat = (n: number, price = 100): Candle[] =>
  Array.from({ length: n }, (_, i) => ({ time: i * DAY, open: price, high: price, low: price, close: price, volume: 1 }))
/** Three settlements per day (00:00, 08:00, 16:00 UTC). */
const every8h = (days: number, rate: number): FundingEvent[] =>
  Array.from({ length: days * 3 }, (_, k) => ({ time: k * 28_800, rate }))
const scripted = (targets: Position[]): Strategy => ({ id: 't', name: 't', description: '', params: [], targets: () => targets })
const cfg: BacktestConfig = {
  initialCapital: 10_000,
  feeBps: 0,
  slippageBps: 0,
  allowShort: true,
  leverage: 1,
  stopLossPct: 0,
  takeProfitPct: 0,
}

describe('fundingByBar', () => {
  it('puts each settlement in the bar that contains it and drops ones outside', () => {
    const m = fundingByBar(flat(2), [
      { time: -1, rate: 1 },
      { time: 0, rate: 1 },
      { time: 28_800, rate: 1 },
      { time: DAY, rate: 1 },
      { time: 2 * DAY, rate: 1 },
    ])
    expect(m.get(0)).toHaveLength(2)
    expect(m.get(1)).toHaveLength(1)
    expect([...m.keys()]).toEqual([0, 1])
  })
})

describe('funding in the engines', () => {
  const c = flat(5)
  const ev = every8h(5, 0.0001)

  it('a long pays notional × rate per settlement while open; flat price', () => {
    // signal on bar 0 close → long from bar 1 open; exit signal on bar 3 close → flat at bar 4 open
    const r = runBacktest(c, scripted([1, 1, 1, 0, 0]), {}, cfg, 0, ev)
    // bars 1, 2, 3 are held: 9 settlements × 10 000 × 0.0001
    expect(r.trades[0].funding).toBeCloseTo(-9)
    expect(r.metrics.fundingPaid).toBeCloseTo(9)
    expect(r.metrics.fundingNet).toBeCloseTo(-9)
    expect(r.metrics.finalEquity).toBeCloseTo(10_000 - 9)
  })

  it('a short receives a positive rate; a negative rate flips the sign', () => {
    const r = runBacktest(c, scripted([-1, -1, -1, 0, 0]), {}, cfg, 0, ev)
    expect(r.metrics.fundingReceived).toBeCloseTo(9)
    expect(r.metrics.finalEquity).toBeCloseTo(10_009)
    const neg = ev.map((e) => ({ ...e, rate: -e.rate }))
    expect(runBacktest(c, scripted([1, 1, 1, 0, 0]), {}, cfg, 0, neg).metrics.finalEquity).toBeCloseTo(10_009)
  })

  it('scales with leverage and can be switched off', () => {
    const r = runBacktest(c, scripted([1, 1, 1, 0, 0]), {}, { ...cfg, leverage: 3 }, 0, ev)
    expect(r.metrics.fundingNet).toBeCloseTo(-27)
    const off = runBacktest(c, scripted([1, 1, 1, 0, 0]), {}, { ...cfg, includeFunding: false }, 0, ev)
    expect(off.metrics.finalEquity).toBeCloseTo(10_000)
    expect(off.metrics.fundingNet).toBe(0)
  })

  it('uses the settlement mark price when given', () => {
    const r = runBacktest(c, scripted([1, 1, 1, 0, 0]), {}, cfg, 0, ev.map((e) => ({ ...e, markPrice: 200 })))
    // 100 units held × 200 × 0.0001 × 9
    expect(r.metrics.fundingNet).toBeCloseTo(-18)
  })

  it('weight engine: half the weight pays half the funding', () => {
    const r = runExposureBacktest(c, [0.5, 0.5, 0.5, 0, 0], { initialCapital: 10_000, feeBps: 0, slippageBps: 0, rebalanceBand: 0 }, 0, ev)
    expect(r.metrics.fundingNet).toBeCloseTo(-4.5)
    expect(r.metrics.finalEquity).toBeCloseTo(10_000 - 4.5)
  })

  it('planned trades pay funding on their units', () => {
    const plans = [{ side: 1 as const, entryIndex: 1, stop: 50, target: 1000 }]
    const r = runPlannedTrades(c, plans, { riskPct: 100, maxWeight: 1 }, { initialCapital: 10_000, feeBps: 0, slippageBps: 0 }, 0, undefined, ev)
    // held from bar 1 to the end (bars 1..4): 12 settlements on 100 units × 100
    expect(r.trades[0].funding).toBeCloseTo(-12)
    expect(r.metrics.finalEquity).toBeCloseTo(10_000 - 12)
  })
})
