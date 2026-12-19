import type { Candle } from './types'

/**
 * One Binance USDⓈ-M funding settlement. `time` is UNIX seconds (Binance sometimes stamps +1 ms,
 * which is floored away). At that instant every open position pays or receives
 * `position notional × rate`: with a positive rate longs pay shorts, with a negative rate shorts pay longs.
 */
export interface FundingEvent {
  time: number
  rate: number
  /** Mark price at settlement, when Binance reports it (otherwise the bar's open is used). */
  markPrice?: number
}

/**
 * Funding events grouped by the bar they fall in: bar i holds events with
 * candles[i].time <= t < candles[i + 1].time (the last bar uses its median spacing).
 * Events before the first or after the last bar are dropped.
 */
export function fundingByBar(candles: Candle[], events: FundingEvent[] | undefined): Map<number, FundingEvent[]> {
  const out = new Map<number, FundingEvent[]>()
  if (!events?.length || !candles.length) return out
  const n = candles.length
  const step = n > 1 ? candles[n - 1].time - candles[n - 2].time : 86_400
  const end = candles[n - 1].time + step
  let i = 0
  for (const ev of events) {
    if (ev.time < candles[0].time || ev.time >= end) continue
    while (i + 1 < n && candles[i + 1].time <= ev.time) i++
    // events arrive sorted; restart the scan if not
    if (candles[i].time > ev.time) {
      i = 0
      while (i + 1 < n && candles[i + 1].time <= ev.time) i++
    }
    const list = out.get(i)
    if (list) list.push(ev)
    else out.set(i, [ev])
  }
  return out
}

/**
 * Cash flow to the account from one settlement for a signed position size in coin units
 * (+ long, − short): a long pays `units × mark × rate` when the rate is positive.
 */
export const fundingFlow = (signedUnits: number, ev: FundingEvent, fallbackPrice: number) =>
  -signedUnits * (ev.markPrice ?? fallbackPrice) * ev.rate
