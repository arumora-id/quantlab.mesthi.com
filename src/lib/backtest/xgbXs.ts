import { binMatrix, predictMargin, trainGbdt, XGB_FIXED, type GbdtModel, type GbdtParams } from './gbdt'
import { rsi } from './indicators'
import { computeMetrics } from './metrics'
import { sliceMetrics } from './multi'
import { analyzeRobustness, median, type RobustnessReport } from './robustness'
import type { BacktestConfig, EquityPoint, Metrics } from './types'
import { simulate, timeline, type Timeline, type XsCoin } from './xsMomentum'

/**
 * Cross-sectional XGBoost — after Jaquart, Köpke & Weinhardt (2022). Fixed rules on daily bars:
 * - a coin joins once it has 60 bars of history (bar index >= 60);
 * - features at close t, each turned into a cross-sectional percentile for that day (average rank / n):
 *   log returns over 1, 2, 3, 5, 10, 20, 40, 60 bars; sample std of the last 20 daily log returns;
 *   RSI(14); log(mean volume 5 bars / 20 bars); last funding print and mean of the prints of the last
 *   7 bars (both known at the close);
 * - label of day t: 1 when the open(t+1) → open(t+2) return is above that day's cross-sectional median;
 * - walk-forward: train only on days s <= t − 2 (their labels are known at the open of t), retrain
 *   every 30 days, first model after 365 days, expanding window;
 * - each day: long the top 10% by predicted score (long-only: 1/m each; long-short: +0.5/m and −0.5/m
 *   on the bottom 10%), held from the open of t+1 to the open of t+2, re-decided daily;
 * - 7 bps × |weight change| per side, funding on the weights held. Benchmark: equal weight Top 50,
 *   reset daily with the same costs.
 */
export const XGBXS_FIXED = {
  minBars: 60,
  returnLags: [1, 2, 3, 5, 10, 20, 40, 60],
  volWindow: 20,
  rsiPeriod: 14,
  fundingBars: 7,
  firstModelDays: 365,
  retrainEvery: 30,
  labelGap: 2,
  fraction: 0.1,
  costBps: 7,
} as const

export const FEATURE_NAMES = ['r1', 'r2', 'r3', 'r5', 'r10', 'r20', 'r40', 'r60', 'vol20', 'rsi14', 'volRatio', 'fundLast', 'fund7'] as const
const NF = FEATURE_NAMES.length
const DAY = 86_400

/** Raw features for every coin and timeline day (NaN where unavailable): out[k][t*NF + f]. */
export function rawFeatures(coins: XsCoin[], tl: Timeline): Float64Array[] {
  const T = tl.times.length
  return coins.map((c) => {
    const out = new Float64Array(T * NF).fill(NaN)
    const n = c.candles.length
    const close = c.candles.map((x) => x.close)
    const lr = close.map((v, i) => (i === 0 ? NaN : Math.log(v / close[i - 1])))
    const r14 = rsi(close, XGBXS_FIXED.rsiPeriod)
    const ev = [...(c.funding ?? [])].sort((a, b) => a.time - b.time)
    let j = 0
    let lastPrint = NaN
    const window: { time: number; rate: number }[] = []
    for (let i = 0; i < n; i++) {
      const t = c.candles[i].time
      const closeTime = t + DAY
      while (j < ev.length && ev[j].time < closeTime) {
        lastPrint = ev[j].rate
        window.push(ev[j])
        j++
      }
      while (window.length && window[0].time < closeTime - XGBXS_FIXED.fundingBars * DAY) window.shift()
      if (i < XGBXS_FIXED.minBars) continue
      const ti = timeIndex(tl, t)
      if (ti < 0) continue
      const o = ti * NF
      XGBXS_FIXED.returnLags.forEach((lag, f) => (out[o + f] = Math.log(close[i] / close[i - lag])))
      let mu = 0
      for (let q = i - XGBXS_FIXED.volWindow + 1; q <= i; q++) mu += lr[q]
      mu /= XGBXS_FIXED.volWindow
      let v = 0
      for (let q = i - XGBXS_FIXED.volWindow + 1; q <= i; q++) v += (lr[q] - mu) ** 2
      out[o + 8] = Math.sqrt(v / (XGBXS_FIXED.volWindow - 1))
      out[o + 9] = r14[i]
      let v5 = 0
      let v20 = 0
      for (let q = i - 19; q <= i; q++) {
        v20 += c.candles[q].volume
        if (q > i - 5) v5 += c.candles[q].volume
      }
      out[o + 10] = v20 > 0 && v5 > 0 ? Math.log(v5 / 5 / (v20 / 20)) : NaN
      out[o + 11] = lastPrint
      out[o + 12] = window.length ? window.reduce((s, e) => s + e.rate, 0) / window.length : NaN
    }
    return out
  })
}

