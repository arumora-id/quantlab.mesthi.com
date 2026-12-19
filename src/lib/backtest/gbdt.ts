/**
 * Gradient-boosted trees in the style of XGBoost's `binary:logistic` with `tree_method="hist"`:
 * second-order (Newton) boosting, depth-wise trees, split gain
 *   ½·[G_L²/(H_L+λ) + G_R²/(H_R+λ) − G²/(H+λ)] − γ,
 * leaf weight −G/(H+λ)·η, children need hessian sum >= min_child_weight, missing values go to the
 * side with the larger gain (learned default direction), rows sampled without replacement per tree
 * (subsample) and features per tree (colsample_bytree), base score = logit(mean label).
 *
 * It is not the XGBoost library: random sampling uses QuantLab's own seeded generator, so trees are
 * not bit-identical to xgboost's for the same random_state. Features are expected in [0, 1] (cross-
 * sectional percentiles) and are binned into `bins` equal-width bins.
 */
export interface GbdtParams {
  nEstimators: number
  maxDepth: number
  learningRate: number
  subsample: number
  colsampleBytree: number
  minChildWeight: number
  lambda: number
  gamma: number
  seed: number
  bins: number
}

export const XGB_FIXED: GbdtParams = {
  nEstimators: 300,
  maxDepth: 3,
  learningRate: 0.05,
  subsample: 0.8,
  colsampleBytree: 0.8,
  minChildWeight: 10,
  lambda: 1,
  gamma: 0,
  seed: 0,
  bins: 256,
}

const MISSING = 255 // bin code for NaN (bins must be <= 255)

/** Flat node arrays; leaves have feature −1. */
interface Tree {
  feature: Int16Array
  threshold: Uint8Array // go left when bin <= threshold
  missingLeft: Uint8Array
  left: Int32Array
  right: Int32Array
  value: Float64Array
}

export interface GbdtModel {
  base: number
  trees: Tree[]
  bins: number
  nFeatures: number
}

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

/** Bins a row-major feature matrix (values in [0, 1], NaN = missing). */
export function binMatrix(X: Float64Array, nRows: number, nFeatures: number, bins: number): Uint8Array {
  const out = new Uint8Array(nRows * nFeatures)
  const top = bins - 1
  for (let i = 0; i < X.length; i++) {
    const v = X[i]
    out[i] = Number.isNaN(v) ? MISSING : Math.min(top, Math.max(0, Math.floor(v * bins)))
  }
  return out
}

