import { fundingByBar, fundingFlow, type FundingEvent } from './funding'
import { percentile, rollingFundingMean } from './fundingSignal'
import { computeMetrics } from './metrics'
import type { BacktestResult, Candle, EquityPoint, Trade } from './types'

/**
 * Funding carry, delta-neutral — after Christin et al. (2022) and Schmeling, Schrimpf & Todorov (2023).
 * Fixed rules: on (weight 1) when the mean of the last 21 funding prints known at the close is > 0,
 * off (0) when <= 0; NaN before 21 prints exist.
 */
export interface FundingCarryParams {
  prints: number
}
export const FUNDING_CARRY_FIXED: FundingCarryParams = { prints: 21 }

export function fundingCarryWeights(perp: Candle[], funding: FundingEvent[] | undefined, p = FUNDING_CARRY_FIXED): number[] {
  return rollingFundingMean(perp, funding, p.prints).map((m) => (Number.isNaN(m) ? NaN : m > 0 ? 1 : 0))
}

export interface CarryCost {
  initialCapital: number
  feeBps: number
  slippageBps: number
}

/**
 * Simulates long spot + short perpetual of equal notional, each half of equity (1x, no leverage).
 * Entries and exits happen at the next bar's open on both legs, paying fee and slippage on both.
 * While on, each settlement pays the short leg `units × mark × rate` (received when the rate is
 * positive). Per-bar P&L = funding received + spot leg move - perp leg move. Funding is always
 * applied here: it is the strategy. Missing spot bars carry the last spot close; no entry without a
 * spot price. The benchmark is buy & hold of the perpetual.
 */
export function runFundingCarryBacktest(
  perpAll: Candle[],
  spotAll: Candle[] | undefined,
  fundingEvents: FundingEvent[] | undefined,
  weightsAll: number[],
  cost: CarryCost,
  startIndex = 0,
): BacktestResult {
  const perp = perpAll.slice(startIndex)
  const weights = weightsAll.slice(startIndex)
  const fee = cost.feeBps / 10_000
  const slip = cost.slippageBps / 10_000
  const funding = fundingByBar(perp, fundingEvents)

  // spot open/close aligned to the perp bars (last close carried over gaps)
  const spotByTime = new Map((spotAll ?? []).map((c) => [c.time, c]))
  const sOpen = new Array<number>(perp.length).fill(NaN)
  const sClose = new Array<number>(perp.length).fill(NaN)
  let lastSpot = NaN
  for (let i = 0; i < perp.length; i++) {
    const s = spotByTime.get(perp[i].time)
    sOpen[i] = s ? s.open : lastSpot
    if (s) lastSpot = s.close
    sClose[i] = lastSpot
  }

  let cash = cost.initialCapital
  let pos: { uS: number; uP: number; sEntry: number; pEntry: number; index: number; eqBefore: number; funding: number } | null = null
  let pending: number | null = null
  let barsInMarket = 0
  const trades: Trade[] = []
  const equity: EquityPoint[] = []

  const exit = (i: number, sPx: number, pPx: number, reason: Trade['exitReason'], fills: boolean) => {
    const q = pos!
    const sFill = fills ? sPx * (1 - slip) : sPx
    const pFill = fills ? pPx * (1 + slip) : pPx
    cash += q.uS * (sFill - q.sEntry) - q.uP * (pFill - q.pEntry) - fee * (q.uS * sFill + q.uP * pFill)
    trades.push({
      side: 1,
      entryTime: perp[q.index].time,
      entryPrice: q.pEntry,
      exitTime: perp[i].time,
      exitPrice: pFill,
      pnl: cash - q.eqBefore,
      returnPct: cash / q.eqBefore - 1,
      bars: i - q.index + 1,
      exitReason: reason,
      funding: q.funding,
    })
    pos = null
  }

  for (let i = 0; i < perp.length; i++) {
    const bar = perp[i]
    if (pending !== null) {
      if (pending === 1 && !pos && Number.isFinite(sOpen[i]) && cash > 0) {
        const sFill = sOpen[i] * (1 + slip)
        const pFill = bar.open * (1 - slip)
        const notional = cash / 2
        const uS = notional / sFill
        const uP = notional / pFill
        const eqBefore = cash
        cash -= fee * (uS * sFill + uP * pFill)
        pos = { uS, uP, sEntry: sFill, pEntry: pFill, index: i, eqBefore, funding: 0 }
      } else if (pending !== 1 && pos) exit(i, sOpen[i], bar.open, 'signal', true)
      pending = null
    }
    if (pos) {
      for (const ev of funding.get(i) ?? []) {
        const flow = fundingFlow(-pos.uP, ev, bar.open)
        cash += flow
        pos.funding += flow
      }
      barsInMarket++
    }
    const open = pos as typeof pos
    equity.push({
      time: bar.time,
      equity: cash + (open ? open.uS * (sClose[i] - open.sEntry) - open.uP * (bar.close - open.pEntry) : 0),
      benchmark: (cost.initialCapital * bar.close) / perp[0].close,
    })
    pending = weights[i] === 1 ? 1 : 0
  }
  const last = perp.length - 1
  if (pos && last >= 0) {
    exit(last, sClose[last], perp[last].close, 'end', false)
    equity[last].equity = cash
  }
  return { trades, equity, metrics: computeMetrics(equity, trades, barsInMarket, cost.initialCapital) }
}

/**
 * Carry crash filter — after Schmeling, Schrimpf & Todorov (2023). Fixed rules: hold the delta-neutral
 * carry position (long spot + short perpetual, see runFundingCarryBacktest); flat
 * when the 7-day funding mean (last 21 prints) is above the 90th percentile of the coin's own 7-day
 * means over the previous 365 bars (whatever history exists, up to 365); back in at or below it.
 * The signal has no "funding > 0" condition: the position is also held while funding is negative.
 * No signal (NaN) until 90 earlier means exist.
 */
export interface CarryCrashParams {
  prints: number
  lookback: number
  minHistory: number
  pct: number
}
export const CARRY_CRASH_FIXED: CarryCrashParams = { prints: 21, lookback: 365, minHistory: 90, pct: 90 }

export function carryCrashWeights(candles: Candle[], funding: FundingEvent[] | undefined, p = CARRY_CRASH_FIXED): number[] {
  const f7 = rollingFundingMean(candles, funding, p.prints)
  return f7.map((x, t) => {
    if (Number.isNaN(x)) return NaN
    const hist = f7.slice(Math.max(0, t - p.lookback), t).filter((v) => !Number.isNaN(v))
    if (hist.length < p.minHistory) return NaN
    return x > percentile(hist, p.pct) ? 0 : 1
  })
}
