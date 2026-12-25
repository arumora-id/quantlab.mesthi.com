import { fundingByBar, fundingFlow, type FundingEvent } from './funding'
import { computeMetrics } from './metrics'
import { baseSeconds } from './timeframe'
import type { BacktestResult, Candle, EquityPoint, Trade } from './types'

/**
 * Long grid martingale with 5 levels on 30-minute bars (research only: no orders are placed).
 *
 * - Sizes 1, 2, 4, 8, 16 units; unit = equity at the cycle start / 31, so the full grid is 1x the
 *   cycle's equity in entry notional (no leverage). Coin quantity = notional / fill price.
 * - Level 1: market buy at the open of the bar after the previous cycle ended (the first cycle at the
 *   first tested bar). P1 = that open (before slippage).
 * - Level i (2..5): buy limit at P1 × (1 − 2%)^(i−1); filled at that price when the bar's low reaches
 *   it, or at the open when the bar opens below it.
 * - Take profit: sell everything at BE × 1.01, BE = Σ size × fill price / Σ size (size-weighted, as
 *   specified, not coin-weighted); at the open when the bar opens above it.
 * - Variant A only: after level 5 is filled, stop at P5 × 0.98 (P5 = the level-5 limit price), at the
 *   open on a gap; stop and take profit in the same bar → the stop.
 * - Costs: 5 bps fee + 2 bps adverse slippage on every fill; funding on the position's notional at
 *   each settlement inside a bar, after that bar's open fills (as runPlannedTrades does).
 *
 * Order inside one bar: (1) open — gap stop, gap take profit, gap level fills (then a gap stop again);
 * (2) funding; (3) the bar is assumed to trade down before up: level fills at their limits, then the
 * stop, then the take profit with the updated BE. When a level filled inside this bar, the take profit
 * in the same bar needs the close at or above it (it is unknown whether the high came after the low);
 * otherwise the high decides. Decisions read only the current bar and earlier ones.
 * An open cycle at the end of the data is sold at the last close (with costs) and marked "end".
 */
export interface GridMartingaleParams {
  stopLoss: boolean
  levels: number
  stepPct: number
  takeProfitPct: number
  stopPct: number
  barSeconds: number
}

export const GRID_FIXED = { levels: 5, stepPct: 2, takeProfitPct: 1, stopPct: 2, barSeconds: 1_800 } as const

export const GRID_RULES = { feeBps: 5, slippageBps: 2 } as const

export interface GridStats {
  /** Cycles that ended by take profit or stop (an open cycle at the end is not counted). */
  cycles: number
  targets: number
  stops: number
  /** Deepest level filled in any cycle, open ones included (0 = no cycle). */
  deepestLevel: number
  /** Cycles (open one included) by the deepest level they reached; index 0 = level 1. */
  levelCounts: number[]
  /** Highest entry notional / cycle-start equity seen (1 = the full grid). */
  maxExposure: number
  openCycle: boolean
}

interface Cycle {
  start: number
  eq: number
  unit: number
  p1: number
  filled: number
  qty: number
  notional: number
  sizeSum: number
  sizePriceSum: number
  funding: number
}

