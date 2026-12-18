import type { FundingEvent } from './funding'
import { runPlannedTrades, type CostConfig, type PlannedTrade } from './plannedTrades'
import type { BacktestResult, Candle } from './types'

/**
 * "Value area 80% rule" — after J. Dalton, Mind Over Markets. Fixed rules on 30-minute bars:
 * - session = UTC day (48 bars); the previous session must be complete;
 * - previous session's volume profile: each bar's volume spread evenly over its low-high range,
 *   into 100 equal price bins spanning that session's range; POC = busiest bin (ties: lowest price);
 *   value area grows from the POC by the larger neighbouring bin (ties: the upper one) until it holds
 *   >= 70% of the session's volume; VAL / VAH = its lower / upper edge;
 * - setup: today's first bar opens below VAL (long) or above VAH (short);
 * - confirmation: two consecutive 30m closes inside [VAL, VAH] today; entry at the next bar's open,
 *   at most one trade per day, never on the session's last bar;
 * - target = the opposite edge (VAH long, VAL short), filled at that price when touched; stop = the
 *   session extreme before entry (today's low for longs, high for shorts); both touched in one bar →
 *   stop; neither → exit at the close of the session's last bar. 1x, fee and slippage both ways.
 * An entry whose open is already at/beyond its stop or target is skipped (it cannot be placed).
 */
export interface Va80Params {
  bins: number
  valuePct: number
  barSeconds: number
}
export const VA80_FIXED: Va80Params = { bins: 100, valuePct: 70, barSeconds: 1_800 }

const DAY = 86_400

export interface ValueArea {
  val: number
  vah: number
  poc: number
}

/** Value area of one session with the 80%-rule conventions above. */
export function valueArea(bars: Candle[], bins = 100, pct = 70): ValueArea | null {
  let low = Infinity
  let high = -Infinity
  for (const b of bars) {
    low = Math.min(low, b.low)
    high = Math.max(high, b.high)
  }
  if (!(high > low)) return null
  const size = (high - low) / bins
  const vol = new Array<number>(bins).fill(0)
  const binOf = (p: number) => Math.min(bins - 1, Math.max(0, Math.floor((p - low) / size)))
  for (const b of bars) {
    if (!(b.volume > 0)) continue
    if (b.high === b.low) {
      vol[binOf(b.low)] += b.volume
      continue
    }
    for (let k = binOf(b.low); k <= binOf(b.high); k++) {
      const overlap = Math.min(b.high, low + (k + 1) * size) - Math.max(b.low, low + k * size)
      if (overlap > 0) vol[k] += (b.volume * overlap) / (b.high - b.low)
    }
  }
  const total = vol.reduce((a, v) => a + v, 0)
  if (!(total > 0)) return null
  let poc = 0
  for (let k = 1; k < bins; k++) if (vol[k] > vol[poc]) poc = k
  let lo = poc
  let hi = poc
  let acc = vol[poc]
  while (acc < (pct / 100) * total && (lo > 0 || hi < bins - 1)) {
    const down = lo > 0 ? vol[lo - 1] : -1
    const up = hi < bins - 1 ? vol[hi + 1] : -1
    if (up >= down) acc += vol[++hi]
    else acc += vol[--lo]
  }
  return { val: low + lo * size, vah: low + (hi + 1) * size, poc: low + (poc + 0.5) * size }
}

export interface Va80Stats {
  /** Sessions whose first bar opened outside the previous value area. */
  setups: number
  /** Setups confirmed by two closes inside the value area. */
  confirmed: number
}

/** Order plans; every decision uses bars up to its own close (the previous session is complete). */
export function va80Plans(c: Candle[], p: Va80Params = VA80_FIXED): { plans: PlannedTrade[]; setups: number[]; confirmed: number[] } {
  const plans: PlannedTrade[] = []
  const setups: number[] = [] // index of each setup session's first bar
  const confirmed: number[] = [] // index of each confirmation bar
  const perDay = DAY / p.barSeconds
  const sessionIndex = (i: number) => Math.round((c[i].time % DAY) / p.barSeconds)
  let i = 0
  let prev: { day: number; bars: Candle[] } | null = null
  while (i < c.length) {
    const day = Math.floor(c[i].time / DAY)
    let j = i
    while (j + 1 < c.length && Math.floor(c[j + 1].time / DAY) === day) j++
    // today's bars: c[i..j]
    const complete = (bars: Candle[], d: number) =>
      bars.length === perDay && bars[0].time === d * DAY && bars.every((b, k) => b.time === d * DAY + k * p.barSeconds)
    if (prev && prev.day === day - 1 && complete(prev.bars, prev.day) && sessionIndex(i) === 0) {
      const va = valueArea(prev.bars, p.bins, p.valuePct)
      if (va) {
        const first = c[i]
        const side = first.open < va.val ? 1 : first.open > va.vah ? -1 : 0
        if (side !== 0) {
          setups.push(i)
          const inside = (x: Candle) => x.close >= va.val && x.close <= va.vah
          for (let k = i + 1; k <= j; k++) {
            if (!(inside(c[k]) && inside(c[k - 1]))) continue
            confirmed.push(k)
            const e = k + 1
            const enter = e <= j && sessionIndex(e) < perDay - 1 && c[e].time === c[k].time + p.barSeconds
            if (enter) {
              let extreme = side === 1 ? Infinity : -Infinity
              for (let m = i; m <= k; m++) extreme = side === 1 ? Math.min(extreme, c[m].low) : Math.max(extreme, c[m].high)
              plans.push({ side, entryIndex: e, stop: extreme, target: side === 1 ? va.vah : va.val })
            }
            break // one confirmation (and at most one trade) per day
          }
        }
      }
    }
    prev = { day, bars: c.slice(i, j + 1) }
    i = j + 1
  }
  return { plans, setups, confirmed }
}

/** The session's last bar (by time), where an open position is closed. */
export const sessionLast = (c: Candle[], barSeconds = VA80_FIXED.barSeconds) => c.map((x) => x.time % DAY === DAY - barSeconds)

export function runVa80Backtest(
  all: Candle[],
  p: Va80Params,
  cost: CostConfig,
  startIndex = 0,
  funding?: FundingEvent[],
): BacktestResult & { va80: Va80Stats } {
  const { plans, setups, confirmed } = va80Plans(all, p)
  const r = runPlannedTrades(all, plans, { riskPct: 1e9, maxWeight: 1 }, cost, startIndex, sessionLast(all, p.barSeconds), funding, {
    requireCostCover: false,
  })
  return {
    ...r,
    va80: { setups: setups.filter((x) => x >= startIndex).length, confirmed: confirmed.filter((x) => x >= startIndex).length },
  }
}
