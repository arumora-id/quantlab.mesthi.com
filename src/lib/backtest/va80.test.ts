import { describe, expect, it } from 'vitest'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { runVa80Backtest, va80Plans, valueArea, VA80_FIXED } from './va80'

const DAY = 86_400
const M30 = 1_800
const bar = (time: number, open: number, high: number, low: number, close: number, volume = 1): Candle => ({ time, open, high, low, close, volume })

/**
 * Previous day: 48 bars over 0-100 (bins of exactly 1.0): thin tails 0-40 and 60-100, the rest 40-60.
 * The 40-60 bins tie, so the POC is bin 40 and the 70% area grows upward: VAL 40, VAH 55.
 */
function profileDay(day: number): Candle[] {
  return Array.from({ length: 48 }, (_, k) => {
    const t = day * DAY + k * M30
    if (k === 0) return bar(t, 40, 40, 0, 40, 1)
    if (k === 1) return bar(t, 60, 100, 60, 60, 1)
    return bar(t, 50, 60, 40, 50, 10)
  })
}

/** Today: opens below VAL (long setup), closes back inside at bars 2 and 3, entry at bar 4's open. */
function longDay(day: number, opts: { target?: boolean; stopFirst?: boolean } = {}): Candle[] {
  return Array.from({ length: 48 }, (_, k) => {
    const t = day * DAY + k * M30
    if (k === 0) return bar(t, 35, 37, 33, 36)
    if (k === 1) return bar(t, 36, 38, 32, 37)
    if (k === 2) return bar(t, 37, 44, 36, 42) // close inside
    if (k === 3) return bar(t, 42, 45, 41, 44) // close inside → confirmed
    if (k === 4) return bar(t, 44, 45, 43, 44.5) // entry at this open
    if (k === 6 && opts.stopFirst) return bar(t, 44, 56, 31, 40) // touches target and stop → stop
    if (k === 8 && opts.target) return bar(t, 50, 56, 49, 54) // touches VAH 55
    return bar(t, 44, 45, 43, 44)
  })
}

/** Today: opens above VAH (short setup), closes back inside at bars 2 and 3, reaches VAL at bar 8. */
function shortDay(day: number): Candle[] {
  return Array.from({ length: 48 }, (_, k) => {
    const t = day * DAY + k * M30
    if (k === 0) return bar(t, 65, 67, 63, 64)
    if (k === 1) return bar(t, 64, 68, 60, 61)
    if (k === 2) return bar(t, 61, 62, 52, 53)
    if (k === 3) return bar(t, 53, 54, 49, 50) // confirmed
    if (k === 8) return bar(t, 45, 46, 39, 41) // touches VAL 40
    return bar(t, 50, 51, 48, 50)
  })
}

const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 0, slippageBps: 0, allowShort: true, leverage: 7, stopLossPct: 0, takeProfitPct: 0 }

describe('valueArea', () => {
  it('100 bins over the session range, POC = busiest bin, 70% value area, ties grow upward', () => {
    const va = valueArea(profileDay(0), 100, 70)!
    // 46 bars × 10 spread over 20 bins = 23 each (+ 1/40 from the low tail below 40); 70% of 462 = 323.4
    expect(va.poc).toBeCloseTo(40.5)
    expect(va.val).toBeCloseTo(40)
    expect(va.vah).toBeCloseTo(55)
    // a flat profile: every tie goes up, so the area grows from the POC (lowest bin) upward
    const flat = Array.from({ length: 48 }, (_, k) => bar(k * M30, 0, 100, 0, 50, 1))
    const f = valueArea(flat, 100, 70)!
    expect(f.val).toBeCloseTo(0)
    expect(f.vah).toBeCloseTo(70)
  })
})

