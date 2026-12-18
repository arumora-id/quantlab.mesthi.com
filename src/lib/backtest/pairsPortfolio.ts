import { grossConfig } from './compute'
import type { FundingEvent } from './funding'
import { computeMetrics } from './metrics'
import { buildPortfolio, sliceMetrics, type CoinRow, type PortfolioResult } from './multi'
import { analyzeRobustness, median, type RobustnessReport } from './robustness'
import type { Setup } from './rules'
import { runSetup } from './runSetup'
import type { BacktestConfig, BacktestResult, Candle } from './types'

/** The fixed pair list for the Multi-coin pairs portfolio (A / B). */
export const PAIR_LIST: [string, string][] = [
  ['ETHUSDT', 'BTCUSDT'],
  ['BCHUSDT', 'LTCUSDT'],
  ['ETCUSDT', 'ETHUSDT'],
  ['SOLUSDT', 'AVAXUSDT'],
  ['ADAUSDT', 'DOTUSDT'],
  ['LINKUSDT', 'UNIUSDT'],
  ['1000SHIBUSDT', 'DOGEUSDT'],
]

export interface PairsPortfolioRequest {
  /** Loaded data per symbol (both legs of every pair). */
  data: Record<string, { candles: Candle[]; funding?: FundingEvent[] }>
  pairs: [string, string][]
  setup: Setup
  config: BacktestConfig
  oosPct: number
  trials: number
}

export interface PairRow extends CoinRow {
  pair: string
  exits?: BacktestResult['pairs']
}

export interface PairsPortfolioResult {
  rows: PairRow[]
  portfolio: PortfolioResult | null
  robustness: RobustnessReport
  skipped: string[]
}

/** Runs the pairs setup on every pair, then an equal-weight portfolio of the pair equity curves. */
export function computePairsPortfolio(r: PairsPortfolioRequest, onProgress?: (done: number, total: number) => void): PairsPortfolioResult {
  const rows: PairRow[] = []
  const curves: BacktestResult[] = []
  const grossCurves: BacktestResult[] = []
  const splits: number[] = []
  const skipped: string[] = []
  r.pairs.forEach(([a, b], k) => {
    const A = r.data[a]
    const B = r.data[b]
    if (!A || !B || A.candles.length < 50 || B.candles.length < 50) {
      skipped.push(`${a}/${b}`)
      onProgress?.(k + 1, r.pairs.length)
      return
    }
    const setup: Setup = { ...r.setup, model: r.setup.model?.kind === 'pairs' ? { ...r.setup.model, symbolB: b } : r.setup.model }
    const legB = { candles: B.candles, funding: B.funding }
    const n = A.candles.length
    const oosStart = r.oosPct > 0 ? Math.floor(n * (1 - r.oosPct / 100)) : null
    const run = (s: number, cfg = r.config, cs = A.candles) => runSetup(cs, setup, cfg, s, undefined, A.funding, undefined, undefined, legB)
    const full = run(0)
    curves.push(full)
    grossCurves.push(run(0, grossConfig(r.config)))
    if (oosStart !== null) splits.push(A.candles[oosStart].time)
    rows.push({
      pair: `${a.replace('USDT', '')}/${b.replace('USDT', '')}`,
      symbol: a,
      bars: n,
      full: full.metrics,
      oos: oosStart !== null ? run(oosStart).metrics : null,
      is: oosStart !== null && oosStart > 1 ? run(0, r.config, A.candles.slice(0, oosStart)).metrics : null,
      exits: full.pairs,
    })
    onProgress?.(k + 1, r.pairs.length)
  })
  const cap = r.config.initialCapital
  const trades = curves.flatMap((c) => c.trades)
  const portfolio = curves.length ? buildPortfolio(curves.map((c) => c.equity), 'equal', cap, trades, rows) : null
  const gross = grossCurves.length ? buildPortfolio(grossCurves.map((c) => c.equity), 'equal', cap, grossCurves.flatMap((c) => c.trades), rows) : null
  const split = splits.length ? median(splits) : null
  if (portfolio && split !== null) {
    portfolio.is = sliceMetrics(portfolio.equity, trades, -Infinity, split, cap)
    portfolio.oos = sliceMetrics(portfolio.equity, trades, split, Infinity, cap)
  }
  const full = rows.map((x) => x.full)
  const robustness = analyzeRobustness({
    tradeReturns: trades.map((t) => t.returnPct),
    equity: portfolio?.equity ?? [],
    metrics: portfolio?.metrics ?? computeMetrics([], [], 0, cap),
    gross: gross?.metrics ?? null,
    is: portfolio?.is ?? null,
    oos: portfolio?.oos ?? null,
    trials: r.trials,
    coins: full.length
      ? {
          total: full.length,
          profitable: full.filter((m) => m.totalReturn > 0).length,
          medianReturn: median(full.map((m) => m.totalReturn)),
          medianSharpe: median(full.map((m) => m.sharpe)),
          worstDrawdown: Math.max(...full.map((m) => m.maxDrawdown)),
        }
      : null,
    intervalMismatch: null,
  })
  return { rows, portfolio, robustness, skipped }
}
