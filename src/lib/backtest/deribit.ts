/**
 * Deribit public DVOL index (no API key). Same pattern as the Binance client: same-origin proxy first,
 * then Deribit directly; 429 answers are retried with a back-off.
 */
export const DERIBIT_BASES = ['/api/deribit/api/v2/public', 'https://www.deribit.com/api/v2/public']

/** One closed daily DVOL value: `time` = UTC day start (seconds), `close` = DVOL at that day's end. */
export interface DvolPoint {
  time: number
  close: number
}

const DAY = 86_400

/** DVOL exists for BTC and ETH; maps a USDT perpetual to its Deribit currency. */
export function dvolCurrency(symbol: string): 'BTC' | 'ETH' | null {
  const s = symbol.toUpperCase()
  return s === 'BTCUSDT' ? 'BTC' : s === 'ETHUSDT' ? 'ETH' : null
}

export class DeribitUnreachableError extends Error {
  constructor() {
    super('Deribit is unreachable')
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function createDeribitClient(fetchFn: typeof fetch = (...a) => fetch(...a), bases = DERIBIT_BASES, backoff = (n: number) => 800 * n, now = () => Date.now()) {
  let preferred: string | null = null

  async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const order = preferred ? [preferred, ...bases.filter((b) => b !== preferred)] : bases
    let lastError: Error | null = null
    for (const base of order) {
      let res: Response
      try {
        res = await fetchFn(`${base}${path}`, { signal })
        for (let attempt = 1; res.status === 429 && attempt <= 3; attempt++) {
          await sleep(backoff(attempt))
          res = await fetchFn(`${base}${path}`, { signal })
        }
      } catch (e) {
        if (signal?.aborted) throw e
        continue
      }
      if (!(res.headers.get('content-type') ?? '').includes('json')) continue // proxy not set up
      const body = await res.json().catch(() => null)
      if (!res.ok || body?.error) {
        lastError = new Error(body?.error?.message ?? `Deribit error ${res.status}`)
        continue
      }
      preferred = base
      return body.result as T
    }
    throw lastError ?? new DeribitUnreachableError()
  }

  /**
   * Closed daily DVOL closes between two times (UNIX seconds), oldest first. Deribit returns at most
   * 1000 points per call from the newest backwards, with `continuation` as the next end time.
   * The still-running day is dropped: its close is not known yet.
   */
  async function dvolDaily(currency: 'BTC' | 'ETH', fromSec: number, toSec: number, signal?: AbortSignal): Promise<DvolPoint[]> {
    const byTime = new Map<number, number>()
    let end = Math.floor(toSec * 1000)
    const start = Math.floor(fromSec * 1000)
    for (let page = 0; page < 50 && end > start; page++) {
      const q = new URLSearchParams({ currency, start_timestamp: String(start), end_timestamp: String(end), resolution: '1D' })
      const r = await get<{ data: [number, number, number, number, number][]; continuation: number | null }>(`/get_volatility_index_data?${q}`, signal)
      for (const [ts, , , , close] of r.data) byTime.set(Math.floor(ts / 1000), close)
      if (!r.continuation || r.continuation >= end) break
      end = r.continuation
    }
    const nowSec = now() / 1000
    return [...byTime]
      .filter(([t]) => t + DAY <= nowSec)
      .sort((a, b) => a[0] - b[0])
      .map(([time, close]) => ({ time, close }))
  }

  return { dvolDaily }
}

const client = createDeribitClient()
export const fetchDvolDaily = client.dvolDaily
