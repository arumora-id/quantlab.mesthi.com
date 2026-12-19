import { useEffect, useState } from 'react'
import { dvolCurrency, fetchDvolDaily, type DvolPoint } from '../lib/backtest/deribit'
import type { Candle } from '../lib/backtest/types'

const cache = new Map<string, Promise<DvolPoint[]>>()

/** Shared between callers (not tied to one AbortSignal). Rejects for coins without a DVOL index. */
export function loadDvol(symbol: string, fromSec: number, toSec: number): Promise<DvolPoint[]> {
  const cur = dvolCurrency(symbol)
  if (!cur) return Promise.reject(new Error('no DVOL index for this coin'))
  const key = `${cur}|${fromSec}|${toSec}`
  let p = cache.get(key)
  if (!p) {
    p = fetchDvolDaily(cur, fromSec, toSec)
    cache.set(key, p)
    p.catch(() => cache.delete(key))
  }
  return p
}

/** DVOL closes covering the loaded daily candles, when `enabled`. */
export function useDvol(symbol: string | null, candles: Candle[], enabled: boolean) {
  const first = candles[0]?.time ?? 0
  const last = candles[candles.length - 1]?.time ?? 0
  const key = symbol && enabled && candles.length ? `${symbol}|${first}|${last}` : ''
  const [state, setState] = useState<{ key: string; points: DvolPoint[] | undefined; failed: boolean }>({ key: '', points: undefined, failed: false })
  useEffect(() => {
    if (!key || !symbol) return
    let live = true
    loadDvol(symbol, first, last + 86_400)
      .then((points) => live && setState({ key, points, failed: false }))
      .catch(() => live && setState({ key, points: undefined, failed: true }))
    return () => {
      live = false
    }
  }, [key, symbol, first, last])
  const ready = state.key === key
  return { points: ready ? state.points : undefined, loading: !!key && !ready, failed: ready && state.failed }
}
