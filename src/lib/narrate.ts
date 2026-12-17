import type { RobustnessReport } from './backtest/robustness'
import type { Metrics } from './backtest/types'

export interface NarrateContext {
  mode: 'single' | 'multi'
  setupName: string
  symbol?: string | null
  interval?: string | null
  bars?: number
  metrics: Metrics
}

export type NarrateResult =
  | { ok: true; text: string; cached: boolean }
  | { ok: false; reason: 'unavailable' | 'limit' | 'busy' | 'failed' }

/**
 * Asks the server-side narrator (`claude -p` on the QuantLab host) for a short review.
 * Only numbers and enums are sent; the server rebuilds the prompt from a whitelist.
 */
export async function requestNarrative(report: RobustnessReport, ctx: NarrateContext, lang: string, signal?: AbortSignal): Promise<NarrateResult> {
  let res: Response
  try {
    res = await fetch('/api/narrate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-quantlab': '1' },
      body: JSON.stringify({ ...ctx, lang, report }),
      signal,
    })
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  if (!(res.headers.get('content-type') ?? '').includes('json')) return { ok: false, reason: 'unavailable' }
  if (res.status === 429) return { ok: false, reason: 'limit' }
  if (res.status === 503) return { ok: false, reason: 'busy' }
  if (res.status === 404) return { ok: false, reason: 'unavailable' }
  const body = await res.json().catch(() => null)
  if (!res.ok || typeof body?.text !== 'string') return { ok: false, reason: 'failed' }
  return { ok: true, text: body.text, cached: !!body.cached }
}
