import type { DvolPoint } from './deribit'
import { computeMetrics } from './metrics'
import { normCdf } from './robustness'
import type { BacktestResult, Candle, EquityPoint, Trade } from './types'

/**
 * Monthly short straddle priced with Black-Scholes on Deribit's DVOL. Fixed rules:
 * - every 30 days, at a daily close: sell 1 ATM call + 1 ATM put, K = close, T = 30/365, r = 0;
 * - units = equity / close (notional = equity, no leverage);
 * - sale price: Black-Scholes with σ = DVOL/100 − 0.01;
 * - sale fee per leg: min(3 bps × notional, 12.5% × that leg's premium);
 * - settlement at the close of day 30: pay |S_T − K| × units plus 1.5 bps × units × S_T per leg, then
 *   sell the next straddle at the same close;
 * - daily mark-to-market: Black-Scholes with σ = that day's DVOL/100 (no adjustment) and the time left.
 * Everything at bar t uses the close and the DVOL of bar t (a daily DVOL candle stamped with the
 * day's start closes with the bar). No funding (options). Equity cannot go below zero (the account is
 * wiped and stops).
 */
export interface StraddleParams {
  days: number
  volAdj: number
  sellFeeBps: number
  feeCapPct: number
  settleFeeBps: number
}
export const STRADDLE_FIXED: StraddleParams = { days: 30, volAdj: 0.01, sellFeeBps: 3, feeCapPct: 12.5, settleFeeBps: 1.5 }

const YEAR = 365 * 86_400

/** Black-Scholes call and put with r = 0. At or after expiry: intrinsic value. */
export function bsStraddleParts(S: number, K: number, sigma: number, tYears: number): { call: number; put: number } {
  if (!(tYears > 0) || !(sigma > 0)) return { call: Math.max(0, S - K), put: Math.max(0, K - S) }
  const v = sigma * Math.sqrt(tYears)
  const d1 = (Math.log(S / K) + (v * v) / 2) / v
  const d2 = d1 - v
  return { call: S * normCdf(d1) - K * normCdf(d2), put: K * normCdf(-d2) - S * normCdf(-d1) }
}

export interface StraddleStats {
  /** Settled 30-day cycles. */
  cycles: number
  winRate: number
  /** Worst settled cycle, as a fraction of equity at its start. */
  worstCycle: number
  /** Average premium received per cycle, as a fraction of notional. */
  avgPremium: number
}

export function runStraddleBacktest(
  all: Candle[],
  dvol: DvolPoint[] | undefined,
  p: StraddleParams,
  initialCapital: number,
  startIndex = 0,
  costFree = false,
): BacktestResult & { straddle: StraddleStats } {
  const c = all.slice(startIndex)
  const dv = new Map((dvol ?? []).map((x) => [x.time, x.close / 100]))
  const sellFee = costFree ? 0 : p.sellFeeBps / 10_000
  const settleFee = costFree ? 0 : p.settleFeeBps / 10_000
  const life = p.days * 86_400
  let cash = initialCapital
  let lastSigma = NaN
  let wiped = false
  let pos: { start: number; expiry: number; K: number; u: number; eq: number; premium: number } | null = null
  const equity: EquityPoint[] = []
  const trades: Trade[] = []
  const premiums: number[] = []
  let barsInMarket = 0

  const value = (i: number, sigma: number) => {
    const q = pos!
    const { call, put } = bsStraddleParts(c[i].close, q.K, sigma, (q.expiry - c[i].time) / YEAR)
    return q.u * (call + put)
  }
  const book = (i: number, eqAfter: number, reason: Trade['exitReason']) => {
    const q = pos!
    trades.push({
      side: -1,
      entryTime: c[q.start].time,
      entryPrice: q.K,
      exitTime: c[i].time,
      exitPrice: c[i].close,
      pnl: eqAfter - q.eq,
      returnPct: q.eq > 0 ? eqAfter / q.eq - 1 : -1,
      bars: i - q.start + 1,
      exitReason: reason,
    })
    pos = null
  }

  for (let i = 0; i < c.length; i++) {
    const S = c[i].close
    const sigmaToday = dv.get(c[i].time)
    if (sigmaToday !== undefined) lastSigma = sigmaToday
    // 1) settlement at the close of day 30
    if (pos && c[i].time >= pos.expiry) {
      const q = pos
      cash -= q.u * Math.abs(S - q.K) + 2 * settleFee * q.u * S
      if (cash <= 0) {
        cash = 0
        wiped = true
        book(i, 0, 'liquidation')
      } else book(i, cash, 'signal')
    }
    // 2) sell the next straddle (needs today's DVOL)
    if (!pos && !wiped && sigmaToday !== undefined) {
      const sigma = sigmaToday - p.volAdj
      const { call, put } = bsStraddleParts(S, S, sigma, p.days / 365)
      const u = cash / S
      const notional = u * S
      const fee = Math.min(sellFee * notional, (p.feeCapPct / 100) * u * call) + Math.min(sellFee * notional, (p.feeCapPct / 100) * u * put)
      const eq = cash
      cash += u * (call + put) - fee
      premiums.push((call + put) / S)
      pos = { start: i, expiry: c[i].time + life, K: S, u, eq, premium: u * (call + put) }
    }
    // 3) mark to market with today's DVOL (the last known one if a day is missing)
    let eqNow = cash
    if (pos) {
      eqNow = cash - value(i, lastSigma)
      barsInMarket++
      if (eqNow <= 0) {
        // the open straddle is worth more than the account: wiped at this close
        cash = 0
        eqNow = 0
        wiped = true
        book(i, 0, 'liquidation')
      }
    }
    equity.push({ time: c[i].time, equity: eqNow, benchmark: c.length ? (initialCapital * S) / c[0].close : initialCapital })
  }
  const last = c.length - 1
  if (pos && last >= 0) book(last, equity[last].equity, 'end')

  const settled = trades.filter((t) => t.exitReason !== 'end')
  return {
    trades,
    equity,
    metrics: computeMetrics(equity, trades, barsInMarket, initialCapital),
    straddle: {
      cycles: settled.length,
      winRate: settled.length ? settled.filter((t) => t.pnl > 0).length / settled.length : 0,
      worstCycle: settled.length ? Math.min(...settled.map((t) => t.returnPct)) : 0,
      avgPremium: premiums.length ? premiums.reduce((a, b) => a + b, 0) / premiums.length : 0,
    },
  }
}
