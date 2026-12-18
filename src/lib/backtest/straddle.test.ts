import { describe, expect, it, vi } from 'vitest'
import { createDeribitClient, dvolCurrency, type DvolPoint } from './deribit'
import { PRESETS } from './presets'
import { runSetup } from './runSetup'
import { bsStraddleParts, runStraddleBacktest, STRADDLE_FIXED } from './straddle'
import type { BacktestConfig, Candle } from './types'

const DAY = 86_400
const flat = (n: number, price = 100): Candle[] =>
  Array.from({ length: n }, (_, i) => ({ time: i * DAY, open: price, high: price, low: price, close: price, volume: 1 }))
const dvolFor = (c: Candle[], v: number | ((i: number) => number)): DvolPoint[] => c.map((x, i) => ({ time: x.time, close: typeof v === 'number' ? v : v(i) }))
const T = 30 / 365
const cfg: BacktestConfig = { initialCapital: 10_000, feeBps: 5, slippageBps: 2, allowShort: true, leverage: 3, stopLossPct: 0, takeProfitPct: 0 }

describe('Black-Scholes (r = 0)', () => {
  it('matches a textbook value and put-call parity', () => {
    const { call, put } = bsStraddleParts(100, 100, 0.2, 1)
    expect(call).toBeCloseTo(7.9656, 3)
    expect(call - put).toBeCloseTo(0, 9) // S - K = 0
    const off = bsStraddleParts(110, 100, 0.5, 0.25)
    expect(off.call - off.put).toBeCloseTo(10, 6)
  })

  it('is worth intrinsic value at expiry', () => {
    expect(bsStraddleParts(120, 100, 0.6, 0)).toEqual({ call: 20, put: 0 })
  })
})

describe('Monthly short straddle', () => {
  const preset = PRESETS.find((p) => p.model?.kind === 'straddle')!

  it('is a fixed daily preset with the given numbers', () => {
    expect(preset.name).toBe('Short straddle bulanan (Black-Scholes, σ = DVOL)')
    expect(preset.model).toEqual({ kind: 'straddle', ...STRADDLE_FIXED })
    expect(STRADDLE_FIXED).toEqual({ days: 30, volAdj: 0.01, sellFeeBps: 3, feeCapPct: 12.5, settleFeeBps: 1.5 })
    expect(preset.preferredInterval).toBe('1d')
  })

  it('sells at σ = DVOL/100 − 0.01, pays capped fees, settles at day 30 and sells the next straddle', () => {
    const c = flat(61)
    const r = runStraddleBacktest(c, dvolFor(c, 50), STRADDLE_FIXED, 10_000)
    const { call, put } = bsStraddleParts(100, 100, 0.49, T)
    const u = 10_000 / 100
    const fee = Math.min(0.0003 * 10_000, 0.125 * u * call) + Math.min(0.0003 * 10_000, 0.125 * u * put)
    const settle = 2 * 0.00015 * u * 100
    const afterFirst = 10_000 + u * (call + put) - fee - settle // price unchanged: nothing to pay
    expect(r.trades[0]).toMatchObject({ side: -1, entryTime: 0, exitTime: 30 * DAY, entryPrice: 100, exitPrice: 100, exitReason: 'signal' })
    expect(r.trades[0].pnl).toBeCloseTo(afterFirst - 10_000, 6)
    // the second straddle is sold at the same close (day 30) with the new equity
    expect(r.trades[1].entryTime).toBe(30 * DAY)
    expect(r.trades[1].exitTime).toBe(60 * DAY)
    expect(r.straddle).toMatchObject({ cycles: 2, winRate: 1 })
    expect(r.straddle.avgPremium).toBeCloseTo((call + put) / 100, 9)
  })

  it('caps the sale fee at 12.5% of each leg’s premium', () => {
    const c = flat(31)
    const r = runStraddleBacktest(c, dvolFor(c, 1.05), STRADDLE_FIXED, 10_000) // σ = 0.0005: tiny premium
    const { call, put } = bsStraddleParts(100, 100, 0.0005, T)
    const u = 100
    expect(0.125 * u * call).toBeLessThan(0.0003 * 10_000) // the cap binds
    // first cycle only: a second straddle is sold (and marked) at the day-30 close
    const expected = u * (call + put) * (1 - 0.125) - 2 * 0.00015 * u * 100
    expect(r.trades[0].pnl).toBeCloseTo(expected, 6)
  })

  it('pays |S_T − K| × units at settlement', () => {
    // a 20% move beats the ~11% premium of a 30-day straddle at σ 49%
    const c = flat(31).map((x, i) => (i === 30 ? { ...x, close: 120 } : x))
    const r = runStraddleBacktest(c, dvolFor(c, 50), STRADDLE_FIXED, 10_000, 0, true)
    const { call, put } = bsStraddleParts(100, 100, 0.49, T)
    expect(r.trades[0].pnl).toBeCloseTo(100 * (call + put) - 100 * 20, 6)
    expect(r.straddle.worstCycle).toBeLessThan(0)
    expect(r.straddle.winRate).toBe(0)
  })

  it('marks to market daily with that day’s DVOL (no discount), so equity dips on the sale day', () => {
    const c = flat(31)
    const r = runStraddleBacktest(c, dvolFor(c, (i) => (i < 10 ? 50 : 90)), STRADDLE_FIXED, 10_000, 0, true)
    const prem = bsStraddleParts(100, 100, 0.49, T)
    const mark0 = bsStraddleParts(100, 100, 0.5, T)
    expect(r.equity[0].equity).toBeCloseTo(10_000 + 100 * (prem.call + prem.put - mark0.call - mark0.put), 6)
    // a volatility spike raises the liability: equity falls even though price did not move
    expect(r.equity[10].equity).toBeLessThan(r.equity[9].equity)
    const left = (30 - 10) / 365
    const mark10 = bsStraddleParts(100, 100, 0.9, left)
    expect(r.equity[10].equity).toBeCloseTo(10_000 + 100 * (prem.call + prem.put - mark10.call - mark10.put), 6)
  })

  it('needs DVOL and daily bars: no trades otherwise', () => {
    const c = flat(90)
    expect(runSetup(c, preset, cfg).trades).toHaveLength(0)
    const hourly = c.map((x, i) => ({ ...x, time: i * 3600 }))
    expect(runSetup(hourly, preset, cfg, 0, undefined, undefined, undefined, dvolFor(hourly, 50)).trades).toHaveLength(0)
    expect(runSetup(c, preset, cfg, 0, undefined, undefined, undefined, dvolFor(c, 50)).trades.length).toBeGreaterThan(0)
  })

  it('has no look-ahead: changing prices or DVOL after bar t leaves equity up to t unchanged', () => {
    let s = 3
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5)
    let p = 100
    const c: Candle[] = Array.from({ length: 400 }, (_, i) => {
      p *= Math.exp(0.04 * rnd())
      return { time: i * DAY, open: p, high: p, low: p, close: p, volume: 1 }
    })
    const dv = dvolFor(c, (i) => 50 + 20 * Math.sin(i / 11))
    const full = runStraddleBacktest(c, dv, STRADDLE_FIXED, 10_000).equity.map((x) => x.equity)
    for (const t of [0, 29, 30, 31, 150, 299, 398]) {
      const c2 = c.map((x, i) => (i > t ? { ...x, close: x.close * 1.7, open: x.open * 0.5 } : x))
      const dv2 = dv.map((x, i) => (i > t ? { ...x, close: 150 } : x))
      expect(runStraddleBacktest(c2, dv2, STRADDLE_FIXED, 10_000).equity.slice(0, t + 1).map((x) => x.equity)).toEqual(full.slice(0, t + 1))
      expect(runStraddleBacktest(c.slice(0, t + 1), dv.slice(0, t + 1), STRADDLE_FIXED, 10_000).equity.map((x) => x.equity)).toEqual(full.slice(0, t + 1))
    }
  })
})

