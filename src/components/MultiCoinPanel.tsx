import { useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n/context'
import { fetchTopByVolume, type Interval } from '../lib/backtest/binanceFutures'
import type { MultiCoinData, MultiRequest, MultiResult, Weighting } from '../lib/backtest/multi'
import { INTRADAY_COINS, isIntradayPreset, needsDvol, needsFunding, needsSpot, type Setup } from '../lib/backtest/rules'
import { requiredData } from '../lib/simple'
import type { XsRequest, XsResult, XsVariant } from '../lib/backtest/xsMomentum'
import { PAIR_LIST, type PairsPortfolioRequest, type PairsPortfolioResult } from '../lib/backtest/pairsPortfolio'
import type { XgbXsRequest, XgbXsResult } from '../lib/backtest/xgbXs'
import type { Candle } from '../lib/backtest/types'
import type { FundingEvent } from '../lib/backtest/funding'
import type { BacktestConfig } from '../lib/backtest/types'
import { day, fixed, pct, plainPct, tone } from '../lib/format'
import { EquityChart } from './charts'
import { RobustnessPanel } from './RobustnessPanel'
import { StatusBar } from './StatusBar'
import { loadFunding } from './useFunding'
import { loadKlines } from './loaders'
import { loadSpotDaily } from './useSpot'
import { loadDvol } from './useDvol'
import { useWorkerTask } from './useWorkerTask'

const TOP_OPTIONS = [0, 10, 20, 30, 50]
/** Select value of the cross-coin momentum portfolio (not a per-coin setup). */
const XS_ID = '__xsmom'
/** Select value of the fixed 7-pair cointegration portfolio. */
const PAIRS_ID = '__pairs'
/** Select value of the cross-sectional XGBoost model. */
const XGB_ID = '__xgb'
const CONCURRENCY = 3
/** Total candles across coins held in memory and sent to the worker. */
const MAX_TOTAL_BARS = 1_500_000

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
  const isXgb = setupName === XGB_ID
  const isXs = setupName === XS_ID || isXgb
  const isPairs = setupName === PAIRS_ID
  const pairsBlocked = isPairs && interval !== '1d' && interval !== '1h'
  const [pairsData, setPairsData] = useState<{ data: PairsPortfolioRequest['data']; key: string } | null>(null)
  const chosen = choices.find((s) => s.name === setupName) ?? setup
  // intraday presets default to six large coins instead of the volume ranking
  const [top, setTop] = useState(() => (isIntradayPreset(setup) ? 0 : 20))
  const [variant, setVariant] = useState<XsVariant>('longOnly')
  // presets with their own timeframe and history (ORB, 30m intraday) bring their own data
  const need = !isXs && !isPairs ? requiredData(chosen) : null
  const runInterval = need?.interval ?? interval
  const runBars = need?.bars ?? bars
  // what the loaded data was fetched for: another choice may need spot or funding it lacks
  const wantSpot = !isXs && needsSpot(chosen)
  const wantDvol = !isXs && needsDvol(chosen)
  const wantFunding = config.includeFunding !== false || (!isXs && needsFunding(chosen))
  const needsKey = `${isXs}|${wantSpot}|${wantFunding}|${wantDvol}|${need ? `${need.interval}:${need.bars}` : ''}`
  const xsBlocked = isXs && interval !== '1d'
  const [manual, setManual] = useState(() => (isIntradayPreset(setup) ? INTRADAY_COINS.join(', ') : currentSymbol))
  const [weighting, setWeighting] = useState<Weighting>(chosen.model?.kind === 'trendEnsemble' ? 'vol' : 'equal')
  const [data, setData] = useState<{ coins: MultiCoinData[]; interval: Interval; needsKey: string } | null>(null)
  const [loading, setLoading] = useState<{ done: number; total: number; symbol: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState<string[]>([])
  const runId = useRef(0)

  const startPairs = async (id: number, cancelled: () => boolean) => {
    const symbols = [...new Set(PAIR_LIST.flat())]
    const data: Record<string, { candles: Candle[]; funding?: FundingEvent[] }> = {}
    const bad: string[] = []
    let done = 0
    setLoading({ done: 0, total: symbols.length, symbol: symbols[0] })
    await pool(
      symbols,
      CONCURRENCY,
      async (symbol) => {
        try {
          const candles = await loadKlines(symbol, interval, bars)
          if (candles.length < 50) throw new Error('too few bars')
          const step = candles[1].time - candles[0].time
          const funding = await loadFunding(symbol, candles[0].time, candles[candles.length - 1].time + step).catch(() => undefined)
          data[symbol] = { candles, funding }
        } catch {
          bad.push(symbol)
        }
        done++
        if (!cancelled()) setLoading({ done, total: symbols.length, symbol })
      },
      cancelled,
    )
    if (cancelled() || runId.current !== id) return
    setFailed(bad)
    setPairsData({ data, key: `${interval}|${bars}` })
  }

  const start = async () => {
    const id = ++runId.current
    const cancelled = () => runId.current !== id
    setError(null)
    setFailed([])
    try {
      if (isPairs) {
        await startPairs(id, cancelled)
        return
      }
      const listed = top > 0 ? await fetchTopByVolume(top) : []
      const symbols = [...new Set([...listed, ...manual.split(/[\s,;]+/).map(normalize).filter(Boolean)])]
      if (!symbols.length) return
      if (symbols.length * runBars > MAX_TOTAL_BARS) {
        setError(m.tooMuch((symbols.length * runBars).toLocaleString(t.locale)))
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
            const candles = await loadKlines(symbol, runInterval, runBars)
            if (candles.length < 50) throw new Error('too few bars')
            let funding = undefined
            if (wantFunding) {
              const step = candles[1].time - candles[0].time
              funding = await loadFunding(symbol, candles[0].time, candles[candles.length - 1].time + step).catch(() => undefined)
            }
            // no spot market (e.g. 1000PEPEUSDT): the coin cannot be tested and is listed as skipped
            const spot = wantSpot ? await loadSpotDaily(symbol, bars) : undefined
            // DVOL exists for BTC and ETH only: other coins are listed as skipped
            const dvol = wantDvol ? await loadDvol(symbol, candles[0].time, candles[candles.length - 1].time + 86_400) : undefined
            coins[i] = { symbol, candles, funding, spot, dvol }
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
      setData({ coins: coins.filter((c): c is MultiCoinData => c !== null), interval: runInterval, needsKey })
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

  const fits = !!data && data.coins.length > 0 && data.needsKey === needsKey
  const payload = useMemo<MultiRequest | null>(
    () => (data && fits && !isXs && !isPairs ? { coins: data.coins, setup: chosen, config, oosPct, weighting, interval: data.interval, trials } : null),
    [data, fits, isXs, isPairs, chosen, config, oosPct, weighting, trials],
  )
  const xsPayload = useMemo<XsRequest | null>(
    () => (data && fits && isXs && !isXgb && data.interval === '1d' ? { coins: data.coins, config, oosPct, trials } : null),
    [data, fits, isXs, isXgb, config, oosPct, trials],
  )
  const pairsPayload = useMemo<PairsPortfolioRequest | null>(() => {
    const preset = presets.find((p) => p.model?.kind === 'pairs')
    return isPairs && pairsData && preset && pairsData.key === `${interval}|${bars}`
      ? { data: pairsData.data, pairs: PAIR_LIST, setup: preset, config, oosPct, trials }
      : null
  }, [isPairs, pairsData, presets, interval, bars, config, oosPct, trials])
  const pairsTask = useWorkerTask<PairsPortfolioRequest, PairsPortfolioResult>('pairs', pairsPayload)
  const pairsRes = isPairs ? pairsTask.result : null
  const task = useWorkerTask<MultiRequest, MultiResult>('multi', payload)
  const xs = useWorkerTask<XsRequest, XsResult>('xsmom', xsPayload)
  const xgbPayload = useMemo<XgbXsRequest | null>(
    () => (data && fits && isXgb && data.interval === '1d' ? { coins: data.coins, config, oosPct, trials } : null),
    [data, fits, isXgb, config, oosPct, trials],
  )
  const xgb = useWorkerTask<XgbXsRequest, XgbXsResult>('xgb', xgbPayload)
  const xgbRes = isXgb && fits ? xgb.result : null
  const xgbPort = xgbRes ? xgbRes[variant] : null
  const res = !isXs && !isPairs && fits ? task.result : null
  const xsRes = isXs && !isXgb && fits ? xs.result : null
  const xsPort = xsRes ? xsRes[variant] : null
  const sum = res?.summary
  const rows = res ? [...res.rows].sort((a, b) => b.full.totalReturn - a.full.totalReturn) : []

  return (
    <>
      <section className="card chart-card" aria-labelledby="multi-title">
        <div className="panel-head">
          <h2 id="multi-title">{m.title}</h2>
        </div>
        <small className="muted">{m.intro}</small>
        <small className="muted">
          {need ? m.presetData(need.interval, need.bars.toLocaleString(t.locale)) : m.tfNote(`${interval} · ${bars.toLocaleString(t.locale)} bar`)}
        </small>
        <div className="multi-form">
          <label className="field">
            <span>{m.setupLabel}</span>
            <select
              className="input"
              value={isXgb ? XGB_ID : isXs ? XS_ID : isPairs ? PAIRS_ID : chosen.name}
              onChange={(e) => {
                setSetupName(e.target.value)
                if (e.target.value === XS_ID || e.target.value === XGB_ID) setTop(50)
                const picked = choices.find((x) => x.name === e.target.value)
                if (picked && isIntradayPreset(picked)) {
                  setTop(0)
                  setManual(INTRADAY_COINS.join(', '))
                }
              }}
            >
              <optgroup label={t.xs.perCoin}>
                {choices.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t.xs.portfolioGroup}>
                <option value={XS_ID}>{t.xs.name}</option>
                <option value={PAIRS_ID}>{t.pairs.portfolioName}</option>
                <option value={XGB_ID}>{t.xgb.name}</option>
              </optgroup>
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
          {isXs ? (
            <label className="field">
              <span>{t.xs.variant}</span>
              <select className="input" value={variant} onChange={(e) => setVariant(e.target.value as XsVariant)}>
                <option value="longOnly">{t.xs.longOnly}</option>
                <option value="longShort">{t.xs.longShort}</option>
              </select>
            </label>
          ) : (
            <label className="field">
              <span>{m.weighting}</span>
              <select className="input" value={weighting} onChange={(e) => setWeighting(e.target.value as Weighting)}>
                <option value="equal">{m.equal}</option>
                <option value="vol">{m.vol}</option>
              </select>
            </label>
          )}
          <div className="multi-actions">
            {loading ? (
              <button type="button" className="btn" onClick={cancel}>
                {m.cancel}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={start} disabled={task.busy || xs.busy || pairsTask.busy || xgb.busy || xsBlocked || pairsBlocked}>
                {m.run}
              </button>
            )}
          </div>
        </div>
        {loading && (
          <StatusBar text={t.status.multiData(loading.done, loading.total, loading.symbol)} progress={loading.done / loading.total} />
        )}
        {isXs && <small className="muted">{isXgb ? t.xgb.rules : t.xs.rules}</small>}
        {xgb.busy && !loading && <StatusBar text={t.xgb.training(xgb.progress?.done ?? 0, xgb.progress?.total ?? 0)} progress={xgb.progress ? xgb.progress.done / Math.max(1, xgb.progress.total) : null} />}
        {xgb.error && <div className="alert error" role="alert">{t.status.failed(xgb.error)}</div>}
        {isXs && <p className="alert warn-box" style={{ margin: 0 }}>{t.xs.survivorship}</p>}
        {xsBlocked && <p className="alert info" style={{ margin: 0 }}>{t.xs.needsDaily}</p>}
        {isPairs && <small className="muted">{t.setup.pairsRules} {PAIR_LIST.map(([a, b]) => `${a.replace('USDT', '')}/${b.replace('USDT', '')}`).join(', ')}.</small>}
        {pairsBlocked && <p className="alert info" style={{ margin: 0 }}>{t.pairs.needsTf}</p>}
        {pairsTask.busy && !loading && <StatusBar text={t.status.multi(pairsTask.progress?.done ?? 0, PAIR_LIST.length)} progress={(pairsTask.progress?.done ?? 0) / PAIR_LIST.length} />}
        {pairsTask.error && <div className="alert error" role="alert">{t.status.failed(pairsTask.error)}</div>}
        {pairsRes && pairsRes.skipped.length > 0 && <p className="alert info" style={{ margin: 0 }}>{t.pairs.skipped(pairsRes.skipped.join(', '))}</p>}
        {xs.busy && !loading && <StatusBar text={t.xs.computing} progress={null} />}
        {xs.error && <div className="alert error" role="alert">{t.status.failed(xs.error)}</div>}
        {task.busy && !loading && (
          <StatusBar
            text={t.status.multi(task.progress?.done ?? 0, data?.coins.length ?? 0)}
            progress={(task.progress?.done ?? 0) / Math.max(1, data?.coins.length ?? 1)}
          />
        )}
        {error && <div className="alert error" role="alert">{error}</div>}
        {task.error && <div className="alert error" role="alert">{t.status.failed(task.error)}</div>}
        {failed.length > 0 && <p className="alert info" style={{ margin: 0 }}>{m.failedCoins(failed.join(', '))}</p>}
        {!res && !xsRes && !pairsRes && !xgbRes && !loading && !task.busy && !xs.busy && !pairsTask.busy && !xgb.busy && <p className="empty">{m.empty}</p>}
      </section>

      {xgbRes && xgbPort && (
        <div className={`results${xgb.busy ? ' stale' : ''}`} aria-busy={xgb.busy}>
          <section className="card chart-card" aria-labelledby="xgb-sum">
            <div className="panel-head">
              <h2 id="xgb-sum">
                {t.xgb.name} · {m.coinsN(xgbRes.coins)}
              </h2>
            </div>
            <small className="muted">
              {t.xgb.meta(xgbRes.models, xgbRes.firstTrade !== null ? day(xgbRes.firstTrade, t.locale) : '—', xgbRes.accuracy !== null ? plainPct(xgbRes.accuracy) : '—')}
            </small>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t.xs.table}</th>
                    <th scope="col">{t.compare.ret}</th>
                    <th scope="col">{t.metrics.cagr}</th>
                    <th scope="col">{t.compare.sharpe}</th>
                    <th scope="col">{t.compare.dd}</th>
                    {oosPct > 0 && <th scope="col">{t.compare.oos}</th>}
                    <th scope="col">{t.metrics.funding}</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      [t.xs.longOnly, xgbRes.longOnly.metrics, xgbRes.longOnly.oos, true],
                      [t.xs.longShort, xgbRes.longShort.metrics, xgbRes.longShort.oos, true],
                      [t.xgb.benchmark, xgbRes.benchmark.metrics, null, false],
                    ] as const
                  ).map(([label, mm, oo, isStrat]) => (
                    <tr key={label}>
                      <td>{label}</td>
                      <td className={`num ${tone(mm.totalReturn)}`}>{pct(mm.totalReturn)}</td>
                      <td className={`num ${tone(mm.cagr)}`}>{pct(mm.cagr)}</td>
                      <td className="num">{fixed(mm.sharpe)}</td>
                      <td className="num down">{plainPct(mm.maxDrawdown)}</td>
                      {oosPct > 0 && <td className={`num ${tone(oo?.totalReturn ?? 0)}`}>{oo ? pct(oo.totalReturn) : '—'}</td>}
                      <td className={`num ${tone(mm.fundingNet)}`}>{isStrat ? fixed(mm.fundingNet) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <small className="muted">{t.xgb.note}</small>
          </section>

          <RobustnessPanel report={xgbPort.robustness} trials={trials} onTrials={onTrials} idSuffix="-xgb" />

          <section className="card chart-card" aria-labelledby="xgb-eq">
            <div className="panel-head">
              <h2 id="xgb-eq">
                {variant === 'longOnly' ? t.xs.longOnly : t.xs.longShort} · {pct(xgbPort.metrics.totalReturn)} · Sharpe {fixed(xgbPort.metrics.sharpe)} · DD{' '}
                {plainPct(xgbPort.metrics.maxDrawdown)}
              </h2>
            </div>
            <div className="legend">
              <span>
                <i style={{ background: 'var(--color-up)' }} />
                {variant === 'longOnly' ? t.xs.longOnly : t.xs.longShort}
              </span>
              <span>
                <i style={{ background: 'var(--chart-bench)' }} />
                {t.xgb.benchmark}
              </span>
            </div>
            <EquityChart equity={xgbPort.equity} />
          </section>

          <section className="card chart-card" aria-labelledby="xgb-blocks">
            <div className="panel-head">
              <h2 id="xgb-blocks">{t.xgb.blocks}</h2>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t.xgb.block}</th>
                    <th scope="col">{t.xs.longOnly}</th>
                    <th scope="col">{t.xs.longShort}</th>
                    <th scope="col">{t.xgb.benchmark}</th>
                  </tr>
                </thead>
                <tbody>
                  {xgbRes.blocks.map((b) => (
                    <tr key={b.label}>
                      <td>{b.label}</td>
                      <td className={`num ${tone(b.longOnly)}`}>{pct(b.longOnly)}</td>
                      <td className={`num ${tone(b.longShort)}`}>{pct(b.longShort)}</td>
                      <td className={`num ${tone(b.benchmark)}`}>{pct(b.benchmark)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {pairsRes && (
        <div className={`results${pairsTask.busy ? ' stale' : ''}`} aria-busy={pairsTask.busy}>
          <RobustnessPanel report={pairsRes.robustness} trials={trials} onTrials={onTrials} idSuffix="-pairs" />
          {pairsRes.portfolio && (
            <section className="card chart-card" aria-labelledby="pairs-port">
              <div className="panel-head">
                <h2 id="pairs-port">
                  {t.pairs.portfolioName} · {pct(pairsRes.portfolio.metrics.totalReturn)} · Sharpe {fixed(pairsRes.portfolio.metrics.sharpe)} · DD{' '}
                  {plainPct(pairsRes.portfolio.metrics.maxDrawdown)}
                  {pairsRes.portfolio.oos ? ` · OOS ${pct(pairsRes.portfolio.oos.totalReturn)}` : ''}
                </h2>
              </div>
              <small className="muted">{m.portfolioNote}</small>
              <EquityChart equity={pairsRes.portfolio.equity} />
            </section>
          )}
          <section className="card chart-card" aria-labelledby="pairs-rows">
            <div className="panel-head">
              <h2 id="pairs-rows">{m.perCoin}</h2>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t.pairs.pair}</th>
                    <th scope="col">{t.compare.ret}</th>
                    {oosPct > 0 && <th scope="col">{t.compare.oos}</th>}
                    <th scope="col">{t.compare.sharpe}</th>
                    <th scope="col">{t.compare.dd}</th>
                    <th scope="col">{t.compare.trades}</th>
                    <th scope="col">{t.compare.win}</th>
                    <th scope="col">{t.pairs.exits}</th>
                    <th scope="col">{t.metrics.funding}</th>
                  </tr>
                </thead>
                <tbody>
                  {pairsRes.rows.map((r) => (
                    <tr key={r.pair}>
                      <td>{r.pair}</td>
                      <td className={`num ${tone(r.full.totalReturn)}`}>{pct(r.full.totalReturn)}</td>
                      {oosPct > 0 && <td className={`num ${tone(r.oos?.totalReturn ?? 0)}`}>{r.oos ? pct(r.oos.totalReturn) : '—'}</td>}
                      <td className="num">{fixed(r.full.sharpe)}</td>
                      <td className="num down">{plainPct(r.full.maxDrawdown)}</td>
                      <td className="num">
                        {r.full.trades}{' '}
                        {r.full.trades < 30 && (
                          <span className="badge warn" title={t.compare.fewTradesHint}>
                            {t.compare.fewTrades}
                          </span>
                        )}
                      </td>
                      <td className="num">{plainPct(r.full.winRate)}</td>
                      <td className="num">{r.exits ? `${r.exits.exits.zero} / ${r.exits.exits.stop} / ${r.exits.exits.time}` : '—'}</td>
                      <td className={`num ${tone(r.full.fundingNet)}`}>{fixed(r.full.fundingNet)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {xsRes && xsPort && (
        <div className={`results${xs.busy ? ' stale' : ''}`} aria-busy={xs.busy}>
          <section className="card chart-card" aria-labelledby="xs-sum">
            <div className="panel-head">
              <h2 id="xs-sum">
                {t.xs.name} · {m.coinsN(xsRes.coins)}
              </h2>
            </div>
            {xsRes.start !== null && <small className="muted">{t.xs.rebalances(xsRes.rebalances, day(xsRes.start, t.locale))}</small>}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t.xs.table}</th>
                    <th scope="col">{t.compare.ret}</th>
                    <th scope="col">{t.metrics.cagr}</th>
                    <th scope="col">{t.compare.sharpe}</th>
                    <th scope="col">{t.compare.dd}</th>
                    {oosPct > 0 && <th scope="col">{t.compare.oos}</th>}
                    <th scope="col">{t.xs.turnover}</th>
                    <th scope="col">{t.metrics.funding}</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      [t.xs.longOnly, xsRes.longOnly.metrics, xsRes.longOnly.oos, xsRes.longOnly.turnover],
                      [t.xs.longShort, xsRes.longShort.metrics, xsRes.longShort.oos, xsRes.longShort.turnover],
                      [t.xs.benchmark, xsRes.benchmark.metrics, null, null],
                    ] as const
                  ).map(([label, mm, oo, turn]) => (
                    <tr key={label}>
                      <td>{label}</td>
                      <td className={`num ${tone(mm.totalReturn)}`}>{pct(mm.totalReturn)}</td>
                      <td className={`num ${tone(mm.cagr)}`}>{pct(mm.cagr)}</td>
                      <td className="num">{fixed(mm.sharpe)}</td>
                      <td className="num down">{plainPct(mm.maxDrawdown)}</td>
                      {oosPct > 0 && <td className={`num ${tone(oo?.totalReturn ?? 0)}`}>{oo ? pct(oo.totalReturn) : '—'}</td>}
                      <td className="num">{turn === null ? '—' : plainPct(turn)}</td>
                      <td className={`num ${tone(mm.fundingNet)}`}>{turn === null ? '—' : fixed(mm.fundingNet)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <small className="muted">{t.xs.benchmarkNote}</small>
          </section>

          <RobustnessPanel report={xsPort.robustness} trials={trials} onTrials={onTrials} idSuffix="-xs" />

          <section className="card chart-card" aria-labelledby="xs-eq">
            <div className="panel-head">
              <h2 id="xs-eq">
                {variant === 'longOnly' ? t.xs.longOnly : t.xs.longShort} · {pct(xsPort.metrics.totalReturn)} · Sharpe {fixed(xsPort.metrics.sharpe)} · DD{' '}
                {plainPct(xsPort.metrics.maxDrawdown)}
              </h2>
            </div>
            <div className="legend">
              <span>
                <i style={{ background: 'var(--color-up)' }} />
                {variant === 'longOnly' ? t.xs.longOnly : t.xs.longShort}
              </span>
              <span>
                <i style={{ background: 'var(--chart-bench)' }} />
                {t.xs.benchmark}
              </span>
            </div>
            <EquityChart equity={xsPort.equity} />
            <h3 style={{ margin: 0, fontSize: 14 }}>{t.xs.holdings}</h3>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              {t.xs.long}: {xsPort.latest.filter((h) => h.weight > 0).map((h) => h.symbol).join(', ') || '—'}
              {variant === 'longShort' && (
                <>
                  <br />
                  {t.xs.short}: {xsPort.latest.filter((h) => h.weight < 0).map((h) => h.symbol).join(', ') || '—'}
                </>
              )}
            </p>
          </section>
        </div>
      )}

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
                    <th scope="col">{m.avgTrade}</th>
                    {rows.some((r) => r.orbAvgR !== undefined) && <th scope="col">{m.avgR}</th>}
                    <th scope="col">{t.metrics.funding}</th>
                    {rows.some((r) => r.va80) && <th scope="col">{t.va80.hitShort}</th>}
                    {rows.some((r) => r.grid) && <th scope="col">{t.grid.cycles}</th>}
                    {rows.some((r) => r.grid) && <th scope="col">{t.grid.stops}</th>}
                    {rows.some((r) => r.grid) && <th scope="col">{t.grid.deepest}</th>}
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
                      <td className={`num ${tone(r.full.avgTradeReturn)}`}>{r.full.trades ? pct(r.full.avgTradeReturn, 3) : '—'}</td>
                      {rows.some((x) => x.orbAvgR !== undefined) && (
                        <td className={`num ${tone(r.orbAvgR ?? 0)}`}>{r.orbAvgR !== undefined && r.full.trades ? `${fixed(r.orbAvgR, 3)} R` : '—'}</td>
                      )}
                      <td className={`num ${tone(r.full.fundingNet)}`}>{fixed(r.full.fundingNet)}</td>
                      {rows.some((x) => x.va80) && (
                        <td className="num">{r.va80 ? `${r.va80.hits} / ${r.va80.confirmed}${r.va80.confirmed ? ` (${plainPct(r.va80.hits / r.va80.confirmed, 0)})` : ''}` : '—'}</td>
                      )}
                      {rows.some((x) => x.grid) && <td className="num">{r.grid ? `${r.grid.cycles}${r.grid.openCycle ? ' + 1' : ''}` : '—'}</td>}
                      {rows.some((x) => x.grid) && <td className={`num ${r.grid?.stops ? 'down' : ''}`}>{r.grid ? String(r.grid.stops) : '—'}</td>}
                      {rows.some((x) => x.grid) && <td className="num">{r.grid && r.grid.deepestLevel ? `${r.grid.deepestLevel} / 5` : '—'}</td>}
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
