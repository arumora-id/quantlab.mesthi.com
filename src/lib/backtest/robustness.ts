import type { EquityPoint, Metrics } from './types'

/**
 * Deterministic robustness screen for a backtest. It does not predict profit: it checks whether a
 * historical result is more than noise, overfitting or a cost artefact. Every number comes from the
 * inputs; nothing here calls a model.
 */

export interface CoinSpread {
  total: number
  profitable: number
  medianReturn: number
  medianSharpe: number
  worstDrawdown: number
}

export interface RobustnessInput {
  /** Net return of every trade (fractions). */
  tradeReturns: number[]
  /** Strategy equity with the buy & hold benchmark on the same bars. */
  equity: EquityPoint[]
  metrics: Metrics
  /** Same run with fee, slippage and funding set to zero. */
  gross: Metrics | null
  /** In-sample (before the OOS split) and out-of-sample metrics. */
  is: Metrics | null
  oos: Metrics | null
  /** How many setups were tried before picking this one (for the deflated Sharpe ratio). */
  trials: number
  /** Annualised Sharpe ratios of the other tried setups, when known (their spread sets the deflation). */
  trialSharpes?: number[]
  /** Results on other coins (multi-coin mode). */
  coins?: CoinSpread | null
  /** The setup is built for another timeframe. */
  intervalMismatch?: { needs: string; have: string } | null
}

export type FlagCode =
  | 'noTrades'
  | 'tfMismatch'
  | 'veryFewTrades'
  | 'fewTrades'
  | 'oosCollapse'
  | 'oosWeak'
  | 'oneCoin'
  | 'fewCoins'
  | 'notMultiTested'
  | 'ciIncludesZero'
  | 'dsrLow'
  | 'costsEat'
  | 'costsHeavy'
  | 'fundingHeavy'
  | 'belowVolMatchedBH'
  | 'deepDrawdown'
  | 'liquidated'
  | 'survivorship'

export type Severity = 'critical' | 'warn' | 'info'

export interface Flag {
  code: FlagCode
  severity: Severity
}

export type CheckKey = 'trades' | 'isOos' | 'coins' | 'dsr' | 'bootstrap' | 'costs' | 'benchmark'

export interface Check {
  key: CheckKey
  /** 0..1, or null when the check could not run (its weight is then left out). */
  score: number | null
  weight: number
}

export type RobustVerdict = 'untestable' | 'fragile' | 'weak' | 'promising' | 'robust'

export interface RobustnessStats {
  trades: number
  /** 90% bootstrap interval of the mean trade return; null below 5 trades. */
  ciLow: number | null
  ciHigh: number | null
  meanTrade: number
  /** Probability that the true Sharpe exceeds what the best of `trials` random setups would show. */
  dsr: number | null
  trials: number
  isSharpe: number | null
  oosSharpe: number | null
  netReturn: number
  grossReturn: number | null
  /** Share of the gross log-growth lost to fee, slippage and funding (0..1+, null when no gross edge). */
  costDrag: number | null
  /** Net funding as a fraction of starting capital (negative = paid). */
  fundingShare: number
  /** Buy & hold scaled to the strategy's volatility, compounded over the same bars. */
  volMatchedBH: number | null
  coins: CoinSpread | null
}

export interface RobustnessReport {
  score: number
  verdict: RobustVerdict
  checks: Check[]
  flags: Flag[]
  stats: RobustnessStats
}

const WEIGHTS: Record<CheckKey, number> = {
  trades: 15,
  isOos: 20,
  coins: 20,
  dsr: 15,
  bootstrap: 10,
  costs: 10,
  benchmark: 10,
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0)