export function runGridMartingaleBacktest(
  c: Candle[],
  p: GridMartingaleParams,
  initialCapital: number,
  startIndex = 0,
  fundingEvents?: FundingEvent[],
  costFree = false,
): BacktestResult & { grid: GridStats } {
  const fee = costFree ? 0 : GRID_RULES.feeBps / 10_000
  const slip = costFree ? 0 : GRID_RULES.slippageBps / 10_000
  const funding = costFree ? new Map<number, FundingEvent[]>() : fundingByBar(c, fundingEvents)
  const active = c.length > 1 && baseSeconds(c) === p.barSeconds
  const sizes = Array.from({ length: p.levels }, (_, k) => 2 ** k)
  const totalSize = sizes.reduce((a, b) => a + b, 0)
  const step = 1 - p.stepPct / 100

  let cash = initialCapital
  let cyc: Cycle | null = null
  let nextStart = startIndex
  let barsInMarket = 0
  const trades: Trade[] = []
  const equity: EquityPoint[] = []
  const stats: GridStats = {
    cycles: 0,
    targets: 0,
    stops: 0,
    deepestLevel: 0,
    levelCounts: new Array<number>(p.levels).fill(0),
    maxExposure: 0,
    openCycle: false,
  }

  const limitPrice = (q: Cycle, k: number) => q.p1 * step ** k
  const stopPrice = (q: Cycle) => limitPrice(q, p.levels - 1) * (1 - p.stopPct / 100)
  const takeProfitPrice = (q: Cycle) => (q.sizePriceSum / q.sizeSum) * (1 + p.takeProfitPct / 100)
  const stopArmed = (q: Cycle) => p.stopLoss && q.filled === p.levels

  const buy = (q: Cycle, k: number, ref: number) => {
    const fill = ref * (1 + slip)
    const notional = sizes[k] * q.unit
    cash -= notional * (1 + fee)
    q.qty += notional / fill
    q.notional += notional
    q.sizeSum += sizes[k]
    q.sizePriceSum += sizes[k] * fill
    q.filled = k + 1
    stats.maxExposure = Math.max(stats.maxExposure, q.notional / q.eq)
  }

  const sell = (i: number, ref: number, reason: Trade['exitReason']) => {
    const q = cyc!
    const fill = ref * (1 - slip)
    const value = q.qty * fill
    cash += value * (1 - fee)
    trades.push({
      side: 1,
      entryTime: c[q.start].time,
      entryPrice: q.notional / q.qty,
      exitTime: c[i].time,
      exitPrice: fill,
      pnl: cash - q.eq,
      returnPct: q.eq > 0 ? cash / q.eq - 1 : 0,
      bars: i - q.start + 1,
      exitReason: reason,
      funding: q.funding,
    })
    stats.levelCounts[q.filled - 1]++
    stats.deepestLevel = Math.max(stats.deepestLevel, q.filled)
    if (reason === 'stop') stats.stops++
    if (reason === 'target') stats.targets++
    if (reason !== 'end') stats.cycles++
    cyc = null
    nextStart = i + 1
  }

  const fillLevelsAtOrAbove = (q: Cycle, price: number, atOpen: boolean) => {
    const before = q.filled
    while (q.filled < p.levels && limitPrice(q, q.filled) >= price) {
      buy(q, q.filled, atOpen ? price : limitPrice(q, q.filled))
    }
    return q.filled > before
  }

  for (let i = startIndex; i < c.length; i++) {
    const bar = c[i]
    let held = false

    if (!cyc && active && i >= nextStart && cash > 0) {
      cyc = { start: i, eq: cash, unit: cash / totalSize, p1: bar.open, filled: 0, qty: 0, notional: 0, sizeSum: 0, sizePriceSum: 0, funding: 0 }
      buy(cyc, 0, bar.open)
    } else if (cyc) {
      const q: Cycle = cyc
      if (stopArmed(q) && bar.open <= stopPrice(q)) sell(i, bar.open, 'stop')
      else if (bar.open >= takeProfitPrice(q)) sell(i, bar.open, 'target')
      else {
        fillLevelsAtOrAbove(q, bar.open, true)
        if (stopArmed(q) && bar.open <= stopPrice(q)) sell(i, bar.open, 'stop')
      }
      held = true
    }

    if (cyc) {
      const q: Cycle = cyc
      for (const ev of funding.get(i) ?? []) {
        const flow = fundingFlow(q.qty, ev, bar.open)
        cash += flow
        q.funding += flow
      }
      const filledInside = fillLevelsAtOrAbove(q, bar.low, false)
      const upTo = filledInside ? bar.close : bar.high
      if (stopArmed(q) && bar.low <= stopPrice(q)) sell(i, stopPrice(q), 'stop')
      else if (upTo >= takeProfitPrice(q)) sell(i, takeProfitPrice(q), 'target')
      held = true
    }

    if (held) barsInMarket++
    const open = cyc as Cycle | null
    equity.push({
      time: bar.time,
      equity: cash + (open ? open.qty * bar.close : 0),
      benchmark: (initialCapital * bar.close) / c[startIndex].close,
    })
  }

  const last = c.length - 1
  if (cyc && last >= startIndex) {
    stats.openCycle = true
    sell(last, c[last].close, 'end')
    equity[equity.length - 1].equity = cash
  }

  return { trades, equity, metrics: computeMetrics(equity, trades, barsInMarket, initialCapital), grid: stats }
}
