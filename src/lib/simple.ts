import type { Interval } from './backtest/binanceFutures'
import type { Setup } from './backtest/rules'
import type { Metrics } from './backtest/types'

export const MAX_BARS = 50_000
/** 30m gets a longer cap so intraday-session models (value area) see years, not months. */
export const MAX_BARS_30M = 150_000
/** 5m: two years of bars (210 240) for intraday-session models such as the opening range breakout. */
export const MAX_BARS_5M = 220_000
export const maxBarsFor = (interval: Interval) => (interval === '5m' ? MAX_BARS_5M : interval === '30m' ? MAX_BARS_30M : MAX_BARS)
const BARS_PER_DAY: Record<Interval, number> = {
  '1d': 1,
  '12h': 2,
  '8h': 3,
  '4h': 6,
  '1h': 24,
  '30m': 48,
  '15m': 96,
  '5m': 288,
  '1m': 1440,
}

/** Candles needed to cover `days` at this timeframe, capped at what the app loads. */
export const barsFor = (interval: Interval, days: number) =>
  Math.min(maxBarsFor(interval), Math.ceil(days * (BARS_PER_DAY[interval])))

export const isCapped = (interval: Interval, days: number) =>
  Math.ceil(days * (BARS_PER_DAY[interval])) > maxBarsFor(interval)

export type Verdict = 'noTrades' | 'beat' | 'profitBehind' | 'loss'

/** One-line judgement for beginners, compared with buying and holding. */
export function verdictOf(m: Pick<Metrics, 'trades' | 'totalReturn' | 'benchmarkReturn'>): Verdict {
  if (m.trades === 0) return 'noTrades'
  if (m.totalReturn <= 0) return 'loss'
  return m.totalReturn >= m.benchmarkReturn ? 'beat' : 'profitBehind'
}

/**
 * Data a setup needs when it is fixed to one timeframe and names its history (e.g. two years of 5m bars
 * for the opening range breakout): loaded automatically, so nobody has to type the bar count. Null otherwise.
 */
export function requiredData(setup: Setup): { interval: Interval; bars: number; days: number } | null {
  if (!setup.strictInterval || !setup.preferredInterval || !setup.preferredDays) return null
  return { interval: setup.preferredInterval, bars: barsFor(setup.preferredInterval, setup.preferredDays), days: setup.preferredDays }
}