export function analyzeRobustness(inp: RobustnessInput): RobustnessReport {
  const m = inp.metrics
  const flags: Flag[] = []
  const flag = (code: FlagCode, severity: Severity) => flags.push({ code, severity })
  const n = inp.tradeReturns.length
  const capital = m.finalEquity / (1 + m.totalReturn) || 1

  // --- per-bar returns ---------------------------------------------------------------
  const rs: number[] = []
  const rb: number[] = []
  for (let i = 1; i < inp.equity.length; i++) {
    const a = inp.equity[i - 1]
    const b = inp.equity[i]
    rs.push(a.equity > 0 ? b.equity / a.equity - 1 : 0)
    rb.push(a.benchmark > 0 ? b.benchmark / a.benchmark - 1 : 0)
  }
  const years = inp.equity.length > 1 ? (inp.equity[inp.equity.length - 1].time - inp.equity[0].time) / (365.25 * 86_400) : 0
  const periodsPerYear = years > 0 ? rs.length / years : 365

  // --- 1. trade count ------------------------------------------------------------------
  const tradesScore = n < 10 ? (n / 10) * 0.2 : n < 30 ? 0.2 + ((n - 10) / 20) * 0.4 : n < 100 ? 0.6 + ((n - 30) / 70) * 0.4 : 1
  if (n === 0) {
    flag('noTrades', 'critical')
    if (inp.intervalMismatch) flag('tfMismatch', 'critical')
  } else if (n < 10) flag('veryFewTrades', 'critical')
  else if (n < 30) flag('fewTrades', 'warn')
  if (n > 0 && inp.intervalMismatch) flag('tfMismatch', 'warn')

  // --- 2. in-sample vs out-of-sample ---------------------------------------------------
  let isOosScore: number | null = null
  const isS = inp.is?.sharpe ?? null
  const oosS = inp.oos?.sharpe ?? null
  if (inp.is && inp.oos && isS !== null && oosS !== null) {
    if (inp.oos.trades === 0 && inp.is.trades === 0) isOosScore = null
    else if (isS > 0) {
      isOosScore = inp.oos.totalReturn <= 0 ? 0 : clamp01(oosS / isS)
      if (isS > 0.3 && (oosS <= 0 || inp.oos.totalReturn <= 0)) flag('oosCollapse', 'critical')
      else if (oosS < 0.5 * isS) flag('oosWeak', 'warn')
    } else isOosScore = inp.oos.totalReturn > 0 ? 0.3 : 0
  }

  // --- 3. other coins ------------------------------------------------------------------
  let coinsScore: number | null = null
  const coins = inp.coins ?? null
  if (coins && coins.total >= 3) {
    const frac = coins.profitable / coins.total
    coinsScore = clamp01((frac - 0.3) / 0.5) * (coins.medianReturn > 0 ? 1 : 0.5)
    if (coins.profitable <= 1) flag('oneCoin', 'critical')
    else if (frac < 0.5) flag('fewCoins', 'warn')
  } else flag('notMultiTested', 'info')

  // --- 4. deflated Sharpe ratio (Bailey & López de Prado 2014) --------------------------
  const dsr = deflatedSharpe(rs, Math.max(1, inp.trials), inp.trialSharpes, periodsPerYear)
  const dsrScore = dsr === null ? null : clamp01((dsr - 0.5) / 0.45)
  if (dsr !== null && n > 0 && dsr < 0.9) flag('dsrLow', 'warn')

  // --- 5. bootstrap CI of the mean trade -------------------------------------------------
  const logR = inp.tradeReturns.map((r) => Math.log(Math.max(1e-9, 1 + r)))
  const meanLog = logR.length ? logR.reduce((a, b) => a + b, 0) / logR.length : 0
  const ci = bootstrapMeanCI(logR, 2000, 0.9)
  const bootScore = n === 0 ? 0 : ci === null ? (meanLog > 0 ? 0.3 : 0) : ci[0] > 0 ? 1 : meanLog > 0 ? 0.4 : 0
  if (ci && ci[0] <= 0) flag('ciIncludesZero', 'warn')

  // --- 6. costs (fee + slippage + funding) ----------------------------------------------
  let costsScore: number | null = null
  let costDrag: number | null = null
  const g = inp.gross?.totalReturn ?? null
  if (g !== null && n > 0) {
    if (g <= 0) costsScore = 0
    else {
      const gl = Math.log(1 + g)
      const nl = Math.log(Math.max(1e-9, 1 + m.totalReturn))
      costDrag = (gl - nl) / gl
      costsScore = clamp01(1 - costDrag)
      if (m.totalReturn <= 0) flag('costsEat', 'critical')
      else if (costDrag > 0.5) flag('costsHeavy', 'warn')
    }
  }
  const fundingShare = m.fundingNet / capital
  if (m.fundingNet < 0 && g !== null && g > 0 && -fundingShare > 0.3 * g) flag('fundingHeavy', 'warn')

  // --- 7. buy & hold at the same volatility ----------------------------------------------
  const sdS = stdev(rs)
  const sdB = stdev(rb)
  let volMatchedBH: number | null = null
  let benchScore: number | null = null
  if (sdB > 0 && n > 0) {
    const k = sdS / sdB
    volMatchedBH = rb.reduce((acc, r) => acc * Math.max(0, 1 + k * r), 1) - 1
    benchScore = m.totalReturn >= volMatchedBH ? 1 : m.totalReturn > 0 ? 0.4 : 0
    if (m.totalReturn < volMatchedBH) flag('belowVolMatchedBH', 'warn')
  }

  if (m.maxDrawdown > 0.5) flag('deepDrawdown', 'warn')
  if (inp.tradeReturns.some((r) => r <= -0.999)) flag('liquidated', 'critical')

  const checks: Check[] = [
    { key: 'trades', score: tradesScore, weight: WEIGHTS.trades },
    { key: 'isOos', score: isOosScore, weight: WEIGHTS.isOos },
    { key: 'coins', score: coinsScore, weight: WEIGHTS.coins },
    { key: 'dsr', score: dsrScore, weight: WEIGHTS.dsr },
    { key: 'bootstrap', score: bootScore, weight: WEIGHTS.bootstrap },
    { key: 'costs', score: costsScore, weight: WEIGHTS.costs },
    { key: 'benchmark', score: benchScore, weight: WEIGHTS.benchmark },
  ]
  const used = checks.filter((c) => c.score !== null)
  const wsum = used.reduce((a, c) => a + c.weight, 0)
  const score = n === 0 || !wsum ? 0 : Math.round((100 * used.reduce((a, c) => a + c.weight * c.score!, 0)) / wsum)

  const critical = flags.some((f) => f.severity === 'critical')
  let verdict: RobustVerdict
  if (n === 0) verdict = 'untestable'
  else if (score >= 75 && !critical && coinsScore !== null) verdict = 'robust'
  else if (score >= 55 && !critical) verdict = 'promising'
  else if (score >= 35 && !(critical && score < 50)) verdict = 'weak'
  else verdict = 'fragile'

  return {
    score,
    verdict,
    checks,
    flags,
    stats: {
      trades: n,
      ciLow: ci ? Math.exp(ci[0]) - 1 : null,
      ciHigh: ci ? Math.exp(ci[1]) - 1 : null,
      meanTrade: Math.exp(meanLog) - 1,
      dsr,
      trials: Math.max(1, inp.trials),
      isSharpe: isS,
      oosSharpe: oosS,
      netReturn: m.totalReturn,
      grossReturn: g,
      costDrag,
      fundingShare,
      volMatchedBH,
      coins,
    },
  }
}

