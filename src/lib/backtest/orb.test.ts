import { describe, expect, it } from 'vitest'
import type { FundingEvent } from './funding'
import { orbPlans, orbSessionMarks, runOrbBacktest, type OrbParams } from './orb'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import type { BacktestConfig, Candle } from './types'
import { barsFor, isCapped } from '../simple'

const M5 = 300
const NY: OrbParams = { session: 'ny', barSeconds: 300, targetR: 10 }
const UTC: OrbParams = { session: 'utc', barSeconds: 300, targetR: 10 }
const ts = (iso: string) => Date.parse(iso) / 1000

/** Flat 5m bars at `price` covering [from, to). */
function bars(from: number, to: number, price = 100): Candle[] {
  const out: Candle[] = []
  for (let t = from; t < to; t += M5) out.push({ time: t, open: price, high: price, low: price, close: price, volume: 1 })
  return out
}
const at = (c: Candle[], iso: string) => c.findIndex((x) => x.time === ts(iso))
const set = (c: Candle[], i: number, o: number, h: number, l: number, cl: number) => (c[i] = { ...c[i], open: o, high: h, low: l, close: cl })

describe('session opens (New York follows daylight saving time)', () => {
  const firstUtc = (dayIso: string, session: 'ny' | 'utc' = 'ny') => {
    const c = bars(ts(`${dayIso}T00:00:00Z`), ts(`${dayIso}T00:00:00Z`) + 86_400)
    const { first, last } = orbSessionMarks(c, session)
    const f = c.filter((_, i) => first[i]).map((x) => new Date(x.time * 1000).toISOString().slice(11, 16))
    const l = c.filter((_, i) => last[i]).map((x) => new Date(x.time * 1000).toISOString().slice(11, 16))
    return { f, l }
  }

  it('summer (EDT, UTC−4): opens 13:30 UTC, last candle 19:55 UTC', () => {
    expect(firstUtc('2026-07-15')).toEqual({ f: ['13:30'], l: ['19:55'] })
  })

  it('winter (EST, UTC−5): opens 14:30 UTC, last candle 20:55 UTC', () => {
    expect(firstUtc('2026-01-14')).toEqual({ f: ['14:30'], l: ['20:55'] })
  })

  it('switches on the DST change dates (8 Mar and 1 Nov 2026)', () => {
    expect(firstUtc('2026-03-06').f).toEqual(['14:30']) // Friday before: still EST
    expect(firstUtc('2026-03-09').f).toEqual(['13:30']) // Monday after: EDT
    expect(firstUtc('2026-10-30').f).toEqual(['13:30']) // Friday before: EDT
    expect(firstUtc('2026-11-02').f).toEqual(['14:30']) // Monday after: EST
  })

  it('New York has no weekend sessions; the UTC session runs every day 00:00–23:55', () => {
    expect(firstUtc('2026-07-18').f).toEqual([]) // Saturday
    expect(firstUtc('2026-07-18', 'utc')).toEqual({ f: ['00:00'], l: ['23:55'] })
  })
})

