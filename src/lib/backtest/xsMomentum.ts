import { fundingByBar, fundingFlow, type FundingEvent } from './funding'
import { computeMetrics } from './metrics'
import { sliceMetrics } from './multi'
import { analyzeRobustness, median, type RobustnessReport } from './robustness'
import type { BacktestConfig, Candle, EquityPoint, Metrics, Trade } from './types'

/**
 * Cross-sectional momentum — after Liu, Tsyvinski & Wu (2022), "Common Risk Factors in
 * Cryptocurrency". Fixed rules on daily bars, decided at a close, traded at the next open:
 * - every 7 bars of the common timeline (from bar 21), rank the coins by their 21-bar return
 *   close_t / close_(t-21) - 1; coins without 21 bars of their own history (or no bar at t) are skipped;
 * - m = round(30% of the ranked coins) (15 of 50);
 * - long-only: the top m at 1/m each; long-short: top m at +0.5/m and bottom m at -0.5/m (1x gross);
 * - weights drift with prices until the next rebalance; every weight change pays fee and slippage;
 * - funding is applied to every open perpetual position when the global funding switch is on.
 * Benchmark: equal weight in every coin with a bar at t, reset on the same schedule with the same costs.
 */
export const XSMOM_FIXED = { lookback: 21, every: 7, fraction: 0.3 } as const

export type XsVariant = 'longOnly' | 'longShort'

export interface XsCoin {
  symbol: string
  candles: Candle[]
  funding?: FundingEvent[]
}

export interface XsRequest {
  coins: XsCoin[]
  config: BacktestConfig
  oosPct: number
  trials: number
}

export interface XsPortfolio {
  equity: EquityPoint[]
  metrics: Metrics
  is: Metrics | null
  oos: Metrics | null
  gross: Metrics
  robustness: RobustnessReport
  /** Average one-way turnover per rebalance (sum of |weight change| / 2). */
  turnover: number
  /** Latest holdings: symbol and target weight. */
  latest: { symbol: string; weight: number }[]
}

export interface XsResult {
  longOnly: XsPortfolio
  longShort: XsPortfolio
  benchmark: { equity: EquityPoint[]; metrics: Metrics }
  rebalances: number
  coins: number
  start: number | null
}

export interface Timeline {
  times: number[]
  /** index[k].get(time) = bar index in coin k. */
  index: Map<number, number>[]
}

export function timeline(coins: XsCoin[]): Timeline {
  const times = [...new Set(coins.flatMap((c) => c.candles.map((x) => x.time)))].sort((a, b) => a - b)
  return { times, index: coins.map((c) => new Map(c.candles.map((x, i) => [x.time, i]))) }
}

/**
 * Target weights decided at each rebalance close (timeline index → coin index → weight).
 * Reads only closes up to that bar, so later data cannot change a decision.
 */
export function xsMomTargets(coins: XsCoin[], variant: XsVariant | 'benchmark', tl = timeline(coins)): Map<number, Map<number, number>> {
  const out = new Map<number, Map<number, number>>()
  const { lookback, every, fraction } = XSMOM_FIXED
  for (let t = lookback; t < tl.times.length; t += every) {
    const ranked: { k: number; ret: number; symbol: string }[] = []
    coins.forEach((c, k) => {
      const i = tl.index[k].get(tl.times[t])
      if (i === undefined) return
      if (variant === 'benchmark') {
        ranked.push({ k, ret: 0, symbol: c.symbol })
        return
      }
      if (i < lookback) return
      const ret = c.candles[i].close / c.candles[i - lookback].close - 1
      if (Number.isFinite(ret)) ranked.push({ k, ret, symbol: c.symbol })
    })
    const w = new Map<number, number>()
    if (variant === 'benchmark') {
      for (const r of ranked) w.set(r.k, 1 / ranked.length)
    } else {
      // highest return first; ties by symbol so the order is deterministic
      ranked.sort((a, b) => b.ret - a.ret || a.symbol.localeCompare(b.symbol))
      const m = Math.round(fraction * ranked.length)
      if (m >= 1 && (variant === 'longOnly' || 2 * m <= ranked.length)) {
        for (const r of ranked.slice(0, m)) w.set(r.k, variant === 'longOnly' ? 1 / m : 0.5 / m)
        if (variant === 'longShort') for (const r of ranked.slice(-m)) w.set(r.k, -0.5 / m)
      }
    }
    out.set(t, w)
  }
  return out
}

