import type { Interval } from './binanceFutures'
import type { Setup } from './rules'

export const INTERVAL_SECONDS: Record<Interval, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1_800,
  '1h': 3_600,
  '4h': 14_400,
  '8h': 28_800,
  '12h': 43_200,
  '1d': 86_400,
}

/**
 * A setup built for a finer timeframe cannot be judged on much coarser candles (e.g. a 1m session
 * model on daily bars trades zero times): returns the timeframe it needs when the loaded one is more
 * than 4x coarser (any other timeframe for `strictInterval` setups), else null.
 */
export function intervalMismatch(setup: Setup, interval: Interval | null | undefined): { needs: Interval; have: Interval } | null {
  const pref = setup.preferredInterval
  if (setup.allowedIntervals && interval) return setup.allowedIntervals.includes(interval) ? null : { needs: pref ?? setup.allowedIntervals[0], have: interval }
  if (!pref || !interval || pref === interval) return null
  if (setup.strictInterval) return { needs: pref, have: interval }
  return INTERVAL_SECONDS[interval] > 4 * INTERVAL_SECONDS[pref] ? { needs: pref, have: interval } : null
}
