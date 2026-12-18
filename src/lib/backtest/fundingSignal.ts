import type { FundingEvent } from './funding'
import type { Candle } from './types'

/**
 * Mean of the last `n` funding prints already known at each bar's close: prints with
 * time < bar open + bar length (a print stamped exactly at the close belongs to the next bar).
 * NaN until `n` prints exist. Uses only data up to the close, so later data cannot change it.
 */
export function rollingFundingMean(candles: Candle[], events: FundingEvent[] | undefined, n = 21): number[] {
  const out = new Array<number>(candles.length).fill(NaN)
  if (!events?.length || !candles.length) return out
  const ev = [...events].sort((a, b) => a.time - b.time)
  const step = candles.length > 1 ? candles[1].time - candles[0].time : 86_400
  let j = 0
  let sum = 0
  const window: number[] = []
  for (let t = 0; t < candles.length; t++) {
    const close = candles[t].time + step
    while (j < ev.length && ev[j].time < close) {
      window.push(ev[j].rate)
      sum += ev[j].rate
      if (window.length > n) sum -= window.shift()!
      j++
    }
    if (window.length === n) out[t] = sum / n
  }
  return out
}

/** Percentile with linear interpolation between order statistics (NumPy's default, "type 7"). */
export function percentile(values: number[], q: number): number {
  if (!values.length) return NaN
  const s = [...values].sort((a, b) => a - b)
  const h = (s.length - 1) * (q / 100)
  const lo = Math.floor(h)
  const hi = Math.ceil(h)
  return s[lo] + (h - lo) * (s[hi] - s[lo])
}
