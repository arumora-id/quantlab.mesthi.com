import { useEffect, useState } from 'react'
import { fetchSpotKlines } from '../lib/backtest/binanceFutures'
import type { Candle } from '../lib/backtest/types'

/** Session cache: symbol|bars → spot daily candles (rejected for perps without a spot market). */
const cache = new Map<string, Promise<Candle[]>>()

/** Shared between callers, so not tied to one caller's AbortSignal. */
export function loadSpotDaily(symbol: string, bars: number): Promise<Candle[]> {
  const key = `${symbol}|${bars}`
  let p = cache.get(key)
  if (!p) {
    p = fetchSpotKlines(symbol, '1d', bars)
    cache.set(key, p)
  }
  return p
}

/** Spot daily candles for the loaded perp, when `enabled` (daily data and a setup that needs spot). */
export function useSpot(symbol: string | null, bars: number, enabled: boolean) {
  const key = symbol && enabled && bars > 0 ? `${symbol}|${bars}` : ''
  const [state, setState] = useState<{ key: string; candles: Candle[] | undefined; failed: boolean }>({ key: '', candles: undefined, failed: false })
  useEffect(() => {
    if (!key || !symbol) return
    let live = true
    loadSpotDaily(symbol, bars)
      .then((candles) => live && setState({ key, candles, failed: false }))
      .catch(() => live && setState({ key, candles: undefined, failed: true }))
    return () => {
      live = false
    }
  }, [key, symbol, bars])
  const ready = state.key === key
  return { candles: ready ? state.candles : undefined, loading: !!key && !ready, failed: ready && state.failed }
}
