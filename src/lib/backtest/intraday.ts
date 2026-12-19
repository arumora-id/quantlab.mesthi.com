import type { FundingEvent } from './funding'
import { runPlannedTrades, type PlannedTrade } from './plannedTrades'
import { baseSeconds } from './timeframe'
import type { BacktestResult, Candle } from './types'

/**
 * Two fixed intraday-calendar strategies on 30-minute bars (UTC days, every day, at most one trade a day,
 * 1x notional, 5 bps fee + 2 bps slippage per side, funding when a settlement falls inside the trade):
 *
 * - "h22" — Padyšák & Vojtko (2022): long from the open of the 22:00 UTC bar to the close of the 23:30 UTC
 *   bar (= 24:00). Purely calendar-based: no price is read to decide.
 * - "hhmom" — Shen, Urquhart & Wang (2022): the sign of the 00:00–00:30 UTC bar (close vs open) sets the
 *   position held in the 23:30–24:00 UTC bar of the same day (entry at its open, exit at its close);
 *   a flat first bar → no trade.
 *
 * A settlement stamped exactly at 00:00 belongs to the next day's first bar, so it is not inside a trade
 * that closes at 24:00.
 */
export type IntradayVariant = 'h22' | 'hhmom'

export interface IntradayParams {
  variant: IntradayVariant
  barSeconds: number
}

export const INTRADAY_RULES = { feeBps: 5, slippageBps: 2 } as const

const DAY = 86_400

const minuteOfDay = (t: number) => (t % DAY) / 60

/** Order plans; the plan for day D reads only bars of day D that closed before its entry. */
export function intradayPlans(c: Candle[], p: IntradayParams): PlannedTrade[] {
  if (c.length < 2 || baseSeconds(c) !== p.barSeconds) return []
  const plans: PlannedTrade[] = []
  const byTime = new Map(c.map((x, i) => [x.time, i]))
  for (let i = 0; i < c.length; i++) {
    const m = minuteOfDay(c[i].time)
    const dayStart = c[i].time - (c[i].time % DAY)
    if (p.variant === 'h22' && m === 22 * 60) {
      // hold 22:00 → 24:00: the 22:30, 23:00 and 23:30 bars must follow without gaps
      const ok = [1, 2, 3].every((k) => byTime.get(c[i].time + k * p.barSeconds) === i + k)
      if (ok) plans.push({ side: 1, entryIndex: i, stop: 0, target: Infinity })
    }
    if (p.variant === 'hhmom' && m === 23 * 60 + 30) {
      const first = byTime.get(dayStart)
      if (first === undefined) continue
      const f = c[first]
      const side = f.close > f.open ? 1 : f.close < f.open ? -1 : 0
      if (side === 0) continue
      plans.push({ side, entryIndex: i, stop: side === 1 ? 0 : Infinity, target: side === 1 ? Infinity : 0 })
    }
  }
  return plans
}

/** Close at the 23:30–24:00 bar (the day's last 30m bar). */
export const dayLastBar = (c: Candle[], barSeconds = 1_800) => c.map((x) => x.time % DAY === DAY - barSeconds)

export function runIntradayBacktest(
  c: Candle[],
  p: IntradayParams,
  initialCapital: number,
  startIndex = 0,
  funding?: FundingEvent[],
  costFree = false,
): BacktestResult {
  return runPlannedTrades(
    c,
    intradayPlans(c, p),
    { riskPct: 100, maxWeight: 1 },
    {
      initialCapital,
      feeBps: costFree ? 0 : INTRADAY_RULES.feeBps,
      slippageBps: costFree ? 0 : INTRADAY_RULES.slippageBps,
      includeFunding: !costFree,
    },
    startIndex,
    dayLastBar(c, p.barSeconds),
    funding,
    { requireCostCover: false, notional: true },
  )
}
