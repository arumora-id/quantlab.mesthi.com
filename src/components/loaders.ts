import { fetchFuturesKlines, type Interval } from '../lib/backtest/binanceFutures'
import type { Candle } from '../lib/backtest/types'

/** Session cache of klines per symbol/timeframe/length (requests are the expensive part). */
const klineCache = new Map<string, Promise<Candle[]>>()
export function loadKlines(symbol: string, interval: Interval, bars: number) {
  const key = `${symbol}|${interval}|${bars}`
  let p = klineCache.get(key)
  if (!p) {
    p = fetchFuturesKlines(symbol, interval, bars)
    klineCache.set(key, p)
    p.catch(() => klineCache.delete(key))
  }
  return p
}