describe('Deribit DVOL client', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  it('maps only BTC and ETH perpetuals', () => {
    expect(dvolCurrency('BTCUSDT')).toBe('BTC')
    expect(dvolCurrency('ethusdt')).toBe('ETH')
    expect(dvolCurrency('SOLUSDT')).toBeNull()
  })

  it('pages backwards with continuation, sorts, and drops the still-running day', async () => {
    const urls: string[] = []
    const now = 10 * DAY * 1000 + 3600_000 // day 10, 01:00 UTC
    const fetchFn = vi.fn(async (url: string) => {
      urls.push(url)
      const end = Number(new URL(url, 'http://x').searchParams.get('end_timestamp'))
      if (end > 5 * DAY * 1000)
        return json({ result: { data: [6, 7, 8, 9, 10].map((d) => [d * DAY * 1000, 0, 0, 0, d]), continuation: 5 * DAY * 1000 } })
      return json({ result: { data: [2, 3, 4, 5].map((d) => [d * DAY * 1000, 0, 0, 0, d]), continuation: null } })
    })
    const api = createDeribitClient(fetchFn as unknown as typeof fetch, ['/proxy'], () => 1, () => now)
    const pts = await api.dvolDaily('BTC', 2 * DAY, 11 * DAY)
    expect(pts.map((p) => p.time / DAY)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]) // day 10 has not closed yet
    expect(pts[0]).toEqual({ time: 2 * DAY, close: 2 })
    expect(urls[0]).toContain('/get_volatility_index_data?currency=BTC')
    expect(urls[0]).toContain('resolution=1D')
  })

  it('falls back to Deribit directly when the proxy is not set up, and retries 429', async () => {
    let calls = 0
    const fetchFn = vi.fn(async (url: string) => {
      if (url.startsWith('/proxy')) return new Response('<html>', { headers: { 'content-type': 'text/html' } })
      return ++calls < 2 ? json({ error: { message: 'too many' } }, 429) : json({ result: { data: [[0, 0, 0, 0, 55]], continuation: null } })
    })
    const api = createDeribitClient(fetchFn as unknown as typeof fetch, ['/proxy', 'https://direct'], () => 1, () => 5 * DAY * 1000)
    await expect(api.dvolDaily('ETH', 0, 2 * DAY)).resolves.toEqual([{ time: 0, close: 55 }])
  })
})
