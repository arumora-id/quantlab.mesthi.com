import type { Condition, Operand, Setup } from './rules'
import { ZARATTINI_LOOKBACKS } from './trendEnsemble'
import { CARRY_CRASH_FIXED, FUNDING_CARRY_FIXED } from './carry'
import { STRADDLE_FIXED } from './straddle'
import { VOL_TARGET_FIXED } from './volTarget'
import { PAIRS_1D, PAIRS_1H } from './pairs'
import { VA80_FIXED } from './va80'
import { WKMEANS_FIXED } from './wassersteinKMeans'
import { GRID_FIXED } from './gridMartingale'

const close: Operand = { kind: 'price', field: 'close' }
const num = (value: number): Operand => ({ kind: 'number', value })
const ind = (instanceId: string, output = 'value'): Operand => ({ kind: 'indicator', instanceId, output })
const all = (...conditions: Condition[]) => ({ mode: 'all' as const, conditions })
const any = (...conditions: Condition[]) => ({ mode: 'any' as const, conditions })
const none = () => all()

/** Starting points. They are examples to edit and compare, not recommendations. */
export const PRESETS: Setup[] = [
  {
    // Zarattini, Pagani & Barbon (2025): nine breakout lookbacks, ratcheting stop, 25% vol target, long only
    name: 'Trend Ensemble (Zarattini 2025)',
    research: true,
    model: { kind: 'trendEnsemble', lookbacks: ZARATTINI_LOOKBACKS, targetVol: 25, volLookback: 90, maxWeight: 1, rebalanceBand: 0.1 },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // control for the weekly filter below: the same breakout without it
    name: 'Donchian 20/10 Breakout',
    research: true,
    indicators: [
      { id: 'dc20', defId: 'donchian', params: { length: 20 } },
      { id: 'dc10', defId: 'donchian', params: { length: 10 } },
    ],
    entryLong: all({ left: close, op: '>', right: ind('dc20', 'upperPrev') }),
    exitLong: all({ left: close, op: '<', right: ind('dc10', 'lowerPrev') }),
    entryShort: all({ left: close, op: '<', right: ind('dc20', 'lowerPrev') }),
    exitShort: all({ left: close, op: '>', right: ind('dc10', 'upperPrev') }),
  },
  {
    // Turtle-style Donchian breakout, traded only in the direction of the weekly trend
    name: 'MTF: Weekly Trend + Donchian Breakout',
    research: true,
    indicators: [
      { id: 'wk', defId: 'price', params: {}, tf: '1w' },
      { id: 'wema', defId: 'ema', params: { length: 21, source: 0 }, tf: '1w' },
      { id: 'dc20', defId: 'donchian', params: { length: 20 } },
      { id: 'dc10', defId: 'donchian', params: { length: 10 } },
    ],
    entryLong: all(
      { left: ind('wk', 'close'), op: '>', right: ind('wema') },
      { left: close, op: '>', right: ind('dc20', 'upperPrev') },
    ),
    exitLong: any(
      { left: close, op: '<', right: ind('dc10', 'lowerPrev') },
      { left: ind('wk', 'close'), op: '<', right: ind('wema') },
    ),
    entryShort: all(
      { left: ind('wk', 'close'), op: '<', right: ind('wema') },
      { left: close, op: '<', right: ind('dc20', 'lowerPrev') },
    ),
    exitShort: any(
      { left: close, op: '>', right: ind('dc10', 'upperPrev') },
      { left: ind('wk', 'close'), op: '>', right: ind('wema') },
    ),
  },
  {
    // time-series momentum: 12-week return sets the direction, daily SMA 50 confirms
    name: 'MTF: Weekly Momentum + Daily Trend',
    research: true,
    indicators: [
      { id: 'wroc', defId: 'roc', params: { length: 12 }, tf: '1w' },
      { id: 'sma', defId: 'sma', params: { length: 50, source: 0 }, tf: '1d' },
    ],
    entryLong: all(
      { left: ind('wroc'), op: '>', right: num(0) },
      { left: close, op: '>', right: ind('sma') },
    ),
    exitLong: any(
      { left: ind('wroc'), op: '<', right: num(0) },
      { left: close, op: '<', right: ind('sma') },
    ),
    entryShort: all(
      { left: ind('wroc'), op: '<', right: num(0) },
      { left: close, op: '<', right: ind('sma') },
    ),
    exitShort: any(
      { left: ind('wroc'), op: '>', right: num(0) },
      { left: close, op: '>', right: ind('sma') },
    ),
  },
  {
    name: 'MTF: Weekly + Daily Supertrend',
    research: true,
    indicators: [
      { id: 'wst', defId: 'supertrend', params: { length: 10, mult: 3 }, tf: '1w' },
      { id: 'dst', defId: 'supertrend', params: { length: 10, mult: 3 }, tf: '1d' },
    ],
    entryLong: all(
      { left: ind('wst', 'direction'), op: '>', right: num(0) },
      { left: ind('dst', 'direction'), op: '>', right: num(0) },
    ),
    exitLong: any(
      { left: ind('wst', 'direction'), op: '<', right: num(0) },
      { left: ind('dst', 'direction'), op: '<', right: num(0) },
    ),
    entryShort: all(
      { left: ind('wst', 'direction'), op: '<', right: num(0) },
      { left: ind('dst', 'direction'), op: '<', right: num(0) },
    ),
    exitShort: any(
      { left: ind('wst', 'direction'), op: '>', right: num(0) },
      { left: ind('dst', 'direction'), op: '>', right: num(0) },
    ),
  },
  {
    // working version of the user's "MTF Fibonacci Sniper with FVG & OB" Pine script; see fibSniper.ts
    name: 'Fib Sniper: CHoCH + Fibonacci + FVG',
    research: true,
    // 1h: on 15m the ~300 trades/year paid more in fees than the edge before costs
    preferredInterval: '1h',
    model: {
      kind: 'fibSniper',
      swing: 5,
      fibLow: 0.5,
      fibHigh: 0.618,
      targetExt: 0.272,
      wait: 48,
      requireFvg: 1,
      htfEma: 50,
      riskPct: 1,
      maxWeight: 1,
      tickBps: 1,
    },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // experiment spec from the Methoda research agent; a proxy, see fabioProxy.ts
    name: 'Fabio Valentini-inspired: Trend (NY open)',
    research: true,
    preferredInterval: '1m',
    model: { kind: 'fabioProxy', mode: 'trend', bins: 32, watch: 15, deltaMin: 0.2, riskPct: 0.25, maxWeight: 1, tickBps: 1 },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    name: 'Fabio Valentini-inspired: Reversion (London open)',
    research: true,
    preferredInterval: '1m',
    model: { kind: 'fabioProxy', mode: 'reversion', bins: 32, watch: 15, deltaMin: 0.2, riskPct: 0.25, maxWeight: 1, tickBps: 1 },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Ticker's skill on its real timeframes; the exit is a QuantLab addition (see tickerMtf.ts)
    name: 'Ticker Scalping: 4H + 15M + 1M',
    research: true,
    preferredInterval: '1m',
    indicators: [
      { id: 'tkm', defId: 'tickerMtf', params: { trend: 200, rsi: 14, swing: 3, bosSwing: 3, wait: 60, rr: 2 } },
    ],
    entryLong: all({ left: ind('tkm', 'signal'), op: '>', right: num(0) }),
    exitLong: all({ left: ind('tkm', 'signal'), op: '<', right: num(1) }),
    entryShort: all({ left: ind('tkm', 'signal'), op: '<', right: num(0) }),
    exitShort: all({ left: ind('tkm', 'signal'), op: '>', right: num(-1) }),
  },
  {
    // LuxAlgo concept (CC BY-NC-SA 4.0, non-commercial), rewritten from formulas; see supertrendAI.ts
    name: 'LuxAlgo SuperTrend AI (Clustering)',
    research: true,
    indicators: [
      {
        id: 'sai',
        defId: 'supertrendAI',
        params: { atrLength: 10, minFactor: 1, maxFactor: 5, step: 0.5, perfMemory: 10, cluster: 2, maxIter: 1000 },
      },
    ],
    entryLong: all({ left: ind('sai', 'signal'), op: '>', right: num(0) }),
    exitLong: all({ left: ind('sai', 'signal'), op: '<', right: num(1) }),
    entryShort: all({ left: ind('sai', 'signal'), op: '<', right: num(0) }),
    exitShort: all({ left: ind('sai', 'signal'), op: '>', right: num(-1) }),
  },
  {
    // QuantLab's own SMC-style structure: trade internal (5) breaks in the direction of the swing (50) structure
    name: 'SMC Structure (LuxAlgo-style)',
    research: true,
    indicators: [
      { id: 'int', defId: 'smcStructure', params: { length: 5 } },
      { id: 'sw', defId: 'smcStructure', params: { length: 50 } },
    ],
    entryLong: all(
      { left: ind('int', 'trend'), op: '>', right: num(0) },
      { left: ind('sw', 'trend'), op: '>', right: num(0) },
    ),
    exitLong: all({ left: ind('int', 'trend'), op: '<', right: num(0) }),
    entryShort: all(
      { left: ind('int', 'trend'), op: '<', right: num(0) },
      { left: ind('sw', 'trend'), op: '<', right: num(0) },
    ),
    exitShort: all({ left: ind('int', 'trend'), op: '>', right: num(0) }),
  },
  {
    name: 'Kalman Trend',
    research: true,
    indicators: [{ id: 'kf', defId: 'kalman', params: { smooth: 20, slopeRatio: 0.01 } }],
    entryLong: all(
      { left: ind('kf', 'slope'), op: '>', right: num(0) },
      { left: close, op: '>', right: ind('kf', 'value') },
    ),
    exitLong: all({ left: ind('kf', 'slope'), op: '<', right: num(0) }),
    entryShort: all(
      { left: ind('kf', 'slope'), op: '<', right: num(0) },
      { left: close, op: '<', right: ind('kf', 'value') },
    ),
    exitShort: all({ left: ind('kf', 'slope'), op: '>', right: num(0) }),
  },
  {
    name: 'Ticker: Divergence + BOS',
    indicators: [{ id: 'tk', defId: 'tickerDivergence', params: { trend: 200, rsi: 14, swing: 3, wait: 20 } }],
    entryLong: all({ left: ind('tk', 'signal'), op: '>', right: num(0) }),
    exitLong: all({ left: ind('tk', 'signal'), op: '<', right: num(1) }),
    entryShort: all({ left: ind('tk', 'signal'), op: '<', right: num(0) }),
    exitShort: all({ left: ind('tk', 'signal'), op: '>', right: num(-1) }),
  },
  {
    name: 'EMA 20/50 Cross',
    indicators: [
      { id: 'fast', defId: 'ema', params: { length: 20, source: 0 } },
      { id: 'slow', defId: 'ema', params: { length: 50, source: 0 } },
    ],
    entryLong: all({ left: ind('fast'), op: 'crossesAbove', right: ind('slow') }),
    exitLong: all({ left: ind('fast'), op: 'crossesBelow', right: ind('slow') }),
    entryShort: all({ left: ind('fast'), op: 'crossesBelow', right: ind('slow') }),
    exitShort: all({ left: ind('fast'), op: 'crossesAbove', right: ind('slow') }),
  },
  {
    name: 'Supertrend + ADX filter',
    indicators: [
      { id: 'st', defId: 'supertrend', params: { length: 10, mult: 3 } },
      { id: 'adx', defId: 'adx', params: { length: 14 } },
    ],
    entryLong: all(
      { left: ind('st', 'direction'), op: '>', right: num(0) },
      { left: ind('adx', 'adx'), op: '>', right: num(20) },
    ),
    exitLong: all({ left: ind('st', 'direction'), op: '<', right: num(0) }),
    entryShort: all(
      { left: ind('st', 'direction'), op: '<', right: num(0) },
      { left: ind('adx', 'adx'), op: '>', right: num(20) },
    ),
    exitShort: all({ left: ind('st', 'direction'), op: '>', right: num(0) }),
  },
  {
    name: 'RSI Reversion + EMA 200 trend',
    indicators: [
      { id: 'rsi', defId: 'rsi', params: { length: 14, source: 0 } },
      { id: 'trend', defId: 'ema', params: { length: 200, source: 0 } },
    ],
    entryLong: all(
      { left: ind('rsi'), op: 'crossesAbove', right: num(30) },
      { left: close, op: '>', right: ind('trend') },
    ),
    exitLong: any({ left: ind('rsi'), op: '>', right: num(70) }, { left: close, op: '<', right: ind('trend') }),
    entryShort: none(),
    exitShort: none(),
  },
  {
    name: 'Liquidity Sweep + CVD',
    indicators: [
      { id: 'sw', defId: 'sweep', params: { length: 20 } },
      { id: 'of', defId: 'delta', params: { length: 5 } },
      { id: 'mid', defId: 'ema', params: { length: 20, source: 0 } },
    ],
    entryLong: all(
      { left: ind('sw', 'bull'), op: '>', right: num(0) },
      { left: ind('of', 'rollingDelta'), op: '>', right: num(0) },
    ),
    exitLong: all({ left: close, op: 'crossesBelow', right: ind('mid') }),
    entryShort: all(
      { left: ind('sw', 'bear'), op: '>', right: num(0) },
      { left: ind('of', 'rollingDelta'), op: '<', right: num(0) },
    ),
    exitShort: all({ left: close, op: 'crossesAbove', right: ind('mid') }),
  },
  {
    name: 'Bollinger Reversion',
    indicators: [{ id: 'bb', defId: 'bb', params: { length: 20, mult: 2 } }],
    entryLong: all({ left: close, op: 'crossesBelow', right: ind('bb', 'lower') }),
    exitLong: all({ left: close, op: '>', right: ind('bb', 'middle') }),
    entryShort: all({ left: close, op: 'crossesAbove', right: ind('bb', 'upper') }),
    exitShort: all({ left: close, op: '<', right: ind('bb', 'middle') }),
  },
  {
    // Connors & Alvarez (2009), "Short Term Trading Strategies That Work": RSI(2) pullback in a
    // long-term uptrend. Exact published numbers, not optimised. Evidence is from US equities.
    name: 'Connors RSI(2) (Connors & Alvarez 2009)',
    research: true,
    preferredInterval: '1d',
    indicators: [
      { id: 'rsi2', defId: 'rsi', params: { length: 2, source: 0 } },
      { id: 'sma200', defId: 'sma', params: { length: 200, source: 0 } },
      { id: 'sma5', defId: 'sma', params: { length: 5, source: 0 } },
    ],
    entryLong: all({ left: ind('rsi2'), op: '<', right: num(10) }, { left: close, op: '>', right: ind('sma200') }),
    exitLong: all({ left: close, op: '>', right: ind('sma5') }),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Rule-based proxy for Moreira & Muir (2017), "Volatility-Managed Portfolios": hold only while
    // short-term volatility (ATR 14) is below its longer baseline (ATR 100). The paper scales exposure
    // continuously by inverse variance; this on/off switch is QuantLab's simplification.
    name: 'Volatility Regime ATR 14/100 (Moreira & Muir 2017 idea)',
    research: true,
    preferredInterval: '1d',
    indicators: [
      { id: 'atr14', defId: 'atr', params: { length: 14 } },
      { id: 'atr100', defId: 'atr', params: { length: 100 } },
    ],
    entryLong: all({ left: ind('atr14'), op: '<', right: ind('atr100') }),
    exitLong: all({ left: ind('atr14'), op: '>', right: ind('atr100') }),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Horvath, Issa & Muguruza (2021): Wasserstein k-means on rolling log-return distributions;
    // long in the calm regime, flat otherwise. Fixed numbers, see wassersteinKMeans.ts.
    name: 'Wasserstein k-means regime (Horvath, Issa & Muguruza 2021)',
    research: true,
    preferredInterval: '1d',
    strictInterval: true,
    model: { kind: 'wkmeans', ...WKMEANS_FIXED },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Christin et al. (2022); Schmeling, Schrimpf & Todorov (2023): long spot + short perp of equal
    // value (1x) while the 7-day funding mean is positive. Needs the spot market of the same symbol.
    name: 'Funding carry delta-neutral (Christin et al. 2022; Schmeling, Schrimpf & Todorov 2023)',
    research: true,
    preferredInterval: '1d',
    strictInterval: true,
    model: { kind: 'fundingCarry', ...FUNDING_CARRY_FIXED },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Schmeling, Schrimpf & Todorov (2023): crowded carry (very high funding) precedes crashes;
    // the delta-neutral carry position, flat while the 7-day funding mean is above its own trailing
    // 90th percentile. Needs the spot market of the same symbol.
    name: 'Carry crash filter delta-neutral (Schmeling, Schrimpf & Todorov 2023)',
    research: true,
    preferredInterval: '1d',
    strictInterval: true,
    model: { kind: 'carryCrash', ...CARRY_CRASH_FIXED },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Dalton, Mind Over Markets: an open outside yesterday's value area that gets back inside
    // (two 30m closes) tends to rotate to the other side. Fixed numbers, see va80.ts.
    name: 'Value area 80% rule (Dalton, Mind Over Markets)',
    research: true,
    preferredInterval: '30m',
    strictInterval: true,
    // the longest history the app loads at 30m (Binance perps start in 2019)
    preferredDays: 2920,
    model: { kind: 'va80', ...VA80_FIXED },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Short volatility: sell a 30-day ATM straddle every 30 days at Black-Scholes prices with σ from
    // Deribit's DVOL index (minus 1 vol point). BTCUSDT / ETHUSDT daily only. See straddle.ts.
    name: 'Short straddle bulanan (Black-Scholes, σ = DVOL)',
    research: true,
    preferredInterval: '1d',
    strictInterval: true,
    model: { kind: 'straddle', ...STRADDLE_FIXED },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Moreira & Muir (2017); Harvey et al. (2018): scale a long position to a 12% annual volatility
    // target from the last 30 daily returns, never above 100%. See volTarget.ts.
    name: 'Vol targeting 12% long-only (Moreira & Muir 2017; Harvey et al. 2018)',
    research: true,
    preferredInterval: '1d',
    strictInterval: true,
    model: { kind: 'volTarget', ...VOL_TARGET_FIXED },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Gatev, Goetzmann & Rouwenhorst (2006); Fil & Kristoufek (2020): Engle-Granger cointegration
    // pairs on log prices, z-score entries at ±2. Coin A = the loaded pair, coin B chosen here.
    name: 'Pairs trading kointegrasi (Gatev et al. 2006; Fil & Kristoufek 2020)',
    research: true,
    preferredInterval: '1d',
    allowedIntervals: ['1d', '1h'],
    model: { kind: 'pairs', symbolB: 'BTCUSDT', daily: { ...PAIRS_1D }, hourly: { ...PAIRS_1H } },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  ...(['ny', 'utc'] as const).map(
    (session): Setup => ({
      // Zarattini & Aziz (2023): the first 5-minute candle's direction, stop at its far end, 10R target
      name: `ORB 5 menit (Zarattini & Aziz 2023) · ${session === 'ny' ? 'sesi NY' : 'sesi UTC'}`,
      research: true,
      preferredInterval: '5m',
      strictInterval: true,
      preferredDays: 730,
      model: { kind: 'orb', session, barSeconds: 300, targetR: 10 },
      indicators: [],
      entryLong: none(),
      exitLong: none(),
      entryShort: none(),
      exitShort: none(),
    }),
  ),
  {
    // Padyšák & Vojtko (2022): crypto returns concentrate in the last UTC hours; long 22:00 → 24:00 UTC
    name: 'Jam 22–24 UTC long (Padyšák & Vojtko 2022)',
    research: true,
    preferredInterval: '30m',
    strictInterval: true,
    preferredDays: 730,
    model: { kind: 'intraday', variant: 'h22', barSeconds: 1_800 },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  {
    // Shen, Urquhart & Wang (2022): the first half-hour's sign predicts the last half-hour of the UTC day
    name: 'Momentum setengah jam (Shen, Urquhart & Wang 2022)',
    research: true,
    preferredInterval: '30m',
    strictInterval: true,
    preferredDays: 730,
    model: { kind: 'intraday', variant: 'hhmom', barSeconds: 1_800 },
    indicators: [],
    entryLong: none(),
    exitLong: none(),
    entryShort: none(),
    exitShort: none(),
  },
  ...([true, false] as const).map(
    (stopLoss): Setup => ({
      // Long grid martingale: 5 buys of 1, 2, 4, 8, 16 units every 2% down (full grid = 1x), take profit at
      // BE (average buy price per coin) + 1%; variant A stops 2% below level 5, variant B holds to the take profit. See gridMartingale.ts.
      name: `Grid martingale 5 level (long) · ${stopLoss ? 'A dengan stop loss' : 'B tanpa stop loss'}`,
      research: true,
      preferredInterval: '30m',
      strictInterval: true,
      // one day more than 2 years: the unfinished last candle is dropped and at least 35 040 bars must remain
      preferredDays: 731,
      model: { kind: 'gridMartingale', stopLoss, ...GRID_FIXED },
      indicators: [],
      entryLong: none(),
      exitLong: none(),
      entryShort: none(),
      exitShort: none(),
    }),
  ),
]
