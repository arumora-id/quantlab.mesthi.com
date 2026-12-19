import { useMemo, useState } from 'react'
import type { CompareRequest, CompareRow } from '../lib/backtest/compute'
import { StatusBar } from './StatusBar'
import { useWorkerTask } from './useWorkerTask'
import type { Setup } from '../lib/backtest/rules'
import type { Interval } from '../lib/backtest/binanceFutures'
import type { DvolPoint } from '../lib/backtest/deribit'
import type { PairLeg } from '../lib/backtest/pairs'
import type { FundingEvent } from '../lib/backtest/funding'
import type { HtfData } from '../lib/backtest/timeframe'
import type { BacktestConfig, Candle } from '../lib/backtest/types'
import { fixed, pct, plainPct, tone } from '../lib/format'
import { useI18n } from '../i18n/context'

type Row = CompareRow

type SortKey = 'total' | 'oos' | 'sharpe' | 'dd' | 'pf' | 'win'

type Ran = Row & { full: NonNullable<Row['full']> }

const SORTS: Record<SortKey, (r: Ran) => number> = {
  total: (r) => r.full.totalReturn,
  oos: (r) => r.oos?.totalReturn ?? -Infinity,
  sharpe: (r) => r.full.sharpe,
  dd: (r) => -r.full.maxDrawdown,
  pf: (r) => (Number.isFinite(r.full.profitFactor) ? r.full.profitFactor : 1e9),
  win: (r) => r.full.winRate,
}

const MIN_TRADES = 30

/** Good in-sample, a loss or negative Sharpe out-of-sample. */
const oosCollapsed = (r: Ran) => !!r.is && !!r.oos && r.is.sharpe > 0.3 && (r.oos.sharpe <= 0 || r.oos.totalReturn <= 0)

interface Props {
  candles: Candle[]
  htf: HtfData
  config: BacktestConfig
  oosStart: number | null
  presets: Setup[]
  saved: Setup[]
  funding: FundingEvent[]
  spot?: Candle[]
  dvol?: DvolPoint[]
  pairB?: PairLeg
  interval: Interval | null
  onLoad: (s: Setup) => void
  /** Open a setup on the timeframe it needs (reloads the data). */
  onLoadAt: (s: Setup, interval: Interval) => void
}

export function ComparePanel({ candles, htf, config, oosStart, presets, saved, funding, spot, dvol, pairB, interval, onLoad, onLoadAt }: Props) {
  const { t } = useI18n()
  const [sort, setSort] = useState<SortKey>('oos')

  const payload = useMemo<CompareRequest>(
    () => ({
      candles,
      htf,
      config,
      oosStart,
      funding,
      spot,
      dvol,
      pairB,
      interval,
      setups: [
        ...presets.map((s) => ({ setup: s, source: 'preset' as const })),
        ...saved.map((s) => ({ setup: s, source: 'saved' as const })),
      ],
    }),
    [candles, htf, config, oosStart, presets, saved, funding, spot, dvol, pairB, interval],
  )
  const task = useWorkerTask<CompareRequest, CompareRow[]>('compare', payload)
  const rows = task.result ?? []
  const total = payload.setups.length

  const ran = rows.filter((r): r is Ran => r.full !== null)
  // not-applicable setups go last: their numbers would be meaningless
  const sorted: Row[] = [...ran.sort((a, b) => SORTS[sort](b) - SORTS[sort](a)), ...rows.filter((r) => r.full === null)]
  const head = (key: SortKey, label: string) => (
    <th scope="col" aria-sort={sort === key ? 'descending' : 'none'}>
      <button type="button" aria-pressed={sort === key} onClick={() => setSort(key)}>
        {label}
        {sort === key ? ' ↓' : ''}
      </button>
    </th>
  )

  return (
    <section className="card chart-card" aria-labelledby="cmp-title">
      <div className="panel-head">
        <h2 id="cmp-title">{t.compare.title}</h2>
      </div>
      <p className="alert info" style={{ margin: 0 }}>
        {t.compare.warning} {t.compare.noise}
      </p>
      {task.busy && (
        <StatusBar
          text={t.status.compare(task.progress?.done ?? 0, total)}
          progress={(task.progress?.done ?? 0) / total}
        />
      )}
      {task.error && <div className="alert error" role="alert">{t.status.failed(task.error)}</div>}
      <div className={`table-wrap${task.busy ? ' stale' : ''}`} aria-busy={task.busy}>
        <table>
          <thead>
            <tr>
              <th scope="col">{t.compare.setup}</th>
              {head('total', t.compare.ret)}
              {oosStart !== null && head('oos', t.compare.oos)}
              {head('sharpe', t.compare.sharpe)}
              {head('dd', t.compare.dd)}
              {head('pf', t.compare.pf)}
              {head('win', t.compare.win)}
              <th scope="col">{t.compare.trades}</th>
              <th scope="col">
                <span className="sr-only">{t.compare.actions}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => {
              const f = r.full
              const fewTrades = !!f && f.trades < MIN_TRADES
              const collapsed = !!f && oosCollapsed(r as Ran)
              return (
              <tr key={`${r.source}:${r.setup.name}`} className={f ? (fewTrades ? 'row-weak' : '') : 'row-na'}>
                <td>
                  {r.setup.name} <span className="badge">{t.compare[r.source]}</span>
                  {r.setup.research && (
                    <span className="badge research" title={t.simple.researchHint}>
                      {t.simple.research}
                    </span>
                  )}
                  {r.needs && (
                    <span className="badge warn" title={t.compare.naHint(r.needs)}>
                      {t.compare.na} · {r.needs}
                    </span>
                  )}
                  {fewTrades && (
                    <span className="badge warn" title={t.compare.fewTradesHint}>
                      {t.compare.fewTrades}
                    </span>
                  )}
                  {collapsed && (
                    <span className="badge danger" title={t.compare.oosCollapseHint}>
                      {t.compare.oosCollapse}
                    </span>
                  )}
                </td>
                {f ? (
                  <>
                    <td className={`num ${tone(f.totalReturn)}`}>{pct(f.totalReturn)}</td>
                    {oosStart !== null && <td className={`num ${tone(r.oos?.totalReturn ?? 0)}`}>{r.oos ? pct(r.oos.totalReturn) : '—'}</td>}
                    <td className="num">{fixed(f.sharpe)}</td>
                    <td className="num down">{plainPct(f.maxDrawdown)}</td>
                    <td className="num">{fixed(f.profitFactor)}</td>
                    <td className="num">{plainPct(f.winRate)}</td>
                    <td className="num">{f.trades}</td>
                  </>
                ) : (
                  <td className="muted" colSpan={oosStart !== null ? 7 : 6}>
                    {t.compare.naShort(r.needs ?? '')}
                  </td>
                )}
                <td>
                  {r.needs ? (
                    <button type="button" className="btn btn-sm" onClick={() => onLoadAt(r.setup, r.needs!)}>
                      {t.compare.openAt(r.needs)}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-sm" onClick={() => onLoad(r.setup)}>
                      {t.compare.open}
                    </button>
                  )}
                </td>
              </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