export interface SimOut {
  equity: EquityPoint[]
  trades: Trade[]
  turnover: number
  barsInMarket: number
  latest: Map<number, number>
  /** Summed trade returns per coin (who carried the result). */
  contrib: Map<number, number>
}

/** Units-based portfolio simulation: targets decided at close t are traded at the open of t + 1. */
export function simulate(coins: XsCoin[], tl: Timeline, targets: Map<number, Map<number, number>>, cfg: BacktestConfig, applyFunding: boolean, costs: boolean): SimOut {
  const fee = costs ? cfg.feeBps / 10_000 : 0
  const slip = costs ? cfg.slippageBps / 10_000 : 0
  const n = coins.length
  const funding = coins.map((c) => (applyFunding && cfg.includeFunding !== false ? fundingByBar(c.candles, c.funding) : new Map<number, FundingEvent[]>()))
  const units = new Array<number>(n).fill(0)
  const lastClose = new Array<number>(n).fill(NaN)
  const stint: ({ side: 1 | -1; t: number; price: number; funding: number } | null)[] = new Array(n).fill(null)
  let cash = cfg.initialCapital
  let pending: Map<number, number> | null = null
  let turnoverSum = 0
  let rebalances = 0
  let barsInMarket = 0
  let latest = new Map<number, number>()
  const trades: Trade[] = []
  const equity: EquityPoint[] = []
  const contrib = new Map<number, number>()

  const closeStint = (k: number, t: number, price: number) => {
    const s = stint[k]
    if (!s) return
    const r = s.side * (price / s.price - 1) - 2 * (fee + slip)
    trades.push({
      side: s.side,
      entryTime: tl.times[s.t],
      entryPrice: s.price,
      exitTime: tl.times[t],
      exitPrice: price,
      pnl: r,
      returnPct: r,
      bars: t - s.t + 1,
      exitReason: 'signal',
      funding: s.funding,
    })
    contrib.set(k, (contrib.get(k) ?? 0) + r)
    stint[k] = null
  }

  for (let t = 0; t < tl.times.length; t++) {
    const opens = coins.map((c, k) => {
      const i = tl.index[k].get(tl.times[t])
      return i === undefined ? lastClose[k] : c.candles[i].open
    })
    if (pending) {
      const target = pending
      pending = null
      const eqOpen = cash + units.reduce((a, u, k) => a + (u ? u * opens[k] : 0), 0)
      let turn = 0
      for (let k = 0; k < n; k++) {
        const px = opens[k]
        const w = target.get(k) ?? 0
        if (!Number.isFinite(px) || px <= 0) continue
        const before = eqOpen > 0 ? (units[k] * px) / eqOpen : 0
        const goal = (w * eqOpen) / px
        const delta = goal - units[k]
        if (Math.abs(delta) * px < 1e-9 * Math.max(1, eqOpen)) continue
        turn += Math.abs(w - before)
        const fill = px * (1 + Math.sign(delta) * slip)
        cash -= delta * fill + Math.abs(delta) * fill * fee
        const side = Math.sign(goal) as 1 | -1 | 0
        if (stint[k] && (side === 0 || side !== stint[k]!.side)) closeStint(k, t, fill)
        if (side !== 0 && !stint[k]) stint[k] = { side, t, price: fill, funding: 0 }
        units[k] = goal
      }
      turnoverSum += turn / 2
      rebalances++
    }
    for (let k = 0; k < n; k++) {
      const i = tl.index[k].get(tl.times[t])
      if (units[k] && i !== undefined)
        for (const ev of funding[k].get(i) ?? []) {
          const flow = fundingFlow(units[k], ev, opens[k])
          cash += flow
          if (stint[k]) stint[k]!.funding += flow
        }
      if (i !== undefined) lastClose[k] = coins[k].candles[i].close
    }
    if (units.some((u) => u !== 0)) barsInMarket++
    equity.push({ time: tl.times[t], equity: cash + units.reduce((a, u, k) => a + (u ? u * lastClose[k] : 0), 0), benchmark: 0 })
    const next = targets.get(t)
    if (next) {
      pending = next
      latest = next
    }
  }
  const last = tl.times.length - 1
  for (let k = 0; k < n; k++) if (stint[k]) closeStint(k, last, lastClose[k])
  return { equity, trades, turnover: rebalances ? turnoverSum / rebalances : 0, barsInMarket, latest, contrib }
}

