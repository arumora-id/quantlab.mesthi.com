import { runBacktest } from './engine'
import { runExposureBacktest } from './exposureEngine'
import { runFabioBacktest } from './fabioProxy'
import { runFibSniperBacktest } from './fibSniper'
import { setupToStrategy, type Setup } from './rules'
import type { FundingEvent } from './funding'
import { carryCrashWeights, fundingCarryWeights, runFundingCarryBacktest } from './carry'
import { baseSeconds } from './timeframe'
import { runVa80Backtest } from './va80'
import type { DvolPoint } from './deribit'
import { runStraddleBacktest } from './straddle'
import { runVolTargetBacktest } from './volTarget'
import { pairsParamsFor, runPairsBacktest, type PairLeg } from './pairs'
import { runOrbBacktest } from './orb'
import { runIntradayBacktest } from './intraday'
import { runGridMartingaleBacktest } from './gridMartingale'
import { trendEnsembleWeights } from './trendEnsemble'
import { wkMeansWeights, type WKMeansParams } from './wassersteinKMeans'
import type { HtfData } from './timeframe'
import type { BacktestConfig, BacktestResult, Candle } from './types'

/**
 * The full, OOS and gross passes of one backtest share the same candles: compute the (deterministic)
 * regime weights once per candle array and parameter set.
 */
const wkCache = new WeakMap<Candle[], Map<string, number[]>>()
function cachedWkWeights(candles: Candle[], p: WKMeansParams): number[] {
  let byParams = wkCache.get(candles)
  if (!byParams) wkCache.set(candles, (byParams = new Map()))
  const key = JSON.stringify(p)
  let w = byParams.get(key)
  if (!w) byParams.set(key, (w = wkMeansWeights(candles, p)))
  return w
}

/**
 * Runs any setup: rule setups use the full-position engine; sized models use the weight engine
 * (they set their own position size, so leverage, stop loss and take profit do not apply).
 */
