import { fundingByBar, fundingFlow, type FundingEvent } from './funding'
import { computeMetrics } from './metrics'
import type {
  BacktestConfig,
  BacktestResult,
  Candle,
  EquityPoint,
  ExitReason,
  Position,
  Strategy,
  StrategyParams,
  Trade,
} from './types'

interface OpenPosition {
  side: 1 | -1
  entryIndex: number
  entryPrice: number
  /** Equity committed after the entry fee. */
  margin: number
  /** Equity before the entry fee, for trade PnL. */
  invested: number
  /** Position size in coin units (notional at entry / entry price). */
  units: number
  /** Funding settled while open (negative = paid). */
  funding: number
}

/**
 * Bar-by-bar simulation without look-ahead:
 * a target decided on bar i's close is filled at bar i+1's open.
 * Stops, targets and liquidation are checked intrabar against high/low;
 * adverse exits are assumed to happen before the take-profit.
 *
 * Signals are computed on all candles (so indicators are warmed up), but trading and
 * metrics start flat at `startIndex`, e.g. for an out-of-sample window.
 *
 * Funding (when `config.includeFunding` is not false and events are given): every settlement inside a bar
 * in which the position is open after that bar's open is applied to the position's margin, at the
 * settlement mark price. A position held from one bar open to a later bar open pays the settlements
 * in [entry, exit); on a bar with an intrabar stop/target, that bar's settlements are still charged.
 */
export function runBacktest(
  allCandles: Candle[],
  strategy: Strategy,
  params: StrategyParams,
  config: BacktestConfig,
  startIndex = 0,
  fundingEvents?: FundingEvent[],
): BacktestResult {
  const fee = config.feeBps / 10_000
  const slip = config.slippageBps / 10_000
  const lev = Math.max(1, config.leverage)
  const candles = allCandles.slice(startIndex)
  const funding = config.includeFunding === false ? new Map<number, FundingEvent[]>() : fundingByBar(candles, fundingEvents)
  const targets = strategy
    .targets(allCandles, params)
    .slice(startIndex)
    .map((t) => (t === -1 && !config.allowShort ? 0 : t)) as Position[]

  const trades: Trade[] = []
  const equity: EquityPoint[] = []
  let cash = config.initialCapital
  // assigned inside closures too, so widen explicitly to stop control-flow narrowing
  let pos = null as OpenPosition | null
  let pending: Position | null = null
  /** After a stop/target exit, wait for the signal to change before re-entering that side. */
  let blockedSide = 0 as Position
  let wiped = false
  let barsInMarket = 0

  const valueAt = (p: OpenPosition, price: number) =>
    Math.max(0, p.margin + p.funding + p.side * p.units * (price - p.entryPrice))

  const close = (i: number, rawPrice: number, reason: ExitReason) => {
    const p = pos!
    let exitPrice = rawPrice
    let net = 0
    if (reason !== 'liquidation') {
      exitPrice = rawPrice * (1 - p.side * slip)
      const gross = valueAt(p, exitPrice)
      const notional = p.units * exitPrice
      net = Math.max(0, gross - notional * fee)
    }
    const invested = p.invested
    trades.push({
      side: p.side,
      entryTime: candles[p.entryIndex].time,
      entryPrice: p.entryPrice,
      exitTime: candles[i].time,
      exitPrice,
      pnl: net - invested,
      returnPct: net / invested - 1,
      bars: i - p.entryIndex + 1,
      exitReason: reason,
      funding: p.funding,
    })
    cash = net
    pos = null
    if (cash <= 0) wiped = true
  }

  const open = (i: number, side: 1 | -1) => {
    const entryPrice = candles[i].open * (1 + side * slip)
    const margin = cash * Math.max(0, 1 - lev * fee)
    pos = { side, entryIndex: i, entryPrice, margin, invested: cash, units: (margin * lev) / entryPrice, funding: 0 }
    cash = 0
  }

  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i]

    if (!wiped && pending !== null) {
      const current: Position = pos ? pos.side : 0
      if (pending !== current) {
        if (pos) close(i, bar.open, 'signal')
        if (pending !== 0 && !wiped) open(i, pending)
      }
      pending = null
    }

    if (pos) {
      for (const ev of funding.get(i) ?? []) pos.funding += fundingFlow(pos.side * pos.units, ev, bar.open)
      if (funding.has(i) && pos.margin + pos.funding <= 0) close(i, bar.open, 'liquidation')
    }
    if (pos) checkIntrabar(i, bar)

    if (pos) barsInMarket++
    equity.push({
      time: bar.time,
      equity: pos ? valueAt(pos, bar.close) : cash,
      benchmark: (config.initialCapital * bar.close) / candles[0].close,
    })

    const target = targets[i] ?? 0
    if (target !== blockedSide) blockedSide = 0
    pending = target !== 0 && target === blockedSide ? 0 : target
  }

  const last = candles.length - 1
  if (pos) {
    close(last, candles[last].close, 'end')
    equity[last].equity = cash
  }

  return {
    trades,
    equity,
    metrics: computeMetrics(equity, trades, barsInMarket, config.initialCapital),
  }

  function checkIntrabar(i: number, bar: Candle) {
    const p = pos!
    const worst = p.side === 1 ? bar.low : bar.high
    const best = p.side === 1 ? bar.high : bar.low
    const crossedAdverse = (level: number) => (p.side === 1 ? worst <= level : worst >= level)
    const crossedFavourable = (level: number) => (p.side === 1 ? best >= level : best <= level)
    // the adverse level nearest to the entry is reached first
    const nearer = (a: number, b: number) => (p.side === 1 ? Math.max(a, b) : Math.min(a, b))
    const gapFill = (level: number) =>
      p.side === 1 ? Math.min(bar.open, level) : Math.max(bar.open, level)

    // price where margin + funding + PnL reaches zero
    const liq = lev > 1 || p.side === -1 ? p.entryPrice - (p.side * (p.margin + p.funding)) / p.units : NaN
    const stop =
      config.stopLossPct > 0 ? p.entryPrice * (1 - (p.side * config.stopLossPct) / 100) : NaN

    const stopHit = !Number.isNaN(stop) && crossedAdverse(stop)
    const liqHit = !Number.isNaN(liq) && crossedAdverse(liq)
    if (liqHit && (!stopHit || nearer(stop, liq) === liq)) {
      close(i, liq, 'liquidation')
      return
    }
    if (stopHit) {
      close(i, gapFill(stop), 'stop')
      blockedSide = p.side
      return
    }
    if (config.takeProfitPct > 0) {
      const target = p.entryPrice * (1 + (p.side * config.takeProfitPct) / 100)
      if (crossedFavourable(target)) {
        const fill = p.side === 1 ? Math.max(bar.open, target) : Math.min(bar.open, target)
        close(i, fill, 'target')
        blockedSide = p.side
      }
    }
  }
}