// --- statistics ------------------------------------------------------------------------

function mean(x: number[]) {
  return x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0
}

export function stdev(x: number[]) {
  if (x.length < 2) return 0
  const mu = mean(x)
  return Math.sqrt(x.reduce((a, v) => a + (v - mu) ** 2, 0) / (x.length - 1))
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 on erf, |error| < 1.5e-7). */
export function normCdf(z: number) {
  const t = 1 / (1 + (0.3275911 * Math.abs(z)) / Math.SQRT2)
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(z * z) / 2)
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y)
}

/** Inverse standard normal CDF (Acklam's rational approximation). */
export function normInv(p: number): number {
  if (p <= 0) return -Infinity
  if (p >= 1) return Infinity
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239]
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572]
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416]
  const lo = 0.02425
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  if (p > 1 - lo) return -normInv(1 - p)
  const q = p - 0.5
  const r = q * q
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
}

const EULER = 0.5772156649

/**
 * Deflated Sharpe ratio: P(true SR > SR0), where SR0 is the expected maximum Sharpe of `trials`
 * unskilled setups, corrected for the length, skew and fat tails of the return series.
 * Per-period Sharpe ratios throughout; `trialSharpes` are annualised and converted.
 */
export function deflatedSharpe(returns: number[], trials: number, trialSharpes: number[] | undefined, periodsPerYear: number): number | null {
  const T = returns.length
  if (T < 10) return null
  const sd = stdev(returns)
  if (!(sd > 0)) return null
  const mu = mean(returns)
  const sr = mu / sd
  let m3 = 0
  let m4 = 0
  for (const r of returns) {
    const z = (r - mu) / sd
    m3 += z ** 3
    m4 += z ** 4
  }
  const skew = m3 / T
  const kurt = m4 / T
  let sr0 = 0
  if (trials > 1) {
    const per = (trialSharpes ?? []).filter(Number.isFinite).map((s) => s / Math.sqrt(periodsPerYear))
    const v = per.length >= 3 ? stdev(per) ** 2 : (1 + 0.5 * sr * sr) / (T - 1)
    sr0 = Math.sqrt(v) * ((1 - EULER) * normInv(1 - 1 / trials) + EULER * normInv(1 - 1 / (trials * Math.E)))
  }
  const denom = 1 - skew * sr + ((kurt - 1) / 4) * sr * sr
  if (!(denom > 0)) return null
  return normCdf(((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(denom))
}

/** Seeded PRNG so the same backtest always shows the same interval. */
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Percentile bootstrap interval of the mean; null below 5 observations. */
export function bootstrapMeanCI(x: number[], resamples: number, level: number, seed = 42): [number, number] | null {
  const n = x.length
  if (n < 5) return null
  const rnd = mulberry32(seed)
  const means = new Float64Array(resamples)
  for (let k = 0; k < resamples; k++) {
    let s = 0
    for (let j = 0; j < n; j++) s += x[Math.floor(rnd() * n)]
    means[k] = s / n
  }
  means.sort()
  const lo = means[Math.floor(((1 - level) / 2) * resamples)]
  const hi = means[Math.min(resamples - 1, Math.floor((1 - (1 - level) / 2) * resamples))]
  return [lo, hi]
}

export function median(x: number[]) {
  if (!x.length) return NaN
  const s = [...x].sort((a, b) => a - b)
  const h = Math.floor(s.length / 2)
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2
}