export function runSetup(
  candles: Candle[],
  setup: Setup,
  config: BacktestConfig,
  startIndex = 0,
  htf?: HtfData,
  funding?: FundingEvent[],
  /** Spot candles of the same symbol (only the delta-neutral carry uses them). */
  spot?: Candle[],
  /** Deribit DVOL closes (BTC / ETH), aligned by UTC day; only the short straddle uses them. */
  dvol?: DvolPoint[],
  /** Second coin of a pairs setup (candles on the same timeframe + its funding). */
  pairB?: PairLeg,
): BacktestResult {
  const daily = candles.length > 1 && baseSeconds(candles) === 86_400
  if (setup.model?.kind === 'gridMartingale') {
    // fixed costs (5 bps + 2 bps per fill) and funding; grossConfig removes them. Other timeframes: no cycles.
    const costFree = config.feeBps === 0 && config.slippageBps === 0 && config.includeFunding === false
    return runGridMartingaleBacktest(candles, setup.model, config.initialCapital, startIndex, funding, costFree)
  }
  if (setup.model?.kind === 'intraday') {
    // fixed costs (5 bps + 2 bps per side) and funding; grossConfig removes them. Other timeframes: no plans.
    const costFree = config.feeBps === 0 && config.slippageBps === 0 && config.includeFunding === false
    return runIntradayBacktest(candles, setup.model, config.initialCapital, startIndex, funding, costFree)
  }
  if (setup.model?.kind === 'orb') {
    // fixed costs (5 bps + 2 bps per side) and funding; grossConfig removes them. Other timeframes: no plans.
    const costFree = config.feeBps === 0 && config.slippageBps === 0 && config.includeFunding === false
    return runOrbBacktest(candles, setup.model, config.initialCapital, startIndex, funding, costFree)
  }
  if (setup.model?.kind === 'pairs') {
    // fixed costs (5 bps + 2 bps per leg per side) and funding on both legs; grossConfig removes them
    const costFree = config.feeBps === 0 && config.slippageBps === 0 && config.includeFunding === false
    const p = pairsParamsFor(candles, setup.model.daily, setup.model.hourly)
    return runPairsBacktest(candles, pairB, funding, p, config.initialCapital, startIndex, costFree)
  }
  if (setup.model?.kind === 'volTarget') {
    // fixed daily specification with its own cost (10 bps × |weight change|) and funding always on;
    // grossConfig (no fee, no slippage) removes both, for the cost-impact check
    const costFree = config.feeBps === 0 && config.slippageBps === 0 && config.includeFunding === false
    return runVolTargetBacktest(daily ? candles : [], setup.model, config.initialCapital, startIndex, funding, costFree)
  }
  if (setup.model?.kind === 'straddle') {
    // fixed daily specification; without DVOL (other coins) or on another timeframe: no trades.
    // grossConfig (no fee, no slippage) also removes the option fees, for the cost-impact check.
    const costFree = config.feeBps === 0 && config.slippageBps === 0
    return runStraddleBacktest(candles, daily ? dvol : undefined, setup.model, config.initialCapital, startIndex, costFree)
  }
  if (setup.model?.kind === 'fundingCarry') {
    // fixed daily specification; no spot market or another timeframe: stays flat
    const weights = daily && spot?.length ? fundingCarryWeights(candles, funding, setup.model) : candles.map(() => 0)
    const { initialCapital, feeBps, slippageBps } = config
    return runFundingCarryBacktest(candles, spot, funding, weights, { initialCapital, feeBps, slippageBps }, startIndex)
  }
  if (setup.model?.kind === 'va80') {
    // fixed 30-minute specification: on other timeframes no session has 48 bars, so there are no setups
    const { initialCapital, feeBps, slippageBps, includeFunding } = config
    return runVa80Backtest(candles, setup.model, { initialCapital, feeBps, slippageBps, includeFunding }, startIndex, funding)
  }
  if (setup.model?.kind === 'carryCrash') {
    // same signal, delta-neutral exposure (long spot + short perp), so the test isolates the carry
    // from the coin's price; no spot market or another timeframe: stays flat
    const weights = daily && spot?.length ? carryCrashWeights(candles, funding, setup.model) : candles.map(() => 0)
    const { initialCapital, feeBps, slippageBps } = config
    return runFundingCarryBacktest(candles, spot, funding, weights, { initialCapital, feeBps, slippageBps }, startIndex)
  }
  if (setup.model?.kind === 'fibSniper') {
    const { initialCapital, feeBps, slippageBps, includeFunding } = config
    return runFibSniperBacktest(candles, setup.model, { initialCapital, feeBps, slippageBps, includeFunding }, startIndex, htf, funding)
  }
  if (setup.model?.kind === 'fabioProxy') {
    const { initialCapital, feeBps, slippageBps, includeFunding } = config
    return runFabioBacktest(candles, setup.model, { initialCapital, feeBps, slippageBps, includeFunding }, startIndex, funding)
  }
  if (setup.model?.kind === 'wkmeans') {
    // fixed daily specification: on any other timeframe it stays flat (and is reported N/A)
    const weights = daily ? cachedWkWeights(candles, setup.model) : candles.map(() => 0)
    const { initialCapital, feeBps, slippageBps, includeFunding } = config
    return runExposureBacktest(candles, weights, { initialCapital, feeBps, slippageBps, rebalanceBand: 0, includeFunding }, startIndex, funding)
  }
  if (setup.model) {
    const weights = trendEnsembleWeights(candles, setup.model)
    return runExposureBacktest(
      candles,
      weights,
      {
        initialCapital: config.initialCapital,
        feeBps: config.feeBps,
        slippageBps: config.slippageBps,
        rebalanceBand: setup.model.rebalanceBand,
        includeFunding: config.includeFunding,
      },
      startIndex,
      funding,
    )
  }
  return runBacktest(candles, setupToStrategy(setup, htf), {}, config, startIndex, funding)
}
