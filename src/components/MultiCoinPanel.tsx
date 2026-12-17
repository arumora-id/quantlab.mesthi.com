import { useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n/context'
import { fetchFuturesKlines, fetchTopByVolume, type Interval } from '../lib/backtest/binanceFutures'
import type { MultiCoinData, MultiRequest, MultiResult, Weighting } from '../lib/backtest/multi'
import type { Setup } from '../lib/backtest/rules'
import type { BacktestConfig, Candle } from '../lib/backtest/types'
import { fixed, pct, plainPct, tone } from '../lib/format'
import { EquityChart } from './charts'
import { RobustnessPanel } from './RobustnessPanel'
import { StatusBar } from './StatusBar'
import { loadFunding } from './useFunding'
import { useWorkerTask } from './useWorkerTask'

const TOP_OPTIONS = [0, 10, 20, 30, 50]
const CONCURRENCY = 3
/** Total candles across coins held in memory and sent to the worker. */
const MAX_TOTAL_BARS = 1_500_000

/** Session cache of klines per symbol/timeframe/length (requests are the expensive part). */
const klineCache = new Map<string, Promise<Candle[]>>()
function loadKlines(symbol: string, interval: Interval, bars: number) {
  const key = `${symbol}|${interval}|${bars}`
  let p = klineCache.get(key)
  if (!p) {
    p = fetchFuturesKlines(symbol, interval, bars)
    klineCache.set(key, p)
    p.catch(() => klineCache.delete(key))
  }
  return p
}

/** Runs `fn` over `items` with at most `limit` in flight; stops starting new ones when `cancelled()`. */
async function pool<T>(items: T[], limit: number, fn: (x: T, i: number) => Promise<void>, cancelled: () => boolean) {
  let next = 0
  const worker = async () => {
    while (next < items.length && !cancelled()) {
      const i = next++
      await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

const normalize = (s: string) => {
  const x = s.trim().toUpperCase()
  return !x ? '' : x.endsWith('USDT') ? x : `${x}USDT`
}

interface Props {
  setup: Setup
  presets: Setup[]
  saved: Setup[]
  interval: Interval
  bars: number
  currentSymbol: string
  config: BacktestConfig
  oosPct: number
  trials: number
  onTrials: (n: number) => void
  /** Show the AI review (owner account only). */
  aiOwner?: boolean
}

export function MultiCoinPanel({ setup, presets, saved, interval, bars, currentSymbol, config, oosPct, trials, onTrials, aiOwner = false }: Props) {
  const { t } = useI18n()
  const m = t.multi
  const choices = useMemo(() => [setup, ...presets.filter((p) => p.name !== setup.name), ...saved.filter((p) => p.name !== setup.name)], [setup, presets, saved])
  const [setupName, setSetupName] = useState(setup.name)
  const chosen = choices.find((s) => s.name === setupName) ?? setup
  const [top, setTop] = useState(20)
  const [manual, setManual] = useState(currentSymbol)
  const [weighting, setWeighting] = useState<Weighting>(chosen.model?.kind === 'trendEnsemble' ? 'vol' : 'equal')
  const [data, setData] = useState<{ coins: MultiCoinData[]; interval: Interval } | null>(null)
  const [loading, setLoading] = useState<{ done: number; total: number; symbol: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState<string[]>([])
  const runId = useRef(0)

  const start = async () => {
    const id = ++runId.current
    const cancelled = () => runId.current !== id
    setError(null)
    setFailed([])
    try {
      const listed = top > 0 ? await fetchTopByVolume(top) : []
      const symbols = [...new Set([...listed, ...manual.split(/[\s,;]+/).map(normalize).filter(Boolean)])]
      if (!symbols.length) return
      if (symbols.length * bars > MAX_TOTAL_BARS) {
        setError(m.tooMuch((symbols.length * bars).toLocaleString(t.locale)))
        return
      }
      const coins: (MultiCoinData | null)[] = new Array(symbols.length).fill(null)
      const bad: string[] = []
      let done = 0
      setLoading({ done: 0, total: symbols.length, symbol: symbols[0] })
      await pool(
        symbols,
        CONCURRENCY,
        async (symbol, i) => {
          try {
            const candles = await loadKlines(symbol, interval, bars)
            if (candles.length < 50) throw new Error('too few bars')
            let funding = undefined
            if (config.includeFunding !== false) {
              const step = candles[1].time - candles[0].time
              funding = await loadFunding(symbol, candles[0].time, candles[candles.length - 1].time + step).catch(() => undefined)
            }
            coins[i] = { symbol, candles, funding }
          } catch {
            bad.push(symbol)
          }
          done++
          if (!cancelled()) setLoading({ done, total: symbols.length, symbol })
        },
        cancelled,
      )
      if (cancelled()) return
      setFailed(bad)
      setData({ coins: coins.filter((c): c is MultiCoinData => c !== null), interval })
    } catch (e) {
      if (!cancelled()) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (!cancelled()) setLoading(null)
    }
  }
  const cancel = () => {
    runId.current++
    setLoading(null)
  }

  const payload = useMemo<MultiRequest | null>(
    () =>
      data && data.coins.length
        ? { coins: data.coins, setup: chosen, config, oosPct, weighting, interval: data.interval, trials }
        : null,
    [data, chosen, config, oosPct, weighting, trials],
  )
  const task = useWorkerTask<MultiRequest, MultiResult>('multi', payload)
  const res = task.result
  const sum = res?.summary
  const rows = res ? [...res.rows].sort((a, b) => b.full.totalReturn - a.full.totalReturn) : []

  return (
    <>
      <section className="card chart-card" aria-labelledby="multi-title">
        <div className="panel-head">
          <h2 id="multi-title">{m.title}</h2>
        </div>
        <small className="muted">{m.intro}</small>
        <small className="muted">{m.tfNote(`${interval} · ${bars.toLocaleString(t.locale)} bar`)}</small>
        <div className="multi-form">
          <label className="field">
            <span>{m.setupLabel}</span>
            <select className="input" value={chosen.name} onChange={(e) => setSetupName(e.target.value)}>
              {choices.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{m.universe}</span>
            <select className="input" value={top} onChange={(e) => setTop(Number(e.target.value))}>
              {TOP_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n === 0 ? '—' : m.top(n)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{m.manual}</span>
            <input className="input" type="text" value={manual} placeholder={m.manualPlaceholder} onChange={(e) => setManual(e.target.value)} />
          </label>
          <label className="field">
            <span>{m.weighting}</span>
            <select className="input" value={weighting} onChange={(e) => setWeighting(e.target.value as Weighting)}>
              <option value="equal">{m.equal}</option>
              <option value="vol">{m.vol}</option>
            </select>
          </label>
          <div className="multi-actions">
            {loading ? (
              <button type="button" className="btn" onClick={cancel}>
                {m.cancel}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={start} disabled={task.busy}>
                {m.run}
              </button>
            )}
          </div>
        </div>
        {loading && (
          <StatusBar text={t.status.multiData(loading.done, loading.total, loading.symbol)} progress={loading.done / loading.total} />
        )}
        {task.busy && !loading && (
          <StatusBar
            text={t.status.multi(task.progress?.done ?? 0, data?.coins.length ?? 0)}
            progress={(task.progress?.done ?? 0) / Math.max(1, data?.coins.length ?? 1)}
          />
        )}
        {error && <div className="alert error" role="alert">{error}</div>}
        {task.error && <div className="alert error" role="alert">{t.status.failed(task.error)}</div>}
        {failed.length > 0 && <p className="alert info" style={{ margin: 0 }}>{m.failedCoins(failed.join(', '))}</p>}
        {!res && !loading && !task.busy && <p className="empty">{m.empty}</p>}
      </section>

      {res && sum && (
        <div className={`results${task.busy ? ' stale' : ''}`} aria-busy={task.busy}>
          <section className="card chart-card" aria-labelledby="multi-sum">
            <div className="panel-head">
              <h2 id="multi-sum">
                {m.summary} — {task.source?.setup.name} · {m.coinsN(sum.total)}
              </h2>
            </div>
            <div className="metrics">
              {(
                [
                  [m.medianReturn, pct(sum.medianReturn), tone(sum.medianReturn)],
                  [m.profitable, `${sum.profitable} / ${sum.total} (${plainPct(sum.total ? sum.profitable / sum.total : 0, 0)})`],
                  [m.medianSharpe, fixed(sum.medianSharpe)],
                  [m.worstDd, plainPct(sum.worstDrawdown), 'down'],
                  ...(sum.medianOos !== null ? [[m.medianOos, pct(sum.medianOos), tone(sum.medianOos)]] : []),
                  [m.medianTrades, fixed(sum.medianTrades, 0)],
                ] as [string, string, string?][]
              ).map(([label, value, cls]) => (
                <div className="card metric" key={label}>
                  <span>{label}</span>
                  <strong className={`num ${cls ?? ''}`}>{value}</strong>
                </div>
              ))}
            </div>
          </section>

          <RobustnessPanel
            report={res.robustness}
            trials={trials}
            onTrials={onTrials}
            idSuffix="-multi"
            narrate={
              res.portfolio && aiOwner
                ? { mode: 'multi', setupName: task.source?.setup.name ?? '', interval: task.source?.interval, bars, metrics: res.portfolio.metrics }
                : undefined
            }
          />

          {res.portfolio && (
            <section className="card chart-card" aria-labelledby="multi-port">
              <div className="panel-head">
                <h2 id="multi-port">
                  {m.portfolio} ({task.source?.weighting === 'vol' ? m.vol : m.equal}) · {pct(res.portfolio.metrics.totalReturn)} ·{' '}
                  Sharpe {fixed(res.portfolio.metrics.sharpe)} · DD {plainPct(res.portfolio.metrics.maxDrawdown)}
                </h2>
              </div>
              <small className="muted">{m.portfolioNote}</small>
              <div className="legend">
                <span>
                  <i style={{ background: 'var(--color-up)' }} />
                  {t.ws.strategy}
                </span>
                <span>
                  <i style={{ background: 'var(--chart-bench)' }} />
                  {t.ws.buyHold}
                </span>
              </div>
              <EquityChart equity={res.portfolio.equity} />
            </section>
          )}

          <section className="card chart-card" aria-labelledby="multi-coins">
            <div className="panel-head">
              <h2 id="multi-coins">{m.perCoin}</h2>
            </div>
            <div className="table-wrap" style={{ maxHeight: 520 }}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">{m.coin}</th>
                    <th scope="col">{t.compare.ret}</th>
                    {oosPct > 0 && <th scope="col">{t.compare.oos}</th>}
                    <th scope="col">{t.metrics.buyHold}</th>
                    <th scope="col">{t.compare.sharpe}</th>
                    <th scope="col">{t.compare.dd}</th>
                    <th scope="col">{t.compare.pf}</th>
                    <th scope="col">{t.compare.trades}</th>
                    <th scope="col">{t.metrics.funding}</th>
                    <th scope="col">{m.bars}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.symbol}>
                      <td>{r.symbol}</td>
                      <td className={`num ${tone(r.full.totalReturn)}`}>{pct(r.full.totalReturn)}</td>
                      {oosPct > 0 && <td className={`num ${tone(r.oos?.totalReturn ?? 0)}`}>{r.oos ? pct(r.oos.totalReturn) : '—'}</td>}
                      <td className={`num ${tone(r.full.benchmarkReturn)}`}>{pct(r.full.benchmarkReturn)}</td>
                      <td className="num">{fixed(r.full.sharpe)}</td>
                      <td className="num down">{plainPct(r.full.maxDrawdown)}</td>
                      <td className="num">{fixed(r.full.profitFactor)}</td>
                      <td className="num">
                        {r.full.trades}{' '}
                        {r.full.trades < 30 && (
                          <span className="badge warn" title={t.compare.fewTradesHint}>
                            {t.compare.fewTrades}
                          </span>
                        )}
                      </td>
                      <td className={`num ${tone(r.full.fundingNet)}`}>{fixed(r.full.fundingNet)}</td>
                      <td className="num">{r.bars}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </>
  )
}
