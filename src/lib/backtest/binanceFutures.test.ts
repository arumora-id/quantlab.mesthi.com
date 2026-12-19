import { describe, expect, it, vi } from 'vitest'
import { BinanceApiError, BinanceUnreachableError, createBinanceClient } from './binanceFutures'

const PROXY = '/proxy'
const DIRECT = 'https://direct'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const html = () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
const info = { symbols: [{ symbol: 'BTCUSDT', quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' }] }

function client(handler: (url: string) => Response | Promise<Response>) {
  const fetchFn = vi.fn(async (url: string | URL | Request) => handler(String(url)))
  return { fetchFn, api: createBinanceClient(fetchFn as unknown as typeof fetch, [PROXY, DIRECT]) }
}

describe('Binance client', () => {
  it('uses the same-origin proxy when it answers with JSON', async () => {
    const { fetchFn, api } = client((url) => (url.startsWith(PROXY) ? json(info) : json({}, 500)))
    await expect(api.usdtPerpetuals()).resolves.toEqual(['BTCUSDT'])
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('falls back to Binance directly when the proxy is not set up (HTML answer)', async () => {
    const { api } = client((url) => (url.startsWith(PROXY) ? html() : json(info)))
    await expect(api.usdtPerpetuals()).resolves.toEqual(['BTCUSDT'])
  })

  it('remembers the source that worked', async () => {
    const { fetchFn, api } = client((url) => (url.startsWith(PROXY) ? html() : json(info)))
    await api.usdtPerpetuals()
    await api.usdtPerpetuals()
    expect(fetchFn.mock.calls.map((c) => String(c[0]).startsWith(DIRECT))).toEqual([false, true, true])
  })

  it('reports "unreachable" when every source fails at the network level', async () => {
    const { api } = client(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(api.usdtPerpetuals()).rejects.toBeInstanceOf(BinanceUnreachableError)
  })

  it('surfaces a real Binance error such as an invalid symbol', async () => {
    const { api } = client(() => json({ code: -1121, msg: 'Invalid symbol.' }, 400))
    await expect(api.klines('NOPEUSDT', '1d', 10)).rejects.toEqual(new BinanceApiError('Invalid symbol.', 400))
  })

  it('tries the next source when one is geo-restricted (451)', async () => {
    const { api } = client((url) => (url.startsWith(PROXY) ? json({ msg: 'restricted location' }, 451) : json(info)))
    await expect(api.usdtPerpetuals()).resolves.toEqual(['BTCUSDT'])
  })
})

describe('rate limits', () => {
  it('retries a 429 with a back-off instead of failing (funding would otherwise go missing)', async () => {
    let calls = 0
    const fetchFn = vi.fn(async () => (++calls < 3 ? json({ code: -1003, msg: 'Too many requests' }, 429) : json(info)))
    const api = createBinanceClient(fetchFn as unknown as typeof fetch, [PROXY], 1500, () => 1)
    await expect(api.usdtPerpetuals()).resolves.toEqual(['BTCUSDT'])
    expect(calls).toBe(3)
  })

  it('gives up after three retries', async () => {
    const fetchFn = vi.fn(async () => json({ msg: 'Too many requests' }, 429))
    const api = createBinanceClient(fetchFn as unknown as typeof fetch, [PROXY], 1500, () => 1)
    await expect(api.usdtPerpetuals()).rejects.toThrow('Too many requests')
    expect(fetchFn).toHaveBeenCalledTimes(4)
  })
})

describe('funding and volume', () => {
  it('pages funding forward with startTime and limit=1000', async () => {
    const urls: string[] = []
    const page = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({ fundingTime: from + i * 28_800_000, fundingRate: '0.0001', markPrice: '100' }))
    const { api } = client((url) => {
      urls.push(url)
      const start = Number(new URL(url, 'http://x').searchParams.get('startTime'))
      return json(urls.length === 1 ? page(start, 1000) : page(start, 3))
    })
    const ev = await api.fundingRates('btcusdt', 0, 2_000_000_000)
    expect(ev).toHaveLength(1003)
    expect(ev[0]).toEqual({ time: 0, rate: 0.0001, markPrice: 100 })
    expect(urls[0]).toContain('/fundingRate?symbol=BTCUSDT&startTime=0')
    expect(urls[0]).toContain('limit=1000')
    expect(new URL(urls[1], 'http://x').searchParams.get('startTime')).toBe(String(999 * 28_800_000 + 1))
  })

  it('ranks tradable perpetuals by 24h quote volume', async () => {
    const infoMany = {
      symbols: ['AUSDT', 'BUSDT', 'CUSDT'].map((symbol) => ({ symbol, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' })),
    }
    const { api } = client((url) =>
      url.includes('exchangeInfo')
        ? json(infoMany)
        : json([
            { symbol: 'AUSDT', quoteVolume: '5' },
            { symbol: 'BUSDT', quoteVolume: '50' },
            { symbol: 'XUSDC', quoteVolume: '500' },
            { symbol: 'CUSDT', quoteVolume: '10' },
          ]),
    )
    await expect(api.topByVolume(2)).resolves.toEqual(['BUSDT', 'CUSDT'])
  })
})
