import { normCdf } from './robustness'

/**
 * Engle-Granger cointegration test, written to reproduce statsmodels' `coint(y0, y1)` defaults
 * (trend "c", autolag "aic"): OLS y0 = α + β·y1, then an ADF test without deterministic terms on the
 * residuals with the lag chosen by AIC (maxlag = ceil(12·(n/100)^¼), all candidate lags fitted on the
 * same sample, ties → fewer lags), the ADF t-statistic re-estimated with the chosen lag on its full
 * sample, and MacKinnon's (1994) approximate p-value for N = 2, constant.
 */

export interface Ols2 {
  alpha: number
  beta: number
  resid: Float64Array
  r2: number
}

/** OLS y = α + β·x. */
export function ols2(y: ArrayLike<number>, x: ArrayLike<number>): Ols2 {
  const n = y.length
  let mx = 0
  let my = 0
  for (let i = 0; i < n; i++) {
    mx += x[i]
    my += y[i]
  }
  mx /= n
  my /= n
  let sxx = 0
  let sxy = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx
    const dy = y[i] - my
    sxx += dx * dx
    sxy += dx * dy
    syy += dy * dy
  }
  const beta = sxx > 0 ? sxy / sxx : 0
  const alpha = my - beta * mx
  const resid = new Float64Array(n)
  let ssr = 0
  for (let i = 0; i < n; i++) {
    resid[i] = y[i] - alpha - beta * x[i]
    ssr += resid[i] * resid[i]
  }
  return { alpha, beta, resid, r2: syy > 0 ? 1 - ssr / syy : 1 }
}

/** In-place Cholesky of a symmetric positive-definite k×k matrix (row-major); returns lower L or null. */
function cholesky(a: Float64Array, k: number): Float64Array | null {
  const L = new Float64Array(k * k)
  for (let i = 0; i < k; i++) {
    for (let j = 0; j <= i; j++) {
      let s = a[i * k + j]
      for (let p = 0; p < j; p++) s -= L[i * k + p] * L[j * k + p]
      if (i === j) {
        if (!(s > 0)) return null
        L[i * k + i] = Math.sqrt(s)
      } else L[i * k + j] = s / L[j * k + j]
    }
  }
  return L
}

/** Rows t = lag … n−2 of the ADF design: [e_t, Δe_(t−1), …, Δe_(t−lag)] and y = Δe_t. */
function design(e: ArrayLike<number>, lag: number, cols: number) {
  const n = e.length
  const rows = n - 1 - lag
  const X = new Float64Array(rows * cols)
  const y = new Float64Array(rows)
  for (let r = 0; r < rows; r++) {
    const t = lag + r
    y[r] = e[t + 1] - e[t]
    X[r * cols] = e[t]
    for (let j = 1; j < cols; j++) X[r * cols + j] = e[t - j + 1] - e[t - j]
  }
  return { X, y, rows }
}

function gram(X: Float64Array, y: Float64Array, rows: number, k: number) {
  const G = new Float64Array(k * k)
  const b = new Float64Array(k)
  let yy = 0
  for (let r = 0; r < rows; r++) {
    const o = r * k
    for (let i = 0; i < k; i++) {
      const xi = X[o + i]
      b[i] += xi * y[r]
      for (let j = 0; j <= i; j++) G[i * k + j] += xi * X[o + j]
    }
    yy += y[r] * y[r]
  }
  for (let i = 0; i < k; i++) for (let j = 0; j < i; j++) G[j * k + i] = G[i * k + j]
  return { G, b, yy }
}

