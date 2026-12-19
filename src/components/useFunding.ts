import { useEffect, useState } from 'react'
import { fetchFundingRates } from '../lib/backtest/binanceFutures'
import type { FundingEvent } from '../lib/backtest/funding'
import type { Candle } from '../lib/backtest/types'

/** Session cache: symbol|from|to → settlements (funding history never changes). */
const cache = new Map<string, Promise<FundingEvent[]>>()

/** Shared between callers, so not tied to one caller's AbortSignal (the requests are small). */
export function loadFunding(symbol: string, from: number, to: number): Promise<FundingEvent[]> {
  const key = `${symbol}|${from}|${to}`
  let p = cache.get(key)
  if (!p) {
    p = fetchFundingRates(symbol, from, to)
    cache.set(key, p)
    p.catch(() => cache.delete(key))
  }
  return p
}

const EMPTY: FundingEvent[] = []

/** Funding settlements covering the loaded candles; empty while loading, disabled, or on failure. */
export function useFunding(symbol: string | null, candles: Candle[], enabled: boolean) {
  const first = candles[0]?.time ?? 0
  const last = candles[candles.length - 1]?.time ?? 0
  const step = candles.length > 1 ? candles[1].time - candles[0].time : 0
  const key = symbol && enabled && candles.length ? `${symbol}|${first}|${last}` : ''
  const [state, setState] = useState<{ key: string; events: FundingEvent[]; failed: boolean }>({ key: '', events: EMPTY, failed: false })

  useEffect(() => {
    if (!key || !symbol) return
    const ctrl = new AbortController()
    loadFunding(symbol, first, last + step)
      .then((events) => !ctrl.signal.aborted && setState({ key, events, failed: false }))
      .catch(() => !ctrl.signal.aborted && setState({ key, events: EMPTY, failed: true }))
    return () => ctrl.abort()
  }, [key, symbol, first, last, step])

  const ready = state.key === key
  return {
    events: ready ? state.events : EMPTY,
    loading: !!key && !ready,
    failed: ready && state.failed,
  }
}
