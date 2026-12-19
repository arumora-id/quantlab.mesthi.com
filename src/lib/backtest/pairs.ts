import { engleGrangerP, halfLife, ols2 } from './cointegration'
import { fundingByBar, fundingFlow, type FundingEvent } from './funding'
import { computeMetrics } from './metrics'
import { baseSeconds } from './timeframe'
import type { BacktestResult, Candle, EquityPoint, Trade } from './types'

/**
 * Cointegration pairs trading — after Gatev, Goetzmann & Rouwenhorst (2006) and Fil & Kristoufek (2020).
 * Fixed rules, decided at a close and filled at the next open:
 * - on the last L bars: OLS log A = α + β·log B, spread e, z = (e_t − mean e) / std e (population std);
 * - enter only if the Engle-Granger p-value < 0.05 and the OU half-life (Δe on e_(t−1)) is within
 *   [1, HL_MAX] bars; z <= −2: long A / short B; z >= +2: short A / long B;
 * - notional weights A = 1/(1+|β|), B = |β|/(1+|β|) of equity (1x gross); α, β, mean, std and the
 *   half-life are frozen at entry;
 * - exit when the frozen z crosses 0, when |z| >= 4, or after min(ceil(2·half-life), MAX_HOLD) bars;
 * - 5 bps fee + 2 bps slippage per leg per side; funding on both legs while open.
 */
export interface PairsParams {
  lookback: number
  hlMax: number
  maxHold: number
}
export const PAIRS_1D: PairsParams = { lookback: 90, hlMax: 30, maxHold: 30 }
export const PAIRS_1H: PairsParams = { lookback: 720, hlMax: 72, maxHold: 168 }
export const PAIRS_RULES = { entryZ: 2, stopZ: 4, pMax: 0.05, hlMin: 1, feeBps: 5, slippageBps: 2 } as const

/** Parameters for the loaded timeframe (daily or hourly), or null on any other timeframe. */
export function pairsParamsFor(candles: Candle[], daily: PairsParams = PAIRS_1D, hourly: PairsParams = PAIRS_1H): PairsParams | null {
  if (candles.length < 2) return null
  const s = baseSeconds(candles)
  return s === 86_400 ? daily : s === 3_600 ? hourly : null
}

export interface PairLeg {
  candles: Candle[]
  funding?: FundingEvent[]
  /** Symbol of the leg, so a run can check it is the coin B its setup asks for. */
  symbol?: string
}

interface Frozen {
  side: 1 | -1
  alpha: number
  beta: number
  mean: number
  std: number
  halfLife: number
  maxHold: number
}

export type PairExit = 'zero' | 'stop' | 'time'

/** One decision: enter at the next open (with the frozen fit) or exit at the next open. */
export interface PairDecision {
  index: number
  kind: 'enter' | 'exit'
  frozen?: Frozen
  reason?: PairExit
  z: number
}

export interface PairsStats {
  trades: number
  exits: Record<PairExit | 'end', number>
  avgHold: number
  /** Bars where both legs had data and the pair could be evaluated. */
  evaluated: number
}

function align(a: Candle[], b: Candle[]) {
  const byTime = new Map(b.map((x, i) => [x.time, i]))
  return a.map((x) => byTime.get(x.time) ?? -1)
}

/**
 * Walks the bars once and returns every decision. A decision at bar t reads only bars <= t, and
 * whether a position is open depends only on earlier decisions, so later data cannot change it.
 */
/** `startIndex`: the tested window starts flat there (earlier bars still feed the lookback). */
export function pairsDecisions(A: Candle[], B: Candle[], p: PairsParams, startIndex = 0): PairDecision[] {
  const bIdx = align(A, B)
  const la = A.map((x) => Math.log(x.close))
  const lb = bIdx.map((j) => (j >= 0 ? Math.log(B[j].close) : NaN))
  const out: PairDecision[] = []
  let pos: (Frozen & { entry: number }) | null = null
  let pendingEntry = false
  const L = p.lookback
  for (let t = startIndex; t < A.length; t++) {
    if (pendingEntry && pos) {
      pos.entry = t // filled at this bar's open
      pendingEntry = false
    }
    if (Number.isNaN(lb[t])) continue
    if (pos) {
      const z = (la[t] - pos.alpha - pos.beta * lb[t] - pos.mean) / pos.std
      const held = t - pos.entry + 1
      const crossed = pos.side === 1 ? z >= 0 : z <= 0
      const reason: PairExit | null = crossed ? 'zero' : Math.abs(z) >= PAIRS_RULES.stopZ ? 'stop' : held >= pos.maxHold ? 'time' : null
      if (reason) {
        out.push({ index: t, kind: 'exit', reason, z })
        pos = null
      }
      continue
    }
    if (t < L - 1 || t + 1 >= A.length) continue
    const ya = la.slice(t - L + 1, t + 1)
    const yb = lb.slice(t - L + 1, t + 1)
    if (yb.some(Number.isNaN)) continue
    const fit = ols2(ya, yb)
    let mean = 0
    for (const v of fit.resid) mean += v
    mean /= L
    let v2 = 0
    for (const v of fit.resid) v2 += (v - mean) ** 2
    const std = Math.sqrt(v2 / L)
    if (!(std > 0)) continue
    const z = (fit.resid[L - 1] - mean) / std
    if (Math.abs(z) < PAIRS_RULES.entryZ) continue
    const hl = halfLife(fit.resid)
    if (!(hl >= PAIRS_RULES.hlMin && hl <= p.hlMax)) continue
    if (!(engleGrangerP(ya, yb, fit) < PAIRS_RULES.pMax)) continue
    const frozen: Frozen = {
      side: z <= -PAIRS_RULES.entryZ ? 1 : -1,
      alpha: fit.alpha,
      beta: fit.beta,
      mean,
      std,
      halfLife: hl,
      maxHold: Math.min(Math.ceil(2 * hl), p.maxHold),
    }
    out.push({ index: t, kind: 'enter', frozen, z })
    pos = { ...frozen, entry: t + 1 }
    pendingEntry = true
  }
  return out
}

