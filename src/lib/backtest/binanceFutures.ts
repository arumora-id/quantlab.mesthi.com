import type { FundingEvent } from './funding'
import type { Candle } from './types'

/**
 * Binance USDⓈ-M Futures public market data (no API key).
 * The browser tries the same-origin proxy first (see deploy/nginx-binance-proxy.conf), so users
 * whose network blocks binance.com still get data; it falls back to Binance directly when the
 * proxy is not configured (the host then answers with HTML instead of JSON).
 */
export const DEFAULT_BASES = ['/api/binance/fapi/v1', 'https://fapi.binance.com/fapi/v1']
// Binance weights klines by size: 100-499 bars = 2, 500-1000 = 5, 1001-1500 = 10. 1000 per request costs
// 25% less weight per bar than 1500, which matters because the proxy shares one IP budget (2400/min).
const MAX_LIMIT = 1000
const FUNDING_LIMIT = 1000

export const INTERVALS = ['1d', '12h', '8h', '4h', '1h', '30m', '15m', '5m', '1m'] as const
export type Interval = (typeof INTERVALS)[number]
/** Every interval the client can fetch (charts use INTERVALS; higher-timeframe context may also use 1w). */
export type KlineInterval = Interval | '1w'

type RawKline = [number, string, string, string, string, string, ...unknown[]]

/** No data source answered: the network blocks Binance, or the device is offline. */
export class BinanceUnreachableError extends Error {
  constructor() {
    super('Binance Futures is unreachable')
  }
}

/** Binance answered with an error, e.g. an unknown symbol. */
export class BinanceApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** HTTP statuses that mean "this route cannot serve you" rather than "your request is wrong". */
const ROUTE_UNAVAILABLE = new Set([403, 418, 451, 502, 503, 504])

/** Binance spot public market data (for spot legs, e.g. the delta-neutral funding carry). */
export const SPOT_BASES = ['/api/binance-spot/api/v3', 'https://api.binance.com/api/v3']
const SPOT_MAX_LIMIT = 1000

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const id = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(id)
      reject(signal.reason)
    })
  })

