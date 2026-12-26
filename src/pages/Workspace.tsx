import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '../auth/context'
import { EquityChart, PriceChart, type LegendItem } from '../components/charts'
import { ComparePanel } from '../components/ComparePanel'
import { MultiCoinPanel } from '../components/MultiCoinPanel'
import { RobustnessPanel } from '../components/RobustnessPanel'
import { Va80Stats } from '../components/Va80Stats'
import { useFunding } from '../components/useFunding'
import { useSpot } from '../components/useSpot'
import { useDvol } from '../components/useDvol'
import { usePairLeg } from '../components/usePairLeg'
import { PairLegPanel } from '../components/PairLegPanel'
import { PairsStats } from '../components/PairsStats'
import { OrbStats } from '../components/OrbStats'
import { GridStats } from '../components/GridStats'
import { StraddleStats } from '../components/StraddleStats'
import { VolTargetStats } from '../components/VolTargetStats'
import { dvolCurrency } from '../lib/backtest/deribit'
import { isNarratorOwner } from '../lib/narrate'
import { DataPanel, type DataRequest } from '../components/DataPanel'
import { Icon } from '../components/Icon'
import { LangSwitch } from '../components/LangSwitch'
import { ThemeToggle } from '../components/ThemeToggle'
import { MetricsGrid, TradesTable } from '../components/Results'
import { RiskPanel } from '../components/RiskPanel'
import { SetupBuilder } from '../components/SetupBuilder'
import { SimpleSidebar } from '../components/SimpleSidebar'
import { barsFor, requiredData } from '../lib/simple'
import { SimpleSummary } from '../components/SimpleSummary'
import { useHtfData } from '../components/useHtfData'
import { BinanceUnreachableError, fetchFuturesKlines, type Interval } from '../lib/backtest/binanceFutures'
import type { RunRequest, RunResult } from '../lib/backtest/compute'
import { StatusBar } from '../components/StatusBar'
import { useWorkerTask } from '../components/useWorkerTask'
import { PRESETS } from '../lib/backtest/presets'
import { needsDvol, needsSpot, pairSymbolB, type Setup } from '../lib/backtest/rules'
import type { BacktestConfig, Candle } from '../lib/backtest/types'
import { date } from '../lib/format'
import { deleteSetup, loadSetups, saveSetup } from '../lib/setupsStore'
import { useI18n } from '../i18n/context'

const DEFAULT_CONFIG: BacktestConfig = {
  initialCapital: 10_000,
  feeBps: 5,
  slippageBps: 2,
  allowShort: true,
  leverage: 1,
  stopLossPct: 0,
  takeProfitPct: 0,
  includeFunding: true,
}

type View = 'backtest' | 'compare' | 'multi'
type Mode = 'simple' | 'pro'
const MODE_KEY = 'quantlab.mode'
const TRIALS_KEY = 'quantlab.trials'
const DEFAULT_DAYS = 1460