/** Simulates the decisions: both legs traded at the next open, marked at every close. */
export function runPairsBacktest(
  A: Candle[],
  legB: PairLeg | undefined,
  fundingA: FundingEvent[] | undefined,
  p: PairsParams | null,
  initialCapital: number,
  startIndex = 0,
  costFree = false,
): BacktestResult & { pairs: PairsStats } {
  const B = legB?.candles ?? []
  const decisions = p && B.length ? pairsDecisions(A, B, p, startIndex) : []
  const bIdx = align(A, B)
  const fee = costFree ? 0 : PAIRS_RULES.feeBps / 10_000
  const slip = costFree ? 0 : PAIRS_RULES.slippageBps / 10_000
  const fA = costFree ? new Map<number, FundingEvent[]>() : fundingByBar(A, fundingA)
  const fB = costFree ? new Map<number, FundingEvent[]>() : fundingByBar(B, legB?.funding)
  const byIndex = new Map(decisions.map((d) => [d.index, d]))
  const exits: PairsStats['exits'] = { zero: 0, stop: 0, time: 0, end: 0 }

  let cash = initialCapital
  let uA = 0
  let uB = 0
  let lastB = NaN
  let pending: PairDecision | null = null
  let open: { index: number; side: 1 | -1; priceA: number; eq: number; funding: number } | null = null
  let wiped = false
  let barsInMarket = 0
  let evaluated = 0
  const trades: Trade[] = []
  const equity: EquityPoint[] = []
  const holds: number[] = []
  const first = A[startIndex]?.close ?? 1

  const trade = (units: number, px: number) => {
    const fill = px * (1 + Math.sign(units) * slip)
    cash -= units * fill + Math.abs(units) * fill * fee
    return fill
  }
  const closeAll = (i: number, oa: number, ob: number, reason: Trade['exitReason'], key: PairExit | 'end', market: boolean) => {
    const q = open!
    const exitA = market ? trade(-uA, oa) : oa
    if (market) trade(-uB, ob)
    else cash += uA * oa + uB * ob
    uA = 0
    uB = 0
    trades.push({
      side: q.side,
      entryTime: A[q.index].time,
      entryPrice: q.priceA,
      exitTime: A[i].time,
      exitPrice: exitA,
      pnl: cash - q.eq,
      returnPct: q.eq > 0 ? cash / q.eq - 1 : -1,
      bars: i - q.index + 1,
      exitReason: reason,
      funding: q.funding,
    })
    exits[key]++
    holds.push(i - q.index + (market ? 0 : 1))
    open = null
  }

  for (let i = startIndex; i < A.length; i++) {
    const a = A[i]
    const j = bIdx[i]
    const ob = j >= 0 ? B[j].open : lastB
    if (pending && !wiped) {
      const d: PairDecision = pending
      pending = null
      if (d.kind === 'exit' && open) closeAll(i, a.open, ob, d.reason === 'zero' ? 'target' : d.reason === 'stop' ? 'stop' : 'time', d.reason!, true)
      else if (d.kind === 'enter' && !open && Number.isFinite(ob) && cash > 0) {
        const f = d.frozen!
        const wA = 1 / (1 + Math.abs(f.beta))
        const wB = Math.abs(f.beta) / (1 + Math.abs(f.beta))
        const eq = cash
        const targetA = (f.side * wA * eq) / a.open
        const targetB = (-f.side * wB * eq) / ob
        const priceA = trade(targetA, a.open)
        trade(targetB, ob)
        uA = targetA
        uB = targetB
        open = { index: i, side: f.side, priceA, eq, funding: 0 }
      }
    }
    if (open) {
      for (const ev of fA.get(i) ?? []) {
        const flow = fundingFlow(uA, ev, a.open)
        cash += flow
        open.funding += flow
      }
      if (j >= 0)
        for (const ev of fB.get(j) ?? []) {
          const flow = fundingFlow(uB, ev, ob)
          cash += flow
          open.funding += flow
        }
      barsInMarket++
    }
    if (j >= 0) {
      lastB = B[j].close
      evaluated++
    }
    let eq = cash + uA * a.close + uB * (Number.isFinite(lastB) ? lastB : 0)
    if (open && eq <= 0 && !wiped) {
      closeAll(i, a.close, lastB, 'liquidation', 'stop', false)
      cash = 0
      eq = 0
      wiped = true
    }
    equity.push({ time: a.time, equity: eq, benchmark: (initialCapital * a.close) / first })
    const d = byIndex.get(i)
    if (d && !wiped && (d.kind === 'enter' ? !open : !!open)) pending = d
  }
  const last = A.length - 1
  if (open && last >= startIndex) {
    closeAll(last, A[last].close, lastB, 'end', 'end', false)
    equity[equity.length - 1].equity = cash
  }
  return {
    trades,
    equity,
    metrics: computeMetrics(equity, trades, barsInMarket, initialCapital),
    pairs: {
      trades: trades.length,
      exits,
      avgHold: holds.length ? holds.reduce((s, h) => s + h, 0) / holds.length : 0,
      evaluated,
    },
  }
}