describe('ORB rules', () => {
  const day = '2026-07-15'
  const base = () => bars(ts(`${day}T13:00:00Z`), ts(`${day}T21:00:00Z`))

  it('first candle up → long; entry at the second open; stop = first low; target = entry + 10R', () => {
    const c = base()
    const i = at(c, `${day}T13:30:00Z`)
    set(c, i, 100, 101, 99.5, 100.8)
    set(c, i + 1, 100.5, 100.6, 100.4, 100.5)
    const [p] = orbPlans(c, NY)
    expect(p).toMatchObject({ side: 1, entryIndex: i + 1, stop: 99.5, refEntry: 100.5, risk: 1 })
    expect(p.target).toBeCloseTo(110.5)
  })

  it('first candle down → short (stop = first high); flat first candle → no trade', () => {
    const c = base()
    const i = at(c, `${day}T13:30:00Z`)
    set(c, i, 100, 100.4, 99, 99.2)
    set(c, i + 1, 99.3, 99.3, 99.3, 99.3)
    expect(orbPlans(c, NY)[0]).toMatchObject({ side: -1, stop: 100.4 })
    const flat = base()
    expect(orbPlans(flat, NY)).toHaveLength(0)
  })

  it('skips the trade when the second candle opens at or beyond the stop', () => {
    const c = base()
    const i = at(c, `${day}T13:30:00Z`)
    set(c, i, 100, 101, 99.5, 100.8)
    set(c, i + 1, 99.4, 99.6, 99.3, 99.5) // opens below the long stop
    expect(orbPlans(c, NY)).toHaveLength(0)
  })

  it('a candle touching stop and target counts as the stop; no touch → exit at the session’s last close', () => {
    const c = base()
    const i = at(c, `${day}T13:30:00Z`)
    set(c, i, 100, 101, 99.5, 100.8)
    set(c, i + 1, 100.5, 100.6, 100.4, 100.5)
    set(c, i + 5, 100.5, 111, 99, 105) // both levels
    const r = runOrbBacktest(c, NY, 10_000, 0, undefined, true)
    expect(r.trades[0]).toMatchObject({ exitReason: 'stop', exitPrice: 99.5 })
    expect(r.orb.avgR).toBeCloseTo(-1, 9)

    const quiet = base()
    set(quiet, i, 100, 101, 99.5, 100.8)
    set(quiet, i + 1, 100.5, 100.6, 100.4, 100.5)
    const last = at(quiet, `${day}T19:55:00Z`)
    set(quiet, last, 101, 101, 101, 102)
    const q = runOrbBacktest(quiet, NY, 10_000, 0, undefined, true)
    expect(q.trades[0]).toMatchObject({ exitReason: 'session', exitPrice: 102, exitTime: quiet[last].time })
    expect(q.orb.avgR).toBeCloseTo((102 - 100.5) / 1, 9)
  })

  it('target fills at entry + 10R; 1x size; 5 bps + 2 bps per side; one trade per session', () => {
    const c = base()
    const i = at(c, `${day}T13:30:00Z`)
    set(c, i, 100, 101, 99.5, 100.8)
    set(c, i + 1, 100.5, 100.6, 100.4, 100.5)
    set(c, i + 10, 105, 111, 104, 110) // reaches 110.5? no: high 111 >= 110.5
    // a second "breakout" later in the same session must not open another trade
    set(c, i + 20, 100, 102, 99, 101)
    const free = runOrbBacktest(c, NY, 10_000, 0, undefined, true)
    expect(free.trades).toHaveLength(1)
    expect(free.trades[0]).toMatchObject({ exitReason: 'target' })
    expect(free.trades[0].exitPrice).toBeCloseTo(110.5)
    expect(free.trades[0].returnPct).toBeCloseTo(110.5 / 100.5 - 1, 9)
    expect(free.orb.avgR).toBeCloseTo(10, 9)
    const paid = runOrbBacktest(c, NY, 10_000)
    expect(paid.trades[0].entryPrice).toBeCloseTo(100.5 * 1.0002, 9)
    expect(paid.trades[0].exitPrice).toBeCloseTo(110.5 * (1 - 0.0002), 9)
    expect(paid.metrics.finalEquity).toBeLessThan(free.metrics.finalEquity)
  })

  it('charges funding when a settlement falls inside the trade (16:00 UTC in summer)', () => {
    const c = base()
    const i = at(c, `${day}T13:30:00Z`)
    set(c, i, 100, 101, 99.5, 100.8)
    set(c, i + 1, 100.5, 100.6, 100.4, 100.5)
    const ev: FundingEvent[] = [{ time: ts(`${day}T16:00:00Z`), rate: 0.001 }, { time: ts(`${day}T08:00:00Z`), rate: 0.5 }]
    const r = runOrbBacktest(c, NY, 10_000, 0, ev)
    expect(r.trades[0].funding).toBeLessThan(0) // long pays the positive rate at 16:00
    expect(r.trades[0].funding).toBeGreaterThan(-20) // the 08:00 print (outside the trade) is not charged
  })

  it('the UTC variant trades the first candle of the UTC day', () => {
    const c = bars(ts('2026-07-18T00:00:00Z'), ts('2026-07-19T00:00:00Z'))
    set(c, 0, 100, 100.2, 98, 99)
    set(c, 1, 99.1, 99.1, 99.1, 99.1)
    const r = runOrbBacktest(c, UTC, 10_000, 0, undefined, true)
    expect(r.trades[0]).toMatchObject({ side: -1, exitReason: 'session', exitTime: ts('2026-07-18T23:55:00Z') })
  })
})