export function computeXsMomentum(r: XsRequest, onProgress?: (done: number, total: number) => void): XsResult {
  const tl = timeline(r.coins)
  const cap = r.config.initialCapital
  const benchSim = simulate(r.coins, tl, xsMomTargets(r.coins, 'benchmark', tl), r.config, true, true)
  const benchEq = benchSim.equity.map((p) => p.equity)
  const split = r.oosPct > 0 ? tl.times[Math.floor(tl.times.length * (1 - r.oosPct / 100))] ?? null : null
  const schedule = [...xsMomTargets(r.coins, 'longOnly', tl).keys()]

  const build = (variant: XsVariant): XsPortfolio => {
    const targets = xsMomTargets(r.coins, variant, tl)
    const sim = simulate(r.coins, tl, targets, r.config, true, true)
    const grossSim = simulate(r.coins, tl, targets, r.config, false, false)
    const withBench = (eq: EquityPoint[]) => eq.map((p, i) => ({ ...p, benchmark: benchEq[i] }))
    const equity = withBench(sim.equity)
    const metrics = computeMetrics(equity, sim.trades, sim.barsInMarket, cap)
    const gross = computeMetrics(withBench(grossSim.equity), grossSim.trades, grossSim.barsInMarket, cap)
    const is = split !== null ? sliceMetrics(equity, sim.trades, -Infinity, split, cap) : null
    const oos = split !== null ? sliceMetrics(equity, sim.trades, split, Infinity, cap) : null
    // breadth: did the result come from many coins or a few? (summed trade returns per coin)
    const per = [...sim.contrib.values()]
    const robustness = analyzeRobustness({
      tradeReturns: sim.trades.map((t) => t.returnPct),
      equity,
      metrics,
      gross,
      is,
      oos,
      trials: r.trials,
      coins: per.length
        ? { total: per.length, profitable: per.filter((x) => x > 0).length, medianReturn: median(per), medianSharpe: metrics.sharpe, worstDrawdown: metrics.maxDrawdown }
        : null,
      intervalMismatch: null,
    })
    // the universe is today's Top 50: coins that later died are missing, which flatters momentum.
    // Never call that "passes the robustness tests".
    robustness.flags.unshift({ code: 'survivorship', severity: 'warn' })
    if (robustness.verdict === 'robust') robustness.verdict = 'promising'
    onProgress?.(variant === 'longOnly' ? 1 : 2, 2)
    return {
      equity,
      metrics,
      is,
      oos,
      gross,
      robustness,
      turnover: sim.turnover,
      latest: [...sim.latest.entries()].map(([k, w]) => ({ symbol: r.coins[k].symbol, weight: w })).sort((a, b) => b.weight - a.weight),
    }
  }

  const benchEquity = benchSim.equity.map((p) => ({ ...p, benchmark: p.equity }))
  return {
    longOnly: build('longOnly'),
    longShort: build('longShort'),
    benchmark: { equity: benchEquity, metrics: computeMetrics(benchEquity, [], benchSim.barsInMarket, cap) },
    rebalances: schedule.length,
    coins: r.coins.length,
    start: schedule.length ? tl.times[schedule[0]] : null,
  }
}
