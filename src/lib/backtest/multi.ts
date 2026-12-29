import type { Interval } from './binanceFutures'
import { grossConfig } from './compute'
import { intervalMismatch } from './fit'
import type { DvolPoint } from './deribit'
import type { FundingEvent } from './funding'
import { computeMetrics } from './metrics'
import { analyzeRobustness, median, stdev, type CoinSpread, type RobustnessReport } from './robustness'
import type { Setup } from './rules'
import { runSetup } from './runSetup'
import type { BacktestConfig, BacktestResult, Candle, EquityPoint, Metrics, Trade } from './types'

export type Weighting = 'equal' | 'vol'

export interface MultiCoinData {
  symbol: string
  candles: Candle[]
  funding?: FundingEvent[]
  spot?: Candle[]
  dvol?: DvolPoint[]
}

export interface MultiRequest {
  coins: MultiCoinData[]
  setup: Setup
  config: BacktestConfig
  /** Last share of every coin's bars kept out-of-sample (0 = off). */
  oosPct: number
  weighting: Weighting
  interval: Interval
  trials: number
}

export interface CoinRow {
  symbol: string
  bars: number
  full: Metrics
  oos: Metrics | null
  is: Metrics | null
  /** Value area 80% rule: confirmed setups and how many reached the target. */
  va80?: { confirmed: number; hits: number }
  straddle?: { cycles: number; winRate: number; worstCycle: number; avgPremium: number }
  /** Opening range breakout: average R per trade. */
  orbAvgR?: number
  /** Grid martingale: finished cycles, cycles stopped out, deepest level reached. */
  grid?: { cycles: number; stops: number; deepestLevel: number; openCycle: boolean }
}

export interface PortfolioResult {
  equity: EquityPoint[]
  metrics: Metrics
  is: Metrics | null
  oos: Metrics | null
  /** Coins that contribute on the last bar. */
  coins: number
}

export interface MultiSummary extends CoinSpread {
  medianOos: number | null
  oosProfitable: number | null
  medianTrades: number
  /** Share of coins with fewer than 30 trades. */
  lowTradeShare: number
}

export interface MultiResult {
  rows: CoinRow[]
  summary: MultiSummary
  portfolio: PortfolioResult | null
  robustness: RobustnessReport
}

const VOL_LOOKBACK = 60
const VOL_MIN_OBS = 10

/**
 * Runs one setup on every coin (same timeframe, period, costs), then combines the per-coin equity
 * curves into a portfolio rebalanced every bar: equal weight, or weight ∝ 1 / trailing volatility of
 * the coin's price (60 bars, known before the bar). Rebalancing between coins is assumed free; every
 * coin's own trading costs and funding are inside its equity. The benchmark is buy & hold of the same
 * coins with the same weights.
 */
export function computeMulti(r: MultiRequest, onProgress?: (done: number, total: number) => void): MultiResult {
  const rows: CoinRow[] = []
  const net: { symbol: string; res: BacktestResult; oosTime: number | null }[] = []
  const gross: BacktestResult[] = []
  const total = r.coins.length
  r.coins.forEach((c, k) => {
    const n = c.candles.length
    const oosStart = r.oosPct > 0 ? Math.floor(n * (1 - r.oosPct / 100)) : null
    const res = runSetup(c.candles, r.setup, r.config, 0, undefined, c.funding, c.spot, c.dvol)
    const oos = oosStart !== null ? runSetup(c.candles, r.setup, r.config, oosStart, undefined, c.funding, c.spot, c.dvol).metrics : null
    const is =
      oosStart !== null && oosStart > 1 ? runSetup(c.candles.slice(0, oosStart), r.setup, r.config, 0, undefined, c.funding, c.spot, c.dvol).metrics : null
    gross.push(runSetup(c.candles, r.setup, grossConfig(r.config), 0, undefined, c.funding, c.spot, c.dvol))
    rows.push({
      symbol: c.symbol,
      bars: n,
      full: res.metrics,
      oos,
      is,
      ...(res.va80 ? { va80: { confirmed: res.va80.confirmed, hits: res.trades.filter((t) => t.exitReason === 'target').length } } : {}),
      ...(res.straddle ? { straddle: res.straddle } : {}),
      ...(res.orb ? { orbAvgR: res.orb.avgR } : {}),
      ...(res.grid ? { grid: { cycles: res.grid.cycles, stops: res.grid.stops, deepestLevel: res.grid.deepestLevel, openCycle: res.grid.openCycle } } : {}),
    })
    net.push({ symbol: c.symbol, res, oosTime: oosStart !== null ? c.candles[oosStart]?.time ?? null : null })
    onProgress?.(k + 1, total)
  })

  const full = rows.map((x) => x.full)
  const summary: MultiSummary = {
    total: rows.length,
    profitable: full.filter((m) => m.totalReturn > 0).length,
    medianReturn: median(full.map((m) => m.totalReturn)),
    medianSharpe: median(full.map((m) => m.sharpe)),
    worstDrawdown: full.length ? Math.max(...full.map((m) => m.maxDrawdown)) : NaN,
    medianOos: r.oosPct > 0 ? median(rows.map((x) => x.oos?.totalReturn ?? NaN).filter(Number.isFinite)) : null,
    oosProfitable: r.oosPct > 0 ? rows.filter((x) => (x.oos?.totalReturn ?? 0) > 0).length : null,
    medianTrades: median(full.map((m) => m.trades)),
    lowTradeShare: full.length ? full.filter((m) => m.trades < 30).length / full.length : 0,
  }

  const capital = r.config.initialCapital
  const allTrades = net.flatMap((x) => x.res.trades)
  const portfolio = net.length ? buildPortfolio(net.map((x) => x.res.equity), r.weighting, capital, allTrades, rows) : null
  const grossPort = gross.length ? buildPortfolio(gross.map((x) => x.equity), r.weighting, capital, gross.flatMap((x) => x.trades), rows) : null

  // OOS split of the portfolio: the earliest coin split time (most coins share the same timeline)
  const splitTimes = net.map((x) => x.oosTime).filter((t): t is number => t !== null)
  const split = splitTimes.length ? median(splitTimes) : null
  if (portfolio && split !== null) {
    portfolio.is = sliceMetrics(portfolio.equity, allTrades, -Infinity, split, capital)
    portfolio.oos = sliceMetrics(portfolio.equity, allTrades, split, Infinity, capital)
  }

  const robustness = analyzeRobustness({
    tradeReturns: allTrades.map((t) => t.returnPct),
    equity: portfolio?.equity ?? [],
    metrics: portfolio?.metrics ?? emptyMetrics(capital),
    gross: grossPort?.metrics ?? null,
    is: portfolio?.is ?? null,
    oos: portfolio?.oos ?? null,
    trials: r.trials,
    coins: summary,
    intervalMismatch: intervalMismatch(r.setup, r.interval),
  })

  return { rows, summary, portfolio, robustness }
}