describe('presets, bars and look-ahead', () => {
  const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 40, slippageBps: 9, allowShort: false, leverage: 5, stopLossPct: 0, takeProfitPct: 0 }

  it('two fixed 5m presets; other timeframes give no trades; global costs ignored', () => {
    const presets = PRESETS.filter((p) => p.model?.kind === 'orb')
    expect(presets.map((p) => p.name)).toEqual(['ORB 5 menit (Zarattini & Aziz 2023) · sesi NY', 'ORB 5 menit (Zarattini & Aziz 2023) · sesi UTC'])
    expect(presets[0].model).toEqual({ kind: 'orb', session: 'ny', barSeconds: 300, targetR: 10 })
    const c = bars(ts('2026-07-15T13:00:00Z'), ts('2026-07-15T21:00:00Z'))
    const i = at(c, '2026-07-15T13:30:00Z')
    set(c, i, 100, 101, 99.5, 100.8)
    set(c, i + 1, 100.5, 100.6, 100.4, 100.5)
    const a = runSetup(c, presets[0], cfg)
    const b = runSetup(c, presets[0], { ...cfg, feeBps: 0, slippageBps: 0 })
    expect(a.trades).toHaveLength(1)
    expect(a.metrics.finalEquity).toBeCloseTo(b.metrics.finalEquity, 9) // own 5 + 2 bps either way
    const m15 = c.filter((_, k) => k % 3 === 0)
    expect(runSetup(m15, presets[0], cfg).trades).toHaveLength(0)
  })

  it('5m can load two years (210 240 bars)', () => {
    expect(barsFor('5m', 730)).toBe(210_240)
    expect(isCapped('5m', 730)).toBe(false)
  })

  it('has no look-ahead: changing prices after bar t never changes trades that finished before t', () => {
    // 20 weekdays of random-ish 5m bars
    let s = 5
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5)
    let p = 100
    const c: Candle[] = []
    for (let t = ts('2026-03-02T00:00:00Z'); t < ts('2026-03-28T00:00:00Z'); t += M5) {
      const o = p
      p *= 1 + 0.002 * rnd()
      c.push({ time: t, open: o, high: Math.max(o, p) * (1 + 0.0005 * Math.abs(rnd())), low: Math.min(o, p) * (1 - 0.0005 * Math.abs(rnd())), close: p, volume: 1 })
    }
    const full = runOrbBacktest(c, NY, 10_000)
    expect(full.trades.length).toBeGreaterThan(8)
    for (const k of [3, 6, 9]) {
      const t = c.findIndex((x) => x.time === full.trades[k].exitTime) + 1
      const altered = c.map((x, i) => (i >= t ? { ...x, open: x.open * 1.3, high: x.high * 1.5, low: x.low * 0.7, close: x.close * 0.8 } : x))
      const r = runOrbBacktest(altered, NY, 10_000)
      const done = (tr: typeof full.trades) => tr.filter((x) => x.exitTime < c[t].time)
      expect(done(r.trades)).toEqual(done(full.trades))
      expect(r.equity.slice(0, t).map((x) => x.equity)).toEqual(full.equity.slice(0, t).map((x) => x.equity))
    }
  })
})
