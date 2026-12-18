import { runExposureBacktest } from './exposureEngine'
import type { FundingEvent } from './funding'
import type { BacktestResult, Candle } from './types'

/**
 * Volatility targeting, long only — after Moreira & Muir (2017) and Harvey et al. (2018).
 * Fixed rules on daily bars: at close t, weight = min(target / σ, 1), σ = sample standard deviation
 * of the last 30 daily log returns × √365; NaN (flat) until 30 returns exist. The weight is traded
 * at the next open and rebalanced every bar; cost 10 bps × |weight change| (no extra slippage);
 * funding is applied on the weight held.
 */
export interface VolTargetParams {
  target: number
  window: number
  costBps: number
  annualization: number
}
export const VOL_TARGET_FIXED: VolTargetParams = { target: 0.12, window: 30, costBps: 10, annualization: 365 }

export function volTargetWeights(c: Candle[], p: VolTargetParams = VOL_TARGET_FIXED): number[] {
  const r = c.map((x, i) => (i === 0 ? NaN : Math.log(x.close / c[i - 1].close)))
  return c.map((_, t) => {
    if (t < p.window) return NaN
    const w = r.slice(t - p.window + 1, t + 1)
    const mu = w.reduce((a, b) => a + b, 0) / w.length
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mu) ** 2, 0) / (w.length - 1)) * Math.sqrt(p.annualization)
    return sd > 0 ? Math.min(p.target / sd, 1) : 1
  })
}

export function runVolTargetBacktest(
  c: Candle[],
  p: VolTargetParams,
  initialCapital: number,
  startIndex = 0,
  funding?: FundingEvent[],
  costFree = false,
): BacktestResult {
  return runExposureBacktest(
    c,
    volTargetWeights(c, p),
    { initialCapital, feeBps: costFree ? 0 : p.costBps, slippageBps: 0, rebalanceBand: 0, includeFunding: !costFree },
    startIndex,
    funding,
  )
}
