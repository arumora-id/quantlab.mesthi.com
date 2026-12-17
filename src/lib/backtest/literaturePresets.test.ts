import { describe, expect, it } from 'vitest'
import { PRESETS } from './presets'
import { computeIndicators, setupToStrategy } from './rules'
import type { Candle } from './types'

const connors = PRESETS.find((p) => p.name.startsWith('Connors RSI(2)'))!
const volRegime = PRESETS.find((p) => p.name.startsWith('Volatility Regime ATR'))!
const DAY = 86_400

describe('literature presets: exact published rules', () => {
  it('Connors RSI(2): RSI 2 < 10 and close > SMA 200 to enter, close > SMA 5 to exit, long only, 1d', () => {
    expect(connors.preferredInterval).toBe('1d')
    expect(connors.indicators.map((i) => [i.defId, i.params.length])).toEqual([
      ['rsi', 2],
      ['sma', 200],
      ['sma', 5],
    ])
    expect(connors.entryLong).toEqual({
      mode: 'all',
      conditions: [
        { left: { kind: 'indicator', instanceId: 'rsi2', output: 'value' }, op: '<', right: { kind: 'number', value: 10 } },
        { left: { kind: 'price', field: 'close' }, op: '>', right: { kind: 'indicator', instanceId: 'sma200', output: 'value' } },
      ],
    })
    expect(connors.exitLong.conditions).toEqual([
      { left: { kind: 'price', field: 'close' }, op: '>', right: { kind: 'indicator', instanceId: 'sma5', output: 'value' } },
    ])
    expect(connors.entryShort.conditions).toHaveLength(0)
  })

  it('Volatility regime: ATR 14 < ATR 100 to enter, ATR 14 > ATR 100 to exit, long only, 1d', () => {
    expect(volRegime.preferredInterval).toBe('1d')
    expect(volRegime.indicators.map((i) => [i.defId, i.params.length])).toEqual([
      ['atr', 14],
      ['atr', 100],
    ])
    expect(volRegime.entryLong.conditions[0]).toMatchObject({ op: '<', left: { instanceId: 'atr14' }, right: { instanceId: 'atr100' } })
    expect(volRegime.exitLong.conditions[0]).toMatchObject({ op: '>', left: { instanceId: 'atr14' }, right: { instanceId: 'atr100' } })
    expect(volRegime.entryShort.conditions).toHaveLength(0)
  })

  it('Connors signals a long on a sharp dip inside an uptrend, then exits on the bounce', () => {
    // 260 days of steady uptrend, then three sharp down days, then a rebound
    const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.5)
    closes.push(closes.at(-1)! - 3, closes.at(-1)! - 6, closes.at(-1)! - 9, closes.at(-1)! + 5, closes.at(-1)! + 8)
    const c: Candle[] = closes.map((x, i) => ({ time: i * DAY, open: x, high: x + 1, low: x - 1, close: x, volume: 1 }))
    const s = computeIndicators(c, connors.indicators)
    const targets = setupToStrategy(connors).targets(c, {})
    const firstLong = targets.findIndex((t) => t === 1)
    expect(firstLong).toBeGreaterThan(259)
    expect(s.rsi2.value[firstLong]).toBeLessThan(10)
    expect(c[firstLong].close).toBeGreaterThan(s.sma200.value[firstLong])
    expect(targets.slice(firstLong).some((t) => t === 0)).toBe(true)
    expect(targets.every((t) => t !== -1)).toBe(true)
  })
})