export function buildPortfolio(
  curves: EquityPoint[][],
  weighting: Weighting,
  capital: number,
  trades: Trade[],
  rows: CoinRow[],
): PortfolioResult {
  const times = [...new Set(curves.flatMap((c) => c.map((p) => p.time)))].sort((a, b) => a - b)
  const index = curves.map((c) => new Map(c.map((p, i) => [p.time, i])))
  const priceRets: number[][] = curves.map(() => [])
  let eq = capital
  let bench = capital
  const equity: EquityPoint[] = [{ time: times[0], equity: eq, benchmark: bench }]
  let lastActive = 0
  for (let t = 1; t < times.length; t++) {
    const parts: { w: number; rs: number; rb: number }[] = []
    curves.forEach((c, k) => {
      const i = index[k].get(times[t])
      if (i === undefined || i === 0 || index[k].get(times[t - 1]) !== i - 1) return
      const a = c[i - 1]
      const b = c[i]
      const rs = a.equity > 0 ? b.equity / a.equity - 1 : 0
      const rb = a.benchmark > 0 ? b.benchmark / a.benchmark - 1 : 0
      let w = 1
      if (weighting === 'vol') {
        const hist = priceRets[k].slice(-VOL_LOOKBACK)
        const sd = hist.length >= VOL_MIN_OBS ? stdev(hist) : 0
        w = sd > 0 ? 1 / sd : 0
      }
      priceRets[k].push(rb) // after use: the weight only knows returns up to the previous bar
      if (w > 0) parts.push({ w, rs, rb })
    })
    const wsum = parts.reduce((s, p) => s + p.w, 0)
    if (wsum > 0) {
      eq *= 1 + parts.reduce((s, p) => s + (p.w / wsum) * p.rs, 0)
      bench *= 1 + parts.reduce((s, p) => s + (p.w / wsum) * p.rb, 0)
    }
    lastActive = parts.length
    equity.push({ time: times[t], equity: eq, benchmark: bench })
  }
  const exposure = rows.length ? rows.reduce((s, x) => s + x.full.exposure, 0) / rows.length : 0
  const metrics = computeMetrics(equity, trades, Math.round(exposure * equity.length), capital)
  // funding in account currency: each coin ran on the full capital, so use the per-coin average
  const avg = (f: (m: Metrics) => number) => (rows.length ? rows.reduce((s, x) => s + f(x.full), 0) / rows.length : 0)
  metrics.fundingPaid = avg((m) => m.fundingPaid)
  metrics.fundingReceived = avg((m) => m.fundingReceived)
  metrics.fundingNet = avg((m) => m.fundingNet)
  return { equity, metrics, is: null, oos: null, coins: lastActive }
}

export function sliceMetrics(equity: EquityPoint[], trades: Trade[], from: number, to: number, capital: number): Metrics | null {
  const part = equity.filter((p) => p.time >= from && p.time < to)
  if (part.length < 2) return null
  const e0 = part[0].equity
  const b0 = part[0].benchmark
  const rebased = part.map((p) => ({ time: p.time, equity: (p.equity / e0) * capital, benchmark: (p.benchmark / b0) * capital }))
  return computeMetrics(rebased, trades.filter((t) => t.entryTime >= from && t.entryTime < to), 0, capital)
}

function emptyMetrics(capital: number): Metrics {
  return computeMetrics([], [], 0, capital)
}