export default function Workspace() {
  const { user, logout } = useAuth()
  const { t } = useI18n()
  const email = user!.email
  const [view, setViewState] = useState<View>('backtest')
  const mainRef = useRef<HTMLElement>(null)
  const viewChanged = useRef(false)
  /** Switch tab and bring its content into view: on narrow screens the results sit below the long settings column. */
  const setView = (v: View) => {
    viewChanged.current = true
    setViewState(v)
  }
  useEffect(() => {
    if (!viewChanged.current || !mainRef.current) return
    viewChanged.current = false
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    mainRef.current.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
    mainRef.current.focus({ preventScroll: true })
  }, [view])
  const [mode, setModeState] = useState<Mode>(() => (localStorage.getItem(MODE_KEY) === 'pro' ? 'pro' : 'simple'))
  const setMode = (m: Mode) => {
    localStorage.setItem(MODE_KEY, m)
    setModeState(m)
  }
  const [periodDays, setPeriodDays] = useState(DEFAULT_DAYS)
  const [request, setRequest] = useState<DataRequest>({ symbol: 'BTCUSDT', interval: '1d', bars: barsFor('1d', DEFAULT_DAYS) })
  const [candles, setCandles] = useState<Candle[]>([])
  const [loaded, setLoaded] = useState<DataRequest | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadProgress, setLoadProgress] = useState<{ loaded: number; total: number } | null>(null)
  /** Either a message from Binance, or a translatable local error. */
  const [error, setError] = useState<
    { kind: 'raw'; message: string } | { kind: 'tooFew'; n: number; req: DataRequest } | { kind: 'failed' } | { kind: 'unreachable' } | null
  >(null)
  const [setup, setSetup] = useState<Setup>(() => structuredClone(PRESETS[0]))
  const [saved, setSaved] = useState<Setup[]>(() => loadSetups(email))
  const [config, setConfig] = useState<BacktestConfig>(DEFAULT_CONFIG)
  const [oosPct, setOosPct] = useState(30)
  /** Only the owner's account sees the AI review (the server enforces it with a token). */
  const [aiOwner, setAiOwner] = useState(false)
  useEffect(() => {
    let live = true
    isNarratorOwner(email).then((ok) => live && setAiOwner(ok), () => live && setAiOwner(false))
    return () => {
      live = false
    }
  }, [email])
  /** Setups tried so far (deflated Sharpe); defaults to everything the Compare tab runs. */
  const [trials, setTrialsState] = useState(() => Number(localStorage.getItem(TRIALS_KEY)) || PRESETS.length + loadSetups(email).length)
  const setTrials = (n: number) => {
    localStorage.setItem(TRIALS_KEY, String(n))
    setTrialsState(n)
  }
  const [legend, setLegend] = useState<LegendItem[]>([])
  const abort = useRef<AbortController | null>(null)

  const load = useCallback(async (req: DataRequest) => {
    abort.current?.abort()
    const ctrl = new AbortController()
    abort.current = ctrl
    setLoading(true)
    setLoadProgress({ loaded: 0, total: req.bars })
    setError(null)
    try {
      const data = await fetchFuturesKlines(req.symbol, req.interval, req.bars, ctrl.signal, (loaded, total) => {
        if (!ctrl.signal.aborted) setLoadProgress({ loaded, total })
      })
      if (data.length < 50) {
        setError({ kind: 'tooFew', n: data.length, req })
        return
      }
      setCandles(data)
      setLoaded(req)
    } catch (e) {
      if (ctrl.signal.aborted) return
      if (e instanceof BinanceUnreachableError) setError({ kind: 'unreachable' })
      else setError(e instanceof Error ? { kind: 'raw', message: e.message } : { kind: 'failed' })
    } finally {
      if (!ctrl.signal.aborted) {
        setLoading(false)
        setLoadProgress(null)
      }
    }
  }, [])

  // presets fixed to one timeframe with a required history (ORB: 2 years of 5m) load it themselves,
  // also when a smaller amount is loaded by hand; a failed attempt is not retried in a loop
  const autoLoadKey = useRef('')
  useEffect(() => {
    if (!loaded || loading) return
    const need = requiredData(setup)
    if (!need) return
    if (loaded.interval === need.interval && loaded.bars >= need.bars) {
      autoLoadKey.current = ''
      return
    }
    const req = { symbol: loaded.symbol, interval: need.interval, bars: need.bars }
    const key = `${req.symbol}|${req.interval}|${req.bars}`
    if (autoLoadKey.current === key) return
    autoLoadKey.current = key
    setPeriodDays(need.days)
    setRequest(req)
    load(req)
  }, [setup, loaded, loading, load])

  // load default market once
  const initial = useRef(request)
  useEffect(() => {
    load(initial.current)
    return () => abort.current?.abort()
  }, [load])

  // keep typing responsive: heavy recomputation follows a deferred copy of the inputs
  const dSetup = useDeferredValue(setup)
  const dConfig = useDeferredValue(config)
  const oosStart = oosPct > 0 && candles.length ? Math.floor(candles.length * (1 - oosPct / 100)) : null
  const htfSetups = useMemo(() => [dSetup, ...PRESETS, ...saved], [dSetup, saved])
  const { htf, loading: htfLoading } = useHtfData(loaded?.symbol ?? null, candles, htfSetups)
  // always loaded: carry presets read funding for their signal even when funding costs are off
  const funding = useFunding(loaded?.symbol ?? null, candles, true)
  // spot leg of the delta-neutral carry (daily presets only; also run by Compare on daily data)
  const daily = loaded?.interval === '1d'
  const spotWanted = daily && (needsSpot(dSetup) || view === 'compare')
  const spot = useSpot(loaded?.symbol ?? null, candles.length, spotWanted)
  // Deribit DVOL for the short straddle (BTC / ETH daily; also run by Compare)
  const hasDvol = !!loaded && dvolCurrency(loaded.symbol) !== null
  const dvolWanted = daily && hasDvol && (needsDvol(dSetup) || view === 'compare')
  const dvol = useDvol(loaded?.symbol ?? null, candles, dvolWanted)
  // coin B of a pairs setup (Compare runs the pairs preset with its own coin B)
  const presetPairB = pairSymbolB(PRESETS.find((p) => p.model?.kind === 'pairs')!)
  const legSymbol = pairSymbolB(dSetup) ?? (view === 'compare' ? presetPairB : null)
  const legSame = !!legSymbol && legSymbol === loaded?.symbol
  const pairLeg = usePairLeg(legSame ? null : legSymbol, loaded?.interval ?? null, loaded?.bars ?? 0, !!legSymbol && !!loaded)
  // memoised: a fresh object every render would restart the backtest worker in a loop
  const pairB = useMemo(() => (pairLeg.leg && legSymbol ? { ...pairLeg.leg, symbol: legSymbol } : undefined), [pairLeg.leg, legSymbol])
  const waitLeg = !!pairSymbolB(dSetup) && pairLeg.loading

  // the backtest runs on a Web Worker: the page stays responsive and shows progress while it computes
  const runPayload = useMemo<RunRequest | null>(
    () =>
      candles.length && !funding.loading && !(needsSpot(dSetup) && daily && spot.loading) && !(needsDvol(dSetup) && dvolWanted && dvol.loading) && !waitLeg
        ? {
            candles,
            setup: dSetup,
            config: dConfig,
            oosStart,
            htf,
            funding: funding.events,
            interval: loaded?.interval ?? null,
            trials,
            spot: needsSpot(dSetup) ? spot.candles : undefined,
            dvol: needsDvol(dSetup) ? dvol.points : undefined,
            pairB: pairSymbolB(dSetup) ? pairB : undefined,
          }
        : null,
    [candles, dSetup, dConfig, oosStart, htf, funding.events, funding.loading, loaded?.interval, trials, spot.candles, spot.loading, daily, dvol.points, dvol.loading, dvolWanted, pairB, waitLeg],
  )
  const run = useWorkerTask<RunRequest, RunResult>('run', runPayload)
  const computed = run.result
  const shown = run.source // the exact inputs behind `computed`
  const busy = loading || htfLoading || funding.loading || run.busy
  const statusText = loading
    ? loadProgress && loadProgress.loaded > 0
      ? t.status.data(loadProgress.loaded.toLocaleString(t.locale), loadProgress.total.toLocaleString(t.locale))
      : t.status.dataStart
    : htfLoading
      ? t.status.htf
      : funding.loading
        ? t.status.funding
      : run.busy
        ? t.status.compute
        : null
  const statusProgress = loading && loadProgress ? loadProgress.loaded / loadProgress.total : null

  const hasEntries = !!setup.model || setup.entryLong.conditions.length + setup.entryShort.conditions.length > 0
  const loadedInfo =
    loaded && candles.length
      ? t.ws.loadedInfo(
          loaded.symbol,
          loaded.interval,
          candles.length,
          date(candles[0].time, t.locale),
          date(candles[candles.length - 1].time, t.locale),
        )
      : null
  const errorText =
    error?.kind === 'raw'
      ? error.message
      : error?.kind === 'unreachable'
        ? t.ws.unreachable
        : error?.kind === 'tooFew'
        ? t.ws.tooFewBars(error.n, error.req.symbol, error.req.interval)
        : error
          ? t.ws.loadFailed
          : null

  return (
    <div className="ws">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="chart" size={18} />
          </span>
          QuantLab
        </div>
        <nav aria-label={t.ws.viewLabel}>
          <button type="button" className="btn btn-sm btn-ghost" aria-pressed={view === 'backtest'} title={t.ws.backtestHint} onClick={() => setView('backtest')}>
            {t.ws.backtest}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" aria-pressed={view === 'compare'} title={t.ws.compareHint} onClick={() => setView('compare')}>
            {t.ws.compare}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" aria-pressed={view === 'multi'} title={t.ws.multiHint} onClick={() => setView('multi')}>
            {t.ws.multi}
          </button>
        </nav>
        <span className="spacer" />
        <div className="segmented mode-switch" role="group" aria-label={t.simple.modeLabel}>
          {(['simple', 'pro'] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
              {t.simple[m]}
            </button>
          ))}
        </div>
        <LangSwitch />
        <ThemeToggle />
        <span className="muted" style={{ fontSize: 13 }}>
          {user!.name}
        </span>
        <button type="button" className="btn btn-sm btn-ghost" onClick={logout}>
          <Icon name="logout" /> {t.ws.logout}
        </button>
      </header>

      <div className="ws-body">
        <aside className="sidebar" aria-label={t.ws.settingsLabel}>
          {mode === 'simple' ? (
            <SimpleSidebar
              request={request}
              periodDays={periodDays}
              onData={(req, days) => {
                setRequest(req)
                setPeriodDays(days)
                load(req)
              }}
              loadedInfo={loadedInfo}
              setup={setup}
              presets={PRESETS}
              onPreset={(p) => setSetup(structuredClone(p))}
              config={config}
              onConfig={setConfig}
            />
          ) : (
            <>
          <DataPanel value={request} onChange={setRequest} onLoad={load} loading={loading} loadedInfo={loadedInfo} />
          <SetupBuilder
            setup={setup}
            onChange={setSetup}
            presets={PRESETS}
            saved={saved}
            onSave={() => setSaved(saveSetup(email, { ...setup, name: setup.name.trim() }))}
            onDelete={(name) => setSaved(deleteSetup(email, name))}
          />
          <RiskPanel value={config} onChange={setConfig} oosPct={oosPct} onOosChange={setOosPct} />
            </>
          )}
        </aside>

        <main className="main" ref={mainRef} tabIndex={-1} aria-label={view === 'compare' ? t.compare.title : view === 'multi' ? t.multi.title : t.ws.backtest}>
          {errorText && (
            <div className="alert error error-row" role="alert">
              <span>{errorText}</span>
              <button type="button" className="btn btn-sm" onClick={() => load(request)} disabled={loading}>
                <Icon name="refresh" /> {t.ws.retry}
              </button>
            </div>
          )}
          {statusText && view === 'backtest' && <StatusBar text={statusText} progress={statusProgress} />}
          {run.error && <div className="alert error" role="alert">{t.status.failed(run.error)}</div>}
          {funding.failed && view !== 'multi' && <div className="alert info">{t.status.fundingFailed}</div>}
          {view === 'backtest' && setup.model?.kind === 'pairs' && loaded && (
            <PairLegPanel
              symbolA={loaded.symbol}
              symbolB={setup.model.symbolB}
              onPick={(symbolB) => setSetup((s) => (s.model?.kind === 'pairs' ? { ...s, model: { ...s.model, symbolB } } : s))}
              status={legSame ? 'same' : pairLeg.loading ? 'loading' : pairLeg.failed ? 'failed' : 'ok'}
            />
          )}
          {view === 'backtest' && daily && needsDvol(dSetup) && !hasDvol && (
            <div className="alert info">{t.status.dvolMissing(loaded?.symbol ?? '')}</div>
          )}
          {view === 'backtest' && daily && needsDvol(dSetup) && dvol.failed && <div className="alert info">{t.status.dvolFailed}</div>}
          {view === 'backtest' && daily && needsSpot(dSetup) && spot.failed && (
            <div className="alert info">{t.status.spotFailed(loaded?.symbol ?? '')}</div>
          )}

          {computed && shown && view === 'backtest' && (
            <div className={`results${busy ? ' stale' : ''}`} aria-busy={busy}>
              {!hasEntries && <div className="alert info">{t.ws.noEntries}</div>}
              {mode === 'simple' ? (
                <SimpleSummary result={computed.result} oos={computed.oos} oosPct={oosPct} capital={shown.config.initialCapital} />
              ) : (
                <MetricsGrid m={computed.result.metrics} oos={computed.oos} oosPct={oosPct} fundingOn={shown.config.includeFunding !== false} />
              )}
              {computed.result.va80 && <Va80Stats r={computed.result} />}
              {computed.result.straddle && <StraddleStats r={computed.result} volMatchedBH={computed.robustness.stats.volMatchedBH} />}
              {shown.setup.model?.kind === 'volTarget' && <VolTargetStats r={computed.result} />}
              {computed.result.pairs && <PairsStats r={computed.result} />}
              {computed.result.orb && <OrbStats r={computed.result} />}
              {computed.result.grid && <GridStats r={computed.result} />}
              <RobustnessPanel
                report={computed.robustness}
                trials={trials}
                onTrials={setTrials}
                narrate={aiOwner ? {
                  mode: 'single',
                  setupName: shown.setup.name,
                  symbol: loaded?.symbol,
                  interval: loaded?.interval,
                  bars: shown.candles.length,
                  metrics: computed.result.metrics,
                } : undefined}
              />
              <section className="card chart-card" aria-labelledby="price-title">
                <div className="panel-head">
                  <h2 id="price-title">
                    {loaded?.symbol} · {loaded?.interval} — {shown.setup.name}
                  </h2>
                </div>
                <div className="legend" aria-label={t.ws.legend}>
                  {legend.map((l) => (
                    <span key={l.label}>
                      <i style={{ background: l.color }} />
                      {l.label}
                    </span>
                  ))}
                </div>
                <small className="muted">{t.simple.markers}</small>
                <PriceChart
                  candles={shown.candles}
                  instances={shown.setup.indicators}
                  series={computed.series}
                  trades={computed.result.trades}
                  onLegend={setLegend}
                />
              </section>
              <section className="card chart-card" aria-labelledby="eq-title">
                <div className="panel-head">
                  <h2 id="eq-title">{mode === 'simple' ? t.simple.equityTitle : t.ws.equityTitle}</h2>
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
                </div>
                <EquityChart equity={computed.result.equity} />
              </section>
              <section className="card chart-card" aria-labelledby="tr-title">
                <div className="panel-head">
                  <h2 id="tr-title">{t.ws.tradesTitle(computed.result.trades.length)}</h2>
                </div>
                {mode === 'simple' ? (
                  <details>
                    <summary className="btn btn-sm btn-ghost">{t.simple.showTrades(computed.result.trades.length)}</summary>
                    <TradesTable trades={computed.result.trades} />
                  </details>
                ) : (
                  <TradesTable trades={computed.result.trades} />
                )}
              </section>
            </div>
          )}

          {candles.length > 0 && view === 'compare' && (
            <ComparePanel
              candles={candles}
              htf={htf}
              config={dConfig}
              oosStart={oosStart}
              presets={PRESETS}
              saved={saved}
              funding={funding.events}
              spot={spot.candles}
              dvol={dvol.points}
              pairB={pairB}
              interval={loaded?.interval ?? null}
              onLoad={(s) => {
                setSetup(structuredClone(s))
                setView('backtest')
              }}
              onLoadAt={(s, tf: Interval) => {
                setSetup(structuredClone(s))
                const days = s.preferredDays ?? periodDays
                setPeriodDays(days)
                const req = { ...request, interval: tf, bars: barsFor(tf, days) }
                setRequest(req)
                load(req)
                setView('backtest')
              }}
            />
          )}
          {loaded && view === 'multi' && (
            <MultiCoinPanel
              setup={dSetup}
              presets={PRESETS}
              saved={saved}
              interval={loaded.interval}
              bars={loaded.bars}
              currentSymbol={loaded.symbol}
              config={dConfig}
              oosPct={oosPct}
              trials={trials}
              onTrials={setTrials}
              aiOwner={aiOwner}
            />
          )}
          <p className="muted" style={{ fontSize: 12, margin: 0 }}>
            {t.ws.disclaimer}
          </p>
        </main>
      </div>
    </div>
  )
}