export function createBinanceClient(
  fetchFn: typeof fetch = (...a) => fetch(...a),
  bases = DEFAULT_BASES,
  maxLimit = MAX_LIMIT,
  /** Wait before retrying a rate-limited (429) request: attempt 1, 2, 3 → ms. */
  backoff = (attempt: number) => 800 * attempt,
) {
  /** Base that last worked, per endpoint (the proxy may serve klines but not every endpoint). */
  const preferredFor = new Map<string, string>()

  async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const endpoint = path.split('?')[0]
    const preferred = preferredFor.get(endpoint) ?? preferredFor.get('/klines') ?? null
    const order = preferred ? [preferred, ...bases.filter((b) => b !== preferred)] : bases
    let apiError: BinanceApiError | null = null
    for (const base of order) {
      let res: Response
      try {
        res = await fetchFn(`${base}${path}`, { signal })
        // rate limited (the shared proxy budget or Binance): wait and retry this route a few times
        for (let attempt = 1; res.status === 429 && attempt <= 3; attempt++) {
          const after = Number(res.headers.get('retry-after'))
          await sleep(after > 0 ? Math.min(after, 10) * 1000 : backoff(attempt), signal)
          res = await fetchFn(`${base}${path}`, { signal })
        }
      } catch (e) {
        if (signal?.aborted) throw e
        continue // blocked, offline, or refused by the browser
      }
      if (!(res.headers.get('content-type') ?? '').includes('json')) continue // proxy not set up
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        apiError = new BinanceApiError(body?.msg ?? `Binance Futures error ${res.status}`, res.status)
        if (ROUTE_UNAVAILABLE.has(res.status)) continue
        throw apiError
      }
      preferredFor.set(endpoint, base)
      return body as T
    }
    throw apiError ?? new BinanceUnreachableError()
  }

  /** Fetches up to `bars` closed candles, paging backwards from now. */
  async function klines(
    symbol: string,
    interval: KlineInterval,
    bars: number,
    signal?: AbortSignal,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<Candle[]> {
    const out: Candle[] = []
    let endTime: number | undefined
    while (out.length < bars) {
      const limit = Math.min(maxLimit, bars - out.length)
      const q = new URLSearchParams({ symbol: symbol.toUpperCase(), interval, limit: String(limit) })
      if (endTime !== undefined) q.set('endTime', String(endTime))
      const rows = await get<RawKline[]>(`/klines?${q}`, signal)
      if (!rows.length) break
      out.unshift(...rows.map(toCandle))
      onProgress?.(Math.min(out.length, bars), bars)
      endTime = rows[0][0] - 1
      if (rows.length < limit) break
    }
    // drop the still-forming last bar: only closed candles are used
    const now = Date.now() / 1000
    const step = out.length > 1 ? out[1].time - out[0].time : 0
    if (out.length && out[out.length - 1].time + step > now) out.pop()
    return out
  }

  async function usdtPerpetuals(signal?: AbortSignal): Promise<string[]> {
    const info = await get<{
      symbols: { symbol: string; quoteAsset: string; contractType: string; status: string }[]
    }>('/exchangeInfo', signal)
    return info.symbols
      .filter((s) => s.quoteAsset === 'USDT' && s.contractType === 'PERPETUAL' && s.status === 'TRADING')
      .map((s) => s.symbol)
      .sort()
  }

  /**
   * Funding settlements between two times (UNIX seconds), oldest first, paging forward with
   * `startTime` and 1000 rows per request (Binance's maximum).
   */
  async function fundingRates(
    symbol: string,
    fromSec: number,
    toSec: number,
    signal?: AbortSignal,
  ): Promise<FundingEvent[]> {
    const out: FundingEvent[] = []
    let start = Math.floor(fromSec * 1000)
    const end = Math.floor(toSec * 1000)
    for (let page = 0; page < 100 && start <= end; page++) {
      const q = new URLSearchParams({
        symbol: symbol.toUpperCase(),
        startTime: String(start),
        endTime: String(end),
        limit: String(FUNDING_LIMIT),
      })
      const rows = await get<{ fundingTime: number; fundingRate: string; markPrice?: string }[]>(`/fundingRate?${q}`, signal)
      if (!rows.length) break
      for (const r of rows) {
        const mark = r.markPrice !== undefined && r.markPrice !== '' ? Number(r.markPrice) : NaN
        out.push({
          time: Math.floor(r.fundingTime / 1000),
          rate: Number(r.fundingRate),
          ...(mark > 0 ? { markPrice: mark } : {}),
        })
      }
      start = rows[rows.length - 1].fundingTime + 1
      if (rows.length < FUNDING_LIMIT) break
    }
    return out
  }

  /** USDT perpetuals ranked by 24h quote volume (highest first). */
  async function topByVolume(n: number, signal?: AbortSignal): Promise<string[]> {
    const [tradable, tickers] = await Promise.all([
      usdtPerpetuals(signal),
      get<{ symbol: string; quoteVolume: string }[]>('/ticker/24hr', signal),
    ])
    const ok = new Set(tradable)
    return tickers
      .filter((t) => ok.has(t.symbol))
      .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume))
      .slice(0, n)
      .map((t) => t.symbol)
  }

  return { klines, usdtPerpetuals, fundingRates, topByVolume }
}

function toCandle(k: RawKline): Candle {
  return {
    time: Math.floor(k[0] / 1000),
    open: +k[1],
    high: +k[2],
    low: +k[3],
    close: +k[4],
    volume: +k[5],
    takerBuyVolume: Number(k[9]),
  }
}

const client = createBinanceClient()
export const fetchFuturesKlines = client.klines
export const fetchUsdtPerpetuals = client.usdtPerpetuals
export const fetchFundingRates = client.fundingRates
export const fetchTopByVolume = client.topByVolume

const spotClient = createBinanceClient(undefined, SPOT_BASES, SPOT_MAX_LIMIT)
/** Closed spot candles for the same symbol name (e.g. BTCUSDT); throws BinanceApiError for perps without a spot market. */
export const fetchSpotKlines = spotClient.klines