describe('Value area 80% rule', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'va80')!

  it('is a fixed 30m preset, long and short', () => {
    expect(preset.model).toEqual({ kind: 'va80', ...VA80_FIXED })
    expect(VA80_FIXED).toEqual({ bins: 100, valuePct: 70, barSeconds: 1800 })
    expect(preset.preferredInterval).toBe('30m')
    expect(preset.preferredDays).toBe(2920)
  })

  it('setup below VAL, two closes inside, entry at the next open; target = VAH filled at that price', () => {
    const c = [...profileDay(0), ...longDay(1, { target: true })]
    const { plans, setups, confirmed } = va80Plans(c)
    expect(setups).toEqual([48])
    expect(confirmed).toEqual([48 + 3])
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ side: 1, entryIndex: 48 + 4, stop: 32 })
    const va = valueArea(profileDay(0))!
    expect(plans[0].target).toBeCloseTo(55)
    const r = runVa80Backtest(c, VA80_FIXED, { initialCapital: 10_000, feeBps: 0, slippageBps: 0 })
    expect(r.trades[0]).toMatchObject({ side: 1, entryPrice: 44, exitReason: 'target' })
    expect(r.trades[0].exitPrice).toBeCloseTo(va.vah)
    expect(r.trades[0].exitTime).toBe(c[48 + 8].time)
    expect(r.va80).toEqual({ setups: 1, confirmed: 1 })
  })

  it('a bar touching both stop and target counts as the stop; no touch → exit at the day’s last close', () => {
    const both = runVa80Backtest([...profileDay(0), ...longDay(1, { stopFirst: true })], VA80_FIXED, { initialCapital: 10_000, feeBps: 0, slippageBps: 0 })
    expect(both.trades[0].exitReason).toBe('stop')
    expect(both.trades[0].exitPrice).toBe(32)
    const none = runVa80Backtest([...profileDay(0), ...longDay(1)], VA80_FIXED, { initialCapital: 10_000, feeBps: 0, slippageBps: 0 })
    expect(none.trades[0].exitReason).toBe('session')
    expect(none.trades[0].exitTime).toBe((1 * DAY) + 47 * M30)
  })

  it('short setup above VAH mirrors the rules; 1x size regardless of the global leverage', () => {
    const r = runSetup([...profileDay(0), ...shortDay(1)], preset, cfg)
    expect(r.trades).toHaveLength(1)
    expect(r.trades[0]).toMatchObject({ side: -1, entryPrice: 50, exitReason: 'target', exitPrice: 40 })
    expect(va80Plans([...profileDay(0), ...shortDay(1)]).plans[0].stop).toBe(68)
    const longR = runSetup([...profileDay(0), ...longDay(1, { target: true })], preset, cfg)
    // 1x: return = price move of the trade
    expect(longR.trades[0].returnPct).toBeCloseTo(longR.trades[0].exitPrice / 44 - 1, 6)
  })

  it('charges fee and slippage on entry and exit', () => {
    const c = [...profileDay(0), ...longDay(1, { target: true })]
    const free = runVa80Backtest(c, VA80_FIXED, { initialCapital: 10_000, feeBps: 0, slippageBps: 0 })
    const paid = runVa80Backtest(c, VA80_FIXED, { initialCapital: 10_000, feeBps: 5, slippageBps: 2 })
    expect(paid.trades[0].entryPrice).toBeCloseTo(44 * 1.0002)
    expect(paid.metrics.finalEquity).toBeLessThan(free.metrics.finalEquity - 10)
  })

  it('no entry on the last bar of the day, at most one trade a day, nothing without a complete previous day', () => {
    // confirmation on bar 46 → entry would be bar 47 (the last one): skipped
    const late = longDay(1).map((b, k) =>
      k >= 2 && k < 45 ? { ...b, close: 35, open: 35, high: 36, low: 34 } : k === 45 || k === 46 ? { ...b, close: 45 } : b,
    )
    const { plans, confirmed } = va80Plans([...profileDay(0), ...late])
    expect(confirmed).toEqual([48 + 46])
    expect(plans).toHaveLength(0)
    expect(va80Plans([...profileDay(0).slice(1), ...longDay(1, { target: true })]).plans).toHaveLength(0)
    expect(va80Plans(longDay(1)).plans).toHaveLength(0)
  })

  it('stays out on other timeframes', () => {
    const hourly = [...profileDay(0), ...longDay(1, { target: true })].map((b, i) => ({ ...b, time: i * 3600 }))
    expect(runSetup(hourly, preset, cfg).trades).toHaveLength(0)
  })

  it('has no look-ahead: changing data after bar t never changes plans decided up to t', () => {
    // 12 random-ish days so that several setups exist
    let p = 100
    let s = 7
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5)
    const c: Candle[] = []
    for (let i = 0; i < 48 * 12; i++) {
      const open = i % 48 === 0 ? p * (1 + rnd() * 0.06) : p
      p = open * (1 + rnd() * 0.01)
      c.push(bar(i * M30, open, Math.max(open, p) * 1.002, Math.min(open, p) * 0.998, p, 1 + Math.abs(rnd()) * 10))
    }
    const full = va80Plans(c)
    expect(full.setups.length).toBeGreaterThan(3)
    const decided = (plans: typeof full.plans, t: number) => plans.filter((x) => x.entryIndex - 1 <= t)
    for (const t of [47, 48, 60, 100, 200, 333, 500]) {
      const altered = c.map((b, i) => (i > t ? { ...b, open: b.open * 1.5, high: b.high * 2, low: b.low * 0.5, close: b.close * 0.7, volume: 999 } : b))
      expect(decided(va80Plans(altered).plans, t)).toEqual(decided(full.plans, t))
      expect(decided(va80Plans(c.slice(0, t + 1)).plans, t)).toEqual(decided(full.plans, t))
      expect(va80Plans(altered).confirmed.filter((x) => x <= t)).toEqual(full.confirmed.filter((x) => x <= t))
    }
  })
})