/** ADF t-statistic (no constant, no trend) with the lag picked by AIC; also returns the lag. */
export function adfNoConstAic(e: ArrayLike<number>): { stat: number; lag: number } {
  const n = e.length
  const maxlag = Math.min(Math.ceil(12 * Math.pow(n / 100, 0.25)), Math.floor(n / 2) - 1)
  if (maxlag < 0 || n - 1 - maxlag < 3) return { stat: NaN, lag: 0 }
  // all candidate lags on the same sample: one Cholesky gives every nested regression's SSR
  const k = maxlag + 1
  const d = design(e, maxlag, k)
  const { G, b, yy } = gram(d.X, d.y, d.rows, k)
  const L = cholesky(G, k)
  let bestLag = 0
  let bestAic = Infinity
  if (L) {
    const z = new Float64Array(k)
    let explained = 0
    for (let i = 0; i < k; i++) {
      let s = b[i]
      for (let p = 0; p < i; p++) s -= L[i * k + p] * z[p]
      z[i] = s / L[i * k + i]
      explained += z[i] * z[i]
      const ssr = Math.max(yy - explained, 1e-300)
      const aic = d.rows * (Math.log(2 * Math.PI) + Math.log(ssr / d.rows) + 1) + 2 * (i + 1)
      if (aic < bestAic) {
        bestAic = aic
        bestLag = i
      }
    }
  }
  // re-estimate with the chosen lag on its own (longer) sample
  const kk = bestLag + 1
  const f = design(e, bestLag, kk)
  const g = gram(f.X, f.y, f.rows, kk)
  const Lf = cholesky(g.G, kk)
  if (!Lf || f.rows <= kk) return { stat: NaN, lag: bestLag }
  // coefficients: solve L L' β = b
  const z = new Float64Array(kk)
  for (let i = 0; i < kk; i++) {
    let s = g.b[i]
    for (let p = 0; p < i; p++) s -= Lf[i * kk + p] * z[p]
    z[i] = s / Lf[i * kk + i]
  }
  const beta = new Float64Array(kk)
  for (let i = kk - 1; i >= 0; i--) {
    let s = z[i]
    for (let p = i + 1; p < kk; p++) s -= Lf[p * kk + i] * beta[p]
    beta[i] = s / Lf[i * kk + i]
  }
  let ssr = 0
  for (let r = 0; r < f.rows; r++) {
    let fit = 0
    for (let j = 0; j < kk; j++) fit += f.X[r * kk + j] * beta[j]
    ssr += (f.y[r] - fit) ** 2
  }
  const s2 = ssr / (f.rows - kk)
  // (X'X)^-1 [0,0] = ||L^-1 e_0||²
  const w = new Float64Array(kk)
  let inv00 = 0
  for (let i = 0; i < kk; i++) {
    let s = i === 0 ? 1 : 0
    for (let p = 0; p < i; p++) s -= Lf[i * kk + p] * w[p]
    w[i] = s / Lf[i * kk + i]
    inv00 += w[i] * w[i]
  }
  return { stat: beta[0] / Math.sqrt(s2 * inv00), lag: bestLag }
}

// MacKinnon (1994) coefficients for N = 2, regression "c" (statsmodels adfvalues)
const TAU_MAX = 0.92
const TAU_MIN = -18.86
const TAU_STAR = -2.62
const SMALL_P = [2.92, 1.5012, 0.039796]
const LARGE_P = [2.1945, 0.64695, -0.29198, -0.042377]

/** MacKinnon approximate p-value of an Engle-Granger ADF statistic (two series, constant). */
export function mackinnonP2c(stat: number): number {
  if (stat === -Infinity) return 0
  if (!Number.isFinite(stat)) return NaN
  if (stat > TAU_MAX) return 1
  if (stat < TAU_MIN) return 0
  const c = stat <= TAU_STAR ? SMALL_P : LARGE_P
  let v = 0
  for (let i = c.length - 1; i >= 0; i--) v = v * stat + c[i]
  return normCdf(v)
}

const SQRT_EPS = Math.sqrt(2.220446049250313e-16)

/** Engle-Granger p-value for y0 on y1 (statsmodels `coint(y0, y1)` defaults). */
export function engleGrangerP(y0: ArrayLike<number>, y1: ArrayLike<number>, fit: Ols2 = ols2(y0, y1)): number {
  // statsmodels: (almost) perfectly collinear series get a test statistic of −∞
  if (!(fit.r2 < 1 - 100 * SQRT_EPS)) return 0
  return mackinnonP2c(adfNoConstAic(fit.resid).stat)
}

/** Ornstein-Uhlenbeck half-life from Δe_t = c + λ·e_(t−1): −ln 2 / λ (∞ when λ >= 0). */
export function halfLife(e: ArrayLike<number>): number {
  const n = e.length
  if (n < 3) return Infinity
  const lagged = new Float64Array(n - 1)
  const diff = new Float64Array(n - 1)
  for (let t = 1; t < n; t++) {
    lagged[t - 1] = e[t - 1]
    diff[t - 1] = e[t] - e[t - 1]
  }
  const { beta } = ols2(diff, lagged)
  return beta < 0 ? -Math.LN2 / beta : Infinity
}