let timeIndexCache: { tl: Timeline; map: Map<number, number> } | null = null
function timeIndex(tl: Timeline, t: number) {
  if (!timeIndexCache || timeIndexCache.tl !== tl) timeIndexCache = { tl, map: new Map(tl.times.map((x, i) => [x, i])) }
  return timeIndexCache.map.get(t) ?? -1
}

/** Cross-sectional percentile (average rank / n) of each feature per day; NaN stays NaN. */
export function percentileFeatures(raw: Float64Array[], T: number): Float64Array[] {
  const out = raw.map((r) => new Float64Array(r.length).fill(NaN))
  for (let t = 0; t < T; t++)
    for (let f = 0; f < NF; f++) {
      const vals: { k: number; v: number }[] = []
      raw.forEach((r, k) => {
        const v = r[t * NF + f]
        if (!Number.isNaN(v)) vals.push({ k, v })
      })
      vals.sort((a, b) => a.v - b.v)
      for (let i = 0; i < vals.length; ) {
        let j = i
        while (j + 1 < vals.length && vals[j + 1].v === vals[i].v) j++
        const avgRank = (i + j) / 2 + 1
        for (let q = i; q <= j; q++) out[vals[q].k][t * NF + f] = avgRank / vals.length
        i = j + 1
      }
    }
  return out
}

/** Label per coin and day: 1 / 0, or NaN when either open is missing. Uses opens of t+1 and t+2. */
export function labels(coins: XsCoin[], tl: Timeline): Float64Array[] {
  const T = tl.times.length
  const ret = coins.map((c, k) => {
    const out = new Float64Array(T).fill(NaN)
    for (let t = 0; t + 2 < T; t++) {
      const i1 = tl.index[k].get(tl.times[t + 1])
      const i2 = tl.index[k].get(tl.times[t + 2])
      const i0 = tl.index[k].get(tl.times[t])
      if (i0 === undefined || i0 < XGBXS_FIXED.minBars || i1 === undefined || i2 === undefined) continue
      out[t] = c.candles[i2].open / c.candles[i1].open - 1
    }
    return out
  })
  const y = coins.map(() => new Float64Array(T).fill(NaN))
  for (let t = 0; t < T; t++) {
    const vals = ret.map((r) => r[t]).filter((v) => !Number.isNaN(v))
    if (vals.length < 2) continue
    const med = median(vals)
    ret.forEach((r, k) => {
      if (!Number.isNaN(r[t])) y[k][t] = r[t] > med ? 1 : 0
    })
  }
  return y
}

export interface XgbXsRequest {
  coins: XsCoin[]
  config: BacktestConfig
  oosPct: number
  trials: number
  params?: GbdtParams
}

export interface XgbPortfolio {
  equity: EquityPoint[]
  metrics: Metrics
  is: Metrics | null
  oos: Metrics | null
  robustness: RobustnessReport
  latest: { symbol: string; weight: number }[]
}

export interface HalfYear {
  label: string
  longOnly: number
  longShort: number
  benchmark: number
}

export interface XgbXsResult {
  longOnly: XgbPortfolio
  longShort: XgbPortfolio
  benchmark: { equity: EquityPoint[]; metrics: Metrics }
  blocks: HalfYear[]
  models: number
  firstTrade: number | null
  coins: number
  /** Out-of-sample hit rate of the classifier (predicted top half vs label), over every predicted row. */
  accuracy: number | null
}

/**
 * Scores for every day from the walk-forward models: scores[t] = Map(coin → margin), only for days
 * with a model. A model used on day t was trained on labelled days s <= t − 2 only.
 */
