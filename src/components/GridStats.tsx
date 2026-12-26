import { useI18n } from '../i18n/context'
import type { BacktestResult } from '../lib/backtest/types'
import { plainPct } from '../lib/format'

/** Cycles, exits by reason, deepest level and peak exposure of the grid martingale. */
export function GridStats({ r }: { r: BacktestResult }) {
  const { t } = useI18n()
  const s = r.grid!
  const items: [string, string, string?][] = [
    [t.grid.cycles, `${s.cycles}${s.openCycle ? ' + 1' : ''}`],
    [t.grid.targets, String(s.targets)],
    [t.grid.stops, String(s.stops), s.stops > 0 ? 'down' : ''],
    [t.grid.deepest, s.deepestLevel ? `${s.deepestLevel} / ${s.levelCounts.length}` : '—'],
    [t.grid.maxExposure, `${plainPct(s.maxExposure, 1)}`],
  ]
  return (
    <section className="card chart-card" aria-labelledby="grid-title">
      <div className="panel-head">
        <h2 id="grid-title">{t.grid.title}</h2>
      </div>
      <div className="metrics">
        {items.map(([label, value, cls]) => (
          <div className="card metric" key={label}>
            <span>{label}</span>
            <strong className={`num ${cls ?? ''}`}>{value}</strong>
          </div>
        ))}
      </div>
      <small className="muted">
        {t.grid.perLevel}: {s.levelCounts.map((n, k) => `L${k + 1} ${n}`).join(' · ')}
      </small>
      <small className="muted">{t.grid.note}</small>
    </section>
  )
}
