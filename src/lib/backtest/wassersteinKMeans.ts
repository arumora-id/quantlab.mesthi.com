import type { Candle } from './types'

/**
 * Wasserstein k-means market regimes — after Horvath, Issa & Muguruza (2021), "Clustering market
 * regimes using the Wasserstein distance". QuantLab's fixed specification (no parameter search):
 *
 * 1. r_t = ln(close_t / close_(t-1)) from closed bars (r_0 is undefined).
 * 2. Windows of h1 = 35 returns, sliding by h1 - h2 = 7 bars (h2 = 28 overlap); window j ends at bar
 *    35 + 7j and holds the returns of bars end-34 … end. k = 2 clusters, p = 1.
 * 3. W1 between two windows of equal length = mean |a_(i) - b_(i)| of their sorted values. The p = 1
 *    Wasserstein barycenter of a cluster = per-order-statistic median of its sorted windows
 *    (even count: mean of the two middle values).
 * 4. Refit when a new window has closed (every 7 bars), on every window ending at or before the
 *    current bar (expanding). No signal before 365 bars of history (bar index 364).
 * 5. k-means++ seeding with a PRNG seeded 0 at every refit (first centre uniform, then ∝ D², D = W1);
 *    Lloyd iterations: nearest centroid (ties → lower index), barycenter update (an empty cluster keeps
 *    its centroid), at most 100 iterations, stop when the summed W1 shift of the centroids < 1e-8.
 * 6. The calm cluster is the centroid whose values have the smaller standard deviation.
 * 7. At every close from bar 364: the last 35 returns go to the nearest centroid (W1); weight 1 (long)
 *    when calm, 0 otherwise. The exposure engine fills it at the next bar's open.
 *
 * Every number used at bar t comes from closes up to t, so later data cannot change the signal at t.
 */
export interface WKMeansParams {
  h1: number
  h2: number
  k: number
  p: number
  minHistory: number
  maxIter: number
  tol: number
  seed: number
}

export const WKMEANS_FIXED: WKMeansParams = { h1: 35, h2: 28, k: 2, p: 1, minHistory: 365, maxIter: 100, tol: 1e-8, seed: 0 }

/** W1 between two sorted vectors of equal length. */
export function w1Sorted(a: Float64Array | number[], b: Float64Array | number[]): number {
  let s = 0
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i])
  return s / a.length
}

/** p = 1 barycenter of sorted vectors: the median of every order statistic. */
export function medianBarycenter(members: Float64Array[], len: number): Float64Array {
  const out = new Float64Array(len)
  const col = new Float64Array(members.length)
  for (let i = 0; i < len; i++) {
    for (let m = 0; m < members.length; m++) col[m] = members[m][i]
    col.sort()
    const h = members.length >> 1
    out[i] = members.length % 2 ? col[h] : (col[h - 1] + col[h]) / 2
  }
  return out
}

function stdOf(v: Float64Array) {
  let mu = 0
  for (const x of v) mu += x
  mu /= v.length
  let s = 0
  for (const x of v) s += (x - mu) ** 2
  return Math.sqrt(s / v.length)
}

/** mulberry32: small deterministic PRNG. */
function prng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const nearest = (x: Float64Array, centroids: Float64Array[]) => {
  let best = 0
  let bestD = Infinity
  for (let c = 0; c < centroids.length; c++) {
    const d = w1Sorted(x, centroids[c])
    if (d < bestD) {
      bestD = d
      best = c
    }
  }
  return best
}

/** Wasserstein k-means on sorted windows; returns the centroids. */
export function wkMeansFit(windows: Float64Array[], p: WKMeansParams): Float64Array[] {
  const n = windows.length
  const len = p.h1
  const rnd = prng(p.seed)
  // k-means++ seeding
  const centroids: Float64Array[] = [Float64Array.from(windows[Math.min(n - 1, Math.floor(rnd() * n))])]
  while (centroids.length < p.k) {
    const d2 = windows.map((w) => {
      let m = Infinity
      for (const c of centroids) m = Math.min(m, w1Sorted(w, c))
      return m * m
    })
    const total = d2.reduce((a, b) => a + b, 0)
    let pick = n - 1
    if (total > 0) {
      let r = rnd() * total
      for (let i = 0; i < n; i++) {
        r -= d2[i]
        if (r < 0) {
          pick = i
          break
        }
      }
    } else pick = Math.min(n - 1, Math.floor(rnd() * n))
    centroids.push(Float64Array.from(windows[pick]))
  }
  // Lloyd iterations with the W1 barycenter
  for (let it = 0; it < p.maxIter; it++) {
    const groups: Float64Array[][] = centroids.map(() => [])
    for (const w of windows) groups[nearest(w, centroids)].push(w)
    let shift = 0
    for (let c = 0; c < centroids.length; c++) {
      if (!groups[c].length) continue
      const next = medianBarycenter(groups[c], len)
      shift += w1Sorted(next, centroids[c])
      centroids[c] = next
    }
    if (shift < p.tol) break
  }
  return centroids
}

/** Target weight per bar (decided at that bar's close): 1 = long in the calm regime, 0 = flat, NaN = no signal yet. */
export function wkMeansWeights(c: Candle[], p: WKMeansParams = WKMEANS_FIXED): number[] {
  const n = c.length
  const out = new Array<number>(n).fill(NaN)
  const step = p.h1 - p.h2
  const r = new Float64Array(n).fill(NaN)
  for (let t = 1; t < n; t++) r[t] = Math.log(c[t].close / c[t - 1].close)
  const sortedWindow = (end: number) => {
    const w = r.slice(end - p.h1 + 1, end + 1)
    w.sort()
    return w
  }
  const windows: Float64Array[] = []
  let centroids: Float64Array[] | null = null
  let calm = -1
  for (let t = 0; t < n; t++) {
    // a new window closes at bars 35, 42, 49, …
    if (t >= p.h1 && (t - p.h1) % step === 0) {
      windows.push(sortedWindow(t))
      if (t >= p.minHistory - 1 && windows.length >= p.k) {
        centroids = wkMeansFit(windows, p)
        let lowest = Infinity
        centroids.forEach((ct, i) => {
          const sd = stdOf(ct)
          if (sd < lowest) {
            lowest = sd
            calm = i
          }
        })
      }
    }
    if (t < p.minHistory - 1 || !centroids || t < p.h1) continue
    out[t] = nearest(sortedWindow(t), centroids) === calm ? 1 : 0
  }
  return out
}