export function walkForwardScores(coins: XsCoin[], tl: Timeline, params: GbdtParams = XGB_FIXED, onModel?: (done: number, total: number) => void) {
  const T = tl.times.length
  const X = percentileFeatures(rawFeatures(coins, tl), T)
  const y = labels(coins, tl)
  const scores = new Map<number, Map<number, number>>()
  const first = XGBXS_FIXED.firstModelDays
  const schedule: number[] = []
  for (let t = first; t < T; t += XGBXS_FIXED.retrainEvery) schedule.push(t)
  let model: GbdtModel | null = null
  const rowsOk = (k: number, s: number) => !Number.isNaN(y[k][s]) && X[k].subarray(s * NF, s * NF + NF).some((v) => !Number.isNaN(v))
  schedule.forEach((t0, m) => {
    // training rows: labelled days s <= t0 − 2
    const rows: number[][] = []
    for (let s = 0; s <= t0 - XGBXS_FIXED.labelGap; s++) for (let k = 0; k < coins.length; k++) if (rowsOk(k, s)) rows.push([k, s])
    if (rows.length >= 50) {
      const Xm = new Float64Array(rows.length * NF)
      const ym = new Uint8Array(rows.length)
      rows.forEach(([k, s], i) => {
        Xm.set(X[k].subarray(s * NF, s * NF + NF), i * NF)
        ym[i] = y[k][s]
      })
      model = trainGbdt(binMatrix(Xm, rows.length, NF, params.bins), ym, rows.length, NF, params)
    }
    onModel?.(m + 1, schedule.length)
    if (!model) return
    const end = Math.min(T, (schedule[m + 1] ?? T))
    for (let t = t0; t < end; t++) {
      const ks: number[] = []
      for (let k = 0; k < coins.length; k++) {
        const i = tl.index[k].get(tl.times[t])
        if (i === undefined || i < XGBXS_FIXED.minBars) continue
        if (X[k].subarray(t * NF, t * NF + NF).every((v) => Number.isNaN(v))) continue
        ks.push(k)
      }
      if (!ks.length) continue
      const Xt = new Float64Array(ks.length * NF)
      ks.forEach((k, i) => Xt.set(X[k].subarray(t * NF, t * NF + NF), i * NF))
      const pred = predictMargin(model, binMatrix(Xt, ks.length, NF, params.bins), ks.length)
      scores.set(t, new Map(ks.map((k, i) => [k, pred[i]])))
    }
  })
  return { scores, models: schedule.length, y }
}

/** Daily target weights from the scores (decided at close t, held from the next open). */
export function xgbTargets(coins: XsCoin[], scores: Map<number, Map<number, number>>, variant: 'longOnly' | 'longShort') {
  const out = new Map<number, Map<number, number>>()
  for (const [t, sc] of scores) {
    const ranked = [...sc.entries()].sort((a, b) => b[1] - a[1] || coins[a[0]].symbol.localeCompare(coins[b[0]].symbol))
    const m = Math.round(XGBXS_FIXED.fraction * ranked.length)
    const w = new Map<number, number>()
    if (m >= 1 && (variant === 'longOnly' || 2 * m <= ranked.length)) {
      for (const [k] of ranked.slice(0, m)) w.set(k, variant === 'longOnly' ? 1 / m : 0.5 / m)
      if (variant === 'longShort') for (const [k] of ranked.slice(-m)) w.set(k, -0.5 / m)
    }
    out.set(t, w)
  }
  return out
}

