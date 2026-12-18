import { useEffect, useState } from 'react'
import type { Interval } from '../lib/backtest/binanceFutures'
import type { PairLeg } from '../lib/backtest/pairs'
import { loadKlines } from './loaders'
import { loadFunding } from './useFunding'

/** Candles (same timeframe and length as coin A) and funding of the pair's coin B. */
export function usePairLeg(symbolB: string | null, interval: Interval | null, bars: number, enabled: boolean) {
  const key = enabled && symbolB && interval && bars > 0 ? `${symbolB}|${interval}|${bars}` : ''
  const [state, setState] = useState<{ key: string; leg: PairLeg | undefined; failed: boolean }>({ key: '', leg: undefined, failed: false })
  useEffect(() => {
    if (!key || !symbolB || !interval) return
    let live = true
    ;(async () => {
      try {
        const candles = await loadKlines(symbolB, interval, bars)
        if (candles.length < 50) throw new Error('too few bars')
        const step = candles[1].time - candles[0].time
        const funding = await loadFunding(symbolB, candles[0].time, candles[candles.length - 1].time + step).catch(() => undefined)
        if (live) setState({ key, leg: { candles, funding }, failed: false })
      } catch {
        if (live) setState({ key, leg: undefined, failed: true })
      }
    })()
    return () => {
      live = false
    }
  }, [key, symbolB, interval, bars])
  const ready = state.key === key
  return { leg: ready ? state.leg : undefined, loading: !!key && !ready, failed: ready && state.failed }
}