export function trainGbdt(Xb: Uint8Array, y: Uint8Array, nRows: number, nFeatures: number, p: GbdtParams = XGB_FIXED): GbdtModel {
  const rnd = prng(p.seed)
  let sumY = 0
  for (let i = 0; i < nRows; i++) sumY += y[i]
  const pm = Math.min(1 - 1e-6, Math.max(1e-6, sumY / Math.max(1, nRows)))
  const base = Math.log(pm / (1 - pm))
  const margin = new Float64Array(nRows).fill(base)
  const g = new Float64Array(nRows)
  const h = new Float64Array(nRows)
  const trees: Tree[] = []
  const nb = p.bins
  const stride = nb + 1 // last slot per feature = missing
  const nCols = Math.max(1, Math.floor(p.colsampleBytree * nFeatures))
  const nSample = Math.max(1, Math.floor(p.subsample * nRows))
  const maxNodes = 2 ** (p.maxDepth + 1)
  const histSize = stride * nFeatures
  // one histogram pair per node of the current and next level (reused across trees)
  const histG: Float64Array[] = Array.from({ length: maxNodes }, () => new Float64Array(histSize))
  const histH: Float64Array[] = Array.from({ length: maxNodes }, () => new Float64Array(histSize))
  const perm = new Int32Array(nRows)
  const work = new Int32Array(nSample) // rows of every node, partitioned in place
  const cols = new Int32Array(nCols)
  const featOrder = new Int32Array(nFeatures)
  const nodeStart = new Int32Array(maxNodes)
  const nodeEnd = new Int32Array(maxNodes)
  const nodeG = new Float64Array(maxNodes)
  const nodeH = new Float64Array(maxNodes)

  const build = (node: number) => {
    const hg = histG[node]
    const hh = histH[node]
    hg.fill(0)
    hh.fill(0)
    for (let q = nodeStart[node]; q < nodeEnd[node]; q++) {
      const r = work[q]
      const o = r * nFeatures
      const gr = g[r]
      const hr = h[r]
      for (let c = 0; c < nCols; c++) {
        const f = cols[c]
        const b = Xb[o + f]
        const k = f * stride + (b === MISSING ? nb : b)
        hg[k] += gr
        hh[k] += hr
      }
    }
  }

  for (let m = 0; m < p.nEstimators; m++) {
    for (let i = 0; i < nRows; i++) {
      const pr = 1 / (1 + Math.exp(-margin[i]))
      g[i] = pr - y[i]
      h[i] = Math.max(pr * (1 - pr), 1e-16)
    }
    // row subsample without replacement (partial Fisher-Yates)
    for (let i = 0; i < nRows; i++) perm[i] = i
    for (let i = 0; i < nSample; i++) {
      const j = i + Math.floor(rnd() * (nRows - i))
      const tmp = perm[i]
      perm[i] = perm[j]
      perm[j] = tmp
    }
    for (let i = 0; i < nSample; i++) work[i] = perm[i]
    // feature subsample per tree
    for (let i = 0; i < nFeatures; i++) featOrder[i] = i
    for (let i = 0; i < nCols; i++) {
      const j = i + Math.floor(rnd() * (nFeatures - i))
      const tmp = featOrder[i]
      featOrder[i] = featOrder[j]
      featOrder[j] = tmp
    }
    const chosen = Array.from(featOrder.subarray(0, nCols)).sort((a, b) => a - b)
    for (let c = 0; c < nCols; c++) cols[c] = chosen[c]

    const tree: Tree = {
      feature: new Int16Array(maxNodes).fill(-1),
      threshold: new Uint8Array(maxNodes),
      missingLeft: new Uint8Array(maxNodes),
      left: new Int32Array(maxNodes).fill(-1),
      right: new Int32Array(maxNodes).fill(-1),
      value: new Float64Array(maxNodes),
    }
    nodeStart[0] = 0
    nodeEnd[0] = nSample
    let G0 = 0
    let H0 = 0
    for (let q = 0; q < nSample; q++) {
      G0 += g[work[q]]
      H0 += h[work[q]]
    }
    nodeG[0] = G0
    nodeH[0] = H0
    build(0)
    let nodes = 1
    let level = [0]
    for (let depth = 0; depth <= p.maxDepth && level.length; depth++) {
      const next: number[] = []
      for (const node of level) {
        const G = nodeG[node]
        const H = nodeH[node]
        tree.value[node] = (-G / (H + p.lambda)) * p.learningRate
        if (depth === p.maxDepth || H < 2 * p.minChildWeight) continue
        const hg = histG[node]
        const hh = histH[node]
        const parentScore = (G * G) / (H + p.lambda)
        let bestGain = 0
        let bestF = -1
        let bestT = 0
        let bestMissLeft = 0
        let bestGL = 0
        let bestHL = 0
        for (let c = 0; c < nCols; c++) {
          const f = cols[c]
          const off = f * stride
          const gm = hg[off + nb]
          const hm = hh[off + nb]
          const sides = hm > 0 ? 2 : 1
          let gl = 0
          let hl = 0
          for (let t = 0; t < nb - 1; t++) {
            gl += hg[off + t]
            hl += hh[off + t]
            for (let side = 0; side < sides; side++) {
              const GL = side ? gl + gm : gl
              const HL = side ? hl + hm : hl
              const HR = H - HL
              if (HL < p.minChildWeight || HR < p.minChildWeight) continue
              const GR = G - GL
              const gain = 0.5 * ((GL * GL) / (HL + p.lambda) + (GR * GR) / (HR + p.lambda) - parentScore) - p.gamma
              if (gain > bestGain + 1e-12) {
                bestGain = gain
                bestF = f
                bestT = t
                bestMissLeft = side
                bestGL = GL
                bestHL = HL
              }
            }
          }
        }
        if (bestF < 0) continue
        // partition the node's rows in place: left first
        let lo = nodeStart[node]
        let hi = nodeEnd[node] - 1
        while (lo <= hi) {
          const b = Xb[work[lo] * nFeatures + bestF]
          const goLeft = b === MISSING ? bestMissLeft === 1 : b <= bestT
          if (goLeft) lo++
          else {
            const tmp = work[lo]
            work[lo] = work[hi]
            work[hi] = tmp
            hi--
          }
        }
        const li = nodes++
        const ri = nodes++
        tree.feature[node] = bestF
        tree.threshold[node] = bestT
        tree.missingLeft[node] = bestMissLeft
        tree.left[node] = li
        tree.right[node] = ri
        nodeStart[li] = nodeStart[node]
        nodeEnd[li] = lo
        nodeStart[ri] = lo
        nodeEnd[ri] = nodeEnd[node]
        nodeG[li] = bestGL
        nodeH[li] = bestHL
        nodeG[ri] = G - bestGL
        nodeH[ri] = H - bestHL
        if (depth + 1 < p.maxDepth) {
          // build the smaller child, the larger one = parent − smaller
          const small = lo - nodeStart[node] <= nodeEnd[node] - lo ? li : ri
          const large = small === li ? ri : li
          build(small)
          const sg = histG[small]
          const sh = histH[small]
          const lg = histG[large]
          const lh = histH[large]
          for (let c = 0; c < nCols; c++) {
            const off = cols[c] * stride
            for (let t = 0; t <= nb; t++) {
              lg[off + t] = hg[off + t] - sg[off + t]
              lh[off + t] = hh[off + t] - sh[off + t]
            }
          }
        }
        next.push(li, ri)
      }
      level = next
    }
    trees.push(tree)
    // update margins of every training row (not only the sampled ones)
    for (let i = 0; i < nRows; i++) margin[i] += leaf(tree, Xb, i * nFeatures)
  }
  return { base, trees, bins: nb, nFeatures }
}

function leaf(t: Tree, Xb: Uint8Array, o: number) {
  let n = 0
  while (t.feature[n] >= 0) {
    const b = Xb[o + t.feature[n]]
    n = (b === MISSING ? t.missingLeft[n] === 1 : b <= t.threshold[n]) ? t.left[n] : t.right[n]
  }
  return t.value[n]
}

/** Raw margins (log-odds) for binned rows. */
export function predictMargin(model: GbdtModel, Xb: Uint8Array, nRows: number): Float64Array {
  const out = new Float64Array(nRows).fill(model.base)
  for (const t of model.trees) for (let i = 0; i < nRows; i++) out[i] += leaf(t, Xb, i * model.nFeatures)
  return out
}
