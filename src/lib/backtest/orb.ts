import type { FundingEvent } from './funding'
import { runPlannedTrades, type PlannedTrade } from './plannedTrades'
import { localClock } from './sessions'
import { baseSeconds } from './timeframe'
import type { BacktestResult, Candle } from './types'

/**
 * 5-minute opening range breakout — after Zarattini & Aziz (2023). Fixed rules on 5m bars:
 * - session: New York 09:30–16:00 America/New_York (follows daylight saving), Monday–Friday; or the UTC
 *   day 00:00–24:00 (every day);
 * - the session's first candle: close > open → long, close < open → short, equal → no trade;
 * - entry at the open of the second candle; stop at the first candle's low (long) / high (short);
 *   target = entry ± 10 × risk, with entry and risk taken from that open (fills add slippage);
 * - exit at the close of the session's last candle when neither stop nor target was hit; a candle
 *   touching both counts as the stop; if the second candle opens at or beyond the stop, no trade;
 * - one trade per session, 1x notional, 5 bps fee + 2 bps slippage per side, funding when a
 *   settlement falls inside the trade.
 */
export type OrbSession = 'ny' | 'utc'

export interface OrbParams {
  session: OrbSession
  barSeconds: number
  targetR: number
}

export const ORB_RULES = { feeBps: 5, slippageBps: 2 } as const

const NY_OPEN = 9 * 60 + 30
const NY_CLOSE = 16 * 60
const DAY = 86_400

/** For every bar: is it the session's first candle, and is it the session's last candle. */
export function orbSessionMarks(c: Candle[], session: OrbSession, barSeconds = 300) {
  const first = new Array<boolean>(c.length).fill(false)
  const last = new Array<boolean>(c.length).fill(false)
  if (session === 'utc') {
    c.forEach((x, i) => {
      const m = x.time % DAY
      first[i] = m === 0
      last[i] = m === DAY - barSeconds
    })
    return { first, last }
  }
  const clock = localClock('America/New_York')
  c.forEach((x, i) => {
    const { weekday, minute } = clock(x.time)
    const weekdayOk = weekday >= 1 && weekday <= 5
    first[i] = weekdayOk && minute === NY_OPEN
    last[i] = weekdayOk && minute === NY_CLOSE - barSeconds / 60
  })
  return { first, last }
}

export interface OrbPlan extends PlannedTrade {
  /** Open of the second candle and the risk per unit taken from it (for R multiples). */
  refEntry: number
  risk: number
}

/** Order plans; a plan for session S reads its first candle and the open of its second candle only. */
export function orbPlans(c: Candle[], p: OrbParams): OrbPlan[] {
  if (c.length < 2 || baseSeconds(c) !== p.barSeconds) return []
  const { first } = orbSessionMarks(c, p.session, p.barSeconds)
  const plans: OrbPlan[] = []
  for (let i = 0; i + 1 < c.length; i++) {
    if (!first[i]) continue
    const a = c[i]
    const b = c[i + 1]
    if (b.time !== a.time + p.barSeconds) continue // the second candle must follow directly
    const side = a.close > a.open ? 1 : a.close < a.open ? -1 : 0
    if (side === 0) continue
    const stop = side === 1 ? a.low : a.high
    const risk = side * (b.open - stop)
    if (!(risk > 0)) continue // opened at or beyond the stop: skip
    plans.push({ side, entryIndex: i + 1, stop, target: b.open + side * p.targetR * risk, refEntry: b.open, risk })
  }
  return plans
}

export interface OrbStats {
  sessions: number
  trades: number
  /** Average R multiple per trade: side × (exit − entry) / risk, prices incl. slippage. */
  avgR: number
  targets: number
  stops: number
  sessionEnds: number
}

export function runOrbBacktest(
  c: Candle[],
  p: OrbParams,
  initialCapital: number,
  startIndex = 0,
  funding?: FundingEvent[],
  costFree = false,
): BacktestResult & { orb: OrbStats } {
  const plans = orbPlans(c, p)
  const { first, last } = orbSessionMarks(c, p.session, p.barSeconds)
  const r = runPlannedTrades(
    c,
    plans,
    { riskPct: 1e9, maxWeight: 1 },
    { initialCapital, feeBps: costFree ? 0 : ORB_RULES.feeBps, slippageBps: costFree ? 0 : ORB_RULES.slippageBps, includeFunding: !costFree },
    startIndex,
    last,
    funding,
    { requireCostCover: false },
  )
  const byEntry = new Map(plans.map((x) => [c[x.entryIndex].time, x]))
  const rs = r.trades.map((t) => {
    const plan = byEntry.get(t.entryTime)!
    return (t.side * (t.exitPrice - t.entryPrice)) / plan.risk
  })
  let sessions = 0
  for (let i = startIndex; i < c.length; i++) if (first[i]) sessions++
  return {
    ...r,
    orb: {
      sessions,
      trades: r.trades.length,
      avgR: rs.length ? rs.reduce((s, x) => s + x, 0) / rs.length : 0,
      targets: r.trades.filter((t) => t.exitReason === 'target').length,
      stops: r.trades.filter((t) => t.exitReason === 'stop').length,
      sessionEnds: r.trades.filter((t) => t.exitReason === 'session').length,
    },
  }
}
