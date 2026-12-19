import type { Interval } from './binanceFutures'
import { intervalMismatch } from './fit'
import type { DvolPoint } from './deribit'
import type { PairLeg } from './pairs'
import type { FundingEvent } from './funding'
import { analyzeRobustness, type RobustnessReport } from './robustness'
import { computeIndicators, type SeriesMap, type Setup } from './rules'
import { runSetup } from './runSetup'
import type { HtfData } from './timeframe'
import type { BacktestConfig, BacktestResult, Candle, Metrics } from './types'

/** Everything one backtest view needs; plain data so it can cross to a Web Worker. */
export interface RunRequest {
  candles: Candle[]
  setup: Setup
  config: BacktestConfig
  oosStart: number | null
  htf: HtfData
  /** Funding settlements covering the candles (empty when not loaded). */
  funding?: FundingEvent[]
  interval?: Interval | null
  /** Setups tried so far, for the deflated Sharpe ratio. */
  trials?: number
  /** Spot candles of the same symbol (delta-neutral carry), when loaded. */
  spot?: Candle[]
  /** Deribit DVOL (BTC / ETH), when loaded. */
  dvol?: DvolPoint[]
  /** Second coin of a pairs setup, when loaded. */
  pairB?: PairLeg
}

export interface RunResult {
  series: SeriesMap
  result: BacktestResult
  oos: Metrics | null
  /** In-sample part only (bars before the OOS split). */
  is: Metrics | null
  /** No fee, no slippage, no funding: what the costs take away. */
  gross: Metrics
  robustness: RobustnessReport
}

/** Costs switched off, for the cost-impact check. */
export const grossConfig = (c: BacktestConfig): BacktestConfig => ({ ...c, feeBps: 0, slippageBps: 0, includeFunding: false })

export function computeRun({ candles, setup, config, oosStart, htf, funding, interval, trials, spot, dvol, pairB }: RunRequest): RunResult {
  const result = runSetup(candles, setup, config, 0, htf, funding, spot, dvol, pairB)
  const oos = oosStart !== null ? runSetup(candles, setup, config, oosStart, htf, funding, spot, dvol, pairB).metrics : null
  const is = oosStart !== null && oosStart > 1 ? runSetup(candles.slice(0, oosStart), setup, config, 0, htf, funding, spot, dvol, pairB).metrics : null
  const gross = runSetup(candles, setup, grossConfig(config), 0, htf, funding, spot, dvol, pairB).metrics
  return {
    series: computeIndicators(candles, setup.indicators, htf),
    result,
    oos,
    is,
    gross,
    robustness: analyzeRobustness({
      tradeReturns: result.trades.map((t) => t.returnPct),
      equity: result.equity,
      metrics: result.metrics,
      gross,
      is,
      oos,
      trials: trials ?? 1,
      intervalMismatch: intervalMismatch(setup, interval),
    }),
  }
}

export interface CompareRequest {
  candles: Candle[]
  setups: { setup: Setup; source: 'preset' | 'saved' }[]
  config: BacktestConfig
  oosStart: number | null
  htf: HtfData
  funding?: FundingEvent[]
  interval?: Interval | null
  spot?: Candle[]
  dvol?: DvolPoint[]
  pairB?: PairLeg
}

export interface CompareRow {
  setup: Setup
  source: 'preset' | 'saved'
  /** Null when the setup needs a much finer timeframe (`needs`) and was not run. */
  full: Metrics | null
  oos: Metrics | null
  is: Metrics | null
  needs: Interval | null
}

/** Runs every setup; `onProgress(done, total)` after each one. */
export function computeCompare(r: CompareRequest, onProgress?: (done: number, total: number) => void): CompareRow[] {
  return r.setups.map(({ setup, source }, i) => {
    const mismatch = intervalMismatch(setup, r.interval)
    // a pairs row only gets the loaded coin B when it is the coin that setup asks for
    const leg = setup.model?.kind === 'pairs' && r.pairB?.symbol !== setup.model.symbolB ? undefined : r.pairB
    const run = !mismatch
    const row: CompareRow = {
      setup,
      source,
      needs: mismatch?.needs ?? null,
      full: run ? runSetup(r.candles, setup, r.config, 0, r.htf, r.funding, r.spot, r.dvol, leg).metrics : null,
      oos: run && r.oosStart !== null ? runSetup(r.candles, setup, r.config, r.oosStart, r.htf, r.funding, r.spot, r.dvol, leg).metrics : null,
      is:
        run && r.oosStart !== null && r.oosStart > 1
          ? runSetup(r.candles.slice(0, r.oosStart), setup, r.config, 0, r.htf, r.funding, r.spot, r.dvol, leg).metrics
          : null,
    }
    onProgress?.(i + 1, r.setups.length)
    return row
  })
}