export function computeXgbXs(req: XgbXsRequest, onProgress?: (done: number, total: number) => void): XgbXsResult {
  // a fixed coin order: the training rows (and so the row subsample) must not depend on the order the
  // universe arrived in (e.g. today's volume ranking)
  const r = { ...req, coins: [...req.coins].sort((a, b) => a.symbol.localeCompare(b.symbol)) }
  const tl = timeline(r.coins)
  const T = tl.times.length
  const cap = r.config.initialCapital
  const cfg: BacktestConfig = { ...r.config, feeBps: XGBXS_FIXED.costBps, slippageBps: 0, includeFunding: true }
  const { scores, models, y } = walkForwardScores(r.coins, tl, r.params ?? XGB_FIXED, onProgress)
  const benchTargets = new Map<number, Map<number, number>>()
  for (let t = 0; t < T; t++) {
    const ks = r.coins.map((_, k) => k).filter((k) => tl.index[k].has(tl.times[t]))
    if (ks.length) benchTargets.set(t, new Map(ks.map((k) => [k, 1 / ks.length])))
  }
  const bench = simulate(r.coins, tl, benchTargets, cfg, true, true)
  const benchEq = bench.equity.map((p) => p.equity)
  const split = r.oosPct > 0 ? tl.times[Math.floor(T * (1 - r.oosPct / 100))] ?? null : null

  // classifier hit rate out of sample: top half of scores vs label
  let hits = 0
  let total = 0
  for (const [t, sc] of scores) {
    const vals = [...sc.values()]
    const med = median(vals)
    for (const [k, v] of sc) {
      const lab = y[k][t]
      if (Number.isNaN(lab)) continue
      total++
      if ((v > med ? 1 : 0) === lab) hits++
    }
  }

  const build = (variant: 'longOnly' | 'longShort'): XgbPortfolio => {
    const targets = xgbTargets(r.coins, scores, variant)
    const sim = simulate(r.coins, tl, targets, cfg, true, true)
    const gross = simulate(r.coins, tl, targets, { ...cfg, feeBps: 0 }, false, false)
    const withBench = (eq: EquityPoint[]) => eq.map((p, i) => ({ ...p, benchmark: benchEq[i] }))
    const equity = withBench(sim.equity)
    const metrics = computeMetrics(equity, sim.trades, sim.barsInMarket, cap)
    const grossM = computeMetrics(withBench(gross.equity), gross.trades, gross.barsInMarket, cap)
    const is = split !== null ? sliceMetrics(equity, sim.trades, -Infinity, split, cap) : null
    const oos = split !== null ? sliceMetrics(equity, sim.trades, split, Infinity, cap) : null
    const per = [...sim.contrib.values()]
    const robustness = analyzeRobustness({
      tradeReturns: sim.trades.map((t) => t.returnPct),
      equity,
      metrics,
      gross: grossM,
      is,
      oos,
      trials: r.trials,
      coins: per.length
        ? { total: per.length, profitable: per.filter((x) => x > 0).length, medianReturn: median(per), medianSharpe: metrics.sharpe, worstDrawdown: metrics.maxDrawdown }
        : null,
      intervalMismatch: null,
    })
    robustness.flags.unshift({ code: 'survivorship', severity: 'warn' })
    if (robustness.verdict === 'robust') robustness.verdict = 'promising'
    return {
      equity,
      metrics,
      is,
      oos,
      robustness,
      latest: [...sim.latest.entries()].map(([k, w]) => ({ symbol: r.coins[k].symbol, weight: w })).sort((a, b) => b.weight - a.weight),
    }
  }
  const longOnly = build('longOnly')
  const longShort = build('longShort')
  const benchEquity = bench.equity.map((p) => ({ ...p, benchmark: p.equity }))

  // calendar half-years (Jan–Jun, Jul–Dec), from the first day with a model
  const blocks: HalfYear[] = []
  const firstT = scores.size ? Math.min(...scores.keys()) : -1
  if (firstT >= 0) {
    const key = (t: number) => {
      const d = new Date(tl.times[t] * 1000)
      return `${d.getUTCFullYear()}-H${d.getUTCMonth() < 6 ? 1 : 2}`
    }
    // each block: from the equity at the previous block's last day (or the first model day) to its own last day
    let anchor = firstT
    for (let t = firstT + 1; t < T; t++) {
      const last = t === T - 1 || key(t + 1) !== key(t)
      if (!last) continue
      const ret = (eq: EquityPoint[]) => eq[t].equity / eq[anchor].equity - 1
      blocks.push({ label: key(t), longOnly: ret(longOnly.equity), longShort: ret(longShort.equity), benchmark: ret(benchEquity) })
      anchor = t
    }
  }
  return {
    longOnly,
    longShort,
    benchmark: { equity: benchEquity, metrics: computeMetrics(benchEquity, [], bench.barsInMarket, cap) },
    blocks,
    models,
    firstTrade: firstT >= 0 && firstT + 1 < T ? tl.times[firstT + 1] : null,
    coins: r.coins.length,
    accuracy: total ? hits / total : null,
  }
}
