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
  | { ok: false; reason: 'unavailable' | 'limit' | 'busy' | 'failed' | 'unauthorized' }

/**
 * SHA-256 of the one account allowed to see the AI review (the owner's email is not shipped in clear).
 * This only hides the button: the app's login is browser-local, so the real gate is the server token.
 */
const OWNER_EMAIL_SHA256 = 'f48f34426eb07ccdba1d273eb58d489cab4041f1f3f5d19eb9f653b7b8f63acb'
const TOKEN_KEY = 'quantlab.narratorToken'

export async function isNarratorOwner(email: string): Promise<boolean> {
  const data = new TextEncoder().encode(email.trim().toLowerCase())
  const digest = await crypto.subtle.digest('SHA-256', data)
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return hex === OWNER_EMAIL_SHA256
}

export const getNarratorToken = () => localStorage.getItem(TOKEN_KEY) ?? ''
export const setNarratorToken = (t: string) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY))

/**
 * Asks the server-side narrator (`claude -p` on the QuantLab host) for a short review.
 * Only numbers and enums are sent; the server rebuilds the prompt from a whitelist.
 */
export async function requestNarrative(report: RobustnessReport, ctx: NarrateContext, lang: string, signal?: AbortSignal): Promise<NarrateResult> {
  let res: Response
  try {
    res = await fetch('/api/narrate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-quantlab': '1', 'x-narrator-token': getNarratorToken() },
      body: JSON.stringify({ ...ctx, lang, report }),
      signal,
    })
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  if (!(res.headers.get('content-type') ?? '').includes('json')) return { ok: false, reason: 'unavailable' }
  if (res.status === 401) return { ok: false, reason: 'unauthorized' }
  if (res.status === 429) return { ok: false, reason: 'limit' }
  if (res.status === 503) return { ok: false, reason: 'busy' }
  if (res.status === 404) return { ok: false, reason: 'unavailable' }
  const body = await res.json().catch(() => null)
  if (!res.ok || typeof body?.text !== 'string') return { ok: false, reason: 'failed' }
  return { ok: true, text: body.text, cached: !!body.cached }
}
